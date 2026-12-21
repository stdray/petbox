using System.Security.Claims;
using LinqToDB;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using PetBox.Core.Data;
using PetBox.Core.Features;
using PetBox.Core.Models;
using PetBox.Core.Settings;
using PetBox.Tasks.Contract;
using PetBox.Tasks.Data;
using PetBox.Tasks.Services;
using PetBox.Web.Mcp;
using PetBox.Web.Mcp.Contract;

namespace PetBox.Tests.Mcp;

// The two things work `comment-slug-and-refs` adds to the MCP comments surface, exercised through
// the adapter (the door an agent actually uses):
//   * `slug` on comments_upsert — the ONLY write door for a comment's human-readable address;
//   * `includeUrl` on comments_get / comments_search — the field the client report named as missing
//     ("comments_search and comments_get return id, nodeId, author, tags, version — but no url,
//     unlike nodes"), so a segmented document can quote a link to its own segment.
public sealed class CommentSlugAndUrlToolTests : IDisposable
{
	const string Proj = "proj";
	const string Board = "work";

	readonly string _dir;
	readonly PetBoxDb _db;
	readonly ScopedDbFactory<TasksDb> _factory;
	readonly TaskBoardStore _store;
	readonly TasksService _tasks;
	readonly CommentService _comments;

	public CommentSlugAndUrlToolTests()
	{
		_dir = Path.Combine(Path.GetTempPath(), "petbox-comment-slug-mcp-" + Guid.NewGuid().ToString("N"));
		Directory.CreateDirectory(_dir);
		var cs = $"Data Source={Path.Combine(_dir, "petbox.db")}";
		TestSchema.Core(cs);
		_db = new PetBoxDb(PetBoxDb.CreateOptions(cs));
		_db.Insert(new Project { Key = Proj, WorkspaceKey = "ws", Name = "P", Description = "" });
		_factory = new ScopedDbFactory<TasksDb>(Path.Combine(_dir, "tasks"), Scope.Project,
			c => new TasksDb(TasksDb.CreateOptions(c)), TestSchema.Tasks);
		_store = new TaskBoardStore(_db.Factory(), _factory);
		_comments = new CommentService(_factory);
		_tasks = new TasksService(_store, new RelationStore(_factory), new TagStore(_factory), _comments);
	}

	public void Dispose()
	{
		_db.Dispose();
		_factory.DisposeAsync().AsTask().GetAwaiter().GetResult();
		TestDirs.CleanupOrDefer(_dir);
	}

	static FeatureFlags Flags() =>
		new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
		{ ["Features:Tasks"] = "true" }).Build());

	// A request context with a real scheme+host: `includeUrl` builds an ABSOLUTE url off the current
	// request, exactly as tasks_node_get's does, so a context without one would silently answer null.
	static IHttpContextAccessor Http()
	{
		var identity = new ClaimsIdentity([new Claim("project", Proj), new Claim("scopes", "tasks:read,tasks:write")], "test");
		var ctx = new DefaultHttpContext
		{
			RequestServices = TestProjectCatalog.Services,
			User = new ClaimsPrincipal(identity),
		};
		ctx.Request.Scheme = "https";
		ctx.Request.Host = new HostString("box.example");
		return new HttpContextAccessor { HttpContext = ctx };
	}

	async Task<string> NodeAsync(string key)
	{
		await _tasks.UpsertAsync(Proj, Board, [new NodePatch { Key = key, Title = "T", Body = "b" }]);
		return (await _tasks.GetNodeBySlugAsync(Proj, Board, key))!.Node.NodeId;
	}

	Task<CommentsUpsertResult> Upsert(IHttpContextAccessor http, params CommentItemInput[] items) =>
		CommentTools.UpsertAsync(http, Flags(), _comments, _tasks, Proj, Board, items);

	Task<CommentsUpsertResult> UpsertOn(IHttpContextAccessor http, string board, params CommentItemInput[] items) =>
		CommentTools.UpsertAsync(http, Flags(), _comments, _tasks, Proj, board, items);

	async Task<string> NodeOnAsync(string board, string key)
	{
		await _tasks.UpsertAsync(Proj, board, [new NodePatch { Key = key, Title = "T", Body = "b" }]);
		return (await _tasks.GetNodeBySlugAsync(Proj, board, key))!.Node.NodeId;
	}

	[Fact]
	public async Task Upsert_CarriesTheSlug_ThroughTheAdapter_AndEchoesIt()
	{
		var http = Http();
		var node = await NodeAsync("the-article");

		var r = await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" });

		r.Applied.Should().BeTrue();
		r.Added.Single().Slug.Should().Be("part-04");
		(await _comments.ListForNodeAsync(Proj, Board, node)).Single().Slug.Should().Be("part-04");
	}

	[Fact]
	public async Task Get_WithIncludeUrl_ReturnsAnAbsolutePermalink_AnchoredOnTheComment()
	{
		var http = Http();
		await NodeAsync("the-article");
		var created = await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" });
		var id = created.Added.Single().Id;
		var nodeId = created.Added.Single().NodeId;

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id, includeUrl: true);

		got.Url.Should().Be($"https://box.example/ui/ws/{Proj}/tasks/node/{nodeId}#comment-{id}");
		got.Slug.Should().Be("part-04");
	}

	[Fact]
	public async Task Get_WithoutIncludeUrl_OmitsTheUrl_LikeEveryOtherOptInField()
	{
		var http = Http();
		await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment" }))
			.Added.Single().Id;

		(await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id)).Url.Should().BeNull();
	}

	[Fact]
	public async Task Search_WithIncludeUrl_PutsAPermalinkOnEveryRow()
	{
		var http = Http();
		await NodeAsync("the-article");
		await Upsert(http,
			new CommentItemInput { Node = "the-article", Author = "alice", Body = "one", Slug = "part-one" },
			new CommentItemInput { Node = "the-article", Author = "bob", Body = "two" });

		var list = await CommentTools.SearchAsync(http, Flags(), _comments, _tasks, Proj,
			board: Board, node: "the-article", includeUrl: true);

		list.Items.Should().HaveCount(2);
		list.Items.Should().OnlyContain(c => c.Url!.StartsWith("https://box.example/ui/ws/") && c.Url.Contains("#comment-"));
		list.Items.Should().Contain(c => c.Slug == "part-one")
			.And.Contain(c => c.Slug == null, "a comment without an address is a normal row, not an omission");
	}

	// ── work comments-get-slug-addressing: comments_get by the (node, slug) address form ───────

	// The address a body quotes — `[[#slug]]` plus the node the thread hangs under — reads the
	// comment WITHOUT a search and a manual match: `node` is the uniform node reference (a slug key
	// here, the 32-hex NodeId in the next test), `slug` the comment's address inside that node.
	[Fact]
	public async Task Get_BySlugKeyAndSlug_ReadsTheCommentWithoutSearching()
	{
		var http = Http();
		var node = await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "the-article", slug: "part-04");

		got.Id.Should().Be(id, "the SAME comment the id form returns, reached by its other address");
		got.NodeId.Should().Be(node);
		got.Slug.Should().Be("part-04");
		got.Body.Should().Be("segment");
	}

	[Fact]
	public async Task Get_ByNodeIdAndSlug_ResolvesTheSameComment()
	{
		var http = Http();
		var node = await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: node, slug: "part-04");

		got.Id.Should().Be(id);
		got.Slug.Should().Be("part-04");
	}

	// The slug is normalized exactly as a write normalized it (CommentSlug.Validate: trim + lowercase),
	// so the spelling a body quotes in `[[#My-Slug]]` reaches the row stored as `my-slug`.
	[Fact]
	public async Task Get_BySlug_NormalizesCaseAndWhitespaceLikeAWrite()
	{
		var http = Http();
		await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "the-article", slug: "  PART-04  ");

		got.Id.Should().Be(id);
		got.Slug.Should().Be("part-04");
	}

	// A slug is unique WITHIN its owning node, not across the project: two nodes on two boards may
	// each carry a `dup`, and an omitted `board` then makes the NODE ref ambiguous — the resolver's
	// own error, naming the boards, exactly as comments_search answers it.
	[Fact]
	public async Task Get_AmbiguousNodeSlug_WithoutBoard_IsTheResolversErrorNamingTheBoards()
	{
		var http = Http();
		await NodeOnAsync("work", "dup");
		await NodeOnAsync("other", "dup");

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "dup", slug: "part-04");

		(await act.Should().ThrowAsync<ArgumentException>())
			.WithMessage("*ambiguous slug 'dup'*boards: [other, work]*pass the node's NodeId instead*");
	}

	[Fact]
	public async Task Get_AmbiguousNodeSlug_WithBoard_ResolvesOnThatBoard()
	{
		var http = Http();
		await NodeOnAsync("work", "dup");
		var otherNode = await NodeOnAsync("other", "dup");
		var onOther = (await UpsertOn(http, "other",
				new CommentItemInput { Node = "dup", Author = "bob", Body = "the other board's segment", Slug = "part-04" }))
			.Added.Single().Id;
		// The same slug under the SAME-NAMED node on the other board: the board is what picks one.
		await UpsertOn(http, "work", new CommentItemInput { Node = "dup", Author = "alice", Body = "work's own segment", Slug = "part-04" });

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "dup", slug: "part-04", board: "other");

		got.Id.Should().Be(onOther);
		got.NodeId.Should().Be(otherNode);
		got.Body.Should().Be("the other board's segment");
	}

	// Neither form is a REQUEST error naming the alternatives — never the not-found answer a caller
	// who forgot to address anything would otherwise be left to guess at.
	[Fact]
	public async Task Get_WithNeitherForm_IsRefusedNamingTheAlternatives()
	{
		var http = Http();
		await NodeAsync("the-article");

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj);

		(await act.Should().ThrowAsync<ArgumentException>())
			.WithMessage("*needs an address*`id`*`node` + `slug`*");
	}

	[Fact]
	public async Task Get_WithBothForms_IsRefusedNamingTheAlternatives()
	{
		var http = Http();
		await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: id, node: "the-article", slug: "part-04");

		(await act.Should().ThrowAsync<ArgumentException>())
			.WithMessage("*ONE address form*`id`*`node` + `slug`*not both*");
	}

	[Theory]
	[InlineData("the-article", null, "node")]
	[InlineData(null, "part-04", "slug")]
	public async Task Get_WithHalfASlugPair_IsRefusedNamingTheHalfItGot(string? node, string? slug, string sent)
	{
		var http = Http();
		await NodeAsync("the-article");
		await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" });

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: node, slug: slug);

		(await act.Should().ThrowAsync<ArgumentException>())
			.WithMessage($"*needs BOTH `node` and `slug` — got only `{sent}`*");
	}

	// No soft read here: comments_get answers a miss as an ERROR (as it always did for an id), never
	// as an empty result — that is comments_search's contract, not this verb's.
	[Fact]
	public async Task Get_UnknownSlug_IsAnError_NotAnEmptyAnswer()
	{
		var http = Http();
		await NodeAsync("the-article");
		await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" });

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "the-article", slug: "no-such-slug");

		(await act.Should().ThrowAsync<InvalidOperationException>())
			.WithMessage("*no active comment with slug 'no-such-slug' under node 'the-article'*");
	}

	[Fact]
	public async Task Get_UnknownNode_IsAnError()
	{
		var http = Http();

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "no-such-node", slug: "part-04");

		(await act.Should().ThrowAsync<ArgumentException>())
			.WithMessage("*node 'no-such-node' does not match any active node*");
	}

	// A deleted comment's address stops resolving — the row is still in the store (soft delete), so
	// this is the ActiveTo guard doing its work, not an accident of a hard delete.
	[Fact]
	public async Task Get_BySlug_StopsResolvingOnceTheCommentIsDeleted()
	{
		var http = Http();
		await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;
		await CommentTools.DeleteAsync(http, Flags(), _comments, Proj, Board, id);

		var act = () => CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "the-article", slug: "part-04");

		await act.Should().ThrowAsync<InvalidOperationException>();
	}

	// `includeUrl` is unchanged by the new address form: the permalink is still the owner node's page
	// plus the `#comment-{id}` anchor the board renders — a slug never replaces that anchor.
	[Fact]
	public async Task Get_BySlug_WithIncludeUrl_StillAnchorsOnTheCommentId()
	{
		var http = Http();
		await NodeAsync("the-article");
		var id = (await Upsert(http, new CommentItemInput { Node = "the-article", Author = "alice", Body = "segment", Slug = "part-04" }))
			.Added.Single().Id;

		var got = await CommentTools.GetAsync(http, Flags(), _comments, _tasks, Proj, id: null, node: "the-article", slug: "part-04", includeUrl: true);

		got.Url.Should().EndWith($"#comment-{id}");
	}
}
