using System.Diagnostics;
using System.Text.Json;
using LinqToDB;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using PetBox.Core.Auth;
using PetBox.Core.Data;
using PetBox.Core.Models;
using PetBox.Core.Observability;
using PetBox.Tests.Support;
using PetBox.Web.Mcp;

namespace PetBox.Tests.Mcp;

// card mcp-node-address-resolves-project-board — McpNodeAddressFilter. An ADDRESSED tool (one that
// carries a node/comment identifier) derives a missing `board` — and a missing `projectKey` — from
// that identifier, instead of failing with `board: missing`. The identically-named sibling
// (McpProjectDefaultFilter) covers projectKey alone; this one covers the PAIR, on exactly the six
// tools where an addressee exists.
//
// The surface is observed end-to-end through the real MCP client (registration order, binder,
// derivation through the real stores), which is what makes the order in Program.cs part of the test
// rather than an assumption.
public sealed class NodeAddressFilterFixture : IAsyncLifetime
{
	public const string WorkspaceKey = "naws";
	public const string Home = "nahome";     // the scoped key's project
	public const string Other = "naother";   // reachable only by the cross-project key

	const string ScopedKey = "yb_key_na_scoped";
	const string StarKey = "yb_key_na_star";   // "*" claim, NO DefaultProjectKey — the derivation case
	const string NoScopeKey = "yb_key_na_noscope";   // no tasks scope at all — the existence-oracle probe
	const string Scopes = "tasks:read,tasks:write";

	readonly WebApplicationFactory<Program> _factory;
	readonly List<HttpClient> _clients = [];
	readonly List<McpClient> _mcps = [];
	readonly Dictionary<string, McpClientTool> _starTools = new(StringComparer.Ordinal);

	public McpClient Scoped { get; private set; } = null!;
	public McpClient Star { get; private set; } = null!;
	// In the fixture's own project, but WITHOUT tasks:read — every addressed call must be refused by the
	// scope gate with ONE fixed message, whatever the identifier names.
	public McpClient NoScope { get; private set; } = null!;

	// Seeded addresses the tests address BY.
	public string AlphaId { get; private set; } = "";      // nahome/work/alpha (unique slug in its project)
	public string DupSpecId { get; private set; } = "";    // nahome/spec/dup  (slug `dup` exists on 2 boards)
	public string GammaId { get; private set; } = "";      // naother/work/gamma (NOT in the scoped key's project)
	public string CommentId { get; private set; } = "";    // a comment on AlphaId

	public NodeAddressFilterFixture()
	{
		Environment.SetEnvironmentVariable("PETBOX_MASTER_KEY", "test-key-for-secrets");
		Environment.SetEnvironmentVariable("ASPNETCORE_ENVIRONMENT", "Testing");
		_factory = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
		{
			b.UseEnvironment("Testing");
			b.ConfigureAppConfiguration((_, cfg) => cfg.AddInMemoryCollection(new Dictionary<string, string?>
			{
				["ConnectionStrings:PetBox"] = TestSchema.NewTempConnectionString(),
				["Host:BackgroundServices"] = "false",
				["Features:Tasks"] = "true",
			}));
		});
	}

	public async ValueTask InitializeAsync()
	{
		var cs = _factory.Services.GetRequiredService<IConfiguration>().GetConnectionString("PetBox")!;
		TestSchema.Core(cs);
		using (var scope = _factory.Services.CreateScope())
		{
			using var db = scope.ServiceProvider.GetRequiredService<ICoreDbFactory>().Open();
			await db.InsertAsync(new Workspace { Key = WorkspaceKey, Name = "NodeAddress", CreatedAt = DateTime.UtcNow });
			await db.InsertAsync(new Project { Key = Home, WorkspaceKey = WorkspaceKey, Name = "Home" });
			await db.InsertAsync(new Project { Key = Other, WorkspaceKey = WorkspaceKey, Name = "Other" });
			await db.InsertAsync(new ApiKey
			{
				Key = ScopedKey,
				ProjectKey = Home,
				Scopes = Scopes,
				CreatedAt = DateTime.UtcNow,
			});
			// NO DefaultProjectKey: the only way this key can route a call is to SCAN the projects its
			// claim authorizes — the gap this card is about.
			await db.InsertAsync(new ApiKey
			{
				Key = StarKey,
				ProjectKey = ProjectScope.AllProjects,
				Scopes = Scopes,
				CreatedAt = DateTime.UtcNow,
			});
			await db.InsertAsync(new ApiKey
			{
				Key = NoScopeKey,
				ProjectKey = Home,
				Scopes = "memory:read",
				CreatedAt = DateTime.UtcNow,
			});
		}

		Scoped = await ConnectAsync(ScopedKey);
		Star = await ConnectAsync(StarKey);
		NoScope = await ConnectAsync(NoScopeKey);
		foreach (var tool in await Star.ListToolsAsync()) _starTools[tool.Name] = tool;

		// Seeded with EXPLICIT projectKey+board on every call, so the fixture itself never depends on
		// the filter it is about to test.
		foreach (var (project, board) in new[] { (Home, "work"), (Home, "spec"), (Other, "work") })
			await Ok("tasks_board_create", new { projectKey = project, board, kind = "simple" });

		await Ok("tasks_upsert", new
		{
			projectKey = Home,
			board = "work",
			nodes = new[] { new { key = "alpha", title = "Home alpha", version = 0 }, new { key = "dup", title = "Home work dup", version = 0 } },
		});
		await Ok("tasks_upsert", new
		{
			projectKey = Home,
			board = "spec",
			nodes = new[] { new { key = "dup", title = "Home spec dup", version = 0 } },
		});
		await Ok("tasks_upsert", new
		{
			projectKey = Other,
			board = "work",
			// `alpha` deliberately EXISTS in both projects: the same slug on the same board name in two
			// authorized projects is the ambiguity case a wildcard key has to fail on.
			nodes = new[] { new { key = "alpha", title = "Other alpha", version = 0 }, new { key = "gamma", title = "Other gamma", version = 0 } },
		});

		AlphaId = await NodeIdAsync(Home, "work", "alpha");
		DupSpecId = await NodeIdAsync(Home, "spec", "dup");
		GammaId = await NodeIdAsync(Other, "work", "gamma");

		var comment = await Ok("comments_upsert", new
		{
			projectKey = Home,
			board = "work",
			items = new[] { new { node = AlphaId, author = "fixture", body = "the alpha comment", slug = "fixture-seg" } },
		});
		CommentId = comment.StructuredContent!.Value.GetProperty("added")[0].GetProperty("id").GetString()!;
	}

	async Task<McpClient> ConnectAsync(string apiKey)
	{
		var http = _factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
		_clients.Add(http);
		var transport = new HttpClientTransport(new HttpClientTransportOptions
		{
			Endpoint = new Uri(http.BaseAddress!, "/mcp"),
			AdditionalHeaders = new Dictionary<string, string> { ["X-Api-Key"] = apiKey },
		}, http);
		var mcp = await McpTestClient.ConnectAsync(transport);
		_mcps.Add(mcp);
		return mcp;
	}

	// Seed calls go through the cross-project key with explicit arguments.
	async Task<CallToolResult> Ok(string tool, object args)
	{
		var result = await _starTools[tool].CallAsync(ToArgs(args));
		result.IsError.Should().NotBe(true, Text(result));
		return result;
	}

	async Task<string> NodeIdAsync(string project, string board, string key)
	{
		var result = await Ok("tasks_node_get", new { projectKey = project, board, node = key, bodyLen = 0 });
		return result.StructuredContent!.Value.GetProperty("nodes")[0].GetProperty("node").GetProperty("nodeId").GetString()!;
	}

	public McpClientTool StarTool(string name) => _starTools[name];

	public async ValueTask DisposeAsync()
	{
		foreach (var mcp in _mcps) await mcp.DisposeAsync();
		foreach (var http in _clients) http.Dispose();
		await _factory.DisposeAsync();
	}

	internal static Dictionary<string, object?> ToArgs(object o) =>
		JsonSerializer.Deserialize<Dictionary<string, object?>>(JsonSerializer.Serialize(o))!
			.ToDictionary(kv => kv.Key, kv => (object?)((JsonElement)kv.Value!));

	internal static string Text(CallToolResult result) =>
		string.Concat(result.Content.OfType<TextContentBlock>().Select(c => c.Text));

	internal static IReadOnlyList<string> Required(Tool tool) =>
		tool.InputSchema.TryGetProperty("required", out var required) && required.ValueKind == JsonValueKind.Array
			? required.EnumerateArray().Select(e => e.GetString()!).ToList()
			: [];

	internal static string BoardProp(Tool tool) =>
		tool.InputSchema.GetProperty("properties").GetProperty("board").TryGetProperty("description", out var d)
			? d.GetString() ?? ""
			: "";
}

public sealed class NodeAddressFilterTests : IClassFixture<NodeAddressFilterFixture>
{
	const string Home = NodeAddressFilterFixture.Home;
	const string Other = NodeAddressFilterFixture.Other;

	readonly NodeAddressFilterFixture _fx;
	public NodeAddressFilterTests(NodeAddressFilterFixture fx) => _fx = fx;

	async Task<CallToolResult> ScopedAsync(string tool, object args) =>
		await (await _fx.Scoped.ListToolsAsync()).First(t => t.Name == tool).CallAsync(NodeAddressFilterFixture.ToArgs(args));

	async Task<CallToolResult> StarAsync(string tool, object args) =>
		await _fx.StarTool(tool).CallAsync(NodeAddressFilterFixture.ToArgs(args));

	static string Text(CallToolResult result) => NodeAddressFilterFixture.Text(result);

	// ── the scope gate comes FIRST ─────────────────────────────────────────────────────────────

	// McpNodeAddressFilter sits OUTSIDE McpToolScopeFilter's call gate, so without its own scope check
	// its verdicts would arrive before the refusal a scope-less caller deserves — and they are
	// distinguishable. This is the oracle test: an EXISTING identifier and a NONEXISTENT one must produce
	// the byte-identical scope refusal, and it must name no project or board.
	[Fact]
	public async Task MissingScope_AnswersIdentically_ForAnExistingAndAMissingIdentifier()
	{
		var existing = await _fx.NoScope.CallToolAsync(
			"tasks_node_get", NodeAddressFilterFixture.ToArgs(new { node = _fx.AlphaId, bodyLen = 0 }));
		var missing = await _fx.NoScope.CallToolAsync(
			"tasks_node_get", NodeAddressFilterFixture.ToArgs(new { node = new string('0', 32), bodyLen = 0 }));

		existing.IsError.Should().Be(true);
		missing.IsError.Should().Be(true);
		Text(existing).Should().Be(Text(missing),
			"the refusal must not depend on whether the identifier exists — that difference IS the oracle");
		// The refusal must be the gate's, not this filter's: no project/board name, no ambiguity or
		// not-found verdict. (The envelope's `detail` carries the stack trace, so the check is on the
		// fixture's own identifiers plus this filter's vocabulary, not on the word "work".)
		Text(existing).Should().Contain("lacks required scope")
			.And.NotContain(Home).And.NotContain(Other)
			.And.NotContain("ambiguous").And.NotContain("could not locate").And.NotContain("cap is");
	}

	// ── leg 1: board derivation ────────────────────────────────────────────────────────────────

	// THE headline case from the card: a project-scoped key addresses a node by its NodeId and omits
	// `board`. Before this filter that call died on the binder (`board: missing`).
	[Fact]
	public async Task ScopedKey_NodeIdOnly_DerivesTheBoard()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = _fx.AlphaId, bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		var node = result.StructuredContent!.Value.GetProperty("nodes")[0];
		node.GetProperty("board").GetString().Should().Be("work");
		node.GetProperty("node").GetProperty("key").GetString().Should().Be("alpha");
	}

	// A blank argument is ABSENT (the sibling filter's reading of projectKey, applied to board too).
	[Fact]
	public async Task BlankBoard_IsTreatedAsAbsent_AndDerived()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = _fx.AlphaId, board = "", bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("nodes")[0].GetProperty("board").GetString().Should().Be("work");
	}

	// The same address repeated is ONE lookup: the derivation cost must not grow with a sloppy batch.
	[Fact]
	public async Task RepeatedRefs_DeriveOnce()
	{
		var result = await ScopedAsync("tasks_node_get", new
		{
			nodes = new[] { _fx.AlphaId, _fx.AlphaId, _fx.AlphaId },
			bodyLen = 0,
		});

		result.IsError.Should().NotBe(true, Text(result));
		var nodes = result.StructuredContent!.Value.GetProperty("nodes");
		nodes.GetArrayLength().Should().Be(1);
		nodes[0].GetProperty("board").GetString().Should().Be("work");
	}

	// …and dedup happens BEFORE the cap, so a big batch of the SAME address still derives.
	[Fact]
	public async Task RepeatedRefs_DoNotCountTowardTheCap()
	{
		var result = await ScopedAsync("tasks_node_get", new
		{
			nodes = Enumerable.Repeat(_fx.AlphaId, 200).ToArray(),
			bodyLen = 0,
		});

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("nodes").GetArrayLength().Should().Be(1);
	}

	// A batch of DISTINCT addresses is a listing, not an addressed call: past the cap the filter refuses
	// instead of turning one call into hundreds of scans.
	[Fact]
	public async Task DistinctRefsOverTheCap_AreRefused()
	{
		var ids = Enumerable.Range(0, 200).Select(i => i.ToString("x8").PadLeft(32, '0')).ToArray();

		var result = await ScopedAsync("tasks_node_get", new { nodes = ids, bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("200 distinct identifiers")
			.And.Contain(McpNodeAddressFilter.MaxDerivationIdentifiers.ToString())
			.And.Contain("pass board and projectKey explicitly");
	}

	// A slug is derived the same way, board by board within the authorized project.
	[Fact]
	public async Task ScopedKey_UniqueSlug_DerivesTheBoard()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = "alpha", bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("nodes")[0].GetProperty("board").GetString().Should().Be("work");
	}

	// The same slug on 2 boards of the project is NOT guessable: the call fails closed and names both,
	// instead of answering from whichever board happened to be scanned first.
	[Fact]
	public async Task ScopedKey_AmbiguousSlug_NamesTheCandidateBoards()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = "dup", bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("ambiguous")
			.And.Contain("nahome/work").And.Contain("nahome/spec")
			.And.Contain("NodeId", "the caller is told how to disambiguate");
	}

	// A batch spanning 2+ boards has no single board to inject — fail closed and name them.
	[Fact]
	public async Task NodeGetBatch_SpanningBoards_IsRejected()
	{
		var result = await ScopedAsync("tasks_node_get", new { nodes = new[] { _fx.AlphaId, _fx.DupSpecId }, bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("ambiguous").And.Contain("nahome/work").And.Contain("nahome/spec");
	}

	// ── leg 1: project derivation (the wildcard-key gap) ───────────────────────────────────────

	// A cross-project key with NO DefaultProjectKey: nothing is injected by W2's filter, so the scan
	// over the projects the claim authorizes is what resolves BOTH projectKey and board.
	[Fact]
	public async Task WildcardKeyWithoutDefault_NodeIdInOneAuthorizedProject_IsResolved()
	{
		var result = await StarAsync("tasks_node_get", new { node = _fx.GammaId, bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		var node = result.StructuredContent!.Value.GetProperty("nodes")[0];
		node.GetProperty("board").GetString().Should().Be("work");
		node.GetProperty("node").GetProperty("key").GetString().Should().Be("gamma",
			"the hit is the OTHER project's node — the scan found the one project that owns it");
	}

	// …and when the identifier matches the same board name in two authorized projects, it refuses
	// rather than picking one.
	[Fact]
	public async Task WildcardKey_SlugInTwoAuthorizedProjects_IsAmbiguous()
	{
		var result = await StarAsync("tasks_node_get", new { node = "alpha", bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("ambiguous").And.Contain($"{Home}/work").And.Contain($"{Other}/work");
	}

	// NO EXISTENCE ORACLE: a node that lives in a project the key is NOT authorized for is reported as
	// not-located, and the refusal names neither that project nor its board.
	[Fact]
	public async Task NodeInUnauthorizedProject_IsNotLocated_AndDisclosesNothing()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = _fx.GammaId, bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("could not locate").And.NotContain(Other);
	}

	// An explicitly supplied board is NEVER overwritten by a derived one: alpha lives on `work`, and
	// asking for it on `spec` must stay a miss on `spec` (with projectKey resolved) rather than being
	// silently re-pointed at the board the node actually lives on.
	[Fact]
	public async Task ExplicitBoard_WinsOverDerivation()
	{
		var result = await ScopedAsync("tasks_node_get", new { node = _fx.AlphaId, board = "spec", bodyLen = 0 });

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("spec");
	}

	// An explicit projectKey wins over the wildcard scan: the same slug+board pair exists in BOTH
	// authorized projects, and naming one resolves instead of being called ambiguous.
	[Fact]
	public async Task ExplicitProjectKey_WinsOverTheScan()
	{
		var result = await StarAsync("tasks_node_get", new { projectKey = Other, node = "alpha", bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("nodes")[0].GetProperty("node").GetProperty("title").GetString()
			.Should().Be("Other alpha");
	}

	// ── leg 1: the write verbs ────────────────────────────────────────────────────────────────

	// A comment CREATE addressed by its owner node needs neither projectKey (the scoped key's default
	// supplies it) nor board (derived from the node).
	[Fact]
	public async Task CommentsUpsert_CreateByNodeId_DerivesBoard()
	{
		var result = await ScopedAsync("comments_upsert", new
		{
			items = new[] { new { node = _fx.AlphaId, author = "writer", body = "a comment nobody had to route" } },
		});

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("applied").GetBoolean().Should().BeTrue();
		result.StructuredContent!.Value.GetProperty("added").GetArrayLength().Should().Be(1);
	}

	// A CREATE has no existing node to read a board off — the refusal names the key instead of the
	// binder's opaque `board: missing`.
	[Fact]
	public async Task TasksUpsert_CreateWithoutBoard_NamesTheKeys()
	{
		var result = await ScopedAsync("tasks_upsert", new
		{
			nodes = new[] { new { key = "brandnew", title = "cannot be routed", version = 0 } },
		});

		result.IsError.Should().Be(true);
		Text(result).Should().Contain("board is required to create").And.Contain("brandnew");
	}

	// An EDIT does have an existing node: its slug resolves the board.
	[Fact]
	public async Task TasksUpsert_EditBySlug_DerivesBoard()
	{
		var current = await StarAsync("tasks_node_get", new { projectKey = Home, board = "work", node = "alpha", bodyLen = 0 });
		var version = current.StructuredContent!.Value.GetProperty("nodes")[0]
			.GetProperty("node").GetProperty("version").GetInt64();

		var result = await ScopedAsync("tasks_upsert", new
		{
			nodes = new[] { new { key = "alpha", title = "edited without a board", version } },
		});

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("applied").GetBoolean().Should().BeTrue(Text(result));
		result.StructuredContent!.Value.GetProperty("updated")[0].GetProperty("key").GetString().Should().Be("alpha");
	}

	// ── leg 1: the comment verbs ──────────────────────────────────────────────────────────────

	// A comment id names its project (the `id` form needs no board, and comments_get's own `board` is
	// optional — it scopes the node-ref resolution of the OTHER address form, never a store lookup).
	[Fact]
	public async Task CommentsGet_ById_DerivesTheProject()
	{
		var result = await StarAsync("comments_get", new { id = _fx.CommentId });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("id").GetString().Should().Be(_fx.CommentId);
		result.StructuredContent!.Value.GetProperty("nodeId").GetString().Should().Be(_fx.AlphaId);
	}

	// comments-get-slug-addressing: the `(node, slug)` address form names its project through the NODE,
	// the same leg comments_search uses — so an addressed read by slug needs neither projectKey nor board.
	[Fact]
	public async Task CommentsGet_ByNodeAndSlug_DerivesTheProject()
	{
		var result = await StarAsync("comments_get", new { node = _fx.AlphaId, slug = "fixture-seg" });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("id").GetString().Should().Be(_fx.CommentId);
		result.StructuredContent!.Value.GetProperty("slug").GetString().Should().Be("fixture-seg");
	}

	// comments_search derives the PROJECT only. Its board is optional by design (an absent one means
	// "the whole project"), so injecting one would silently narrow the caller's query — asserted on the
	// span, because the RESULTS cannot tell the two apart when the node happens to live on one board.
	[Fact]
	public async Task CommentsSearch_DerivesTheProject_WithoutInjectingABoard()
	{
		var spans = new List<Activity>();
		using var listener = new ActivityListener
		{
			ShouldListenTo = s => s.Name == PetBoxActivitySources.McpSourceName,
			Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
			ActivityStopped = spans.Add,
		};
		ActivitySource.AddActivityListener(listener);

		var result = await StarAsync("comments_search", new { node = _fx.AlphaId, bodyLen = 0 });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("items").EnumerateArray()
			.Select(i => i.GetProperty("id").GetString())
			.Should().Contain(_fx.CommentId, "the project was derived from the node id");

		var span = spans.Last(a => a.OperationName == "mcp.tool comments_search");
		span.GetTagItem(McpProjectDefaultFilter.InjectedTag).Should().Be(true, "projectKey was derived");
		span.GetTagItem(McpNodeAddressFilter.BoardInjectedTag).Should().BeNull(
			"board must stay ABSENT on comments_search — omitted means the whole project");
	}

	// comments_delete addresses by comment id, so it needs BOTH halves.
	[Fact]
	public async Task CommentsDelete_ById_DerivesProjectAndBoard()
	{
		var created = await StarAsync("comments_upsert", new
		{
			projectKey = Home,
			board = "work",
			items = new[] { new { node = _fx.AlphaId, author = "writer", body = "to be deleted" } },
		});
		var id = created.StructuredContent!.Value.GetProperty("added")[0].GetProperty("id").GetString()!;

		var result = await ScopedAsync("comments_delete", new { id });

		result.IsError.Should().NotBe(true, Text(result));
		result.StructuredContent!.Value.GetProperty("deleted").GetBoolean().Should().BeTrue();
	}

	// ── leg 2: the advertised schema ──────────────────────────────────────────────────────────

	// An ADDRESSED tool whose board is schema-required is served with board optional and a note saying
	// how it is derived.
	[Theory]
	[InlineData("tasks_node_get")]
	[InlineData("tasks_upsert")]
	[InlineData("comments_upsert")]
	[InlineData("comments_delete")]
	public Task AddressedTools_AdvertiseBoardAsOptional_WithANote(string tool)
	{
		var served = _fx.StarTool(tool).ProtocolTool;

		NodeAddressFilterFixture.Required(served).Should().NotContain("board");
		NodeAddressFilterFixture.BoardProp(served).Should().Contain("derives");
		return Task.CompletedTask;
	}

	// comments_search's board was ALREADY optional (an absent board = the whole project). Its semantics
	// and its advertised schema are untouched — no derivation note.
	[Fact]
	public Task CommentsSearch_KeepsItsOwnOptionalBoard_WithNoDerivationNote()
	{
		var served = _fx.StarTool("comments_search").ProtocolTool;

		NodeAddressFilterFixture.Required(served).Should().NotContain("board");
		NodeAddressFilterFixture.BoardProp(served).Should().NotContain("derives");
		return Task.CompletedTask;
	}

	// A tool outside the addressed set keeps its honest required board — there is no identifier to
	// derive one from (both delta verbs are enumerations: no addressee at all).
	[Fact]
	public Task NonAddressedTools_StillRequireBoard()
	{
		NodeAddressFilterFixture.Required(_fx.StarTool("tasks_delta").ProtocolTool).Should().Contain("board");
		NodeAddressFilterFixture.Required(_fx.StarTool("comments_delta").ProtocolTool).Should().Contain("board");
		return Task.CompletedTask;
	}
}
