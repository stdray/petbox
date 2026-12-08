using System.Text;
using Microsoft.Extensions.Options;
using PetBox.LlmRouter.Contract;
using PetBox.Tasks.Contract;
using PetBox.Web.Mcp.Contract;
using PetBox.Web.Search;

namespace PetBox.Web.Tasks;

// Tunables for the observation-dedup guard's semantic leg (work
// observation-dedup-semantic-leg). A SEPARATE threshold from AutocaptureDedupOptions
// (memory-fact dedup, default 0.92): an observation is a free-form incident narrative
// (headers, code blocks, version strings), not an atomic extracted fact, and a genuine
// paraphrase of the SAME finding scores markedly lower on cosine than a paraphrase of a
// one-line memory fact does. Measured live 2026-09-22 (qwen3-embed-4b via the LLM router,
// project $system, `DedupText` shape — title + body) on the two most recent real observation
// twins: a genuine paraphrase pair scored 0.882 and 0.776 cosine — both BELOW the 0.92
// default, which is exactly why they missed and forked into twin nodes. Two genuinely
// different observations scored 0.50-0.54 cosine even sharing a component ("codex",
// "agent-wiring"). 0.75 sits below both measured paraphrase scores and >0.20 above the
// measured negative ceiling — that margin is the false-positive guard, not a heuristic.
// Bound from configuration section "ObservationDedup" (mirrors AutocaptureDedupOptions'
// own "AutocaptureDedup" section).
//
// Cross-language remeasurement (work observation-dedup-false-merge-and-missed-repeat, (2)):
// the ONE real RU/EN pair on record as a missed repeat (18-D8 §2a — `obs-dbd57e835dcf`, RU,
// created 2026-09-08, vs `codex-hook-trust-gate-recheck-0155-0157`, EN, created 2026-09-22,
// same "codex headless silently skips hooks" finding) was re-embedded live 2026-09-25 with
// the SAME model/shape (qwen3-embed-4b, title+body) as the calibration above: cosine 0.7758 —
// ABOVE this 0.75 threshold, not below it. So THIS pair's historical miss was not a threshold
// problem and lowering/raising 0.75 for it is unsupported by the only number available (a
// single pair; per-language-pair calibration the way `unlinked-intake-twin` calibrates its own
// separate threshold would need 3-5+ pairs to generalize, not attempted here — out of this
// card's budget). The live embed call and the two node bodies it was computed from are
// reproducible via `llm_embed` + `tasks_node_get` against $system; not captured here as an
// automated test because it needs a live network call to the router, which a unit test must
// not depend on. Whatever DID cause that specific write to skip the semantic leg (embedder
// transient unavailability at write time is one candidate — PreProcessCreatesAsync silently
// falls back to text-only when EmbedAsync returns null, see AutocaptureDedup.FindDuplicateKeyAsync)
// is a SEPARATE, unconfirmed question from the threshold value and is left for its own card.
public sealed class ObservationDedupOptions
{
	public double SemanticThreshold { get; set; } = 0.75;

	// The cosine score above is a RANKING signal, not a verdict (work
	// observation-dedup-judges-the-score: a 0.8511 pair of UNRELATED findings and a 0.776
	// genuine twin on record — no threshold separates those classes). When the semantic pass
	// reaches SemanticThreshold, this judge decides whether the two texts are THE SAME problem.
	// Off restores the old score-only merge; production runs it on.
	public bool JudgeEnabled { get; set; } = true;

	// How many top-ranked candidates the judge is shown. More than one because a mis-ranked
	// best candidate must not force a "no" when the real twin is second — with a single
	// candidate the judge can only confirm or refuse what cosine already chose.
	public int JudgeTopN { get; set; } = 3;
}

// One node the caller asked to CREATE that instead landed on an existing observation
// (work observation-kind-and-dedup): `RequestedKey` is the slug the caller sent (never
// created), `ExistingKey`/`ExistingNodeId` name what absorbed it, `RecurrenceCount` is the
// new total after this hit.
public sealed record ObservationDedupHit(string RequestedKey, string ExistingKey, string ExistingNodeId, long RecurrenceCount);

// `RemainingNodes` are the caller's nodes that did NOT dedup — the normal tasks.UpsertAsync
// path still owns creating these (CAS, cascades, FSM effects, all untouched). `Hits` are the
// ones that did.
public sealed record ObservationDedupOutcome(TaskNodeInput[] RemainingNodes, IReadOnlyList<ObservationDedupHit> Hits);

// The service-layer dedup-with-recurrence guard for kind `observation` writes (spec
// observation-recurrence-is-ranked): "срабатывает на каждой записи узла kind'а observation
// — и автоматической (экстрактор), и ручной (tasks_upsert)". TasksTools.UpsertAsync is the
// ONE caller today (a manual tasks_upsert create); a future extractor is meant to call this
// SAME service rather than re-deriving the guard — that routing is a neighboring card
// (observation-edges-promote-and-nail's sibling), not built here, but this is the seam it
// hangs off.
//
// Reuses AutocaptureDedup's probe (its signature is already generic over
// IReadOnlyList<(string Key, string Text)> — it has never seen a memory type) rather than
// inventing a second dedup algorithm: cheap normalized-text-equality first, an optional
// semantic cosine pass second (degrades to text-only with no embedder configured) — a textual
// identity with an OPTIONAL semantic fallback, never a semantic fingerprint standing IN for the
// textual one (spec's explicit "not a semantic fingerprint instead of a textual one").
//
// Which pass decides WHAT (work observation-dedup-judges-the-score): an exact normalized-text
// match is a verdict on its own, while a semantic score is only a RANKING — measured live, an
// unrelated finding scored 0.8511 against a different one while a genuine twin scored 0.776, so
// no threshold separates the classes and a score-only merge both swallowed a real finding and
// missed a real repeat. Above the threshold the top-N candidates therefore go to an LLM judge
// that answers "same problem as <key>" or "none", and only its answer dedupes. Every decision
// is logged (DecisionTemplate) with the pass, the best candidate and score, the threshold, the
// candidate count and the judge's verdict — the piece that made the 2026-12-08 loss invisible.
//
// The memory-fact path is untouched: AutocaptureDedup.FindDuplicateKeyAsync keeps its signature
// and its dedupe-on-score semantics (0.92, no judge) for SessionFactsJob and the behaviour
// miner, which call it directly and never reach this service.
//
// AutocaptureDedup is `internal` to THIS assembly (PetBox.Web) — one more reason this guard
// cannot live in PetBox.Tasks (which also cannot see PetBox.Web, per the one-way layering
// the NetArchTest on ITasksService enforces): the dedup DECISION lives here, the pool it
// reads and the counter it bumps live behind ITasksService (ListObservationDedupCandidatesAsync
// / RecordObservationRecurrenceAsync).
public interface IObservationDedupService
{
	Task<ObservationDedupOutcome> PreProcessCreatesAsync(string projectKey, string board, TaskNodeInput[] nodes, string? sessionId = null, CancellationToken ct = default);
}

public sealed class ObservationDedupService(ITasksService tasks, ILlmClient? llm = null,
	IOptions<ObservationDedupOptions>? options = null, ILogger<ObservationDedupService>? logger = null) : IObservationDedupService
{
	// ONE template for every decision, with the outcome itself as the {Decision} property:
	// the property names stay identical across all four decisions, so a single structured query
	// (`Decision = 'created-judge-differs'`, or "every decision whose {Score} >= 0.8") sees the
	// whole history. Values are properties, never interpolated into the message.
	const string DecisionTemplate =
		"observation dedup {Decision} requested={RequestedKey} project={Project} board={Board} pass={Pass} best={BestKey} score={Score} threshold={Threshold} candidates={CandidateCount} judge={Judge}";

	readonly double _semanticThreshold = options?.Value.SemanticThreshold ?? new ObservationDedupOptions().SemanticThreshold;
	readonly bool _judgeEnabled = options?.Value.JudgeEnabled ?? new ObservationDedupOptions().JudgeEnabled;
	readonly int _judgeTopN = options?.Value.JudgeTopN ?? new ObservationDedupOptions().JudgeTopN;

	// `sessionId` (work observation-recurrence-session-provenance): the caller's own session,
	// forwarded onto a HIT (RecordObservationRecurrenceAsync unions it into the existing
	// node's originSessions) — a genuinely NEW node still gets it the normal way, through
	// tasks.UpsertAsync's own sessionId parameter at the call site, not through here.
	public async Task<ObservationDedupOutcome> PreProcessCreatesAsync(string projectKey, string board, TaskNodeInput[] nodes, string? sessionId = null, CancellationToken ct = default)
	{
		var candidates = await tasks.ListObservationDedupCandidatesAsync(projectKey, board, ct);
		if (candidates.Count == 0)
			return new ObservationDedupOutcome(nodes, []);

		var remaining = new List<TaskNodeInput>(nodes.Length);
		var hits = new List<ObservationDedupHit>();
		foreach (var n in nodes)
		{
			// observation-dedup-false-merge-and-missed-repeat: `corrects` names the ONE existing
			// observation this write is explicitly refuting/correcting — that node is excluded from
			// BOTH dedup passes (the pool it never reaches at all) so a correction can never fold
			// onto the very finding it contradicts, no matter how textually/semantically close the
			// two are. Everything ELSE in the pool still applies normally — `corrects` narrows the
			// exclusion to exactly one node, it is not an opt-out of dedup altogether.
			var correctsTarget = ResolveCorrects(n.Corrects, candidates);
			var pool = candidates
				.Where(c => correctsTarget is null || (c.Key != correctsTarget.Key && c.NodeId != correctsTarget.NodeId))
				.Select(c => (c.Key, c.Text))
				.ToList();

			var text = DedupText(n);
			var requestedKey = n.Key ?? "";
			// The probe reports the whole SHAPE of the match (which pass, top-N by cosine), not just
			// a verdict, so the decision below can be logged and (observations only) handed to a
			// judge. `corrects` has already narrowed the pool it sees.
			var probe = pool.Count == 0
				? DedupProbe.None
				: await AutocaptureDedup.ProbeAsync(projectKey, text, pool, llm, ct,
					_judgeEnabled ? _judgeTopN : 1);

			string? dupKey = null;
			var decision = "created";
			var judge = "not-asked";
			if (probe.IsExact)
			{
				// Normalized-text identity is deterministic and needs no judge: the same finding,
				// typed differently, always collapses. (The `corrects` target is already excluded.)
				dupKey = probe.BestKey;
				decision = "deduped";
			}
			else if (probe.IsSemantic && probe.BestScore >= _semanticThreshold)
			{
				if (!_judgeEnabled)
				{
					// Opt-in legacy semantics: score alone merges. Exists so an operator can turn the
					// judge off without a code change; NOT the default and NOT what the memory path does.
					dupKey = probe.BestKey;
					judge = "disabled";
					decision = "deduped";
				}
				else
				{
					var answer = await JudgeSameProblemAsync(projectKey, text, probe.Ranked, pool, ct);
					judge = answer.Verdict;
					dupKey = answer.Key;
					// Judge unavailable => CREATE. A lost finding cannot be recovered; a spurious
					// duplicate node is visible on the board and can be declined by hand. Deliberately
					// the opposite of the memory-fact path's skip-on-broken-judge.
					decision = !answer.Available ? "created-judge-unavailable"
						: answer.Key is null ? "created-judge-differs"
						: "deduped";
				}
			}

			LogDecision(decision, requestedKey, projectKey, board, probe, judge);
			var outNode = WithCorrectsLink(n, correctsTarget);
			if (dupKey is null)
			{
				remaining.Add(outNode);
				continue;
			}
			var existing = candidates.First(c => c.Key == dupKey);
			var currentlyFixed = string.Equals(existing.Status, "fixed", StringComparison.OrdinalIgnoreCase);
			var count = await tasks.RecordObservationRecurrenceAsync(projectKey, existing.NodeId, currentlyFixed, sessionId, ct);
			hits.Add(new ObservationDedupHit(n.Key ?? "", existing.Key, existing.NodeId, count));
		}
		return new ObservationDedupOutcome(remaining.ToArray(), hits);
	}

	// The judge is a SECOND opinion on a passing cosine score, not a formality: it is shown the
	// top-N candidates and may name ANY of them or none. Everything it needs to answer is here,
	// and every "no answer" path returns Available=false so the caller creates the node.
	// Modelled on SessionFactsJob's own write-gate judge (system prompt + strict reply + at most
	// ONE corrective retry — not a chat-burn loop).
	const int JudgeMaxTokens = 200;
	static readonly TimeSpan JudgeTimeout = TimeSpan.FromSeconds(30);

	static readonly string JudgePrompt =
		"""
		You are the duplicate gate of an incident board. The CANDIDATE is a NEW finding about to be
		recorded. EXISTING lists findings already on the board, each preceded by its KEY. Answer with
		ONE line and nothing else:
		  SAME <key>   the candidate is THE SAME problem as that finding — a repeat sighting of one
		               defect, merely reworded or carrying new evidence, so one fix would close both.
		  NONE         the candidate is a DIFFERENT problem from every finding listed.
		Sharing a component, subsystem, tool, file or vocabulary is NOT the same problem. Same
		subsystem with a different failure, different trigger or contradictory conclusion is NONE.
		When in doubt answer NONE.
		""";

	const string JudgeCorrection = "Answer with exactly one line: `SAME <key>` or `NONE`. Nothing else.";

	async Task<JudgeAnswer> JudgeSameProblemAsync(string project, string candidateText,
		IReadOnlyList<(string Key, double Score)> ranked, IReadOnlyList<(string Key, string Text)> pool,
		CancellationToken ct)
	{
		if (llm is null) return JudgeAnswer.Unavailable("no-client");

		var texts = new Dictionary<string, string>(StringComparer.Ordinal);
		foreach (var (key, body) in pool) texts[key] = body;
		var user = new StringBuilder().AppendLine("CANDIDATE:").AppendLine(candidateText);
		foreach (var (key, _) in ranked)
		{
			user.AppendLine().Append("EXISTING ").Append(key).AppendLine(":");
			user.AppendLine(texts.TryGetValue(key, out var body) ? body : "");
		}
		var prompt = user.ToString();

		try
		{
			if (!await llm.IsAvailableAsync(project, LlmCapability.Chat, ct)) return JudgeAnswer.Unavailable("unavailable");
			// One budget for both attempts: a judge that times out must time out of the whole decision.
			using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
			timeout.CancelAfter(JudgeTimeout);

			var first = await ChatJudgeAsync(project, prompt, timeout.Token);
			if (TryParseVerdict(first, ranked, out var key))
				return JudgeAnswer.Same(key);

			var retry = await ChatJudgeAsync(project, prompt, timeout.Token,
				[new ChatMessage("assistant", first), new ChatMessage("user", JudgeCorrection)]);
			if (TryParseVerdict(retry, ranked, out var retryKey)) return JudgeAnswer.Same(retryKey);
			return JudgeAnswer.Unavailable("unparseable:" + Clip(retry, 60));
		}
		catch (OperationCanceledException) when (!ct.IsCancellationRequested)
		{
			return JudgeAnswer.Unavailable("timeout");
		}
		catch (OperationCanceledException) { throw; }
		catch (Exception ex) { return JudgeAnswer.Unavailable("error:" + ex.GetType().Name); }
	}

	async Task<string> ChatJudgeAsync(string project, string user, CancellationToken ct,
		IReadOnlyList<ChatMessage>? extra = null)
	{
		List<ChatMessage> messages = [new("system", JudgePrompt), new("user", user)];
		if (extra is { Count: > 0 }) messages.AddRange(extra);
		var res = await llm!.ChatAsync(project, new ChatRequest(messages, Temperature: 0.0, MaxTokens: JudgeMaxTokens), ct);
		return res.Text;
	}

	// STRICT: exactly `NONE`, or `SAME <a key that was offered>`. Prose, a JSON object, a key that
	// was never shown, an empty answer — all fail to parse, and a failed parse is "unavailable"
	// (CREATE), never a silent merge and never a silent "different". A fence or surrounding
	// quotes/bold markers are unwrapped first: that is formatting, not a different answer.
	static bool TryParseVerdict(string? raw, IReadOnlyList<(string Key, double Score)> offered, out string? key)
	{
		key = null;
		if (string.IsNullOrWhiteSpace(raw)) return false;
		var s = raw.Trim().Trim('`', '*', '"', '\'', ' ', '\r', '\n', '\t');
		if (s.Equals("NONE", StringComparison.OrdinalIgnoreCase)) return true;
		var parts = s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
		if (parts.Length != 2 || !parts[0].TrimEnd(':', '.').Equals("SAME", StringComparison.OrdinalIgnoreCase)) return false;
		var named = parts[1].Trim('`', '"', '\'', ',', '.', ':');
		foreach (var (offer, _) in offered)
			if (string.Equals(offer, named, StringComparison.OrdinalIgnoreCase)) { key = offer; return true; }
		return false;
	}

	void LogDecision(string decision, string requestedKey, string project, string board, DedupProbe probe, string judge)
	{
		// The IsEnabled guard keeps the decision's own (cheap but not free) evaluation — nullable
		// boxes, record property reads — off a logger that would drop the line anyway; same shape
		// as AutocaptureDedup.CollapseAsync's own guard.
		if (logger is null || !logger.IsEnabled(LogLevel.Information)) return;
		logger.LogInformation(DecisionTemplate, decision, requestedKey, project, board,
			probe.Pass, probe.BestKey, probe.BestScore, _semanticThreshold, probe.Ranked.Count, judge);
	}

	static string Clip(string s, int max) => s.Length > max ? s[..max] + "…" : s;

	// The judge's answer, or why there is none. `Key` is always one of the keys the judge was
	// SHOWN (a named-but-unoffered key never parses), and null means it answered NONE — or, when
	// `Available` is false, that it never answered at all. `Verdict` is the log label.
	sealed record JudgeAnswer(bool Available, string? Key, string Verdict)
	{
		internal static JudgeAnswer Same(string? key) =>
			new(true, key, key is null ? "none" : "same:" + key);
		internal static JudgeAnswer Unavailable(string verdict) => new(false, null, verdict);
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
