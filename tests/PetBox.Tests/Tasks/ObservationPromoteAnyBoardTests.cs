using System.Text.Json;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using PetBox.Tasks.Contract;

namespace PetBox.Tests.Tasks;

// fix/promote-any-board: tasks_observation_promote used to hardcode its legal targets to
// "work" or "ideas". A project on the `classic` (or `simple`) preset has ONE board of that kind
// and neither of those, so the two-act promotion was IMPOSSIBLE there — the obligation was never
// created, so no `observation_obligation` edge existed and the auto-close on terminal-ok could
// never fire. The ruling: any EXPLICIT existing board is a legal target; a system board is
// refused (an observation cannot be its own obligation); `type` follows the target board's own
// workflow instead of an MCP-side rule.
//
// Driven over the REAL MCP wire (argument binding + the tool's own validation + TasksService),
// the same shape as ObservationPromoteBodyEscapeTests — a direct ITasksService call would skip
// exactly the layer that held the allowlist.
public sealed class ObservationPromoteAnyBoardTests : IClassFixture<ObservationPromoteAnyBoardFixture>, IAsyncLifetime
{
	const string ProjectKey = "opab";

	readonly ObservationPromoteAnyBoardFixture _fx;
	readonly McpClient _mcp;

	public ObservationPromoteAnyBoardTests(ObservationPromoteAnyBoardFixture fx)
	{
		_fx = fx;
		_mcp = fx.Mcp;
	}

	public ValueTask InitializeAsync() => new(_fx.ResetAsync());

	public ValueTask DisposeAsync() => ValueTask.CompletedTask; // the fixture owns host teardown

	// ── helpers (same shape as the sibling Tasks/*Tests.cs files in this folder) ──────────────

	async Task<CallToolResult> Call(string tool, object args) =>
		await (await _mcp.ListToolsAsync()).First(t => t.Name == tool)
			.CallAsync(JsonSerializer.Deserialize<Dictionary<string, object?>>(JsonSerializer.Serialize(args))!
				.ToDictionary(kv => kv.Key, kv => (object?)((JsonElement)kv.Value!)));

	static JsonElement Nodes(params object[] nodes) => JsonSerializer.SerializeToElement(nodes);

	static string Text(CallToolResult r) =>
		r.Content.OfType<TextContentBlock>().First().Text;

	static bool IsErr(CallToolResult r) =>
		r.IsError == true ||
		(r.Content.OfType<TextContentBlock>().FirstOrDefault()?.Text?.Contains("\"error\"") ?? false);

	async Task CreateBoard(string board, string kind)
	{
		var created = await Call("tasks_board_create",
			new { projectKey = ProjectKey, board, kind, methodologyInstance = "$utility" });
		IsErr(created).Should().BeFalse(Text(created));
	}

	async Task SeedSeenObservation(string key)
	{
		await CreateBoard(SystemBoards.Observations, SystemBoards.ObservationKind);
		var seeded = await Call("tasks_upsert", new
		{
			projectKey = ProjectKey,
			board = SystemBoards.Observations,
			nodes = Nodes(new { key, title = "Flaky retry in the payment webhook", body = "Saw a retry loop under load." }),
		});
		IsErr(seeded).Should().BeFalse(Text(seeded));
	}

	// ── the defect's exact case: a LOOSE board (kind classic) ────────────────────────────────

	[Fact]
	public async Task PromoteOntoClassicBoard_CreatesObligationFlipsObservationAndLinksTheEdge()
	{
		await SeedSeenObservation("obs-classic");
		await CreateBoard("loose", "classic");

		// `type` OMITTED on purpose: a classic board's own workflow materializes its default
		// (`task`) — no MCP-side type rule, no "REQUIRED for work" promise applied to it.
		var promoted = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-classic",
			targetBoard = "loose",
			key = "obligation-on-loose",
		});
		IsErr(promoted).Should().BeFalse(Text(promoted));

		using var promotedDoc = JsonDocument.Parse(Text(promoted));
		var result = promotedDoc.RootElement;
		result.GetProperty("targetBoard").GetString().Should().Be("loose");
		result.GetProperty("observationStatus").GetString().Should().Be("promoted");
		result.GetProperty("obligationType").GetString().Should().Be("task",
			"classic's workflow materializes its default type on the ordinary upsert path");
		var observationNodeId = result.GetProperty("observationNodeId").GetString()!;
		var obligationNodeId = result.GetProperty("obligationNodeId").GetString()!;

		// The obligation really landed on THAT board (not on a `work` board that doesn't exist).
		var readObligation = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = "loose", nodes = new[] { "obligation-on-loose" }, bodyLen = 0 });
		IsErr(readObligation).Should().BeFalse(Text(readObligation));
		using var obligationDoc = JsonDocument.Parse(Text(readObligation));
		obligationDoc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("nodeId").GetString().Should().Be(obligationNodeId);

		// The observation is ADDRESSABLE, not deleted: status `promoted` on its own board.
		var readObservation = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { "obs-classic" } });
		IsErr(readObservation).Should().BeFalse(Text(readObservation));
		using var observationDoc = JsonDocument.Parse(Text(readObservation));
		observationDoc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("status").GetString().Should().Be("promoted");

		// The typed edge the auto-close rides on: observation -> obligation.
		var relations = await Call("relations_list",
			new { projectKey = ProjectKey, node = observationNodeId, direction = "from" });
		IsErr(relations).Should().BeFalse(Text(relations));
		using var relDoc = JsonDocument.Parse(Text(relations));
		var edge = relDoc.RootElement.GetProperty("relations").EnumerateArray()
			.Should().ContainSingle().Subject;
		edge.GetProperty("kind").GetString().Should().Be("observation_obligation",
			"the typed edge the terminal-ok auto-close rides on");
		edge.GetProperty("fromNodeId").GetString().Should().Be(observationNodeId);
		edge.GetProperty("toNodeId").GetString().Should().Be(obligationNodeId);
	}

	// ── still refused: a system board, a board that isn't there, a type the kind demands ─────

	[Fact]
	public async Task ObligationOnALooseBoardReachingTerminalOk_AutomaticallyFixesTheObservation()
	{
		// The WHOLE loop on the defect's original case — a loose board of kind `classic`, which has
		// no `work` and no `ideas` sibling: promote (1), walk the obligation's OWN workflow with
		// ordinary tasks_upsert writes (2), and the server's terminal-ok auto-close fires (3).
		await SeedSeenObservation("obs-loose-close");
		await CreateBoard("loose", "classic");

		// (1) promote onto the loose board — the act the old `work`|`ideas` allowlist refused.
		var promoted = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-loose-close",
			targetBoard = "loose",
			key = "loose-fix",
		});
		IsErr(promoted).Should().BeFalse(Text(promoted));
		using var promotedDoc = JsonDocument.Parse(Text(promoted));
		promotedDoc.RootElement.GetProperty("targetBoard").GetString().Should().Be("loose");
		promotedDoc.RootElement.GetProperty("observationStatus").GetString().Should().Be("promoted");
		var obligationNodeId = promotedDoc.RootElement.GetProperty("obligationNodeId").GetString()!;
		var obligationKey = promotedDoc.RootElement.GetProperty("obligationKey").GetString()!;

		// (2) classic's own workflow: open statuses move freely, Done is reached only from Review
		// (its one gated edge). Three ORDINARY writes — no promote-specific call, no special flag.
		var version = await VersionOf("loose", obligationKey);
		version = await MoveStatus("loose", obligationKey, version, "InProgress");
		version = await MoveStatus("loose", obligationKey, version, "Review");
		await MoveStatus("loose", obligationKey, version, "Done");

		// (3) the observation flipped on its OWN, and the obligation is recorded as its fixer.
		var readObservation = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { "obs-loose-close" } });
		IsErr(readObservation).Should().BeFalse(Text(readObservation));
		using var observationDoc = JsonDocument.Parse(Text(readObservation));
		var observationNode = observationDoc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node");
		observationNode.GetProperty("status").GetString().Should().Be("fixed",
			"the terminal-ok auto-close rides the observation_obligation edge, whatever the obligation's board kind");
		var signal = observationNode.GetProperty("observation");
		signal.GetProperty("fixedByNodeId").GetString().Should().Be(obligationNodeId,
			"the obligation that fixed it is stamped on the observation's own recurrence signal");
		signal.TryGetProperty("fixedAt", out var fixedAt).Should().BeTrue("a fix is stamped with WHEN, not only by WHOM");
		fixedAt.GetString().Should().NotBeNullOrEmpty();
	}

	// The obligation's CURRENT revision — read, never guessed, so the walk above carries the
	// optimistic-concurrency baseline the ordinary write path expects.
	async Task<long> VersionOf(string board, string key)
	{
		var read = await Call("tasks_node_get", new { projectKey = ProjectKey, board, nodes = new[] { key } });
		IsErr(read).Should().BeFalse(Text(read));
		using var doc = JsonDocument.Parse(Text(read));
		return doc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("version").GetInt64();
	}

	// One status move through the ordinary tasks_upsert path, returning the revision it landed at.
	async Task<long> MoveStatus(string board, string key, long version, string status)
	{
		var moved = await Call("tasks_upsert", new
		{
			projectKey = ProjectKey,
			board,
			nodes = Nodes(new { key, version, status }),
		});
		IsErr(moved).Should().BeFalse(Text(moved));
		using var doc = JsonDocument.Parse(Text(moved));
		doc.RootElement.GetProperty("applied").GetBoolean().Should().BeTrue(Text(moved));
		var row = doc.RootElement.GetProperty("updated").EnumerateArray().Should().ContainSingle().Subject;
		row.GetProperty("status").GetString().Should().Be(status);
		return row.GetProperty("version").GetInt64();
	}

	[Fact]
	public async Task PromoteOntoTheObservationsBoard_IsRefusedAsASystemBoard()
	{
		await SeedSeenObservation("obs-self");

		var refused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-self",
			targetBoard = SystemBoards.Observations,
			key = "self-obligation",
		});

		IsErr(refused).Should().BeTrue(Text(refused));
		Text(refused).Should().ContainEquivalentOf("system board", "the refusal must say WHY, not just 'no'");
		Text(refused).Should().Contain("an observation cannot be promoted onto it");
	}

	[Fact]
	public async Task PromoteOntoANonexistentBoard_IsRefused()
	{
		await SeedSeenObservation("obs-nowhere");

		var refused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-nowhere",
			targetBoard = "no-such-board",
			key = "obligation-nowhere",
		});

		IsErr(refused).Should().BeTrue(Text(refused));
		Text(refused).Should().Contain("does not exist");
	}

	// The allowlist is gone, the WORKFLOW is not: a `work` board still demands an explicit type
	// (TasksService/WorkflowEngine, NOT this tool) — the difference the new description promises.
	[Fact]
	public async Task PromoteOntoAWorkBoard_WithoutType_IsStillRefusedByThatWorkflow()
	{
		await SeedSeenObservation("obs-work");
		await CreateBoard("work", "work");

		var refused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-work",
			targetBoard = "work",
			key = "obligation-on-work",
		});

		IsErr(refused).Should().BeTrue(Text(refused));
		Text(refused).Should().Contain("type", "a work board's own workflow requires one");

		// Nothing half-done: the observation is still `seen`, so the caller can retry with a type.
		var read = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { "obs-work" } });
		using var doc = JsonDocument.Parse(Text(read));
		doc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("status").GetString().Should().Be("seen");
	}

	// ── attach mode (work observation-promote-to-existing-obligation): promote onto an
	// EXISTING node via existingObligation instead of creating a new one. ────────────────

	async Task<(string NodeId, string Key)> CreateExistingNodeAsync(string board, string key)
	{
		var created = await Call("tasks_upsert", new
		{
			projectKey = ProjectKey,
			board,
			nodes = Nodes(new { key, title = "Existing obligation" }),
		});
		IsErr(created).Should().BeFalse(Text(created));
		using var doc = JsonDocument.Parse(Text(created));
		var added = doc.RootElement.GetProperty("added").EnumerateArray().Should().ContainSingle().Subject;
		return (added.GetProperty("nodeId").GetString()!, added.GetProperty("key").GetString()!);
	}

	async Task<string> ObservationNodeIdAsync(string key)
	{
		var read = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { key } });
		IsErr(read).Should().BeFalse(Text(read));
		using var doc = JsonDocument.Parse(Text(read));
		return doc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("nodeId").GetString()!;
	}

	async Task<string?> ObservationStatusAsync(string key)
	{
		var read = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { key } });
		IsErr(read).Should().BeFalse(Text(read));
		using var doc = JsonDocument.Parse(Text(read));
		return doc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node").GetProperty("status").GetString();
	}

	async Task WalkExistingToDoneAsync(string board, string key)
	{
		var version = await VersionOf(board, key);
		version = await MoveStatus(board, key, version, "InProgress");
		version = await MoveStatus(board, key, version, "Review");
		await MoveStatus(board, key, version, "Done");
	}

	async Task NoObligationEdgeAsync(string observationNodeId)
	{
		var relations = await Call("relations_list",
			new { projectKey = ProjectKey, node = observationNodeId, direction = "from" });
		IsErr(relations).Should().BeFalse(Text(relations));
		using var doc = JsonDocument.Parse(Text(relations));
		var edges = doc.RootElement.GetProperty("relations").EnumerateArray()
			.Where(e => e.GetProperty("kind").GetString() == "observation_obligation")
			.ToList();
		edges.Should().BeEmpty("a refused attach must not leave a dangling observation_obligation edge");
	}

	[Fact]
	public async Task AttachExistingObligation_BySlug_PromotesObservation_LinksEdge_AndLaterTerminalOkFixes()
	{
		await SeedSeenObservation("obs-attach-mcp");
		await CreateBoard("loose", "classic");
		var (obligationNodeId, _) = await CreateExistingNodeAsync("loose", "existing-fix");

		var promoted = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-mcp",
			existingObligation = "existing-fix",
		});
		IsErr(promoted).Should().BeFalse(Text(promoted));
		using (var promotedDoc = JsonDocument.Parse(Text(promoted)))
		{
			var result = promotedDoc.RootElement;
			result.GetProperty("targetBoard").GetString().Should().Be("loose");
			result.GetProperty("observationStatus").GetString().Should().Be("promoted");
			result.GetProperty("obligationKey").GetString().Should().Be("existing-fix");
			result.GetProperty("obligationNodeId").GetString().Should().Be(obligationNodeId);
		}

		var observationNodeId = await ObservationNodeIdAsync("obs-attach-mcp");
		var relations = await Call("relations_list",
			new { projectKey = ProjectKey, node = observationNodeId, direction = "from" });
		using (var relDoc = JsonDocument.Parse(Text(relations)))
		{
			var edge = relDoc.RootElement.GetProperty("relations").EnumerateArray()
				.Should().ContainSingle(e => e.GetProperty("kind").GetString() == "observation_obligation").Subject;
			edge.GetProperty("fromNodeId").GetString().Should().Be(observationNodeId);
			edge.GetProperty("toNodeId").GetString().Should().Be(obligationNodeId);
		}

		// The later terminal-ok transition still auto-fixes through the existing hook.
		await WalkExistingToDoneAsync("loose", "existing-fix");
		(await ObservationStatusAsync("obs-attach-mcp")).Should().Be("fixed");
	}

	[Fact]
	public async Task AttachExistingObligation_ByNodeId_PromotesObservation()
	{
		await SeedSeenObservation("obs-attach-nodeid");
		await CreateBoard("loose", "classic");
		var (obligationNodeId, _) = await CreateExistingNodeAsync("loose", "existing-by-id");

		var promoted = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-nodeid",
			existingObligation = obligationNodeId,
		});
		IsErr(promoted).Should().BeFalse(Text(promoted));
		using var promotedDoc = JsonDocument.Parse(Text(promoted));
		promotedDoc.RootElement.GetProperty("obligationNodeId").GetString().Should().Be(obligationNodeId);
		promotedDoc.RootElement.GetProperty("observationStatus").GetString().Should().Be("promoted");
		promotedDoc.RootElement.GetProperty("targetBoard").GetString().Should().Be("loose");
	}

	[Fact]
	public async Task AttachAlreadyDoneObligation_FixesObservationImmediately()
	{
		await SeedSeenObservation("obs-attach-done-mcp");
		await CreateBoard("loose", "classic");
		var (obligationNodeId, _) = await CreateExistingNodeAsync("loose", "already-done");
		await WalkExistingToDoneAsync("loose", "already-done");

		var promoted = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-done-mcp",
			existingObligation = "already-done",
		});
		IsErr(promoted).Should().BeFalse(Text(promoted));
		using (var promotedDoc = JsonDocument.Parse(Text(promoted)))
		{
			promotedDoc.RootElement.GetProperty("observationStatus").GetString().Should().Be("fixed",
				"an already terminal-ok obligation fixes the observation in this call, never parked at promoted");
		}

		var read = await Call("tasks_node_get",
			new { projectKey = ProjectKey, board = SystemBoards.Observations, nodes = new[] { "obs-attach-done-mcp" } });
		using var doc = JsonDocument.Parse(Text(read));
		var observationNode = doc.RootElement.GetProperty("nodes").EnumerateArray().Should().ContainSingle()
			.Subject.GetProperty("node");
		observationNode.GetProperty("status").GetString().Should().Be("fixed");
		observationNode.GetProperty("observation").GetProperty("fixedByNodeId").GetString().Should().Be(obligationNodeId);
	}

	[Fact]
	public async Task AttachAlreadyCancelledObligation_IsRefused_NoEdge_ObservationStaysSeen()
	{
		await SeedSeenObservation("obs-attach-cancelled-mcp");
		await CreateBoard("loose", "classic");
		await CreateExistingNodeAsync("loose", "already-cancelled");
		await MoveStatus("loose", "already-cancelled", await VersionOf("loose", "already-cancelled"), "Cancelled");

		var refused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-cancelled-mcp",
			existingObligation = "already-cancelled",
		});
		IsErr(refused).Should().BeTrue(Text(refused));
		Text(refused).Should().Contain("terminal-cancel");
		Text(refused).Should().Contain("Cancelled");

		var observationNodeId = await ObservationNodeIdAsync("obs-attach-cancelled-mcp");
		await NoObligationEdgeAsync(observationNodeId);
		(await ObservationStatusAsync("obs-attach-cancelled-mcp")).Should().Be("seen");
	}

	[Fact]
	public async Task AttachSelf_AndAnotherObservation_AreRefused()
	{
		await SeedSeenObservation("obs-attach-self-mcp");
		var seeded = await Call("tasks_upsert", new
		{
			projectKey = ProjectKey,
			board = SystemBoards.Observations,
			nodes = Nodes(new { key = "obs-attach-other-mcp", title = "Another observation" }),
		});
		IsErr(seeded).Should().BeFalse(Text(seeded));

		var selfRefused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-self-mcp",
			existingObligation = "obs-attach-self-mcp",
		});
		IsErr(selfRefused).Should().BeTrue(Text(selfRefused));
		Text(selfRefused).Should().Contain("itself");

		var otherRefused = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-attach-self-mcp",
			existingObligation = "obs-attach-other-mcp",
		});
		IsErr(otherRefused).Should().BeTrue(Text(otherRefused));
		Text(otherRefused).Should().ContainEquivalentOf("system board");

		(await ObservationStatusAsync("obs-attach-self-mcp")).Should().Be("seen");
	}

	[Fact]
	public async Task Promote_ModeValidation_BothNeitherAndCreateOnlyWithExisting_AreRefusedBeforeAnyWrite()
	{
		await SeedSeenObservation("obs-mode-validation");
		await CreateBoard("loose", "classic");
		await CreateExistingNodeAsync("loose", "existing-for-modes");

		var both = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-mode-validation",
			targetBoard = "loose",
			existingObligation = "existing-for-modes",
		});
		IsErr(both).Should().BeTrue(Text(both));
		Text(both).Should().Contain("exactly one");
		Text(both).Should().Contain("existingObligation");
		Text(both).Should().Contain("targetBoard");

		var neither = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-mode-validation",
		});
		IsErr(neither).Should().BeTrue(Text(neither));
		Text(neither).Should().Contain("existingObligation", "the refusal must name both options");
		Text(neither).Should().Contain("targetBoard");

		var createOnly = await Call("tasks_observation_promote", new
		{
			projectKey = ProjectKey,
			observation = "obs-mode-validation",
			existingObligation = "existing-for-modes",
			title = "Should not be supplied in attach mode",
		});
		IsErr(createOnly).Should().BeTrue(Text(createOnly));
		Text(createOnly).Should().Contain("create-mode-only");
		Text(createOnly).Should().Contain("existingObligation");

		// Every refusal fired BEFORE any write: still seen, no edge, nothing created.
		(await ObservationStatusAsync("obs-mode-validation")).Should().Be("seen");
		var observationNodeId = await ObservationNodeIdAsync("obs-mode-validation");
		await NoObligationEdgeAsync(observationNodeId);
	}
}
