using PetBox.Tasks.Contract;
using PetBox.Web.Mcp.Contract;
using PetBox.Web.Search;

namespace PetBox.Web.Tasks;

// Tunables for the observation-dedup guard, read by the OFF-WRITE sweep only (work
// chore-dedupe-off-write). Nothing here is on the write path any more: a create compares exact
// normalized text and is otherwise queued, so there is no write-time budget to tune.
//
// The threshold is a SEPARATE one from AutocaptureDedupOptions (memory-fact dedup, default 0.92):
// an observation is a free-form incident narrative (headers, code blocks, version strings), not an
// atomic extracted fact, and a genuine paraphrase of the SAME finding scores markedly lower on
// cosine than a paraphrase of a one-line memory fact does. Measured live 2026-09-22
// (qwen3-embed-4b via the LLM router, project $system, `DedupText` shape — title + body) on the two
// most recent real observation twins: a genuine paraphrase pair scored 0.882 and 0.776 cosine —
// both BELOW the 0.92 default, which is exactly why they missed and forked into twin nodes. Two
// genuinely different observations scored 0.50-0.54 cosine even sharing a component ("codex",
// "agent-wiring"). 0.75 sits below both measured paraphrase scores and >0.20 above the measured
// negative ceiling — that margin is the false-positive guard, not a heuristic.
//
// Cross-language remeasurement (work observation-dedup-false-merge-and-missed-repeat, (2)): the
// ONE real RU/EN pair on record as a missed repeat (18-D8 §2a — `obs-dbd57e835dcf`, RU, created
// 2026-09-08, vs `codex-hook-trust-gate-recheck-0155-0157`, EN, created 2026-09-22, same "codex
// headless silently skips hooks" finding) was re-embedded live 2026-09-25 with the SAME
// model/shape (qwen3-embed-4b, title+body) as the calibration above: cosine 0.7758 — ABOVE this
// 0.75 threshold, not below it. So THIS pair's historical miss was not a threshold problem and
// lowering/raising 0.75 for it is unsupported by the only number available (a single pair).
// Bound from configuration section "ObservationDedup" (mirrors AutocaptureDedupOptions' own
// "AutocaptureDedup" section).
public sealed class ObservationDedupOptions
{
	// Cosine is a RANKING signal, not a verdict (work observation-dedup-judges-the-score: a 0.8511
	// pair of UNRELATED findings and a 0.776 genuine twin on record — no threshold separates those
	// classes). When the sweep's semantic pass reaches this score, the top-N candidates go to the
	// judge. Off restores the old score-only merge; production runs it on.
	public double SemanticThreshold { get; set; } = 0.75;

	public bool JudgeEnabled { get; set; } = true;

	// How many top-ranked candidates the judge is shown. More than one because a mis-ranked best
	// candidate must not force a "no" when the real twin is second — with a single candidate the
	// judge can only confirm or refuse what cosine already chose.
	public int JudgeTopN { get; set; } = 3;

	// Per-attempt budget for the judge's WHOLE path (route check + first attempt + the one
	// corrective retry). It was 5 s while the judge sat on a user-facing write; now that the sweep
	// owns it, the budget answers to "one patience per queued node" instead of "how long a human
	// will wait" — the measured live ceiling (3 of 4 judged decisions hit 5011 ms) is what moved
	// this work off the write path in the first place, so the sweep may be generous where a write
	// could not be.
	public int JudgeBudgetSeconds { get; set; } = 120;

	// Whether the background sweep runs at all. The write path is unaffected either way: with the
	// sweep off, a queued node simply stays queued (visible on the board, never silently merged).
	public bool SweepEnabled { get; set; } = true;

	// Queued nodes examined per project per pass, OLDEST FIRST. Bounded because every one of them
	// can cost a judge call and the sweep shares one background tick with the vector jobs.
	public int SweepBatchSize { get; set; } = 20;

	// Judge attempts before the sweep gives up on a node: after the last one it leaves the visible
	// `dedupe not checked: judge unavailable (<token>)` mark and clears the queue entry. The same
	// budget covers a candidate that vanished between probe and merge (deferred, not decided). Never
	// unbounded — an endpoint that has been down for a week must not hold a node hostage forever.
	public int MaxAttempts { get; set; } = 3;

	// First backoff step; each further attempt multiplies it by 4 (60 s → 4 min → 16 min at the
	// default MaxAttempts of 3). A transient outage costs one retry, not three in one minute.
	public int BackoffSeconds { get; set; } = 60;

	// The per-project sweep lease. Long enough to cover a full batch of judge calls, short enough
	// that a sweep which died mid-pass does not stall the queue behind it. The sweep RENEWS it before
	// every item, so a pass that outlives this value still keeps it — the TTL bounds a DEAD sweep,
	// not a slow one.
	public int LeaseSeconds { get; set; } = 300;
}

// One node the caller asked to CREATE that instead landed on an existing observation
// (work observation-kind-and-dedup): `RequestedKey` is the slug the caller sent (never
// created), `ExistingKey`/`ExistingNodeId` name what absorbed it, `RecurrenceCount` is the
// new total after this hit.
public sealed record ObservationDedupHit(string RequestedKey, string ExistingKey, string ExistingNodeId, long RecurrenceCount);

// One node the caller asked to CREATE that found no exact twin and therefore became a real node
// whose SEMANTIC check is still owed (work chore-dedupe-off-write). The caller enqueues it through
// ITasksService.EnqueueObservationDedupAsync once the create has landed and the NodeId is known.
// `ExcludeNodeId` is the `corrects` target the write named — the one candidate the sweep must never
// fold this node onto.
public sealed record ObservationDedupPendingNode(string Key, string? ExcludeNodeId);

// `RemainingNodes` are the caller's nodes that did NOT dedup — the normal tasks.UpsertAsync path
// still owns creating these (CAS, cascades, FSM effects, all untouched), and `Pending` names the
// same nodes one-for-one by key: every one of them owes an off-write dedupe check, so a caller that
// creates them MUST enqueue them (TasksTools.UpsertAsync and SessionFactsJob are the two callers).
// `Hits` are the ones that deduped on exact normalized text and never became nodes at all.
public sealed record ObservationDedupOutcome(TaskNodeInput[] RemainingNodes, IReadOnlyList<ObservationDedupHit> Hits,
	IReadOnlyList<ObservationDedupPendingNode>? Pending = null);

// The service-layer dedup-with-recurrence guard for kind `observation` writes (spec
// observation-recurrence-is-ranked): "срабатывает на каждой записи узла kind'а observation — и
// автоматической (экстрактор), и ручной (tasks_upsert)". TasksTools.UpsertAsync is the ONE caller
// today (a manual tasks_upsert create) plus SessionFactsJob's forward-routing leg; a future
// extractor is meant to call this SAME service rather than re-deriving the guard.
//
// THIS IS THE SYNCHRONOUS AUTHORITY, AND IT IS TEXTUAL-ONLY (work chore-dedupe-off-write). Two
// passes used to run here — exact normalized text, then a cosine pass whose above-threshold
// candidates went to an LLM judge. Measured on production: 3 of 4 judged decisions hit the 5 s
// write-path ceiling, and one of those timeouts was a GENUINE duplicate (cosine 0.9205), so a real
// repeat became a second node AND the caller stalled five seconds. Raising the ceiling was ruled
// out (the route allows 60 s; per-project budgets are a config trap). So the semantic leg and the
// judge MOVED OFF this path entirely: here, exact normalized-text equality decides, a hit folds as
// it always did (recurrence bump + session provenance), and a miss CREATES the node immediately and
// hands it to the durable queue for the background sweep (ObservationDedupSweepJob) to judge.
//
// The consequence worth stating plainly: NO LLM call happens here at all. Not the judge, and not
// the embedder either — `AutocaptureDedup.ProbeAsync` would embed, so this uses its exact-only
// sibling (`FindExactKey`) and the ILlmClient is not even a constructor argument. "The write path
// makes no LLM call" is therefore a compile-time property of this type, not a promise in a comment.
//
// The memory-fact path is untouched: AutocaptureDedup.FindDuplicateKeyAsync keeps its signature and
// its dedupe-on-score semantics (0.92, no judge) for SessionFactsJob and the behaviour miner, which
// call it directly and never reach this service. AutocaptureDedup is `internal` to THIS assembly,
// which is why the guard lives in PetBox.Web and the pool it reads lives behind ITasksService
// (ListObservationDedupCandidatesAsync / RecordObservationRecurrenceAsync / the dedupe-queue doors).
public interface IObservationDedupService
{
	Task<ObservationDedupOutcome> PreProcessCreatesAsync(string projectKey, string board, TaskNodeInput[] nodes, string? sessionId = null, CancellationToken ct = default);
}

public sealed class ObservationDedupService(ITasksService tasks, ILogger<ObservationDedupService>? logger = null) : IObservationDedupService
{
	// ONE template for every decision of THIS pass, with the outcome itself as the {Decision}
	// property, so a structured query (`Decision = 'deduped'`) sees the whole history. The judge
	// fields the pre-move template carried live on the sweep's own line now — a write-time line
	// that reported a judge it never asked would be the exact kind of lie the move exists to end.
	const string DecisionTemplate =
		"observation dedup {Decision} requested={RequestedKey} project={Project} board={Board} pass={Pass} best={BestKey} pool={PoolCount}";

	// `sessionId` (work observation-recurrence-session-provenance): the caller's own session,
	// forwarded onto a HIT (RecordObservationRecurrenceAsync unions it into the existing
	// node's originSessions) — a genuinely NEW node still gets it the normal way, through
	// tasks.UpsertAsync's own sessionId parameter at the call site, not through here.
	public async Task<ObservationDedupOutcome> PreProcessCreatesAsync(string projectKey, string board, TaskNodeInput[] nodes, string? sessionId = null, CancellationToken ct = default)
	{
		var candidates = await tasks.ListObservationDedupCandidatesAsync(projectKey, board, ct);

		var remaining = new List<TaskNodeInput>(nodes.Length);
		var pending = new List<ObservationDedupPendingNode>(nodes.Length);
		var hits = new List<ObservationDedupHit>();
		foreach (var n in nodes)
		{
			// observation-dedup-false-merge-and-missed-repeat: `corrects` names the ONE existing
			// observation this write is explicitly refuting/correcting — that node is excluded from
			// the dedup pool (here AND in the later sweep, which is why its NodeId travels onto the
			// queue row) so a correction can never fold onto the very finding it contradicts, no
			// matter how textually/semantically close the two are. Everything ELSE in the pool still
			// applies normally: `corrects` narrows the exclusion to exactly one node, it is not an
			// opt-out of dedup altogether.
			var correctsTarget = ResolveCorrects(n.Corrects, candidates);
			var pool = candidates
				.Where(c => correctsTarget is null || (c.Key != correctsTarget.Key && c.NodeId != correctsTarget.NodeId))
				.Select(c => (c.Key, c.Text))
				.ToList();

			// The cheap pass IS the pass: normalize (lowercase, punctuation → space, whitespace
			// collapsed) both sides and compare. No embedding, no chat, no budget.
			var dupKey = pool.Count == 0 ? null : AutocaptureDedup.FindExactKey(DedupText(n), pool);
			LogDecision(dupKey is null ? "created-pending" : "deduped", n.Key ?? "", projectKey, board,
				dupKey is null ? DedupProbe.None : DedupProbe.Exact(dupKey), pool.Count);

			var outNode = WithCorrectsLink(n, correctsTarget);
			if (dupKey is null)
			{
				remaining.Add(outNode);
				pending.Add(new ObservationDedupPendingNode(n.Key ?? "", correctsTarget?.NodeId));
				continue;
			}
			var existing = candidates.First(c => c.Key == dupKey);
			var currentlyFixed = string.Equals(existing.Status, "fixed", StringComparison.OrdinalIgnoreCase);
			var count = await tasks.RecordObservationRecurrenceAsync(projectKey, existing.NodeId, currentlyFixed, sessionId, ct);
			hits.Add(new ObservationDedupHit(n.Key ?? "", existing.Key, existing.NodeId, count));
		}
		return new ObservationDedupOutcome(remaining.ToArray(), hits, pending);
	}

	void LogDecision(string decision, string requestedKey, string project, string board, DedupProbe probe, int poolCount)
	{
		// The IsEnabled guard keeps the decision's own (cheap but not free) evaluation — nullable
		// boxes, record property reads — off a logger that would drop the line anyway; same shape
		// as AutocaptureDedup.CollapseAsync's own guard.
		if (logger is null || !logger.IsEnabled(LogLevel.Information)) return;
		// DECISION-TIME, not a write receipt: this line is emitted BEFORE the caller's own
		// UpsertAsync runs, so a `created-pending` decision can still end with no node at all (a
		// refused write, a CAS conflict). It records what the guard decided — never that anything landed.
		logger.LogInformation(DecisionTemplate, decision, requestedKey, project, board,
			probe.Pass, probe.BestKey, poolCount);
	}

	// `corrects` accepts either form a node reference takes elsewhere in the API — a slug key or
	// a 32-hex NodeId — resolved against the SAME candidate pool the dedup guard already fetched
	// (no extra read). An unresolvable reference (typo, or a target outside this board) is simply
	// not found — the guard runs unmodified in that case, same as if `corrects` were absent,
	// rather than refusing the whole write over a hint that failed to resolve.
	static ObservationDedupCandidate? ResolveCorrects(string? corrects, IReadOnlyList<ObservationDedupCandidate> candidates)
	{
		if (string.IsNullOrWhiteSpace(corrects)) return null;
		var r = corrects.Trim();
		return candidates.FirstOrDefault(c => string.Equals(c.Key, r, StringComparison.OrdinalIgnoreCase))
			?? candidates.FirstOrDefault(c => string.Equals(c.NodeId, r, StringComparison.OrdinalIgnoreCase));
	}

	// Installs the real edge: `corrects` is sugar over the builtin neutral `relates_to` kind (spec
	// observation-recurrence-is-ranked names no dedicated "corrects" link kind, and one is not
	// declared here — see TaskNodeInput.Corrects), addressed by the resolved candidate's stable
	// NodeId so the edge survives a rename. Any relates_to refs the caller already sent are kept;
	// `corrects` only ADDS to that list, never replaces it. A `corrects` that failed to resolve
	// contributes nothing (see ResolveCorrects) — never a raw, unvalidated ref forwarded downstream.
	static TaskNodeInput WithCorrectsLink(TaskNodeInput n, ObservationDedupCandidate? correctsTarget)
	{
		if (correctsTarget is null) return n;
		var links = n.Links is null
			? new Dictionary<string, LinkRefs>(StringComparer.OrdinalIgnoreCase)
			: new Dictionary<string, LinkRefs>(n.Links, StringComparer.OrdinalIgnoreCase);
		var existingRefs = links.TryGetValue("relates_to", out var cur) ? cur.Values : [];
		if (!existingRefs.Contains(correctsTarget.NodeId, StringComparer.OrdinalIgnoreCase))
			links["relates_to"] = new LinkRefs([.. existingRefs, correctsTarget.NodeId]);
		return n with { Links = links };
	}

	static string DedupText(TaskNodeInput n)
	{
		var parts = new List<string>(2);
		if (!string.IsNullOrWhiteSpace(n.Title)) parts.Add(n.Title!.Trim());
		if (!string.IsNullOrWhiteSpace(n.Body)) parts.Add(n.Body!.Trim());
		return string.Join("\n\n", parts);
	}
}
