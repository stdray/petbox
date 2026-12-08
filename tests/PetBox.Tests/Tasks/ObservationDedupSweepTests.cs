using System.Text.RegularExpressions;
using LinqToDB;
using Microsoft.Extensions.Logging;
using LogLevel = Microsoft.Extensions.Logging.LogLevel;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using PetBox.Core.Data;
using PetBox.Core.Models;
using PetBox.Core.Settings;
using PetBox.LlmRouter.Contract;
using PetBox.Tasks.Contract;
using PetBox.Tasks.Data;
using PetBox.Tasks.Services;
using PetBox.Tests.Sessions;
using PetBox.Web.Search;
using PetBox.Web.Tasks;
using static PetBox.Tests.Tasks.ObservationKindAndDedupTests;

namespace PetBox.Tests.Tasks;

// work chore-dedupe-off-write: the SEMANTIC leg + judge + domain merge moved OFF the observation
// write path into a background sweep. Every rule the inline judge carried is still a rule — it just
// lives here now, driven through the real job (ObservationDedupSweepJob.DrainAllAsync), against a
// real queue table and real nodes:
//
//   NONE            → the entry is cleared and the node stays exactly as written.
//   SAME <key>      → recurrence + provenance MOVE onto the canonical, the duplicate is soft-deleted
//                     with a `merged into <key>` audit comment, and a `fixed` canonical reopens.
//   unavailable     → bounded backoff, then the visible mark + a cleared entry on the last attempt.
//   changed since   → nothing is touched (a human or the engine owns that node now).
//   lease           → two sweeps over one project never both merge.
//   exact twin      → merged deterministically, no judge.
//   below threshold → cleared without a judge.
//
// Fixtures: (Original, Paraphrase) is the same finding reworded — cosine 0.878 with the deterministic
// hashed-bag-of-words embedder, above ObservationDedupOptions' 0.75 but below the memory path's 0.92.
// (Original, DifferentDefect) is 0.286 — sharing a component must never be enough.
public sealed class ObservationDedupSweepTests : IDisposable
{
	const string Proj = "proj";
	const string DifferentDefectTitle = "Retry queue backlog growing on the core scheduler";
	const string DifferentDefectBody = "Scheduler core logs show retry queue backlog growing, unrelated to timer drift — entirely different defect about queue depth alerts.";

	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<TasksDb> _factory;
	readonly TasksService _tasks;
	readonly CommentService _comments;
	readonly ObservationSignalStore _signals;

	public ObservationDedupSweepTests()
	{
		_dir = Path.Combine(Path.GetTempPath(), "petbox-dedup-sweep-" + Guid.NewGuid().ToString("N"));
		Directory.CreateDirectory(_dir);
		var cs = $"Data Source={Path.Combine(_dir, "petbox.db")}";
		TestSchema.Core(cs);
		_db = new PetBoxDb(PetBoxDb.CreateOptions(cs));
		_db.Insert(new Project { Key = Proj, WorkspaceKey = "ws", Name = "P", Description = "" });
		_factory = new ScopedDbFactory<TasksDb>(Path.Combine(_dir, "tasks"), Scope.Project,
			c => new TasksDb(TasksDb.CreateOptions(c)), TestSchema.Tasks);
		_signals = new ObservationSignalStore(_factory);
		_comments = new CommentService(_factory);
		_tasks = new TasksService(new TaskBoardStore(_db.Factory(), _factory), new RelationStore(_factory),
			new TagStore(_factory), _comments, observationSignals: _signals,
			observationDedupQueue: new ObservationDedupQueueStore(_factory));
		_tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld).GetAwaiter().GetResult();
	}

	public void Dispose()
	{
		_db.Dispose();
		_factory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		TestDirs.CleanupOrDefer(_dir);
	}

	// ── NONE ──────────────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_JudgeSaysNone_ClearsTheEntryAndLeavesTheNodeStanding()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		var llm = new CountingLlmClient(chat: "NONE");
		var processed = await SweepAsync(llm);

		processed.Should().Be(1, "one queued node was examined");
		llm.ChatCalls.Should().Be(1, "0.878 is above the 0.75 threshold — the judge is what decides past it");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty("NONE retires the queue entry");
		(await Read("obs-2")).Title.Should().Be(ParaphraseTitle, "the finding must survive as its own node");
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(1, "no recurrence bump on a node the judge did not name");
	}

	// ── SAME ─────────────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_JudgeSaysSame_MergesRecurrenceAndProvenance_ThenSoftDeletesWithTheAuditComment()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody, sessionId: "sess-canon");
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody, sessionId: "sess-repeat");
		await QueueAsync(duplicate, sessionId: "sess-repeat");

		var llm = new CountingLlmClient(chat: "SAME obs-1");
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(1);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();

		// Recurrence MOVED: the duplicate's single sighting folded into the canonical's own counter.
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(2,
			"a merge is a sighting transfer, not a delete");

		// Provenance moved with it — both the sessions the duplicate was seen in and the canonical's.
		(await Read("obs-1")).OriginSessions.Should().BeEquivalentTo(["sess-canon", "sess-repeat"]);

		// The duplicate is SOFT-deleted: gone from the board view, still a real row (no physical
		// delete), and never `declined` — a merge is not a decision about the finding.
		var board = await _tasks.GetAsync(Proj, SystemBoards.Observations, includeClosed: true);
		board.Nodes.Should().NotContain(n => n.Key == "obs-2", "the duplicate is retired from the board");
		using (var ctx = _factory.NewEnsuredConnection(Proj))
		{
			var rows = ctx.TaskNodes.Where(n => n.NodeId == duplicate.NodeId).ToList();
			rows.Should().NotBeEmpty("a merge never physically deletes the node — its history stays");
			rows.Should().OnlyContain(r => r.ActiveTo != null, "every revision is closed, not removed");
			rows.Should().OnlyContain(r => r.Status != "declined", "a merge must not be recorded as a decline");
		}

		// The audit comment lands on the node that MOVED.
		var comment = (await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId))
			.Should().ContainSingle().Subject;
		comment.Body.Should().Be("merged into obs-1");
		comment.Author.Should().Be("system");
		comment.Tags.Should().Contain("artifact:merge");
	}

	[Fact]
	public async Task Sweep_MergeOntoAFixedCanonical_ReopensItAndFlagsTheFixingTask()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = canonical.Version, Status = "promoted" }]);
		var atPromoted = (await Read("obs-1")).Version;
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = atPromoted, Status = "fixed" }]);
		(await Read("obs-1", includeClosed: true)).Status.Should().Be("fixed");

		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		await SweepAsync(new CountingLlmClient(chat: "SAME obs-1"));

		(await Read("obs-1")).Status.Should().Be("seen",
			"a merged recurrent sighting must reopen a fixed observation exactly like a verbatim one does");
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurredAfterFixAt.Should().NotBeNull();
	}

	// ── skip rules ───────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_PendingNodeChangedSinceEnqueue_IsNotTouched()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		// A human (or the engine) promotes the queued node AFTER it was enqueued.
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-2", Version = duplicate.Version, Status = "promoted" }]);

		var llm = new CountingLlmClient(chat: "SAME obs-1");
		await SweepAsync(llm);

		(await Read("obs-2")).Status.Should().Be("promoted", "a node somebody moved is theirs — the sweep leaves it alone");
		llm.ChatCalls.Should().Be(0, "the skip happens BEFORE any judge call — no review was ever asked for");
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(1);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty("the entry is retired, not retried");
	}

	[Fact]
	public async Task Sweep_PendingNodeDeletedByHand_IsCleanedUpWithoutTouchingAnything()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-2", Version = duplicate.Version, Deleted = true }]);

		var llm = new CountingLlmClient(chat: "SAME obs-1");
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(0);
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(1);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
	}

	// ── judge unavailable: backoff, then the visible mark ────────────────────────────────────

	[Fact]
	public async Task Sweep_JudgeUnavailable_BacksOffBoundedly_ThenMarksTheNodeAndClearsTheEntry()
	{
		await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		// The store stamps enqueue time from the real clock, so the fake clock starts ahead of it:
		// every row is due, and advancing the fake is what walks the backoff schedule forward.
		var time = new FakeTimeProvider(new DateTimeOffset(DateTime.UtcNow.AddHours(1), TimeSpan.Zero));
		var options = new ObservationDedupOptions { MaxAttempts = 3, BackoffSeconds = 60 };
		var llm = new CountingLlmClient(throwOnChat: true);

		// Attempt 1 — a transport failure is the `error` token, and it BACKS OFF rather than marking.
		await SweepAsync(llm, options, time);
		llm.ChatCalls.Should().Be(1, "the judge was reached (and failed) — this is not the below-threshold path");
		var queued = (await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle().Subject;
		queued.Attempts.Should().Be(1);
		queued.NextAttemptAt.Should().BeAfter(time.GetUtcNow().UtcDateTime, "a failed attempt earns a wait, not an immediate retry");
		(await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId)).Should().BeEmpty(
			"the visible mark is for the LAST attempt only — a transient outage must not stamp the board");

		// Not due yet: the same instant must not spend a second call.
		await SweepAsync(llm, options, time);
		llm.ChatCalls.Should().Be(1, "a backed-off entry is skipped, not retried");

		// Attempt 2 (still under the bound).
		time.Advance(TimeSpan.FromMinutes(2));
		await SweepAsync(llm, options, time);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle().Which.Attempts.Should().Be(2);

		// Attempt 3 == MaxAttempts: give up, leave the mark, clear the entry.
		time.Advance(TimeSpan.FromHours(1));
		await SweepAsync(llm, options, time);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty("the last attempt retires the entry");

		var mark = (await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId))
			.Should().ContainSingle().Subject;
		mark.Tags.Should().Contain("artifact:reason");
		mark.Author.Should().Be("system");
		mark.Body.Should().Be("dedupe not checked: judge unavailable (error)",
			"the mark carries the allowlisted token only — never a fragment of what the model said");
		(await Read("obs-2")).Body.Should().Be(ParaphraseBody, "the node itself is untouched — only its reason comment was added");
	}

	[Fact]
	public async Task Sweep_UnparseableReply_RetriesExactlyOnce_ThenTheLastAttemptMarksIt()
	{
		await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		// MaxAttempts = 1, so the first judge attempt IS the last one: the one corrective retry and
		// the give-up mark are both observable in a single pass.
		var llm = new CountingLlmClient(chat: "On reflection these describe two different problems.");
		await SweepAsync(llm, new ObservationDedupOptions { MaxAttempts = 1 });

		llm.ChatCalls.Should().Be(2, "a reply arrived but did not parse — exactly ONE corrective retry, no more");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
		var mark = (await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId))
			.Should().ContainSingle().Subject;
		mark.Body.Should().Be("dedupe not checked: judge unavailable (unparseable)");
		mark.Body.Should().NotContain("reflection", "model text must never reach the board");
	}

	[Fact]
	public async Task Sweep_JudgeNamesAKeyItWasNeverShown_GivesUpWithoutMerging()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		// obs-9 is not on the board and was never in the prompt: only obs-1 could be named.
		var llm = new CountingLlmClient(chat: "SAME obs-9");
		await SweepAsync(llm, new ObservationDedupOptions { MaxAttempts = 1 });

		llm.ChatCalls.Should().Be(2, "an unoffered key does not parse — it earns the one corrective retry, then gives up");
		llm.Prompts.Should().NotContain(p => p.Contains("EXISTING obs-9"), "no candidate by that key was ever offered");
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(1, "nothing may bump a node the judge was not allowed to name");
		(await Read("obs-2")).Body.Should().Be(ParaphraseBody);
	}

	// ── ranking, threshold, exact ────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_JudgeNamesTheSecondCandidate_WhichCosineRanksBelowTheThreshold()
	{
		// Rank 1 (cosine 0.809) — the same words, but a documented/by-design question, not the defect.
		await CreateNodeAsync("obs-1", TrustGateTitle,
			"Headless codex hooks skip the trust gate check by design: the agent runner has no terminal to prompt on, so the wrapper falls back to the default trust level and logs it in the runner logs.");
		// Rank 2 (cosine 0.727) — a genuine repeat sighting of the same defect, reworded.
		await CreateNodeAsync("obs-2", "Envelope ships unsigned because the pre-commit hook never runs",
			"The pre-commit hook never runs, so the envelope ships unsigned to the agent runner; the trust gate silently checks nothing.");

		// Prove the ranking is genuinely mis-ordered before asserting what the sweep does with it.
		var probe = await AutocaptureDedup.ProbeAsync(Proj, TrustGateCandidate,
			[
				("obs-1", TrustGateTitle + "\n\nHeadless codex hooks skip the trust gate check by design: the agent runner has no terminal to prompt on, so the wrapper falls back to the default trust level and logs it in the runner logs."),
				("obs-2", "Envelope ships unsigned because the pre-commit hook never runs\n\nThe pre-commit hook never runs, so the envelope ships unsigned to the agent runner; the trust gate silently checks nothing."),
			],
			new CountingLlmClient(), CancellationToken.None, topN: 3);
		probe.Ranked[0].Key.Should().Be("obs-1", "the fixture's point is that cosine ranks the wrong candidate first");
		probe.Ranked[1].Key.Should().Be("obs-2");
		probe.Ranked[1].Score.Should().BeLessThan(0.75, "the real twin is one a score-only guard would MISS");

		var candidate = await CreateNodeAsync("obs-3", TrustGateTitle, TrustGateBody);
		await QueueAsync(candidate);

		var llm = new CountingLlmClient(chat: "SAME obs-2");
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(1);
		// The assertion that makes this about the JUDGE rather than the wiring: a fake that never
		// read the prompt would pass even if rank-2 were never shown to it.
		llm.Prompts.Should().ContainSingle().Which.Should()
			.Contain("EXISTING obs-2", "the rank-2 candidate must actually be in the prompt the judge was given");
		(await Read("obs-1")).Title.Should().Be(TrustGateTitle, "the by-design note was not named and must not be absorbed");
		(await _tasks.GetAsync(Proj, SystemBoards.Observations)).Nodes.Should().NotContain(n => n.Key == "obs-3");
		var twin = (await _tasks.GetAsync(Proj, SystemBoards.Observations, includeClosed: true)).Nodes.Single(n => n.Key == "obs-2");
		(await _signals.GetAsync(Proj, twin.NodeId))!.RecurrenceCount.Should().Be(2);
	}

	[Fact]
	public async Task Sweep_BelowTheThreshold_ClearsWithoutAskingTheJudge()
	{
		await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", DifferentDefectTitle, DifferentDefectBody);
		await QueueAsync(duplicate);

		var llm = new CountingLlmClient(throwOnChat: true);
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(0, "0.286 cosine is far below 0.75 — nothing to judge");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
		(await Read("obs-2")).Title.Should().Be(DifferentDefectTitle);
	}

	[Fact]
	public async Task Sweep_ExactTwinThatAppearedAfterEnqueue_MergesWithoutJudging()
	{
		// Both nodes are verbatim twins created in ONE batch: the write-time pool could not see the
		// other one, so both were queued. For the OLDER-revision pair the sweep's exact pass settles
		// it — and it must never spend a chat call doing so.
		var first = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var second = await CreateNodeAsync("obs-2", OriginalTitle, OriginalBody);
		await QueueAsync(first);
		await QueueAsync(second);

		var llm = new CountingLlmClient(throwOnChat: true);
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(0, "exact normalized-text identity is deterministic — no judge, no embedding");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
		(await _tasks.GetAsync(Proj, SystemBoards.Observations)).Nodes.Should().ContainSingle()
			.Which.Key.Should().Be("obs-1", "the older node is the canonical — the newer twin folded into it");
		(await _signals.GetAsync(Proj, first.NodeId))!.RecurrenceCount.Should().Be(2);
	}

	[Fact]
	public async Task Sweep_CorrectsTarget_IsKeptOutOfThePool()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		// A refutation whose text is VERBATIM the claim it refutes: without the exclusion the pool
		// would fold it straight back onto obs-1, exactly the false merge this rule exists to stop.
		var refutation = await CreateNodeAsync("obs-2", OriginalTitle, OriginalBody);
		await QueueAsync(refutation, excludeNodeId: canonical.NodeId);

		var llm = new CountingLlmClient(throwOnChat: true);
		await SweepAsync(llm);

		llm.ChatCalls.Should().Be(0, "the only candidate was excluded, so there is nothing to rank");
		(await Read("obs-2")).Body.Should().Be(OriginalBody, "the refutation survives as its own node");
		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(1, "the recurrence signal on the refuted claim must not move");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
	}

	// ── concurrency ──────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_TwoSweepsOverTheSameProject_DoNotBothMerge()
	{
		var canonical = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		var llmA = new CountingLlmClient(chat: "SAME obs-1");
		var llmB = new CountingLlmClient(chat: "SAME obs-1");
		// Two sweeps racing on one project — the case the per-project lease exists for.
		await Task.WhenAll(
			Task.Run(() => SweepAsync(llmA)),
			Task.Run(() => SweepAsync(llmB)));

		(await _signals.GetAsync(Proj, canonical.NodeId))!.RecurrenceCount.Should().Be(2,
			"the duplicate's sighting transfers ONCE — two sweeps must not count it twice");
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty();
		(await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId))
			.Should().ContainSingle("one merge, one audit comment");
	}

	// ── canonical gone: deferred, not cancelled ────────────────────────────────────────────

	[Fact]
	public async Task Sweep_CanonicalVanishesBetweenProbeAndMerge_DefersBoundedly_ThenMarksAndClears()
	{
		// Three twins of the duplicate, so every pass still PROBES a nameable candidate: what the judge
		// names is soft-deleted WHILE it "thinks", which is the exact race the contract answers with
		// "ask again later" — present in the snapshot the sweep probed, gone by the time the merge
		// looks. Before the fix the entry was CLEARED on that answer, so the node was never checked
		// again, silently.
		var canonical1 = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var canonical2 = await CreateNodeAsync("obs-2", OriginalTitle, OriginalBody);
		var canonical3 = await CreateNodeAsync("obs-3", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-4", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		// The store stamps enqueue time from the real clock, so the fake clock starts ahead of it.
		var time = new FakeTimeProvider(new DateTimeOffset(DateTime.UtcNow.AddHours(1), TimeSpan.Zero));
		var options = new ObservationDedupOptions { MaxAttempts = 3, BackoffSeconds = 60 };
		var versions = new Dictionary<string, long>(StringComparer.Ordinal)
		{
			["obs-1"] = canonical1.Version,
			["obs-2"] = canonical2.Version,
			["obs-3"] = canonical3.Version,
		};
		var victims = new Queue<string>(["obs-1", "obs-2", "obs-3"]);
		async Task<string> VanishAndNameAsync()
		{
			var key = victims.Dequeue();
			var deleted = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
				[new NodePatch { Key = key, Version = versions[key], Deleted = true }]);
			deleted.Result.Applied.Should().BeTrue("the judge's delete must really land, or there is no race to test");
			return key;
		}
		var judge = new VanishingCanonicalJudge(VanishAndNameAsync);

		// Attempt 1 — the canonical is gone at merge time: the entry SURVIVES, with a wait.
		await SweepAsync(judge, options, time);
		judge.ChatCalls.Should().Be(1, "the fixture must really reach the judge");
		var queued = (await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle(
			"a vanished canonical means 'ask again later' — the entry must NOT be cleared").Subject;
		queued.Attempts.Should().Be(1);
		queued.NextAttemptAt.Should().BeAfter(time.GetUtcNow().UtcDateTime, "the retry is deferred, not immediate");
		(await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId)).Should().BeEmpty(
			"the visible mark is for the LAST attempt only");
		(await _signals.GetAsync(Proj, duplicate.NodeId))!.RecurrenceCount.Should().Be(1, "nothing may merge onto a canonical that is gone");

		// Attempt 2 (still under the bound) — still deferred, still counted.
		time.Advance(TimeSpan.FromMinutes(5));
		await SweepAsync(judge, options, time);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle().Which.Attempts.Should().Be(2);

		// Attempt 3 == MaxAttempts: the budget is what keeps "later" finite — mark, then clear.
		time.Advance(TimeSpan.FromHours(1));
		await SweepAsync(judge, options, time);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().BeEmpty("the last attempt retires the entry");
		var mark = (await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, duplicate.NodeId))
			.Should().ContainSingle().Subject;
		mark.Tags.Should().Contain("artifact:reason");
		mark.Body.Should().Be("dedupe not checked: judge unavailable (canonical-gone)",
			"the token is allowlisted and fixed — never the vanished KEY");
		mark.Body.Should().NotContain("obs-", "a candidate key must not leak into the board comment");
		(await Read("obs-4")).Body.Should().Be(ParaphraseBody, "the node itself is untouched");
	}

	// ── the attempt counter ─────────────────────────────────────────────────────────────────

	[Fact]
	public async Task AttemptCounter_OverlappingIncrements_EachCounts()
	{
		var node = await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		await QueueAsync(node);
		var store = new ObservationDedupQueueStore(_factory);
		var next = DateTime.UtcNow.AddMinutes(5);

		// The count used to be read and written back by the caller, so overlapping sweeps could both
		// see `n` and both store `n + 1` — one judge call for free, and the attempt budget quietly
		// stretched. Each increment must now observe ITS OWN new count.
		var counts = await Task.WhenAll(Enumerable.Range(0, 4)
			.Select(_ => Task.Run(() => store.IncrementAttemptAsync(Proj, node.NodeId, next, "concurrent"))));

		counts.Should().BeEquivalentTo([1, 2, 3, 4]);
		(await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle().Which.Attempts.Should().Be(4);
	}

	// ── the lease ───────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Lease_RenewedByItsOwner_SurvivesTheOriginalTtl_AndOnlyTheOwnerMayRenew()
	{
		// Fix 4, at the store: a pass longer than LeaseSeconds used to lose its lease mid-flight. A
		// renewal pushes the SAME lease out, and the owner CAS is what stops a lease somebody else has
		// since taken from being extended by its previous holder.
		var store = new ObservationDedupQueueStore(_factory);
		var t0 = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);

		(await store.TryAcquireLeaseAsync(Proj, "A", t0, TimeSpan.FromSeconds(60))).Should().BeTrue();
		(await store.RenewLeaseAsync(Proj, "A", t0, TimeSpan.FromSeconds(600))).Should().BeTrue();

		// Past the ORIGINAL ttl, inside the renewed one: still A's.
		(await store.TryAcquireLeaseAsync(Proj, "B", t0.AddSeconds(120), TimeSpan.FromSeconds(60))).Should().BeFalse(
			"the renewal is what keeps a long pass holding its lease");
		(await store.RenewLeaseAsync(Proj, "B", t0.AddSeconds(120), TimeSpan.FromSeconds(600))).Should().BeFalse(
			"a lease is renewed by its owner, never by whoever asks");

		// Past the renewed expiry it is free again — renewal extends, it does not entrench.
		(await store.TryAcquireLeaseAsync(Proj, "B", t0.AddSeconds(700), TimeSpan.FromSeconds(60))).Should().BeTrue();
	}

	// ── observability ────────────────────────────────────────────────────────────────────────

	[Fact]
	public async Task Sweep_LogsTheDecisionWithTheJudgeVerdictAndItsWallClock()
	{
		await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		var log = new DecisionLogCapture();
		var llm = new CountingLlmClient(chat: "NONE");
		await SweepAsync(llm, logger: log);

		llm.ChatCalls.Should().Be(1, "the fixture must really reach the judge — otherwise nothing is measured");
		var entry = log.Entries.Should().ContainSingle().Subject;
		entry.Message.Should().Contain("created-judge-differs", "the decision itself is the {{Decision}} property");
		entry.Message.Should().Contain("judge=none");
		var measured = Regex.Match(entry.Message, @"judgeMs=(\S+)");
		measured.Success.Should().BeTrue("the decision line must carry the measurement: " + entry.Message);
		measured.Groups[1].Value.Should().MatchRegex("^[0-9]+$", "a judge that was asked reports integer milliseconds, never `(null)`");
		entry.State.Should().Contain(p => p.Key == "JudgeMs" && p.Value is long);
	}

	[Fact]
	public async Task Sweep_JudgeDisabled_HighCosineMergesWithNoChatCall()
	{
		// JudgeEnabled=false keeps the OLD score-only semantics reachable by configuration alone —
		// without it the judge would be an unremovable gate.
		await CreateNodeAsync("obs-1", OriginalTitle, OriginalBody);
		var duplicate = await CreateNodeAsync("obs-2", ParaphraseTitle, ParaphraseBody);
		await QueueAsync(duplicate);

		var llm = new CountingLlmClient(throwOnChat: true);
		await SweepAsync(llm, new ObservationDedupOptions { JudgeEnabled = false });

		llm.ChatCalls.Should().Be(0, "JudgeEnabled=false restores the score-only merge — no judge is asked");
		(await _tasks.GetAsync(Proj, SystemBoards.Observations)).Nodes.Should().ContainSingle().Which.Key.Should().Be("obs-1");
	}

	// ── helpers ──────────────────────────────────────────────────────────────────────────────

	async Task<TaskNode> CreateNodeAsync(string key, string title, string body, string? sessionId = null)
	{
		var r = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = key, Version = 0, Title = title, Body = body }], sessionId: sessionId);
		r.Result.Applied.Should().BeTrue();
		var added = r.Result.Added.Should().ContainSingle().Subject;
		await _tasks.RecordObservationFirstSeenAsync(Proj, added.NodeId);
		return added;
	}

	async Task QueueAsync(TaskNode node, string? excludeNodeId = null, string? sessionId = null) =>
		await _tasks.EnqueueObservationDedupAsync(Proj, SystemBoards.Observations,
			[new ObservationDedupPendingInput(node.Key, node.NodeId, node.Version, node.Status, excludeNodeId)], sessionId);

	async Task<int> SweepAsync(ILlmClient llm, ObservationDedupOptions? options = null,
		TimeProvider? time = null, DecisionLogCapture? logger = null) =>
		await new ObservationDedupSweepJob(new StubCatalog([Proj]), _tasks, llm, logger,
			Options.Create(options ?? new ObservationDedupOptions()), time).DrainAllAsync(CancellationToken.None);

	// A judge that reproduces the probe/merge race deterministically: the candidate it is about to
	// name is deleted WHILE it "thinks", so the sweep's own snapshot still holds it and the merge
	// finds it gone.
	sealed class VanishingCanonicalJudge(Func<Task<string>> vanishAndName) : ILlmClient
	{
		public int ChatCalls { get; private set; }

		public Task<EmbedResult> EmbedAsync(string projectKey, EmbedRequest request, CancellationToken ct = default) =>
			Task.FromResult(HashedBagOfWords.Embed(request.Inputs));

		public Task<bool> IsAvailableAsync(string projectKey, LlmCapability capability, CancellationToken ct = default) =>
			Task.FromResult(true);

		public Task<RerankResult> RerankAsync(string projectKey, RerankRequest request, CancellationToken ct = default) =>
			throw new NotSupportedException();

		public async Task<ChatResult> ChatAsync(string projectKey, ChatRequest request, CancellationToken ct = default)
		{
			ChatCalls++;
			var key = await vanishAndName();
			return new ChatResult($"SAME {key}", new ModelIdentity("fake-chat", 0), new ServedBy("fake", "fake-chat", 1, Degraded: false));
		}
	}

	// The board's OPEN view by default; `includeClosed: true` for a node that is legitimately
	// terminal (`fixed` is a terminal status on this board, so a plain read does not list it).
	async Task<TaskNodeView> Read(string key, bool includeClosed = false) =>
		(await _tasks.GetAsync(Proj, SystemBoards.Observations, includeClosed: includeClosed)).Nodes.Single(n => n.Key == key);

	const string TrustGateTitle = "Trust gate silently skipped for headless codex hooks";
	const string TrustGateBody = "Headless codex runs skip the trust gate check, so the pre-commit hook never executes and the envelope ships unsigned; seen in the agent runner logs.";
	const string TrustGateCandidate = TrustGateTitle + "\n\n" + TrustGateBody;

	// What the sweep logged, captured through the constructor's own ILogger seam — the rendered line
	// AND its structured state, so a test can assert what an operator reads and what a log query
	// aggregates without adding a logging path to make it testable.
	sealed class DecisionLogCapture : ILogger<ObservationDedupSweepJob>
	{
		public List<(string Message, IReadOnlyList<KeyValuePair<string, object?>> State)> Entries { get; } = [];

		public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
		public bool IsEnabled(LogLevel logLevel) => true;

		public void Log<TState>(LogLevel logLevel, EventId eventId, TState state,
			Exception? exception, Func<TState, Exception?, string> formatter) =>
			Entries.Add((formatter(state, exception),
				state as IReadOnlyList<KeyValuePair<string, object?>> ?? []));
	}
}
