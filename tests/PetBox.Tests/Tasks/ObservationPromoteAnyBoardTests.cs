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
}
