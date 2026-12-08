using System.Diagnostics;
using Microsoft.Extensions.Options;
using PetBox.Core.Data;
using PetBox.LlmRouter.Contract;
using PetBox.Tasks.Contract;
using PetBox.Web.Search;

namespace PetBox.Web.Tasks;

// The OFF-WRITE half of the observation dedupe guard (work chore-dedupe-off-write): a create that
// found no EXACT normalized-text twin is queued by the write path (ObservationDedupService hands it
// to ITasksService.EnqueueObservationDedupAsync) and this pass decides, later and far away from any
// caller, whether it was really a repeat sighting.
//
// Why it exists: the judge used to run synchronously inside tasks_upsert under a 5 s budget, and
// production measured 3 of 4 judged decisions hitting that ceiling (judgeMs=5011) — one of them a
// GENUINE duplicate at cosine 0.9205, so a real repeat became a second node AND the caller stalled
// five seconds. Raising the ceiling was ruled out. Moving the work out was the answer.
//
// The decision table, per queued node, OLDEST FIRST:
//   not due (backoff)                → left for a later pass, no attempt spent.
//   node gone / revision moved       → the entry is cleared and NOTHING is touched (a human or the
//                                      engine owns that node now).
//   no OLDER candidates              → cleared: there is nothing this node could be a repeat of.
//   exact normalized-text twin       → MERGE onto it (deterministic; no judge, no embedding).
//   cosine below the threshold       → cleared: nothing near enough to be worth a judge.
//   judge says NONE                  → cleared.
//   judge says SAME <key>            → MERGE onto that key (a domain move, not a delete).
//   judge unavailable                → backoff (bounded attempts); on the LAST attempt the node
//                                      keeps the visible `dedupe not checked: judge unavailable
//                                      (<token>)` mark and the entry is cleared. Never blocks a
//                                      write — there is no write here to block.
//   canonical gone                   → the candidate vanished between the probe and the merge, so
//                                      there is nothing to merge onto: backoff, exactly like an
//                                      unavailable judge, and the LAST attempt leaves the same
//                                      visible mark (`canonical-gone`) and clears the entry. The
//                                      entry is KEPT until the budget runs out — clearing it on the
//                                      first miss silently abandoned the node unchecked for good.
//   merge lost its CAS               → the node moved under us; cleared, nothing merged.
//
// The lease is renewed PER ITEM, not just taken once: one pass can be far longer than the TTL
// (SweepBatchSize items x the judge budget), and a lease that quietly expired stops protecting
// anything. The merge's own revision CAS stays the real guard either way.
//
// Shape: one IBackgroundIndexJob, so it rides the existing enrichment BackgroundService tick
// (interval, cancellation, a fresh DI scope per pass) exactly like the vector and digest jobs. Its
// options are the "ObservationDedup" section (ObservationDedupOptions).
public sealed partial class ObservationDedupSweepJob : IBackgroundIndexJob
{
	// ONE template for every sweep decision, decision as the {Decision} property: the shape of the
	// write-time template it inherits, plus the judge fields that used to live there. `judgeMs` is
	// what says whether a judge that failed to answer failed FAST or burned its whole budget.
	const string DecisionTemplate =
		"observation dedup sweep {Decision} node={NodeKey} project={Project} board={Board} pass={Pass} best={BestKey} bestScore={BestScore} chosen={Chosen} chosenScore={ChosenScore} threshold={Threshold} pool={PoolCount} ranked={RankedCount} judge={Judge} judgeMs={JudgeMs} attempts={Attempts}";

	readonly IProjectCatalog _catalog;
	readonly ITasksService _tasks;
	readonly ILlmClient? _llm;
	readonly ILogger<ObservationDedupSweepJob>? _logger;
	readonly ObservationDedupOptions _options;
	readonly TimeProvider _time;

	public ObservationDedupSweepJob(IProjectCatalog catalog, ITasksService tasks, ILlmClient? llm = null,
		ILogger<ObservationDedupSweepJob>? logger = null, IOptions<ObservationDedupOptions>? options = null,
		TimeProvider? time = null)
	{
		_catalog = catalog;
		_tasks = tasks;
		_llm = llm;
		_logger = logger;
		_options = options?.Value ?? new ObservationDedupOptions();
		_time = time ?? TimeProvider.System;
	}

	public async Task<int> DrainAllAsync(CancellationToken ct)
	{
		if (!_options.SweepEnabled) return 0;

		var processed = 0;
		foreach (var project in await _catalog.ListTaskProjectKeysAsync(ct))
		{
			ct.ThrowIfCancellationRequested();
			try
			{
				processed += await SweepProjectAsync(project, ct);
			}
			catch (OperationCanceledException) { throw; }
			catch (Exception ex)
			{
				// One project's bad row must not stop the queue for every other project.
				if (_logger is not null) LogProjectFailed(_logger, project, ex);
			}
		}
		return processed;
	}

	async Task<int> SweepProjectAsync(string project, CancellationToken ct)
	{
		// The lease is per project and expires by itself: two processes (or two overlapping ticks)
		// must not both fold the same node. Whoever loses simply skips — the queue is durable, so
		// waiting one tick loses nothing.
		var owner = $"{Environment.MachineName}:{Guid.NewGuid():N}";
		var leaseTtl = TimeSpan.FromSeconds(Math.Max(1, _options.LeaseSeconds));
		if (!await _tasks.TryAcquireObservationDedupLeaseAsync(project, owner, leaseTtl, ct))
			return 0;
		try
		{
			var now = _time.GetUtcNow().UtcDateTime;
			var due = (await _tasks.ListObservationDedupPendingAsync(project, ct))
				.Where(p => p.NextAttemptAt <= now)
				.OrderBy(p => p.EnqueuedAt)
				.ThenBy(p => p.NodeKey, StringComparer.Ordinal)
				.Take(Math.Max(1, _options.SweepBatchSize))
				.ToList();
			var processed = 0;
			foreach (var p in due)
			{
				ct.ThrowIfCancellationRequested();
				// Renew before each item: an item can spend a whole judge budget, and a pass of
				// SweepBatchSize of them outlives any sane TTL. Losing the renewal means another sweep
				// owns the project now — stop, rather than keep deciding under somebody else's lease.
				if (!await _tasks.RenewObservationDedupLeaseAsync(project, owner, leaseTtl, ct))
				{
					if (_logger is not null) LogLeaseLost(_logger, project, processed);
					break;
				}
				await SweepOneAsync(project, p, ct);
				processed++;
			}
			return processed;
		}
		finally
		{
			// CancellationToken.None on purpose: a cancelled pass must still hand the lease back
			// rather than make the next sweep wait out the TTL.
			await _tasks.ReleaseObservationDedupLeaseAsync(project, owner, CancellationToken.None);
		}
	}

	async Task SweepOneAsync(string project, ObservationDedupPendingView p, CancellationToken ct)
	{
		var candidates = await _tasks.ListObservationDedupCandidatesAsync(project, p.Board, ct);
		var own = candidates.FirstOrDefault(c => string.Equals(c.NodeId, p.NodeId, StringComparison.Ordinal));
		if (own is null)
		{
			// Already gone (soft-deleted by hand, or reclaimed) — or this board is not an observation
			// board at all, in which case there was never a pool to check against.
			await DoneAsync(project, p, "node-gone", DedupProbe.None, 0, chosen: null, judge: "not-asked", judgeMs: null, ct);
			return;
		}

		// The skip rule AND the CAS, in one comparison: a board revision is board-global and only
		// moves when THIS node gets a new row, so any human/engine edit since enqueue shows up here.
		// The status is checked beside it because "somebody promoted/fixed/declined it" is exactly
		// the case this rule exists for, and reading it explicitly is what makes the rule auditable.
		if (own.Version != p.EnqueuedVersion || !string.Equals(own.Status, p.EnqueuedStatus, StringComparison.OrdinalIgnoreCase))
		{
			await DoneAsync(project, p, "changed", DedupProbe.None, 0, chosen: null, judge: "not-asked", judgeMs: null, ct);
			return;
		}

		// OLDER observations only, of EVERY status (a repeat of an already-`fixed` finding is the
		// regression signal; a repeat of a `declined` one still means "we said this before"), minus
		// the one node the write named in `corrects`.
		var pool = candidates
			.Where(c => !string.Equals(c.NodeId, p.NodeId, StringComparison.Ordinal))
			.Where(c => p.ExcludeNodeId is null || !string.Equals(c.NodeId, p.ExcludeNodeId, StringComparison.Ordinal))
			.Where(c => c.Version < p.EnqueuedVersion
				|| (c.Version == p.EnqueuedVersion && string.CompareOrdinal(c.NodeId, p.NodeId) < 0))
			.Select(c => (c.Key, c.Text))
			.ToList();
		if (pool.Count == 0)
		{
			await DoneAsync(project, p, "no-pool", DedupProbe.None, 0, chosen: null, judge: "not-asked", judgeMs: null, ct);
			return;
		}

		// Exact first — deterministic, and it needs neither an embedder nor a judge. (Reachable even
		// though the write path already compared exact text: two identical creates in ONE batch
		// cannot see each other, and the older of the pair is found here.)
		if (AutocaptureDedup.FindExactKey(own.Text, pool) is { } exactKey)
		{
			await MergeOntoAsync(project, p, candidates, exactKey, DedupProbe.Exact(exactKey), pool.Count,
				"merged-exact", "not-asked", judgeMs: null, ct);
			return;
		}

		// The semantic leg. An embedder that is missing or down degrades the probe to `none`, which is
		// the SAME "no answer" class as an unreachable judge: back off, and eventually mark.
		var probe = await AutocaptureDedup.ProbeAsync(project, own.Text, pool, _llm, ct, topN: Math.Max(1, _options.JudgeTopN));
		if (!probe.IsSemantic)
		{
			await DeferAsync(project, p, "backoff", probe, probe.Ranked.Count, chosen: null, ObservationDedupJudge.UnavailableNoRoute,
				"no-route", judgeMs: null, ct);
			return;
		}

		if (!probe.Ranked.Any(r => r.Score >= _options.SemanticThreshold))
		{
			// Nothing close enough to be worth a second opinion — the node stands on its own.
			await DoneAsync(project, p, "created", probe, pool.Count, chosen: null, judge: "not-asked", judgeMs: null, ct);
			return;
		}

		if (!_options.JudgeEnabled)
		{
			// Opt-in legacy semantics: score alone merges. Exists so an operator can turn the judge
			// off without a code change; NOT the default and NOT what the memory path does.
			await MergeOntoAsync(project, p, candidates, probe.BestKey!, probe, pool.Count, "merged-score-only", "disabled", judgeMs: null, ct);
			return;
		}

		// The judge is shown the top-N RANKED candidates — NOT only the ones above the threshold —
		// because the measured case this exists for had the real twin at rank 2 and BELOW the
		// threshold (0.727) while an unrelated by-design question ranked first (0.809). Filtering the
		// offer by the threshold would make that twin unnameable and the answer unparseable.
		var offered = probe.Ranked.ToList();
		var clock = Stopwatch.StartNew();
		var answer = await new ObservationDedupJudge(_llm).AskAsync(project, own.Text, offered, pool,
			TimeSpan.FromSeconds(Math.Max(1, _options.JudgeBudgetSeconds)), ct);
		var judgeMs = clock.ElapsedMilliseconds;

		if (!answer.Available)
		{
			await DeferAsync(project, p, "backoff", probe, probe.Ranked.Count, chosen: null,
				answer.UnjudgedToken ?? ObservationDedupJudge.UnavailableError, answer.Verdict, judgeMs, ct);
			return;
		}

		if (answer.Key is null)
		{
			// NONE — the node is genuinely its own finding. The queue entry is done.
			await DoneAsync(project, p, "created-judge-differs", probe, pool.Count, chosen: null, judge: answer.Verdict, judgeMs, ct);
			return;
		}

		await MergeOntoAsync(project, p, candidates, answer.Key, probe, pool.Count, "merged-judge", answer.Verdict, judgeMs, ct);
	}

	async Task MergeOntoAsync(string project, ObservationDedupPendingView p, IReadOnlyList<ObservationDedupCandidate> candidates,
		string canonicalKey, DedupProbe probe, int poolCount, string decision, string judge, long? judgeMs, CancellationToken ct)
	{
		var canonical = candidates.FirstOrDefault(c => string.Equals(c.Key, canonicalKey, StringComparison.Ordinal));
		if (canonical is null)
		{
			// The named candidate vanished between the probe and now. The contract says "ask again
			// later", so this DEFERS on the ordinary backoff schedule — clearing the entry here (what
			// this used to do) retired the node unchecked, permanently and silently.
			await CanonicalGoneAsync(project, p, probe, poolCount, canonicalKey, judge, judgeMs, ct);
			return;
		}
		var merged = await _tasks.MergeObservationDedupAsync(project, p.Board, p.NodeId, p.EnqueuedVersion, canonical.NodeId, p.SessionId, ct);
		if (merged.Result == ObservationMergeResults.CanonicalGone)
		{
			// Same race, one step later: the canonical was live when the candidate list was read and
			// gone by the time the merge looked. Nothing was touched (the merge returns before it
			// moves anything), so this is a deferral too, not a decision.
			await CanonicalGoneAsync(project, p, probe, poolCount, canonicalKey, judge, judgeMs, ct);
			return;
		}
		await DoneAsync(project, p, merged.Result == ObservationMergeResults.Merged ? decision : merged.Result,
			probe, poolCount, chosen: canonicalKey, judge: judge, judgeMs: judgeMs, ct);
	}

	// The candidate the verdict pointed at is not there any more: no verdict is possible THIS pass,
	// so spend one bounded attempt and keep the entry (see DeferAsync).
	Task CanonicalGoneAsync(string project, ObservationDedupPendingView p, DedupProbe probe, int poolCount,
		string? chosen, string judge, long? judgeMs, CancellationToken ct) =>
		DeferAsync(project, p, ObservationMergeResults.CanonicalGone, probe, poolCount, chosen,
			ObservationDedupJudge.UnavailableCanonicalGone, judge, judgeMs, ct);

	// No usable answer this pass — the judge was silent, the embedder is down, or the named canonical
	// vanished. Count the attempt, schedule the retry, and KEEP the entry; on the LAST attempt leave
	// the node the visible mark it would otherwise never get and clear it. The budget is what makes
	// "ask again later" finite: a canonical that never comes back cannot be retried forever.
	async Task DeferAsync(string project, ObservationDedupPendingView p, string deferredDecision, DedupProbe probe,
		int poolCount, string? chosen, string token, string judge, long? judgeMs, CancellationToken ct)
	{
		var backoff = TimeSpan.FromSeconds(Math.Max(1, _options.BackoffSeconds) * Math.Pow(4, Math.Max(0, p.Attempts)));
		var now = _time.GetUtcNow().UtcDateTime;
		var attempts = await _tasks.RecordObservationDedupAttemptAsync(project, p.NodeId, now + backoff, judge, ct);
		if (attempts < Math.Max(1, _options.MaxAttempts))
		{
			Log(project, p, deferredDecision, probe, poolCount, chosen, judge, judgeMs, attempts);
			return;
		}

		if (!string.IsNullOrWhiteSpace(p.NodeKey))
			await _tasks.UpsertAsync(project, p.Board,
				[new NodePatch { Key = p.NodeKey, Version = p.EnqueuedVersion, Reason = $"{ObservationDedupJudge.UnjudgedReasonPrefix} ({token})" }], ct: ct);
		Log(project, p, "gave-up", probe, poolCount, chosen, judge, judgeMs, attempts);
		await _tasks.ClearObservationDedupPendingAsync(project, p.NodeId, ct);
	}

	// A decision that retires the queue entry: log it, then clear — in that order, so a crash
	// between the two re-runs the same (idempotent) decision against the same durable row rather
	// than losing it.
	async Task DoneAsync(string project, ObservationDedupPendingView p, string decision, DedupProbe probe, int poolCount,
		string? chosen, string judge, long? judgeMs, CancellationToken ct)
	{
		Log(project, p, decision, probe, poolCount, chosen, judge, judgeMs, p.Attempts);
		await _tasks.ClearObservationDedupPendingAsync(project, p.NodeId, ct);
	}

	void Log(string project, ObservationDedupPendingView p, string decision, DedupProbe probe, int poolCount,
		string? chosen, string judge, long? judgeMs, int attempts)
	{
		if (_logger is null || !_logger.IsEnabled(LogLevel.Information)) return;
		_logger.LogInformation(DecisionTemplate, decision, p.NodeKey, project, p.Board,
			probe.Pass, probe.BestKey, probe.BestScore, chosen, ScoreOf(probe, chosen),
			_options.SemanticThreshold, poolCount, probe.Ranked.Count, judge, judgeMs, attempts);
	}

	// The score of the candidate the merge actually LANDED on, read from the same probe the decision
	// used — null when nothing was chosen, and null on the exact pass (no cosine was computed there).
	// A judge pick is not necessarily the top-ranked candidate, which is exactly why `best`/
	// `bestScore` alone could not audit a sub-threshold merge.
	static double? ScoreOf(DedupProbe probe, string? key)
	{
		if (key is null) return null;
		if (string.Equals(key, probe.BestKey, StringComparison.Ordinal)) return probe.BestScore;
		foreach (var (k, score) in probe.Ranked)
			if (string.Equals(k, key, StringComparison.Ordinal)) return score;
		return null;
	}

	[LoggerMessage(Level = LogLevel.Error, Message = "observation dedup sweep failed for project {Project}")]
	static partial void LogProjectFailed(ILogger logger, string project, Exception ex);

	[LoggerMessage(Level = LogLevel.Warning, Message = "observation dedup sweep lost its lease for project {Project} after {Processed} node(s); the rest of the queue waits for the next pass")]
	static partial void LogLeaseLost(ILogger logger, string project, int processed);
}
