using System.Text.RegularExpressions;
using LinqToDB;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using PetBox.Core.Data;
using PetBox.Core.Models;
using PetBox.Core.Settings;
using PetBox.LlmRouter.Contract;
using PetBox.Tasks.Contract;
using PetBox.Tasks.Data;
using PetBox.Tasks.Services;
using PetBox.Tasks.Workflow;
using PetBox.Tests.Sessions;
using PetBox.Web.Mcp.Contract;
using PetBox.Web.Search;
using PetBox.Web.Tasks;

namespace PetBox.Tests.Tasks;

// work observation-kind-and-dedup: the observation is a NODE on a code-declared board/kind
// (BoardKind.Observation, MethodologyPresets.ObservationKind), not a new store/row type — this
// covers (1) the board/kind resolve through the ordinary workflow surface, (2) the system-board
// delete/close guard, and (3) the service-layer dedup-with-recurrence guard (reusing
// AutocaptureDedup.FindDuplicateKeyAsync) accumulates a signal instead of creating a duplicate
// node.
public sealed class ObservationKindAndDedupTests : IDisposable
{
	const string Proj = "proj";
	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<TasksDb> _factory;
	readonly TasksService _tasks;
	readonly CommentService _comments;
	readonly ObservationSignalStore _signals;

	public ObservationKindAndDedupTests()
	{
		_dir = Path.Combine(Path.GetTempPath(), "petbox-observation-" + Guid.NewGuid().ToString("N"));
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
			new TagStore(_factory), _comments, observationSignals: _signals);
	}

	public void Dispose()
	{
		_db.Dispose();
		_factory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		TestDirs.CleanupOrDefer(_dir);
	}

	[Fact]
	public async Task ObservationBoard_ResolvesTheFourStatusWorkflow()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var wf = await _tasks.GetBoardWorkflowAsync(Proj, SystemBoards.Observations);

		wf.Kind.Should().Be("observation");
		var block = wf.Workflows.Should().ContainSingle().Subject;
		block.Types.Should().ContainSingle().Which.Should().Be("observation");
		block.Workflow.Statuses.Select(s => s.Slug).Should().Equal("seen", "promoted", "fixed", "declined");
		block.Workflow.Status("seen")!.Kind.Should().Be(StatusKind.Open);
		block.Workflow.Status("promoted")!.Kind.Should().Be(StatusKind.Open);
		block.Workflow.Status("fixed")!.Kind.Should().Be(StatusKind.TerminalOk);
		block.Workflow.Status("declined")!.Kind.Should().Be(StatusKind.TerminalCancel);
		block.Workflow.Transition("seen", "promoted").Should().NotBeNull();
		block.Workflow.Transition("seen", "declined").Should().NotBeNull();
		block.Workflow.Transition("promoted", "fixed").Should().NotBeNull();
		block.Workflow.Transition("promoted", "declined").Should().NotBeNull();
	}

	[Fact]
	public async Task ObservationsBoard_CannotBeDeletedOrClosed()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var delete = async () => await _tasks.DeleteBoardAsync(Proj, SystemBoards.Observations);
		await delete.Should().ThrowAsync<InvalidOperationException>();

		var close = async () => await _tasks.SetClosedAsync(Proj, SystemBoards.Observations, true);
		await close.Should().ThrowAsync<InvalidOperationException>();

		// Reopening (closed:false) is never blocked — only the freezing half is guarded.
		var reopen = async () => await _tasks.SetClosedAsync(Proj, SystemBoards.Observations, false);
		await reopen.Should().NotThrowAsync();
	}

	[Fact]
	public async Task DedupService_RepeatSighting_AccumulatesRecurrenceInsteadOfANewNode()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		// First sighting: a normal create, then the first-seen seed TasksTools.UpsertAsync would
		// run after a successful non-deduped create.
		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		created.Result.Applied.Should().BeTrue();
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = new ObservationDedupService(_tasks, llm: null);

		// A near-duplicate (different casing/punctuation — the cheap normalized-text pass) must
		// dedup instead of creating "obs-2".
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" },
		]);

		outcome.RemainingNodes.Should().BeEmpty("the duplicate must not reach the normal create path");
		var hit = outcome.Hits.Should().ContainSingle().Subject;
		hit.RequestedKey.Should().Be("obs-2");
		hit.ExistingKey.Should().Be("obs-1");
		hit.ExistingNodeId.Should().Be(nodeId);
		hit.RecurrenceCount.Should().Be(2);

		// A second repeat bumps it again.
		var outcome2 = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-3", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." },
		]);
		outcome2.Hits.Should().ContainSingle().Which.RecurrenceCount.Should().Be(3);

		// A genuinely different observation is NOT absorbed — it must go through untouched.
		var outcome3 = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-4", Version = 0, Title = "Unrelated: stale cache header on /health", Body = "Completely different signal." },
		]);
		outcome3.Hits.Should().BeEmpty();
		outcome3.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-4");
	}

	[Fact]
	public async Task DedupService_MatchesAgainstAFixedObservationToo_TheRegressionCase()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Null ref on empty cart checkout", Body = "Repro: empty cart, click checkout, 500." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// Promote then fix, so the dedup pool sees an already-`fixed` observation.
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = 1, Status = "promoted" }]);
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = 2, Status = "fixed" }]);

		var dedup = new ObservationDedupService(_tasks, llm: null);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-5", Version = 0, Title = "Null ref on empty cart checkout", Body = "Repro: empty cart, click checkout, 500." },
		]);

		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1");

		// RecurredAfterFixAt must now be stamped — the regression signal a detector reads.
		var signal = await _signals.GetAsync(Proj, nodeId);
		signal.Should().NotBeNull();
		signal!.RecurredAfterFixAt.Should().NotBeNull();
	}

	// work observation-recurrence-session-provenance / spec
	// observation-recurrence-carries-session-provenance: a dedup HIT never re-materializes a
	// TaskNode — it lands on the EXISTING node by NodeId — so this reuses the union mechanism
	// (plan_node_sessions / TaskNodeOriginSessions) through the nodeId-list overload of
	// TaskUpsertAssociations.SetOriginSessionsAsync, not the `desired`-shaped one the normal
	// upsert path uses.

	List<TaskNodeOriginSession> OriginRows(string nodeId) =>
		_factory.NewEnsuredConnection(Proj).TaskNodeOriginSessions.Where(o => o.NodeId == nodeId).ToList();

	async Task<TaskNodeView> Read(string key) =>
		(await _tasks.GetAsync(Proj, SystemBoards.Observations)).Nodes.Single(n => n.Key == key);

	[Fact]
	public async Task DedupHit_WithSessionId_UnionsItOntoTheExistingNodesOriginSessions()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }],
			sessionId: "sess-birth");
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);
		var versionAfterCreate = (await Read("obs-1")).Version;

		var dedup = new ObservationDedupService(_tasks, llm: null);
		// A DIFFERENT session re-hits the same finding — recurrenceCount:5 must be able to say
		// "one agent five times" from "five different agents" (the intake card's own framing).
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" }],
			sessionId: "sess-recur");

		outcome.Hits.Should().ContainSingle().Which.RecurrenceCount.Should().Be(2);
		var after = await Read("obs-1");
		after.OriginSessions.Should().BeEquivalentTo(["sess-birth", "sess-recur"]);
		after.Version.Should().Be(versionAfterCreate, "provenance is an association, not a payload field — a recurrence hit must not mint a node revision");
	}

	[Fact]
	public async Task DedupHit_WithoutSessionId_DoesNotFail_AndWritesNoProvenanceRow()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = new ObservationDedupService(_tasks, llm: null);
		// The structural limit from the spec/idea: a call without a sessionId is LEGAL, not an
		// error — the server cannot require what it cannot infer.
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" }]);

		outcome.Hits.Should().ContainSingle().Which.RecurrenceCount.Should().Be(2, "the counter still bumps — only the provenance write is skipped");
		(await Read("obs-1")).OriginSessions.Should().BeEmpty();
		OriginRows(nodeId).Should().BeEmpty("no sessionId was supplied — nothing invented, nothing written");
	}

	[Fact]
	public async Task DedupHit_RepeatFromTheSameSession_IsAUnion_NoDuplicateRow()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }],
			sessionId: "sess-birth");
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = new ObservationDedupService(_tasks, llm: null);
		// The SAME session sights the SAME finding twice more — recurrenceCount must still climb
		// (RecordRecurrenceAsync is untouched), but the provenance union must not grow past one row
		// for (nodeId, "sess-birth") — same (NodeId, SessionId) PK guarantee the general upsert
		// path already relies on.
		await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" }],
			sessionId: "sess-birth");
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-3", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }],
			sessionId: "sess-birth");

		outcome.Hits.Should().ContainSingle().Which.RecurrenceCount.Should().Be(3, "recurrence still counts every sighting");
		(await Read("obs-1")).OriginSessions.Should().BeEquivalentTo(["sess-birth"]);
		OriginRows(nodeId).Should().ContainSingle("(NodeId, SessionId) is the primary key — the same session recurring cannot become a second row");
	}

	// work observation-dedup-semantic-leg: the cheap normalized-text pass (exercised by every
	// test above via `llm: null`) only ever catches a near-VERBATIM repeat. These three cover
	// the semantic leg itself, using the SAME deterministic bag-of-words embedder
	// (HashedBagOfWords, PetBox.Tests.Sessions) SessionFactsJobTests already uses to exercise
	// AutocaptureDedup's semantic pass — real cosine over real (hashed) token overlap, not a
	// scripted verdict.
	//
	// The two texts below are the fixture for "paraphrase": same finding, reworded and
	// reordered (so the cheap textual pass sees two DIFFERENT strings), sharing most but not
	// all content tokens. Verified once, offline, against HashedBagOfWords' own hashing: cosine
	// ≈ 0.89 — below AutocaptureDedupOptions' 0.92 memory-dedup default (so a test asserting
	// this pair merges under 0.92 would be RED — matching the live 0.882/0.776 misses recorded
	// on the card) and above ObservationDedupOptions' 0.75 default (so it merges here).
	const string OriginalTitle = "Background timer drift causes duplicate sends";
	const string OriginalBody = "Timer regression background retry timer drifts forward every cycle causing duplicate sends duplicate sends observed in production logs core scheduler.";
	const string ParaphraseTitle = "Duplicate sends: scheduler timer keeps drifting";
	const string ParaphraseBody = "Background scheduler timer drifts forward every cycle causing duplicate sends duplicate sends seen in prod logs core retry timer issue.";
	// Same component words as the original (scheduler/core/logs/retry/timer) but a genuinely
	// different defect (queue backlog, not duplicate sends) — cosine ≈ 0.29 against the
	// original, comfortably below both thresholds. This is the mandatory negative case: sharing
	// a component must never be enough to merge two distinct findings.
	const string DifferentDefectTitle = "Retry queue backlog growing on the core scheduler";
	const string DifferentDefectBody = "Scheduler core logs show retry queue backlog growing, unrelated to timer drift — entirely different defect about queue depth alerts.";

	static ObservationDedupService SemanticDedup(ITasksService tasks, double threshold = 0.75,
		HashedBagOfWordsLlmClient? client = null, bool judgeEnabled = true, DecisionLogCapture? logger = null) =>
		new(tasks, client ?? new HashedBagOfWordsLlmClient(chat: "SAME obs-1"),
			Options.Create(new ObservationDedupOptions { SemanticThreshold = threshold, JudgeEnabled = judgeEnabled }),
			logger);

	[Fact]
	public async Task DedupService_SemanticLeg_ParaphraseOfTheSameFinding_Bumps()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// The cheap textual pass must NOT be what catches this — prove it first with llm:null.
		var textOnly = new ObservationDedupService(_tasks, llm: null);
		var textOnlyOutcome = await textOnly.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);
		textOnlyOutcome.Hits.Should().BeEmpty("a reworded paraphrase must not satisfy the cheap normalized-text pass — this proves the fixture actually exercises the semantic leg");

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		var hit = outcome.Hits.Should().ContainSingle().Subject;
		hit.ExistingKey.Should().Be("obs-1");
		hit.RecurrenceCount.Should().Be(2);
		outcome.RemainingNodes.Should().BeEmpty();
	}

	[Fact]
	public async Task DedupService_SemanticLeg_SameComponentDifferentDefect_DoesNotMerge()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = DifferentDefectTitle, Body = DifferentDefectBody }]);

		outcome.Hits.Should().BeEmpty("same component (scheduler/core/retry), different defect — must go through as its own node");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
	}

	[Fact]
	public async Task DedupService_SemanticLeg_ParaphraseAfterFix_ReopensAndFlagsTheFixingTask()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = 1, Status = "promoted" }]);
		var fixCommit = await _tasks.UpsertAsync(Proj, SystemBoards.Observations, [new NodePatch { Key = "obs-1", Version = 2, Status = "fixed" }]);
		fixCommit.Result.Applied.Should().BeTrue();

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1");
		var reopened = await Read("obs-1");
		reopened.Status.Should().Be("seen", "a paraphrased recurrence after `fixed` must reopen the observation exactly like a verbatim one does");
		var signal = await _signals.GetAsync(Proj, nodeId);
		signal!.RecurredAfterFixAt.Should().NotBeNull();
	}

	// work observation-dedup-false-merge-and-missed-repeat, (1) false merge: reproduces the
	// live incident on `observation-semantic-dedup-folds-a-correcting-finding-onto-the-node-it-contradicts`
	// (obs, seen, 2026-09-22) — a topic-clustered, semantically-similar finding that CONTRADICTS
	// an existing observation was silently folded onto it (recurrenceCount bumped, the refutation's
	// own body discarded). `DedupService_SemanticLeg_ParaphraseOfTheSameFinding_Bumps` above already
	// proves this exact (Original, Paraphrase) pair clears the semantic threshold and merges when
	// no `corrects` is given — this test is its `corrects` counterpart: the same pair, but the new
	// write now names what it corrects, and must go through as its OWN node instead.
	[Fact]
	public async Task DedupService_Corrects_ExemptsOnlyTheNamedTarget_SemanticPass()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody, Corrects = "obs-1" }]);

		outcome.Hits.Should().BeEmpty("a write that names what it corrects must never be recorded as a recurrence of the very claim it refutes");
		var remaining = outcome.RemainingNodes.Should().ContainSingle().Subject;
		remaining.Key.Should().Be("obs-2");
		// The connection is not dropped — it becomes a real edge, addressed by the target's
		// stable NodeId (so it survives a later rename of "obs-1").
		remaining.Links.Should().NotBeNull();
		remaining.Links!["relates_to"].Values.Should().ContainSingle().Which.Should().Be(nodeId);

		// The recurrence signal on obs-1 must NOT have moved — the exemption is real, not just a
		// relabeled hit.
		var signal = await _signals.GetAsync(Proj, nodeId);
		signal!.RecurrenceCount.Should().Be(1);
	}

	// Same incident class, cheap normalized-text pass (llm:null): a `corrects` write whose text is
	// even VERBATIM-identical to its target (the strongest possible dedup signal) must still be
	// exempted — `corrects` overrides the guard's cheapest pass too, not only the semantic one.
	[Fact]
	public async Task DedupService_Corrects_ExemptsOnlyTheNamedTarget_TextPass()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = new ObservationDedupService(_tasks, llm: null);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-2", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load.", Corrects = "obs-1" },
		]);

		outcome.Hits.Should().BeEmpty("`corrects` exempts its target from the cheap text pass too — even a verbatim match");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
	}

	// The exemption is scoped to exactly the named node, not a global "skip dedup for this batch"
	// switch: a SECOND, unrelated write in the same call that genuinely duplicates obs-1 (and does
	// NOT name `corrects`) must still merge normally.
	[Fact]
	public async Task DedupService_Corrects_DoesNotSuppressDedupForOtherNodesInTheSameBatch()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody, Corrects = "obs-1" },
			new TaskNodeInput { Key = "obs-3", Version = 0, Title = OriginalTitle, Body = OriginalBody },
		]);

		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
		var hit = outcome.Hits.Should().ContainSingle().Subject;
		hit.RequestedKey.Should().Be("obs-3");
		hit.ExistingKey.Should().Be("obs-1");
	}

	// An unresolvable `corrects` (typo, wrong board, deleted node) must not refuse the write or
	// silently forward a dangling ref — the guard simply runs as if `corrects` were absent.
	[Fact]
	public async Task DedupService_Corrects_UnresolvedReference_FallsBackToNormalDedup()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var dedup = SemanticDedup(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody, Corrects = "no-such-node" }]);

		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1", "an unresolvable `corrects` must not silently disable dedup");
		outcome.RemainingNodes.Should().BeEmpty();
	}

	// work observation-dedup-judges-the-score. The six cases below are the whole rule: a cosine
	// score above ObservationDedupOptions.SemanticThreshold only RANKS candidates — an LLM judge
	// decides which (if any) is THE SAME problem — while the memory-fact path keeps its
	// dedupe-on-score semantics untouched. The regression this exists for is measured: on
	// 2026-12-08 an UNRELATED tooling finding scored 0.8511 against a different finding and was
	// silently folded onto it (recurrence bumped, its own body discarded, nothing logged).
	//
	// Fixtures whose cosine is quoted below are properties of HashedBagOfWords' hashing, not of
	// anything scripted: (Original, Paraphrase) = 0.878, (Original, DifferentDefect) = 0.286.

	// (1) The measured bug itself: a high cosine that is NOT the same problem must create a node.
	[Fact]
	public async Task DedupService_HighCosineButJudgeSaysDifferent_CreatesTheNode()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var llm = new HashedBagOfWordsLlmClient(chat: "NONE");
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(1, "0.878 is above the 0.75 threshold — the judge is what decides past it");
		outcome.Hits.Should().BeEmpty("the judge said these are different problems, so nothing may be absorbed");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2", "the finding must reach the normal create path");
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(1, "no recurrence bump on a node the judge did not name");
	}

	// (2) The judge is shown the TOP-N, not just the best: a mis-ranked best candidate must not
	// force a "no" when the real twin is second. Here the cosine ranks the wrong node first by a
	// wide margin and the genuine twin SECOND — and below the threshold entirely (0.727), so a
	// score-only guard would both merge the wrong node and miss the right one.
	[Fact]
	public async Task DedupService_HighCosineJudgeNamesTheSecondCandidate_DedupesOntoIt()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		// Rank 1 (cosine 0.809) — the same words, but a documented/by-design question, not the defect.
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch
			{
				Key = "obs-1", Version = 0, Title = TrustGateTitle,
				Body = "Headless codex hooks skip the trust gate check by design: the agent runner has no terminal to prompt on, so the wrapper falls back to the default trust level and logs it in the runner logs.",
			}]);
		// Rank 2 (cosine 0.727) — a genuine repeat sighting of the same defect, reworded.
		await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch
			{
				Key = "obs-2", Version = 0, Title = "Envelope ships unsigned because the pre-commit hook never runs",
				Body = "The pre-commit hook never runs, so the envelope ships unsigned to the agent runner; the trust gate silently checks nothing.",
			}]);

		// Prove the ranking is genuinely mis-ordered before asserting what the service does with it.
		var probe = await AutocaptureDedup.ProbeAsync(Proj, TrustGateCandidate,
			[
				("obs-1", TrustGateTitle + "\n\nHeadless codex hooks skip the trust gate check by design: the agent runner has no terminal to prompt on, so the wrapper falls back to the default trust level and logs it in the runner logs."),
				("obs-2", "Envelope ships unsigned because the pre-commit hook never runs\n\nThe pre-commit hook never runs, so the envelope ships unsigned to the agent runner; the trust gate silently checks nothing."),
			],
			new HashedBagOfWordsLlmClient(), CancellationToken.None, topN: 3);
		probe.Ranked[0].Key.Should().Be("obs-1", "the fixture's point is that cosine ranks the wrong candidate first");
		probe.Ranked[1].Key.Should().Be("obs-2");
		probe.Ranked[1].Score.Should().BeLessThan(0.75, "the real twin is one a score-only guard would MISS");

		var llm = new HashedBagOfWordsLlmClient(chat: "SAME obs-2");
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-3", Version = 0, Title = TrustGateTitle, Body = TrustGateBody }]);

		llm.ChatCalls.Should().Be(1);
		// The assertion that makes this test about the JUDGE rather than about the wiring: a fake
		// that never reads the prompt would pass even if rank-2 were never shown to it.
		llm.Prompts.Should().ContainSingle().Which.Should()
			.Contain("EXISTING obs-2", "the rank-2 candidate must actually be in the prompt the judge was given");
		var hit = outcome.Hits.Should().ContainSingle().Subject;
		hit.RequestedKey.Should().Be("obs-3");
		hit.ExistingKey.Should().Be("obs-2", "the judge's pick wins over the top-ranked score");
		hit.RecurrenceCount.Should().Be(2);
		outcome.RemainingNodes.Should().BeEmpty();
	}

	// (3) Judge unavailable => CREATE. A lost finding cannot be recovered; a spurious duplicate
	// node is visible on the board and can be declined by hand.
	[Fact]
	public async Task DedupService_HighCosineJudgeUnavailable_CreatesTheNode()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(1, "the judge was reached (and failed) — this is not the below-threshold path");
		outcome.Hits.Should().BeEmpty("an unreachable judge must never dedupe");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(1);
	}

	// (4) Exact normalized-text identity stays deterministic: it dedupes and never asks a judge.
	[Fact]
	public async Task DedupService_ExactNormalizedTextMatch_DedupesWithoutAskingTheJudge()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// A chat that THROWS: had the judge been consulted, the decision would flip to "created".
		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" }]);

		llm.ChatCalls.Should().Be(0, "the cheap pass short-circuits the semantic leg entirely");
		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1");
		outcome.RemainingNodes.Should().BeEmpty();
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(2);
	}

	// (5) Below the threshold nothing is even a candidate: created, no judge call.
	[Fact]
	public async Task DedupService_BelowThreshold_CreatesWithoutAskingTheJudge()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = DifferentDefectTitle, Body = DifferentDefectBody }]);

		llm.ChatCalls.Should().Be(0, "0.286 cosine is far below 0.75 — nothing to judge");
		outcome.Hits.Should().BeEmpty();
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
	}

	// (6) The memory-fact path is untouched: AutocaptureDedup.FindDuplicateKeyAsync still dedupes
	// purely on score at its own 0.92 default, with no judge call anywhere near it.
	[Fact]
	public async Task MemoryFactDedup_StillDedupesOnScoreAlone_NoJudge()
	{
		// 0.943 against the stored text — above 0.92, so it collapses...
		const string nearVerbatim = "Extra note added for the record.";
		var pool = new List<(string Key, string Text)> { ("mem-1", OriginalTitle + "\n\n" + OriginalBody) };
		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);

		var same = await AutocaptureDedup.FindDuplicateKeyAsync(Proj,
			OriginalTitle + "\n\n" + OriginalBody + " " + nearVerbatim, pool, llm, CancellationToken.None);
		same.Should().Be("mem-1");

		// ...while the 0.878 paraphrase pair stays under 0.92 and is NOT merged by the memory path.
		var paraphrase = await AutocaptureDedup.FindDuplicateKeyAsync(Proj,
			ParaphraseTitle + "\n\n" + ParaphraseBody, pool, llm, CancellationToken.None);
		paraphrase.Should().BeNull("0.878 is below the memory path's own 0.92 default");

		llm.ChatCalls.Should().Be(0, "the memory-fact path has no judge and must not gain one");
	}

	// (7) A reply that is PROSE, not an answer: exactly ONE corrective retry, then CREATE. The retry
	// exists for "the model did not follow the format", never for "the route is broken" — a broken
	// route costs one call, not two, because a second call out of a budget that already failed is
	// just a slower way to lose the finding.
	[Fact]
	public async Task DedupService_UnparseableReply_RetriesExactlyOnceThenCreates()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var llm = new HashedBagOfWordsLlmClient(chat: "On reflection these describe two different problems.");
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(2, "a reply arrived but did not parse — exactly ONE corrective retry, no more");
		outcome.Hits.Should().BeEmpty("an unparseable judge must never dedupe");
		var remaining = outcome.RemainingNodes.Should().ContainSingle().Which;
		remaining.Key.Should().Be("obs-2");
		remaining.Reason.Should().Be("dedupe not checked: judge unavailable (unparseable)",
			"the mark carries the allowlisted token only — never a fragment of what the model said");
		remaining.Reason.Should().NotContain("reflection", "model text must never reach the board");
	}

	// (8) The judge names a key that was NEVER offered: that parses as neither NONE nor a verdict —
	// it is a hallucinated reference, so it must fall to CREATE exactly like prose would.
	[Fact]
	public async Task DedupService_JudgeNamesAKeyItWasNeverShown_CreatesTheNode()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// obs-9 is not on the board and was never in the prompt: only obs-1 could be named.
		var llm = new HashedBagOfWordsLlmClient(chat: "SAME obs-9");
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(2, "an unoffered key does not parse — it earns the one corrective retry, then gives up");
		llm.Prompts.Should().NotContain(p => p.Contains("EXISTING obs-9"), "no candidate by that key was ever offered");
		outcome.Hits.Should().BeEmpty("a key the judge was never shown is not a verdict, and must never dedupe");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(1, "nothing may bump a node the judge was not allowed to name");
	}

	// (9) JudgeEnabled=false still reaches the OLD behaviour by configuration: a high cosine merges
	// and no chat call happens at all. Without this the judge would be an unremovable gate.
	[Fact]
	public async Task DedupService_JudgeDisabled_HighCosineDedupesWithNoChatCall()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// throwOnChat: had the judge been consulted at all, this test would fail loudly.
		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);
		var outcome = await SemanticDedup(_tasks, client: llm, judgeEnabled: false).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(0, "JudgeEnabled=false restores the score-only merge — no judge is asked");
		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1");
		outcome.RemainingNodes.Should().BeEmpty();
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(2);
	}

	// (10) The VISIBLE mark. `created-judge-unavailable` alone lives in a log nobody reads while
	// looking at the board, so a node created because the judge could not answer must say so ON the
	// node — through the reason plumbing that already exists (an `artifact:reason` system comment),
	// carrying an allowlisted token and nothing the model wrote.
	[Fact]
	public async Task DedupService_JudgeUnavailable_CreatedNodeCarriesTheVisibleReasonMark()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var llm = new HashedBagOfWordsLlmClient(throwOnChat: true);
		var outcome = await SemanticDedup(_tasks, client: llm).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		var remaining = outcome.RemainingNodes.Should().ContainSingle().Subject;
		remaining.Reason.Should().Be("dedupe not checked: judge unavailable (error)",
			"a transport failure is the `error` token — the answer is an allowlist, not a sentence the model wrote");

		// ...and that reason is what the ordinary write path turns into the node's visible comment.
		var node = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = remaining.Key!, Version = 0, Title = remaining.Title, Body = remaining.Body, Reason = remaining.Reason }]);
		var nodeId = node.Result.Added.Should().ContainSingle().Subject.NodeId;
		var comment = (await _comments.ListForNodeAsync(Proj, SystemBoards.Observations, nodeId)).Should().ContainSingle().Subject;
		comment.Tags.Should().Contain("artifact:reason");
		comment.Author.Should().Be("system");
		comment.Body.Should().Be("dedupe not checked: judge unavailable (error)");
	}

	// (11) The judge's LATENCY, not only its verdict. `judge=timeout` in the log cannot say whether
	// the 5s ceiling was too tight or generous — that question is answered by how long each attempt
	// ACTUALLY took, so every decision the judge was considered for must carry `judgeMs`. A judge
	// that answered is the case measured here; the timeout path shares the same Stopwatch, which is
	// the point (a ceiling measured by "time until the success token fired" would report 0 on the
	// one case the number is needed for).
	[Fact]
	public async Task DedupService_JudgeAsked_LogsTheAttemptsWallClock()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		await _tasks.RecordObservationFirstSeenAsync(Proj, created.Result.Added.Should().ContainSingle().Subject.NodeId);

		var log = new DecisionLogCapture();
		var llm = new HashedBagOfWordsLlmClient(chat: "NONE");
		await SemanticDedup(_tasks, client: llm, logger: log).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		llm.ChatCalls.Should().Be(1, "the fixture must really reach the judge — otherwise nothing is measured");
		var entry = log.Entries.Should().ContainSingle().Subject;
		entry.Message.Should().Contain("judge=none", "the verdict the log already recorded is still there");
		// A non-empty value, and specifically NOT the not-asked `(null)`: a judge that was asked and
		// answered has a real duration, and the assertion is on the RENDERED line because that is what
		// an operator reads.
		var measured = Regex.Match(entry.Message, @"judgeMs=(\S+)");
		measured.Success.Should().BeTrue($"the decision line must carry the measurement: {entry.Message}");
		measured.Groups[1].Value.Should().MatchRegex("^[0-9]+$", "a judge that was asked reports integer milliseconds, never `(null)`");
		// The same number is structured state too, so a log query can aggregate it rather than parse text.
		entry.State.Should().Contain(p => p.Key == "JudgeMs" && p.Value is long);
	}

	const string TrustGateTitle = "Trust gate silently skipped for headless codex hooks";
	const string TrustGateBody = "Headless codex runs skip the trust gate check, so the pre-commit hook never executes and the envelope ships unsigned; seen in the agent runner logs.";
	const string TrustGateCandidate = TrustGateTitle + "\n\n" + TrustGateBody;

	// What the service actually logged, captured through the constructor's own ILogger seam — the
	// rendered line AND its structured state, so a test can assert what an operator would read and
	// what a log query would aggregate without adding a second logging path to make it testable.
	sealed class DecisionLogCapture : ILogger<ObservationDedupService>
	{
		public List<(string Message, IReadOnlyList<KeyValuePair<string, object?>> State)> Entries { get; } = [];

		public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
		public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => true;

		public void Log<TState>(Microsoft.Extensions.Logging.LogLevel logLevel, EventId eventId, TState state,
			Exception? exception, Func<TState, Exception?, string> formatter) =>
			Entries.Add((formatter(state, exception),
				state as IReadOnlyList<KeyValuePair<string, object?>> ?? []));
	}

	// Deterministic bag-of-words embedder (same shape as SessionFactsJobTests.EmbeddingChat):
	// real cosine over hashed token overlap, so the merge/no-merge boundary in the tests above
	// is a property of the TEXT, not of a scripted verdict. `chat` is the SCRIPTED judge answer
	// (the real judge is an LLM, which a unit test must not depend on); `throwOnChat` simulates a
	// chat route that is down, and ChatCalls records every invocation so a test can assert the
	// judge was never asked at all.
	sealed class HashedBagOfWordsLlmClient(string? chat = null, bool throwOnChat = false) : ILlmClient
	{
		public int ChatCalls { get; private set; }
		// The prompts the judge was ACTUALLY given, in order — so a test can assert what it could
		// see (e.g. that a mis-ranked candidate was really offered) instead of only how it replied.
		public List<string> Prompts { get; } = [];

		public Task<EmbedResult> EmbedAsync(string projectKey, EmbedRequest request, CancellationToken ct = default) =>
			Task.FromResult(HashedBagOfWords.Embed(request.Inputs));
		public Task<bool> IsAvailableAsync(string projectKey, LlmCapability capability, CancellationToken ct = default) =>
			Task.FromResult(true);
		public Task<RerankResult> RerankAsync(string projectKey, RerankRequest request, CancellationToken ct = default) =>
			throw new NotSupportedException();
		public Task<ChatResult> ChatAsync(string projectKey, ChatRequest request, CancellationToken ct = default)
		{
			ChatCalls++;
			Prompts.Add(request.Messages.First(m => m.Role == "user").Content);
			if (throwOnChat) throw new InvalidOperationException("chat route down");
			if (chat is null) throw new NotSupportedException("this fake has no judge scripted");
			return Task.FromResult(new ChatResult(chat, new ModelIdentity("fake-chat", 0),
				new ServedBy("fake", "fake-chat", 1, Degraded: false)));
		}
	}
}
