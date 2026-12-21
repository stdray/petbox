using System.Diagnostics;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using PetBox.Core.Auth;
using PetBox.Core.Data;
using PetBox.Tasks.Contract;

namespace PetBox.Web.Mcp;

// card mcp-node-address-resolves-project-board: an ADDRESSED MCP tool demanded `projectKey` AND
// `board` even when the caller already held an identifier that names exactly one of them —
// `tasks_node_get{node:<32hex>}` failed with `board: missing`. W2's McpProjectDefaultFilter had
// already made projectKey optional for keys with a resolvable project; the BOARD was never derived,
// and a cross-project ("*") key WITHOUT a DefaultProjectKey got no project derivation at all.
//
// So this filter does for the (project, board) PAIR what the sibling does for projectKey alone, on
// the six tools that address ONE existing node or comment:
//
//   leg 1 (tools/call) — derive a missing `board` (and a missing `projectKey`) from the identifier
//                        in the arguments, but only where the tool's own schema says `board` is
//                        REQUIRED (comments_search/comments_get already take an optional board, and
//                        an ABSENT board there is whole-project semantics the handler implements —
//                        the filter keeps its hands off, per the card);
//   leg 2 (tools/list) — advertise exactly that: on the same tools, drop `board` from the schema's
//                        `required` list and say how it is derived.
//
// One schema predicate drives both legs, exactly like the sibling, so the schema a caller is served
// can never promise an omission the call path does not honor.
//
// WHAT IS NEVER TOUCHED
//   * an explicitly supplied projectKey/board ALWAYS wins — derived values are only ever filled in
//     where the argument is ABSENT (a blank string counts as absent, the sibling's reading);
//   * enumerations (tasks_search, tasks_delta, comments_delta) — no addressee, nothing to derive;
//   * relations_* — a relation has TWO ends that may live on different boards, so "the" board of
//     the call does not exist; deriving one would silently drop the other;
//   * create-only verbs — no existing identifier at all.
//
// WHERE IT SITS (Program.cs): right AFTER McpProjectDefaultFilter, so it sees the RESOLVED
// projectKey (an injected default is indistinguishable from an explicit one, which is exactly the
// candidate order this filter promises: explicit projectKey → key default → cross-project scan — a
// HARD PREFERENCE, not a union: the first of those that yields a project is the ONLY one scanned),
// and right BEFORE McpTenantEnforcementFilter, whose authorization must see a projectKey this
// filter supplied. It is INSIDE McpTracingFilter, so the ambient Activity here is the
// `mcp.tool <name>` span the injection markers belong on.
//
// IT IS OUTSIDE McpToolScopeFilter's CALL GATE, which is why it opens by asking the same question the
// gate will: a caller that does not hold the tool's declared scope gets NOTHING from this filter — no
// scan, no injection, no refusal of its own. The verdicts below are deliberately distinguishable
// ("ambiguous — it matches 'project/board'" vs "could not locate …"), so emitting one before the
// scope refusal would turn this filter into an existence oracle for a key with no business asking
// (`McpToolScopeFilter.cs:56-58`: the scope refusal must precede anything that learns about what
// exists).
//
// FAIL-OPEN vs FAIL-CLOSED — the split is deliberate:
//   * a needed SERVICE missing from request.Services (no project catalog, no tasks service, no
//     comment service) → pass through untouched; the call then fails with whatever it failed with
//     before;
//   * AMBIGUITY (the identifier matches 2+ boards/projects) → throw, naming every candidate WITHIN
//     the caller's authorized scope and telling it how to disambiguate. Guessing would silently
//     write to / read from the wrong board — the one outcome this filter exists to prevent;
//   * a MISS with `board` omitted → throw a clear "could not locate …" instead of the binder's
//     `board: missing`. A miss with `board` SUPPLIED keeps today's soft semantics untouched (a
//     tasks_node_get batch drops misses, tasks_upsert reports the key as a conflict).
//
// NO EXISTENCE ORACLE: candidates are only ever projects the caller's own claim authorizes — a
// scoped key scans its own project, a wildcard key the registry, a sandboxOnly key only
// Projects.Sandbox = true. A reference that lives in somebody else's project is reported as
// "could not locate …", with no project or board named.
static class McpNodeAddressFilter
{
	public const string BoardArg = "board";

	// The span tag / self-log marker for a derived board. Same petbox.arg.* namespace as the sibling's
	// petbox.arg.projectKey_injected — which this filter reuses when the PROJECT is what it derived,
	// so there is one marker per injected argument, whichever filter supplied it.
	public const string BoardInjectedTag = "petbox.arg.board_injected";

	const string ProjectKeyArg = McpProjectDefaultFilter.ProjectKeyArg;

	// Derivation costs one identity-leg call — and its per-project connection — per (authorized project ×
	// distinct identifier). Proportional at this scale, but not unbounded: past this many DISTINCT
	// identifiers in ONE call the argument is a batch listing, not an addressed call, and the filter
	// refuses instead of turning one call into hundreds of scans. Only reachable when something is
	// actually missing (a caller who passes projectKey+board is never asked), and only for a caller who
	// HOLDS this tool's scope — the scope check runs first.
	internal const int MaxDerivationIdentifiers = 128;

	// The tools that address ONE existing node or comment: the identifier they carry is the thing the
	// (project, board) pair is read off. Everything else is deliberately outside this set — see the
	// header for the three classes and why each one has no derivable board.
	static readonly HashSet<string> AddressedTools = new(StringComparer.Ordinal)
	{
		"tasks_node_get", "tasks_upsert", "comments_upsert", "comments_search", "comments_get", "comments_delete",
	};

	public static void Register(IMcpRequestFilterBuilder filters)
	{
		filters.AddCallToolFilter(next => async (request, ct) =>
		{
			await InjectAsync(request, ct);
			return await next(request, ct);
		});

		filters.AddListToolsFilter(next => async (request, ct) =>
		{
			var result = await next(request, ct);
			try
			{
				result.Tools = result.Tools.Select(Advertise).ToList();
			}
			catch
			{
				// fail open — never break tools/list over a schema rewrite
			}
			return result;
		});
	}

	// ── leg 1: tools/call ──────────────────────────────────────────────────────────────────────

	// Does the caller hold the scope this tool DECLARES? One source — McpToolScopes.Declared, the same
	// FrozenDictionary the invocation gate and the tools/list trim read — so this filter can never
	// disagree with the gate about what will be refused, and there is no hand-kept tool→scope table to
	// fall behind. False (⇒ abstain) on an UNDECLARED tool and on any error reading the claims: the gate
	// refuses undeclared tools anyway, and abstaining is always the safe direction for a filter that is
	// not the security boundary.
	static bool ScopeSatisfied(ClaimsPrincipal? user, string tool)
	{
		try
		{
			return McpToolScopes.Declared.TryGetValue(tool, out var requirement)
				&& requirement.IsSatisfiedBy(ApiKeyScopes.GrantedSet(user));
		}
		catch
		{
			return false;
		}
	}

	static async ValueTask InjectAsync(RequestContext<CallToolRequestParams> request, CancellationToken ct)
	{
		if (request.Params is not { } p) return;
		if (p.Name is not { Length: > 0 } tool || !AddressedTools.Contains(tool)) return;

		// SCOPE FIRST. McpToolScopeFilter's call gate is INNER to this filter, so a caller without the
		// tool's declared scope would otherwise get this filter's verdicts before the refusal it deserves
		// — and those verdicts are distinguishable ("ambiguous — it matches 'home/work'" vs "could not
		// locate"), which is an existence oracle for a caller that may not even call the tool. So: no
		// scope, no derivation at all. The gate then refuses exactly as it did before this filter existed.
		if (!ScopeSatisfied(request.User, tool)) return;

		// BLANK ≡ ABSENT, before anything else reads the argument — the same reading the sibling filter
		// applies to projectKey. When this filter runs the sibling has already stripped a blank
		// projectKey, so in practice this is about `board:""`; doing both keeps the two args on one rule.
		var args = p.Arguments;
		if (IsBlank(args, ProjectKeyArg)) args = Without(args!, ProjectKeyArg);
		if (IsBlank(args, BoardArg)) args = Without(args!, BoardArg);
		p.Arguments = args;

		Decision decision;
		try
		{
			decision = await DecideAsync(request, tool, args, ct);
		}
		catch
		{
			// fail open — a service that cannot answer degrades to the pre-filter behavior (the binder's
			// own `board: missing`), never to a guess
			return;
		}

		if (decision.Error is { } error) throw new InvalidOperationException(error);
		if (decision.Project is null && decision.Board is null) return;

		var injected = args is null
			? new Dictionary<string, JsonElement>(StringComparer.Ordinal)
			: new Dictionary<string, JsonElement>(args, StringComparer.Ordinal);
		if (decision.Project is { } project) injected[ProjectKeyArg] = JsonSerializer.SerializeToElement(project);
		if (decision.Board is { } board) injected[BoardArg] = JsonSerializer.SerializeToElement(board);
		p.Arguments = injected;

		// The sibling filter has already opened this span (it is registered one line above this one and
		// the SDK nests each registered filter inside the previous), so the markers land on the tool span.
		if (decision.Project is not null) Activity.Current?.SetTag(McpProjectDefaultFilter.InjectedTag, true);
		if (decision.Board is not null) Activity.Current?.SetTag(BoardInjectedTag, true);
	}

	static async Task<Decision> DecideAsync(
		RequestContext<CallToolRequestParams> request, string tool,
		IDictionary<string, JsonElement>? args, CancellationToken ct)
	{
		var project = Text(args, ProjectKeyArg);
		var board = Text(args, BoardArg);
		var needProject = project is null;
		var needBoard = board is null && RequiresBoard(request.Services, tool);
		if (!needProject && !needBoard) return Decision.None;

		// ITasksService, NOT the board store: TasksBoundaryTests forbids every PetBox.Web.Mcp type from
		// touching PetBox.Tasks.Data — the task board is reachable only through the service interface.
		var tasks = request.Services?.GetService<ITasksService>();
		if (tasks is null) return Decision.None;   // no tasks service in this host — fail open

		var candidates = await CandidatesAsync(
			request.User, project, request.Services?.GetService<IProjectCatalog>(), ct);
		if (candidates.Count == 0) return Decision.None;   // nothing authorized to derive from

		return tool switch
		{
			"tasks_node_get" => await NodeGetAsync(args, tasks, candidates, board, needProject, needBoard, ct),
			"tasks_upsert" => await UpsertAsync(args, tasks, candidates, board, needProject, needBoard, ct),
			"comments_upsert" => await CommentsUpsertAsync(request, args, tasks, candidates, board, needProject, needBoard, ct),
			"comments_search" => await CommentsSearchAsync(args, tasks, candidates, board, ct),
			"comments_get" => await CommentsGetAsync(request, args, tasks, candidates, board, ct),
			"comments_delete" => await CommentsDeleteAsync(request, args, tasks, candidates, board, needProject, needBoard, ct),
			_ => Decision.None,
		};
	}

	// Which projects may be asked "is this reference yours?", in the promised order:
	//   explicit projectKey → the key's default project → the projects the CLAIM authorizes.
	// A HARD PREFERENCE, not a union: the first leg that yields a project is the ONLY one that is ever
	// scanned, so a key whose default names a project never sees a same-named node in someone else's
	// project — which is also what makes the ambiguity below containable (2+ hits can only ever come
	// from boards of ONE project, or from the wildcard scan). The third leg is only reached when neither
	// of the first two resolves — for a cross-project ("*") key with no DefaultProjectKey that is every
	// project that has a board, which is the case this card is about. A SCOPED key never enumerates
	// anything: its claim is its project.
	//
	// The scan list is ListTaskProjectKeysAsync, not ListProjectKeysAsync: a project with no board row
	// in core.db cannot hold a node or a comment, and every per-project lookup below opens (and so
	// MIGRATES, and so CREATES) that project's tasks DB. Narrowing the scan to projects that already
	// have a board keeps a read-shaped call from materializing an empty store for every registered
	// project — and is one query instead of one per project.
	static async Task<IReadOnlyList<string>> CandidatesAsync(
		ClaimsPrincipal? user, string? project, IProjectCatalog? catalog, CancellationToken ct)
	{
		if (project is not null) return [project];
		if (ModuleMcp.DefaultProjectOf(user) is { } fallback && !string.IsNullOrWhiteSpace(fallback)) return [fallback];

		var claim = user?.Claims.FirstOrDefault(c => c.Type == ApiKeyAuthenticationHandler.ProjectClaim)?.Value;
		if (string.IsNullOrWhiteSpace(claim)) return [];
		if (claim != ProjectScope.AllProjects) return [claim];
		if (catalog is null) return [];

		var sandboxOnly = user!.Claims.Any(c => c.Type == ApiKeyAuthenticationHandler.SandboxOnlyClaim);
		var all = await catalog.ListTaskProjectKeysAsync(ct);
		var candidates = new List<string>();
		foreach (var candidate in all)
		{
			if (!ProjectScope.Authorizes(claim, candidate)) continue;
			if (sandboxOnly && !await catalog.IsSandboxAsync(candidate, ct)) continue;
			candidates.Add(candidate);
		}
		return candidates;
	}

	// ── the six addressed tools ────────────────────────────────────────────────────────────────

	// tasks_node_get: `node` (one) / `nodes`[] (batch). Both forms, and a mixed call, resolve to the
	// same question — which board(s) do these references live on? One overlap is deliberate: a batch
	// spanning 2+ boards is an ERROR here (fail-closed) even though a batch that simply MISSES keeps
	// the tool's own soft-filter semantics, because a board has to be chosen for the batch as a whole
	// and picking one of two would silently answer for half the ask.
	static async Task<Decision> NodeGetAsync(
		IDictionary<string, JsonElement>? args, ITasksService tasks, IReadOnlyList<string> candidates,
		string? board, bool needProject, bool needBoard, CancellationToken ct)
	{
		var refs = new List<string>();
		if (Text(args, "node") is { } single) refs.Add(single);
		refs.AddRange(Texts(args, "nodes"));
		// Dedup BEFORE anything counts or scans: the tool DEDUPS and preserves order, so the same address
		// repeated three times must cost one lookup — and must not count toward the cap.
		refs = [.. refs.Distinct(StringComparer.Ordinal)];
		if (refs.Count == 0) return Decision.None;   // the tool's own "node or nodes is required"
		if (TooManyToDerive(refs.Count) is { } tooMany) return tooMany;

		var hits = await NodeHitsAsync(tasks, candidates, refs, board, ct);
		if (hits.Count == 0)
			return needBoard ? Decision.Fail(NotFound("node", Quote(refs), candidates)) : Decision.None;
		if (hits.Count > 1)
			return Decision.Fail(Ambiguous("node", hits, "address the node by its 32-hex NodeId or pass board explicitly"));

		return new Decision(needProject ? hits[0].Project : null, needBoard ? hits[0].Board : null, null);
	}

	// tasks_upsert: `nodes`[] items whose `key` is a SLUG (never a NodeId — it is the field the write
	// sets, not a reference). Derivation applies to EDITS and DELETES only: a create (version 0 and no
	// deleted marker) has no existing node to read a board off, so it is refused with a message naming
	// the keys instead of landing somewhere arbitrary. A mixed batch must still agree on ONE board.
	static async Task<Decision> UpsertAsync(
		IDictionary<string, JsonElement>? args, ITasksService tasks, IReadOnlyList<string> candidates,
		string? board, bool needProject, bool needBoard, CancellationToken ct)
	{
		var items = Objects(args, "nodes");
		if (items.Count == 0) return Decision.None;   // the tool's own empty-batch rejection

		var creates = items.Where(i => !Addressed(i)).Select(i => Prop(i, "key")).OfType<string>().ToList();
		if (needBoard && creates.Count > 0) return Decision.Fail(BoardRequiredToCreate(creates));

		var addresses = items.Where(Addressed).Select(i => Prop(i, "key")).OfType<string>().Distinct(StringComparer.Ordinal).ToList();
		if (addresses.Count == 0) return Decision.None;
		if (TooManyToDerive(addresses.Count) is { } tooMany) return tooMany;

		var perItem = new List<(string Address, IReadOnlyList<Hit> Hits)>();
		foreach (var address in addresses)
			perItem.Add((address, await NodeHitsAsync(tasks, candidates, [address], board, ct)));

		return Batch(perItem, candidates, needProject, needBoard, new BatchWording("node", "tasks_upsert", "nodes"));
	}

	// comments_upsert: every item either CREATES against `items[].node` (a node reference) or PATCHES
	// `items[].id` (a COMMENT id — resolved through ICommentService.GetAsync, whose NodeId then names
	// the board). All items must agree on one (project, board); `board` is a top-level argument, so a
	// batch cannot straddle two.
	static async Task<Decision> CommentsUpsertAsync(
		RequestContext<CallToolRequestParams> request, IDictionary<string, JsonElement>? args,
		ITasksService tasks, IReadOnlyList<string> candidates,
		string? board, bool needProject, bool needBoard, CancellationToken ct)
	{
		var items = Objects(args, "items");
		if (items.Count == 0) return Decision.None;

		var comments = request.Services?.GetService<ICommentService>();
		if (items.Any(i => Prop(i, "id") is not null) && comments is null)
			return Decision.None;   // no comment service — fail open

		// The cap is judged over every DISTINCT address the batch carries, BEFORE any scan.
		var distinct = items
			.Select(i => Prop(i, "id") ?? Prop(i, "node"))
			.OfType<string>()
			.Distinct(StringComparer.Ordinal)
			.Count();
		if (TooManyToDerive(distinct) is { } tooMany) return tooMany;

		var perItem = new List<(string Address, IReadOnlyList<Hit> Hits)>();
		foreach (var item in items)
		{
			if (Prop(item, "id") is { } id)
				perItem.Add(($"comment '{id}'", await CommentHitsAsync(comments!, tasks, candidates, id, board, ct)));
			else if (Prop(item, "node") is { } node)
				perItem.Add(($"node '{node}'", await NodeHitsAsync(tasks, candidates, [node], board, ct)));
		}

		return Batch(perItem, candidates, needProject, needBoard, new BatchWording("comment", "comments_upsert", "items"));
	}

	// comments_search: `node` present → the PROJECT only. Its `board` is optional by design (an absent
	// board means whole-project semantics the handler implements), so `needBoard` is already false by
	// the schema gate — this method must never inject one anyway.
	static async Task<Decision> CommentsSearchAsync(
		IDictionary<string, JsonElement>? args, ITasksService tasks, IReadOnlyList<string> candidates,
		string? board, CancellationToken ct)
	{
		var node = Text(args, "node");
		if (node is null) return Decision.None;   // a bare query names no addressee

		var hits = await NodeHitsAsync(tasks, candidates, [node], board, ct);
		var projects = hits.Select(h => h.Project).Distinct(StringComparer.Ordinal).ToList();
		return ProjectOnly("node", node, projects, candidates, hits);
	}

	// comments_get: the PROJECT only — neither address form names a board. The `id` form names its
	// project through the comment row; the `(node, slug)` form (comments-get-slug-addressing) names
	// it through `node`, the same read comments_search does (the slug adds nothing to the question —
	// it lives under that node). The tool's own `board` is optional by design — it scopes the NODE
	// REF resolution, never a store lookup — so `needBoard` is already false by the schema gate and
	// this method must never inject one.
	static async Task<Decision> CommentsGetAsync(
		RequestContext<CallToolRequestParams> request, IDictionary<string, JsonElement>? args,
		ITasksService tasks, IReadOnlyList<string> candidates, string? board, CancellationToken ct)
	{
		if (Text(args, "id") is { } id)
		{
			var comments = request.Services?.GetService<ICommentService>();
			if (comments is null) return Decision.None;

			var projects = new List<string>();
			foreach (var candidate in candidates)
				if (await comments.GetAsync(candidate, id, ct) is not null) projects.Add(candidate);

			return ProjectOnly("comment", id, projects, candidates, []);
		}

		// The `(node, slug)` form: only `node` can name a project. `board`, when the caller sent one,
		// narrows the lookup — it is the board that node slug is meant to resolve on.
		var node = Text(args, "node");
		if (node is null) return Decision.None;   // the tool's own "id or (node, slug) is required"

		var hits = await NodeHitsAsync(tasks, candidates, [node], board, ct);
		var nodeProjects = hits.Select(h => h.Project).Distinct(StringComparer.Ordinal).ToList();
		return ProjectOnly("node", node, nodeProjects, candidates, hits);
	}

	// comments_delete: `id` → project AND board. The comment names its owning NodeId; the board is
	// where that node lives.
	static async Task<Decision> CommentsDeleteAsync(
		RequestContext<CallToolRequestParams> request, IDictionary<string, JsonElement>? args,
		ITasksService tasks, IReadOnlyList<string> candidates,
		string? board, bool needProject, bool needBoard, CancellationToken ct)
	{
		var id = Text(args, "id");
		if (id is null) return Decision.None;
		var comments = request.Services?.GetService<ICommentService>();
		if (comments is null) return Decision.None;

		var hits = await CommentHitsAsync(comments, tasks, candidates, id, board, ct);
		if (hits.Count == 0)
			return needBoard ? Decision.Fail(NotFound("comment", $"'{id}'", candidates)) : Decision.None;
		if (hits.Count > 1)
			return Decision.Fail(Ambiguous("comment", hits, "pass projectKey and board explicitly"));

		return new Decision(needProject ? hits[0].Project : null, needBoard ? hits[0].Board : null, null);
	}

	// ── shared verdicts ────────────────────────────────────────────────────────────────────────

	// One verdict shape for a BATCH: every item contributes the (project, board) hits its own address
	// resolves to, and the batch is only injectable when those collapse to exactly one pair.
	readonly record struct BatchWording(string Noun, string Verb, string Arg);

	// What this filter decided for ONE call: the values to inject (null = the caller's own / the tool's
	// own), or the refusal to raise INSTEAD of letting the binder fail with `board: missing`.
	readonly record struct Decision(string? Project, string? Board, string? Error)
	{
		public static Decision None => new(null, null, null);
		public static Decision Fail(string error) => new(null, null, error);
	}

	static Decision Batch(
		IReadOnlyList<(string Address, IReadOnlyList<Hit> Hits)> perItem, IReadOnlyList<string> candidates,
		bool needProject, bool needBoard, BatchWording wording)
	{
		if (perItem.Count == 0) return Decision.None;

		var all = perItem.SelectMany(x => x.Hits).Distinct().ToList();
		if (all.Count == 0)
			return needBoard
				? Decision.Fail(NotFound(wording.Noun, string.Join(", ", perItem.Select(x => x.Address)), candidates))
				: Decision.None;
		if (all.Count > 1)
			return Decision.Fail(BatchConflict(perItem, wording));

		return new Decision(needProject ? all[0].Project : null, needBoard ? all[0].Board : null, null);
	}

	// The cap, as a verdict: `null` = under it, carry on. Deliberately an ERROR rather than a silent
	// fallback to "no derivation" — the call asked for one and cannot get it, and a caller that never
	// passes board/projectKey would otherwise see the binder's opaque `board: missing` again.
	static Decision? TooManyToDerive(int distinct) =>
		distinct <= MaxDerivationIdentifiers
			? null
			: Decision.Fail(
				$"cannot derive the board/project from {distinct} distinct identifiers (the cap is "
				+ $"{MaxDerivationIdentifiers}) — pass board and projectKey explicitly, or split the call.");

	// A reference that resolves to a PROJECT but whose board must not be derived (comments_search).
	static Decision ProjectOnly(
		string noun, string address, List<string> projects, IReadOnlyList<string> candidates, IReadOnlyList<Hit> hits)
	{
		if (projects.Count == 0) return Decision.Fail(NotFound(noun, $"'{address}'", candidates));
		if (projects.Count > 1)
			return Decision.Fail(hits.Count > 1
				? Ambiguous(noun, hits, "pass projectKey explicitly")
				: Ambiguous(noun, [.. projects.Select(p => new Hit(p, ""))], "pass projectKey explicitly"));
		return new Decision(projects[0], null, null);
	}

	// ── lookups ────────────────────────────────────────────────────────────────────────────────

	readonly record struct Hit(string Project, string Board);

	// Where does `reference` live? ONE service call per (project, reference): the identity leg of the
	// search pipeline resolves BOTH forms (the alias set carries each node's slug AND its NodeId), honors
	// the `onlyBoard` narrowing, ignores terminality (an addressed read does), and answers with every
	// match ordered by board — which is exactly the "0 / 1 / many" verdict this filter needs.
	// Deliberately NOT the board store: PetBox.Web.Mcp may reach the task board only through
	// ITasksService (TasksBoundaryTests).
	static async Task<List<Hit>> NodeHitsAsync(
		ITasksService tasks, IReadOnlyList<string> candidates, IReadOnlyList<string> references,
		string? onlyBoard, CancellationToken ct)
	{
		var hits = new List<Hit>();
		foreach (var project in candidates)
			foreach (var reference in references)
				foreach (var hit in await tasks.ExactIdentifierHitsAsync(project, reference, onlyBoard, ct: ct))
					if (!hits.Contains(new Hit(project, hit.Board)))
						hits.Add(new Hit(project, hit.Board));
		return hits;
	}

	// A COMMENT id names one row in one project's tasks store; its NodeId then names the board — the same
	// identity leg, asked with the resolved NodeId.
	static async Task<List<Hit>> CommentHitsAsync(
		ICommentService comments, ITasksService tasks, IReadOnlyList<string> candidates,
		string id, string? onlyBoard, CancellationToken ct)
	{
		var hits = new List<Hit>();
		foreach (var project in candidates)
		{
			if (await comments.GetAsync(project, id, ct) is not { } comment) continue;
			foreach (var hit in await tasks.ExactIdentifierHitsAsync(project, comment.NodeId, onlyBoard, ct: ct))
				if (!hits.Contains(new Hit(project, hit.Board)))
					hits.Add(new Hit(project, hit.Board));
		}
		return hits;
	}

	// ── messages ──────────────────────────────────────────────────────────────────────────────

	// Deliberately names NO project the caller cannot already see: with several candidates the scope
	// is described, not enumerated, and the identifier is quoted as the caller sent it.
	static string NotFound(string noun, string address, IReadOnlyList<string> candidates) =>
		$"could not locate {noun} {address} in "
		+ (candidates.Count == 1
			? $"project '{candidates[0]}' — pass board explicitly (tasks_board_list lists a project's boards)."
			: "any project/board your key is authorized for — pass projectKey and board explicitly "
			  + "(project_list lists projects, tasks_board_list lists a project's boards).");

	// Every candidate here is inside the caller's authorized scope, so naming them discloses nothing.
	static string Ambiguous(string noun, IReadOnlyList<Hit> hits, string advice) =>
		$"{noun} is ambiguous — it matches {Describe(hits)}. {advice}.";

	// Cross-project batches get their own noun: "the same board name in two projects" and "two boards in
	// one project" fail for different reasons, and the wording has to say which one happened.
	static string BatchConflict(
		IReadOnlyList<(string Address, IReadOnlyList<Hit> Hits)> perItem, BatchWording wording)
	{
		var hits = perItem.SelectMany(x => x.Hits).Distinct().ToList();
		var axis = hits.Select(h => h.Project).Distinct(StringComparer.Ordinal).Count() > 1 ? "project" : "board";
		return $"the batch spans more than one {axis} "
			+ $"({string.Join("; ", perItem.Select(x => $"{x.Address} → {Describe(x.Hits)}"))}) — "
			+ $"a {wording.Verb} call targets ONE {(axis == "project" ? "project and board" : "board")}: `{wording.Arg}` is top-level, "
			+ "not per item. Split the batch by board, or pass board explicitly.";
	}

	static string BoardRequiredToCreate(IReadOnlyList<string> keys) =>
		$"board is required to create: this batch creates {Quote(keys)} and a create has no existing node to read a board from. "
		+ "Pass board explicitly (and projectKey, unless the key is scoped to one project).";

	static string Describe(IReadOnlyList<Hit> hits) =>
		string.Join(", ", hits.Select(h => h.Board.Length == 0 ? $"'{h.Project}'" : $"'{h.Project}/{h.Board}'"));

	static string Quote(IEnumerable<string> values) =>
		string.Join(", ", values.Select(v => $"'{v}'"));

	// ── argument helpers ──────────────────────────────────────────────────────────────────────

	// A present string argument with a real value. A blank string is ABSENT — the resolver's job, the
	// same reading McpProjectDefaultFilter gives projectKey.
	static string? Text(IDictionary<string, JsonElement>? args, string name) =>
		args is not null
		&& args.TryGetValue(name, out var el)
		&& el.ValueKind == JsonValueKind.String
		&& el.GetString() is { } value
		&& !string.IsNullOrWhiteSpace(value)
			? value.Trim()
			: null;

	static List<string> Texts(IDictionary<string, JsonElement>? args, string name)
	{
		if (args is null || !args.TryGetValue(name, out var el) || el.ValueKind != JsonValueKind.Array) return [];
		var values = new List<string>();
		foreach (var item in el.EnumerateArray())
			if (item.ValueKind == JsonValueKind.String && item.GetString() is { } value && !string.IsNullOrWhiteSpace(value))
				values.Add(value.Trim());
		return values;
	}

	static List<JsonElement> Objects(IDictionary<string, JsonElement>? args, string name)
	{
		if (args is null || !args.TryGetValue(name, out var el) || el.ValueKind != JsonValueKind.Array) return [];
		return [.. el.EnumerateArray().Where(i => i.ValueKind == JsonValueKind.Object)];
	}

	// Case-insensitive member lookup on a batch ITEM: the binder matches member names case-insensitively,
	// so a caller that spelled `Version` must not have its address silently ignored here.
	static JsonElement? Member(JsonElement item, string name)
	{
		if (item.ValueKind != JsonValueKind.Object) return null;
		if (item.TryGetProperty(name, out var exact)) return exact;
		foreach (var property in item.EnumerateObject())
			if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
				return property.Value;
		return null;
	}

	static string? Prop(JsonElement item, string name) =>
		Member(item, name) is { ValueKind: JsonValueKind.String } el
		&& el.GetString() is { } value && !string.IsNullOrWhiteSpace(value)
			? value.Trim()
			: null;

	// "This upsert item addresses an EXISTING node" — an edit (version > 0) or a delete. A create can
	// never contribute a board: there is nothing stored yet to read one off.
	static bool Addressed(JsonElement item) =>
		(Member(item, "version") is { ValueKind: JsonValueKind.Number } version && version.TryGetInt64(out var v) && v > 0)
		|| Member(item, "deleted") is { ValueKind: JsonValueKind.True };

	static bool IsBlank(IDictionary<string, JsonElement>? args, string name) =>
		args is not null
		&& args.TryGetValue(name, out var el)
		&& el.ValueKind == JsonValueKind.String
		&& string.IsNullOrWhiteSpace(el.GetString());

	static Dictionary<string, JsonElement> Without(IDictionary<string, JsonElement> args, string key)
	{
		var copy = new Dictionary<string, JsonElement>(args, StringComparer.Ordinal);
		copy.Remove(key);
		return copy;
	}

	// Does THIS tool's own input schema list `board` as `required`? The same gate the sibling filter uses
	// for projectKey, read from the canonical ToolCollection the server registers tools into — so a tool
	// whose board turns optional leaves coverage the day it changes, and comments_search/comments_get
	// (optional board, whole-project semantics) are outside it by construction.
	internal static bool RequiresBoard(IServiceProvider? services, string? tool) =>
		McpProjectDefaultFilter.Schema(services, tool) is { } schema && RequiresBoard(schema);

	public static bool RequiresBoard(JsonElement schema) =>
		schema.ValueKind == JsonValueKind.Object
		&& schema.TryGetProperty("required", out var required)
		&& required.ValueKind == JsonValueKind.Array
		&& required.EnumerateArray().Any(e => e.ValueKind == JsonValueKind.String && e.GetString() == BoardArg);

	// ── leg 2: tools/list ──────────────────────────────────────────────────────────────────────

	// The per-caller schema: an ADDRESSED tool whose board is required is served as a clone whose board
	// is optional and says how it is derived. Every other tool is served as-is (reference-equal; the
	// canonical ToolCollection is never mutated), and comments_search/comments_get keep their own
	// already-optional board with no note — their omitted board means "the whole project", not "derive it".
	static Tool Advertise(Tool tool)
	{
		if (tool.Name is not { } name || !AddressedTools.Contains(name)) return tool;
		if (!RequiresBoard(tool.InputSchema)) return tool;
		if (JsonNode.Parse(tool.InputSchema.GetRawText()) is not JsonObject schema) return tool;

		if (schema["required"] is JsonArray required)
		{
			for (var i = required.Count - 1; i >= 0; i--)
				if (required[i]?.GetValue<string>() == BoardArg)
					required.RemoveAt(i);
			if (required.Count == 0) schema.Remove("required");
		}

		if (schema["properties"] is JsonObject properties && properties[BoardArg] is JsonObject property)
			property["description"] = Note(property["description"]?.GetValue<string>());

		return new Tool
		{
			Name = tool.Name,
			Title = tool.Title,
			Description = tool.Description,
			InputSchema = JsonSerializer.SerializeToElement(schema),
			OutputSchema = tool.OutputSchema,
			Annotations = tool.Annotations,
			Icons = tool.Icons,
			Meta = tool.Meta,
		};
	}

	static string Note(string? description)
	{
		const string note =
			"Optional when the node/comment reference in this call resolves to exactly one board — the server derives "
			+ "it. An unresolved or ambiguous reference is an error naming the candidates; passing board explicitly "
			+ "always wins.";
		return string.IsNullOrWhiteSpace(description) ? note : $"{description.TrimEnd()} {note}";
	}
}
