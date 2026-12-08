using LinqToDB;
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

// work observation-kind-and-dedup + work chore-dedupe-off-write: the observation is a NODE on a
// code-declared board/kind (BoardKind.Observation, MethodologyPresets.ObservationKind), not a new
// store/row type — this covers (1) the board/kind resolve through the ordinary workflow surface,
// (2) the system-board delete/close guard, and (3) the SERVICE-LAYER guard's SYNCHRONOUS half: exact
// normalized-text identity folds a repeat sighting onto the existing node (recurrence bump +
// provenance), and a candidate with no exact twin is queued for the background sweep instead of
// being judged on the write path.
//
// The semantic leg, the judge and the domain merge live in ObservationDedupSweepTests — same rules,
// new home, and they are proven there through the real sweep job rather than through a facade.
public sealed class ObservationKindAndDedupTests : IDisposable
{
	const string Proj = "proj";
	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<TasksDb> _factory;
	readonly TasksService _tasks;
	readonly CommentService _comments;
	readonly ObservationSignalStore _signals;
	readonly ObservationDedupQueueStore _queue;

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
		_queue = new ObservationDedupQueueStore(_factory);
		_comments = new CommentService(_factory);
		_tasks = new TasksService(new TaskBoardStore(_db.Factory(), _factory), new RelationStore(_factory),
			new TagStore(_factory), _comments, observationSignals: _signals, observationDedupQueue: _queue);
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

		var dedup = new ObservationDedupService(_tasks);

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
		outcome.Pending.Should().BeEmpty("an exact hit owes the sweep nothing — there is no node to check");

		// A second repeat bumps it again.
		var outcome2 = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-3", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." },
		]);
		outcome2.Hits.Should().ContainSingle().Which.RecurrenceCount.Should().Be(3);

		// A genuinely different observation is NOT absorbed — it must go through untouched, and it
		// is handed to the off-write sweep by name.
		var outcome3 = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-4", Version = 0, Title = "Unrelated: stale cache header on /health", Body = "Completely different signal." },
		]);
		outcome3.Hits.Should().BeEmpty();
		outcome3.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-4");
		outcome3.Pending.Should().ContainSingle().Which.Key.Should().Be("obs-4");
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

		var dedup = new ObservationDedupService(_tasks);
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

		var dedup = new ObservationDedupService(_tasks);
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

		var dedup = new ObservationDedupService(_tasks);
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

		var dedup = new ObservationDedupService(_tasks);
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

	// ── the write path's PROMISE (work chore-dedupe-off-write) ─────────────────────────────────
	//
	// The semantic leg used to run HERE, under a 5 s budget: 3 of 4 judged decisions on production
	// hit that ceiling and one of them was a genuine duplicate. It is gone, and "gone" has to mean
	// something checkable — see WritePath_NoExactTwin_CreatesTheNodeAndQueuesIt_WithoutTouchingAnLlm
	// below, which wires a chat-capable fake into the ONLY layer that owns an LLM in this feature
	// (the sweep) and asserts the create path never reached it.

	[Fact]
	public async Task DedupService_ExactNormalizedTextMatch_DedupesWithoutAnyLlmInvolved()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var outcome = await new ObservationDedupService(_tasks).PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = "flaky retry in payment webhook", Body = "saw a 3rd retry loop on the payment webhook under load" }]);

		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1");
		outcome.RemainingNodes.Should().BeEmpty();
		outcome.Pending.Should().BeEmpty();
		(await _signals.GetAsync(Proj, nodeId))!.RecurrenceCount.Should().Be(2);
	}

	[Fact]
	public async Task WritePath_NoExactTwin_CreatesTheNodeAndQueuesIt_WithoutTouchingAnLlm()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		// The DD-1 fixture pair: a genuine paraphrase, cosine 0.878 — ABOVE the 0.75 sweep threshold,
		// so under the old design this write would have gone to the judge right here.
		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = OriginalTitle, Body = OriginalBody }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		// The fake speaks BOTH legs the old write path used (embed + chat) and counts them. It is
		// wired into the sweep, the only object in this feature that holds an ILlmClient — so a
		// non-zero count here would mean the write path reached the model through some path the
		// types no longer allow.
		var llm = new CountingLlmClient(chat: "SAME obs-1");
		var sweep = new ObservationDedupSweepJob(new StubCatalog([Proj]), _tasks, llm);
		_ = sweep; // constructed, not run: this test is about the CREATE, not the sweep

		var dedup = new ObservationDedupService(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = ParaphraseTitle, Body = ParaphraseBody }]);

		outcome.Hits.Should().BeEmpty("a paraphrase is NOT an exact twin — the write path must not fold it");
		var remaining = outcome.RemainingNodes.Should().ContainSingle().Subject;
		remaining.Key.Should().Be("obs-2");

		var landed = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = remaining.Key!, Version = 0, Title = remaining.Title, Body = remaining.Body, Reason = remaining.Reason }]);
		landed.Result.Applied.Should().BeTrue();
		var added = landed.Result.Added.Should().ContainSingle().Subject;
		await _tasks.RecordObservationFirstSeenAsync(Proj, added.NodeId);
		var exclude = outcome.Pending!.FirstOrDefault(p => p.Key == added.Key)?.ExcludeNodeId;
		await _tasks.EnqueueObservationDedupAsync(Proj, SystemBoards.Observations,
			[new ObservationDedupPendingInput(added.Key, added.NodeId, added.Version, added.Status, exclude)], ct: CancellationToken.None);

		llm.ChatCalls.Should().Be(0, "the write path makes no chat call — the judge moved to the background sweep");
		llm.EmbedCalls.Should().Be(0, "the write path makes no embed call either — even the cosine pass is off it");

		// The node EXISTS (created immediately, never held back) and the queue entry carries the
		// revision it landed on, which is what the sweep will CAS against.
		var queued = (await _tasks.ListObservationDedupPendingAsync(Proj)).Should().ContainSingle().Subject;
		queued.NodeId.Should().Be(added.NodeId);
		queued.NodeKey.Should().Be("obs-2");
		queued.EnqueuedVersion.Should().Be(added.Version);
		queued.EnqueuedStatus.Should().Be(added.Status);
		queued.Attempts.Should().Be(0);
		(await Read("obs-2")).Title.Should().Be(ParaphraseTitle);
	}

	// work observation-dedup-false-merge-and-missed-repeat, (1) false merge: a topic-clustered,
	// semantically-similar finding that CONTRADICTS an existing observation was silently folded onto
	// it. `corrects` names the target, which is excluded from BOTH passes — here, from the cheap
	// normalized-text one (see ObservationDedupSweepTests for the same rule on the sweep's pool).
	[Fact]
	public async Task DedupService_Corrects_ExemptsOnlyTheNamedTarget_TextPass()
	{
		await _tasks.CreateBoardAsync(Proj, SystemBoards.Observations, SystemBoards.ObservationKind, "obs", null,
			methodologyInstance: TaskBoardMeta.UtilityWorld);

		var created = await _tasks.UpsertAsync(Proj, SystemBoards.Observations,
			[new NodePatch { Key = "obs-1", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load." }]);
		var nodeId = created.Result.Added.Should().ContainSingle().Subject.NodeId;
		await _tasks.RecordObservationFirstSeenAsync(Proj, nodeId);

		var dedup = new ObservationDedupService(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			new TaskNodeInput { Key = "obs-2", Version = 0, Title = "Flaky retry in payment webhook", Body = "Saw a 3rd retry loop on the payment webhook under load.", Corrects = "obs-1" },
		]);

		outcome.Hits.Should().BeEmpty("`corrects` exempts its target from the cheap text pass too — even a verbatim match");
		outcome.RemainingNodes.Should().ContainSingle().Which.Key.Should().Be("obs-2");

		// The exemption is not dropped at the queue either: the sweep keeps that node out of the pool.
		outcome.Pending.Should().ContainSingle().Which.ExcludeNodeId.Should().Be(nodeId);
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

		var dedup = new ObservationDedupService(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
		[
			// A correction of obs-1 that happens to be VERBATIM — exempt only because it says so.
			new TaskNodeInput { Key = "obs-2", Version = 0, Title = OriginalTitle, Body = OriginalBody, Corrects = "obs-1" },
			// ...and an unexempted verbatim repeat in the same batch, which must still fold.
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

		var dedup = new ObservationDedupService(_tasks);
		var outcome = await dedup.PreProcessCreatesAsync(Proj, SystemBoards.Observations,
			[new TaskNodeInput { Key = "obs-2", Version = 0, Title = OriginalTitle, Body = OriginalBody, Corrects = "no-such-node" }]);

		outcome.Hits.Should().ContainSingle().Which.ExistingKey.Should().Be("obs-1", "an unresolvable `corrects` must not silently disable dedup");
		outcome.RemainingNodes.Should().BeEmpty();
		outcome.Pending.Should().BeEmpty();
	}

	// The memory-fact path is untouched by the move: AutocaptureDedup.FindDuplicateKeyAsync still
	// dedupes purely on score at its own 0.92 default, with no judge call anywhere near it.
	[Fact]
	public async Task MemoryFactDedup_StillDedupesOnScoreAlone_NoJudge()
	{
		// 0.943 against the stored text — above 0.92, so it collapses...
		const string nearVerbatim = "Extra note added for the record.";
		var pool = new List<(string Key, string Text)> { ("mem-1", OriginalTitle + "\n\n" + OriginalBody) };
		var llm = new CountingLlmClient(throwOnChat: true);

		var same = await AutocaptureDedup.FindDuplicateKeyAsync(Proj,
			OriginalTitle + "\n\n" + OriginalBody + " " + nearVerbatim, pool, llm, CancellationToken.None);
		same.Should().Be("mem-1");

		// ...while the 0.878 paraphrase pair stays under 0.92 and is NOT merged by the memory path.
		var paraphrase = await AutocaptureDedup.FindDuplicateKeyAsync(Proj,
			ParaphraseTitle + "\n\n" + ParaphraseBody, pool, llm, CancellationToken.None);
		paraphrase.Should().BeNull("0.878 is below the memory path's own 0.92 default");

		llm.ChatCalls.Should().Be(0, "the memory-fact path has no judge and must not gain one");
	}

	// The DD-1 fixture pair, verified once offline against HashedBagOfWords' own hashing: cosine
	// 0.878 — below AutocaptureDedupOptions' 0.92 memory-dedup default (so a test asserting this
	// pair merges under 0.92 would be RED, matching the live 0.882/0.776 misses recorded on the
	// card) and above ObservationDedupOptions' 0.75 default. Shared with ObservationDedupSweepTests.
	internal const string OriginalTitle = "Background timer drift causes duplicate sends";
	internal const string OriginalBody = "Timer regression background retry timer drifts forward every cycle causing duplicate sends duplicate sends observed in production logs core scheduler.";
	internal const string ParaphraseTitle = "Duplicate sends: scheduler timer keeps drifting";
	internal const string ParaphraseBody = "Background scheduler timer drifts forward every cycle causing duplicate sends duplicate sends seen in prod logs core retry timer issue.";

	// A fake that speaks BOTH legs the guard ever used and COUNTS them, so "no LLM call happened"
	// is an assertion rather than a claim. `chat` is the scripted judge answer (the real judge is an
	// LLM, which a unit test must not depend on); `throwOnChat` simulates a route that is down.
	internal sealed class CountingLlmClient(string? chat = null, bool throwOnChat = false) : ILlmClient
	{
		public int ChatCalls { get; private set; }
		public int EmbedCalls { get; private set; }
		public List<string> Prompts { get; } = [];

		public Task<EmbedResult> EmbedAsync(string projectKey, EmbedRequest request, CancellationToken ct = default)
		{
			EmbedCalls++;
			return Task.FromResult(HashedBagOfWords.Embed(request.Inputs));
		}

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

	// The sweep's only use of IProjectCatalog is "which projects have boards"; a list is enough.
	internal sealed class StubCatalog(IReadOnlyList<string> projects) : IProjectCatalog
	{
		public Task<IReadOnlyList<string>> ListProjectKeysAsync(CancellationToken ct = default) => Task.FromResult(projects);
		public Task<IReadOnlyList<string>> ListWorkspaceKeysAsync(CancellationToken ct = default) => Task.FromResult<IReadOnlyList<string>>([]);
		public Task<IReadOnlyList<string>> ListMemoryProjectKeysAsync(CancellationToken ct = default) => Task.FromResult<IReadOnlyList<string>>([]);
		public Task<IReadOnlyList<string>> ListTaskProjectKeysAsync(CancellationToken ct = default) => Task.FromResult(projects);
		public Task<bool> IsSandboxAsync(string projectKey, CancellationToken ct = default) => Task.FromResult(true);
		public Task<string?> WorkspaceKeyOfAsync(string projectKey, CancellationToken ct = default) => Task.FromResult<string?>(null);
	}
}
