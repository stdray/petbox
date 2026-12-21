using System.Globalization;
using System.ComponentModel;
using ModelContextProtocol.Server;
using PetBox.Core.Auth;
using PetBox.Core.Contract;
using PetBox.Core.Features;
using PetBox.Tasks.Contract;
using PetBox.Web.Mcp.Contract;

namespace PetBox.Web.Mcp;

// MCP surface for node comments: a generic, editable, tree-structured discussion thread
// under any task node (idea/task/spec/…). Comments are NOT task nodes — they never appear
// in tasks_search / the workflow / delivery. Tree via parentId; tags are OPEN (e.g.
// `artifact:<slug>` marks a key deliberation artifact). Scopes: tasks:read / tasks:write.
// Feature: Tasks. Reaches the module only through the boundary doors: ICommentService for
// the thread itself, ITasksService to resolve the uniform slug-or-NodeId node ref (a slug
// resolves on the given board — comments are board-scoped, unlike relations).
//
// The comments family is on the uniform-entity-verbs matrix, mirroring tasks/memory:
//   comments_upsert (batch write) · comments_search (list = search without q) ·
//   comments_delta (cursor/catch-up) · comments_get (addressed single read) · comments_delete.
//
// Tools throw on a failed Assert* (or a business-rule reject, e.g. deleting a comment with
// replies); McpErrorEnvelopeFilter renders the exception as the structured {error} body.
// TENANT DECLARATION (spec authz-scope-declaration): the `projectKey` ARGUMENT, for all five verbs.
// Manual coverage was already complete (five AssertProject calls, one per verb, all against the same
// ProjectScope the decision point uses), so enforcement changes no allow/deny outcome — only that the
// refusal now precedes the feature gate, the node-ref resolution and the tool body. Those five calls
// are removed here; the tasks:read / tasks:write scope guards stay (a different axis).
[McpServerToolType]
[TenantFrom(TenantSource.Argument, "projectKey")]
public static class CommentTools
{
	[RequiresScope(ApiKeyScopes.TasksWrite)]
	[McpServerTool(Name = "comments_upsert", Title = "Upsert node comments", UseStructuredContent = true, OutputSchemaType = typeof(CommentsUpsertResult))]
	[Description("""
		Batch declarative upsert of node comments (uniform-entity-verbs). Each item: {id?, node?,
		parentId?, author?, body?, tags?, version?}. `id` ABSENT ⇒ CREATE (needs node + author +
		body; parentId = a COMMENT id, NOT a node ref, makes it a reply); `id` PRESENT ⇒ PATCH —
		`body` follows the same omitted-stays-unchanged contract as `tags`/`slug`: omit it to leave
		the text as-is (e.g. a slug-only or tags-only patch), send it to replace the whole body.
		When `tags` is given it replaces the WHOLE tag set — `tags:[]` CLEARS it, omit `tags` to leave it as-is
		— under a `version` WATERMARK (a stale baseline ⇒ conflict, never clobber;
		version:0 = new, exactly like tasks_upsert). A PATCH that changes NOTHING at all (no
		body/fragment/bodyRef/tags/slug) is refused with a clear message rather than a silent no-op.
		`body` is GFM markdown — `##` headings and REAL newlines, NOT
		literal `\n`, NOT `==headings==`. `applied` is the SINGLE source of truth — false = nothing
		written, see conflicts[]. Requires tasks:write.
		`board` is TOP-LEVEL (one board per call, never per item) and may be omitted when the
		items' `node`/`id` references resolve unambiguously for this key — the server derives the
		board (and projectKey, if the key spans projects). Every item must agree on ONE board; an
		ambiguous or unresolved batch is an error naming the candidates, and passing board
		explicitly always wins.
		`slug` is an OPTIONAL human-readable address for the comment, unique WITHIN ITS OWNING NODE
		(not globally): it is what lets a body write `[[#slug]]` and get a link that survives a
		reorder — a position never does. Shape `[a-z][a-z0-9_-]{0,99}`. WRITE-ONCE: a comment that
		already carries one refuses a different slug and refuses a clear, through conflicts[] —
		re-pointing an address would silently turn every `[[#slug]]` mention of it into plain text.
		`fragment` is a POINT edit of `body`: a list of {old, new} applied IN ORDER to the CURRENT
		text, so the call costs the size of the CHANGE, not the size of the whole body. Mutually
		exclusive with `body`. Each `old` must occur EXACTLY once — zero matches or two or more
		REFUSE the write through conflicts[] (never a first-match guess, never a partial apply),
		and a list is all-or-nothing. `new` is required; send "" to delete the matched text.
		PATCH only — a create (no id) has no current text for `old` to match.
		""" + "\n\t\t" + ModuleMcp.SizeGuidanceText + """

		[[full]]
		Batch declarative upsert of node comments (a discussion thread separate from the plan) —
		the uniform write verb that replaced comments_create + comments_edit. `items` is a JSON
		array — it must be non-empty; an empty array is REJECTED ("'items': empty batch — nothing
		to write"), never a silent no-op. Each item is one of:
		  • CREATE — `id` absent/null. Requires `node` (the owner node, given as a node reference —
		    its slug key on `board` or its 32-hex NodeId, both accepted) and `author`. `parentId`
		    is a COMMENT id, NOT a node reference: it makes the item a
		    REPLY — it must be an active comment under the SAME node, else the batch is rejected.
		  • PATCH — `id` present (an existing comment id). `body` is OPTIONAL here (unlike on
		    CREATE): omit it to leave the text unchanged (a slug-only or tags-only patch), send it
		    to replace the whole body — a blank/whitespace string is refused, never treated as a
		    clear. When `tags` is given, replaces the tag set (omitted `tags` leaves it as-is). A
		    patch carrying none of body/fragment/bodyRef/tags/slug is refused outright rather than
		    silently landing as a no-op. You cannot re-parent in v1.
		`version` is the WATERMARK baseline for a PATCH: pass the board's comment `currentVersion`
		from your last read OR the comment's own version — both valid; 0 = a new comment. A stale
		baseline (the comment moved on) returns a conflict instead of clobbering.
		`tags` are OPEN strings (the convention `artifact:<slug>` flags a key deliberation artifact,
		e.g. `artifact:spec_plan`). `body` renders as GFM markdown — use `##` headings and real
		newlines (NOT `\n` literals, NOT `==headings==`).
		ATOMIC batch: any conflict aborts the WHOLE call (nothing is written) — mirrors tasks_upsert.
		Returns { applied, currentVersion, added[], updated[], removed[], conflicts[] }. `applied`
		is the SINGLE source of truth: FALSE = nothing written (conflicts[] carry each rejected id's
		baseline vs active version; added/updated EMPTY). When TRUE, added/updated carry this call's
		created/edited comments (id, node, parentId, author, tags, version); `body` follows the
		uniform bodyLen knob (omitted here = NO body, a compact ack). `currentVersion` is the board's
		comment cursor — pass it to comments_delta as `sinceVersion` for the full delta. To delete a
		comment use comments_delete (delete is not folded into upsert).
		`idempotencyKey` (optional, CREATE only, card write-verbs-retry-safety-gap): a caller-chosen
		retry token. A create normally mints a random id, so a caller retrying a lost response has
		nothing to CAS against; with idempotencyKey the id is DERIVED from (board, node,
		idempotencyKey), so retrying the SAME create with the SAME idempotencyKey and IDENTICAL
		content is a safe no-op (no duplicate comment); reusing it with DIFFERENT content is
		refused via conflicts[]. Omit it and every create is unconditional, exactly as before.
		`warning` (optional) is set when an APPLIED call's request payload was large enough to
		risk the client-side truncation described above — informational, never a refusal (the
		write already landed); omitted the rest of the time. Requires tasks:write.
		""")]
	public static async Task<CommentsUpsertResult> UpsertAsync(
		IHttpContextAccessor http, FeatureFlags features, ICommentService comments, ITasksService tasks,
		string projectKey, string board,
		[Description("Array of comment items: { id? (omit to CREATE), node? (the owner node — a node reference: its slug key or its 32-hex NodeId, both accepted; required to create), parentId? (a COMMENT id = reply, NOT a node reference), author? (required to create), body? (required on CREATE; on a PATCH, omit it to leave the current text unchanged — e.g. a slug-only or tags-only patch — a blank/whitespace string is refused, never treated as a clear), bodyRef? (a blob reference from POST /api/blobs/{projectKey} — its text BECOMES this comment's body; for a body already on disk as a file, OR for body text you are composing right now: write it to a file first, then POST it and pass the ref here (the required path for long or non-ASCII text — see the sizing guidance above); mutually exclusive with body and fragment, sending two is a refusal in conflicts[]), tags? (array of strings), version? (watermark for a PATCH; 0 = new), slug? (the comment's human-readable address within its owning node — unique there, shaped [a-z][a-z0-9_-]{0,99}, WRITE-ONCE once set; omit to leave a create without one and a patch as it is) , idempotencyKey? (CREATE only — a caller-chosen retry token; see the full description) }. A PATCH carrying none of body/fragment/bodyRef/tags/slug is refused rather than landing as a silent no-op. A response row's `nodeId` is a valid `node` on a later call — reading and writing address the same owner node, just under the response-only `NodeId` suffix convention.")] CommentItemInput[] items,
		[Description("Body length knob (uniform contract): omitted = NO body (the compact ack default); 0 = no body; N>0 = the first N chars (\"…\" when cut); -1 = the full body.")] int? bodyLen = null,
		[Description("Batch policy. TRUE (default) = ATOMIC: any conflict/refusal aborts the WHOLE call, nothing is written. FALSE = PARTIAL apply (explicit opt-in): valid items LAND, each refused item comes back in conflicts[] with its own reason — a STALE baseline is then a refusal of THAT ITEM, not of the call. A parentId must address an already-active comment (no intra-batch forward reference), so nothing cascades: every item is independent. A rejected CREATE has no id yet — its conflict is keyed by the item's position (\"#0\", \"#1\", …).")] bool atomic = true,
		CancellationToken ct = default)
	{
		ModuleMcp.AssertFeature(features, Feature.Tasks);
		// An empty batch is almost always a client bug (a filter emptied the list, the call still
		// went out) — reject it instead of silently no-opping. `items` maps 1:1 into parsed comment
		// items below (nothing is filtered out), so the raw array length IS the effective batch size.
		if (items.Length == 0)
			throw new ArgumentException("'items': empty batch — nothing to write");

		// Resolve each CREATE item's node ref (slug on `board` → 32-hex NodeId) at the adapter, so
		// the service stays free of ITasksService (comments never leak into tasks_search).
		// work/write-body-by-reference: every DISTINCT `bodyRef` in the batch is looked up ONCE, here
		// in the adapter, because the decision needs the caller's claims (see McpBodyRefs). The
		// service is handed verdicts, and words the refusals into conflicts[] beside the fragment
		// ones. Nothing is CONSUMED yet — that happens below, and only for items that landed.
		var bodyRefs = await McpBodyRefs.ResolveAsync(http, items.Select(i => i.BodyRef), ct);

		var parsed = new List<CommentItem>(items.Length);
		foreach (var i in items)
		{
			// The body/fragment choice is judged in the SERVICE, not here: it needs the current
			// row (a fragment is only meaningful against existing text) and its refusal must ride
			// conflicts[], which the adapter cannot produce. So the adapter no longer demands a
			// body — it forwards both fields and lets the merge decide.
			string? node = null;
			if (string.IsNullOrEmpty(i.Id))
			{
				if (string.IsNullOrWhiteSpace(i.Node)) throw new ArgumentException("a new comment (no id) needs node");
				node = await tasks.ResolveNodeRefAsync(projectKey, i.Node!, board, ct);
			}
			parsed.Add(new CommentItem(i.Id, node, i.ParentId, i.Author, i.Body, i.Tags, i.Version,
				FragmentEditDto.ToCore(i.Fragment), bodyRefs.For(i.BodyRef), i.Slug, i.IdempotencyKey));
		}

		var r = await comments.UpsertAsync(projectKey, board, parsed, atomic, ct);

		// ONE-SHOT, spent only on what actually landed. An item is "landed" when the call applied at
		// all AND that item is not among the conflicts — keyed by its id for a PATCH and by its
		// position for a CREATE, which is exactly how CommentService names a refused item. A blob
		// behind a REFUSED item deliberately survives, so the caller can fix the version watermark
		// and retry with the SAME ref instead of re-uploading — re-uploading on every CAS retry
		// would reintroduce, at the retry, the double payment this mechanism exists to abolish.
		if (!bodyRefs.IsEmpty)
		{
			var refused = r.Conflicts.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
			await bodyRefs.ConsumeAsync(items
				.Where((it, i) => r.Applied && !refused.Contains(it.Id ?? "") && !refused.Contains($"#{i}"))
				.Select(it => it.BodyRef), ct);
		}
		// card size-warning-not-wired-to-write-verbs, mirroring MemoryTools.UpsertAsync point 4:
		// only warn about size on a write that actually landed — a refused/conflicted call already
		// has its own signal (conflicts[]).
		var warning = r.Applied ? ModuleMcp.SizeWarningOrNull(http) : null;
		return new CommentsUpsertResult(
			r.Applied, r.CurrentVersion,
			r.Added.Select(c => Shape(c, bodyLen, ModuleMcp.NoBody)).ToList(),
			r.Updated.Select(c => Shape(c, bodyLen, ModuleMcp.NoBody)).ToList(),
			[],
			r.Conflicts,
			warning);
	}

	[RequiresScope(ApiKeyScopes.TasksRead)]
	[McpServerTool(Name = "comments_search", Title = "Read node comments (list + search)", ReadOnly = true, UseStructuredContent = true, OutputSchemaType = typeof(CommentsSearchResult))]
	[Description("THE comment read verb — one tool for LISTING (no `q`) and SEARCH (`q`). Without `q`: a deterministic chronological list of active comments, optionally scoped to one `board` and/or one `node` (a node reference — a slug key or a 32-hex NodeId, both accepted). With `q`: a lexical FTS relevance SELECTION over comment bodies in the same scope, NOT an enumeration (semantic isn't wired for comments yet, so a query runs on the lexical floor — `retrievers` reports semantic:false). Bodies follow the uniform bodyLen knob (omitted = a ~240-char snippet in BOTH modes, listing and `q` alike; fetch one full comment with comments_get). Hard ~30k-char output budget: overflow rows are prefix-cut + flagged (truncated/omitted/hint). PAGING: when rows were withheld - by `limit` or by the budget - the response carries `nextCursor`; pass it back as `cursor` with q/board/node UNCHANGED to continue (`limit`/`bodyLen`/`includeUrl` may vary). Listing is chronological (created, id) and keyset-paged; with `q` the ranked pool is walked and `stop` says why it ended: \"more\" | \"exhausted\" | \"pool-boundary\" (ranking looked only `poolLimit` deep - narrow the read; there is no further page). A ranking that moved between pages ends the walk with an explaining error: start over. `includeUrl` adds an absolute `url` per row — the owner node's page plus this comment's `#comment-{id}` anchor — the same affordance tasks_search has; `slug` (when the comment has one) is its human-readable address within that node. Tracking changes since a known version cursor (added/updated/removed, including tombstones this search cannot show)? Use comments_delta instead — it's the way to enumerate a board's comments incrementally. Requires tasks:read.\n\nCost — your context pays it. Same query, same rows: bodyLen:0 = 1x, the default snippet ~1.5-2x, bodyLen:-1 ~3x+ and unbounded per row — a single long comment can add thousands of chars on its own.\nCheap path: search with bodyLen:0, read the row identities, then comments_get the 1-3 comments you actually need. Use -1 only when you already know the ids and there are few.\nPulling full bodies across a wide limit \"just in case\" is the most expensive habit available here: it routinely spends a third of the response budget on text you will not read.")]
	public static async Task<CommentsSearchResult> SearchAsync(
		IHttpContextAccessor http, FeatureFlags features, ICommentService comments, ITasksService tasks,
		string projectKey,
		[LogArg(LogArgMode.Presence)][Description("Search query. Omit for a deterministic chronological listing (list = search without q).")] string? q = null,
		[Description("Scope to one board. Omit = the whole project.")] string? board = null,
		[Description("Scope to one owner node: a node reference — its slug key or its 32-hex NodeId (both accepted). The slug resolves on `board` when `board` is given; when `board` is omitted it resolves PROJECT-WIDE and must be unambiguous (2+ boards sharing the slug is an error naming them — pass the NodeId then). A node that matches nothing → an empty result (not an error). A response row's `nodeId` is a valid `node` here — reading and writing address the same owner node.")] string? node = null,
		[LogArg][Description("Body length knob (uniform contract): omitted = a ~240-char snippet, in a listing or with q alike; 0 = no body; N>0 = the first N chars (\"…\" when cut); -1 = the full body.")] int? bodyLen = null,
		[LogArg][Description("Rows per PAGE. Default: unbounded listing / 20 with q (0 = no cap). Not part of the cursor fingerprint: free to vary between pages.")] int? limit = null,
		[Description("Include an absolute `url` permalink to each comment (off by default) — the owner node's page plus the comment's own `#comment-{id}` anchor.")] bool includeUrl = false,
		[LogArg(LogArgMode.Presence)][Description("Pagination - the opaque `nextCursor` from the previous page, passed back verbatim. `q`, `board` and `node` decide the QUESTION and must stay identical, or the call FAILS with an explaining error rather than restarting. `limit`/`bodyLen`/`includeUrl` may vary between pages.")] string? cursor = null,
		CancellationToken ct = default)
	{
		ModuleMcp.AssertFeature(features, Feature.Tasks);

		var hasQuery = !string.IsNullOrWhiteSpace(q);
		string? resolvedNode = null;
		if (!string.IsNullOrWhiteSpace(node))
		{
			resolvedNode = await tasks.ResolveNodeRefOrNullAsync(projectKey, node, board, ct);
			if (resolvedNode is null) return new CommentsSearchResult([]); // no such node → an empty result (soft read)
		}

		// The service returns the WHOLE ordered set (limit 0): chronological (created, id) in a listing, the
		// ranked comment pool with `q`. This adapter seeks and pages it (card comments-search-cursor), so the
		// page width can never reshape the sequence a cursor walks.
		var res = await comments.SearchAsync(projectKey, board, resolvedNode, q, 0, ct);
		var fingerprint = KeysetCursor.FingerprintOf("comments_search", projectKey, hasQuery ? q!.Trim() : null, board, resolvedNode);
		IReadOnlyList<CommentView> remaining = res.Items;
		if (!string.IsNullOrWhiteSpace(cursor))
		{
			var token = KeysetCursor.Decode(cursor, fingerprint, "comments_search");
			if (hasQuery)
			{
				// THE ORDER COMMITMENT: the ranked comment order the token was issued against must be the
				// one we just rebuilt, or the identity seek below would land in a different list.
				token.AssertPoolOrder(res.OrderHash ?? "", "comments_search");
				var at = res.Items.ToList().FindIndex(c => string.Equals(c.Id, token.Key, StringComparison.Ordinal));
				if (at < 0)
					throw new ArgumentException("comments_search: the comment this cursor resumes after is no longer in the result — start the query over.");
				remaining = res.Items.Skip(at + 1).ToList();
			}
			else
				remaining = KeysetCursor.Advance(res.Items, token, c => (c.Created.Ticks.ToString(CultureInfo.InvariantCulture), c.Id, ""),
					static (a, b) => long.Parse(a, CultureInfo.InvariantCulture).CompareTo(long.Parse(b, CultureInfo.InvariantCulture)),
					desc: false, "comments_search");
		}

		// `limit` = rows per PAGE, applied after the seek; with `q` an unspecified limit keeps its 20 default.
		var pageSize = limit ?? (hasQuery ? DefaultSearchLimit : 0);
		var pageViews = pageSize > 0 && remaining.Count > pageSize ? remaining.Take(pageSize).ToList() : remaining;
		// Uniform bodyLen: a ~240-char snippet by default in BOTH modes (listing and with q) —
		// same ModuleMcp.DefaultSnippet constant tasks_search/memory_search use, not a second
		// number. Shaped BEFORE the budget so it measures the real wire payload. A full comment
		// body is still one comments_get away.
		var urlPrefix = await UrlPrefixAsync(http, tasks, projectKey, includeUrl, ct);
		var rows = pageViews.Select(c => Shape(c, bodyLen, ModuleMcp.DefaultSnippet, urlPrefix)).ToList();
		var (kept, omitted) = new ResponseBudget().Take(rows);
		var retrievers = res.Retrievers is { } r ? new RetrieverInfo(r.Lexical, r.Semantic, r.Degraded, r.DegradedReason) : null;
		// A token only when rows were withheld (by `limit` or the budget), from the last row actually SENT;
		// no token = the end of what was ranked (with `q`, `stop` says which end).
		var more = kept.Count > 0 && kept.Count < remaining.Count;
		var last = more ? pageViews[kept.Count - 1] : null;
		var nextCursor = last is null ? null
			: new KeysetCursor(fingerprint, hasQuery ? "" : last.Created.Ticks.ToString(CultureInfo.InvariantCulture), last.Id, "",
				hasQuery ? res.OrderHash ?? "" : "").Encode();
		var stop = !hasQuery ? (string?)null : more ? "more" : res.PoolBounded ? "pool-boundary" : "exhausted";
		return new CommentsSearchResult(kept, retrievers,
			Truncated: omitted == 0 ? null : true, Omitted: omitted == 0 ? null : omitted,
			Hint: omitted == 0 ? null : SearchBudgetHint,
			NextCursor: nextCursor, Stop: stop,
			PoolLimit: hasQuery ? res.PoolLimit : null,
			PoolBoundaryHint: stop == "pool-boundary" ? PoolBoundaryHintText : null);
	}

	[RequiresScope(ApiKeyScopes.TasksRead)]
	[McpServerTool(Name = "comments_delta", Title = "Comments delta since cursor", ReadOnly = true, UseStructuredContent = true, OutputSchemaType = typeof(CommentsUpsertResult))]
	[Description("Return comments added/updated/removed on a board since `sinceVersion` (no writes) — THE cursor/catch-up surface and the way to enumerate a board's comments incrementally (comments_search's `q` is a relevance slice, never an enumeration; a comments_upsert ack echoes only its own call — pass its `currentVersion` here for the full board comment delta). Bodies follow the uniform bodyLen knob (compact by default). PAGED: the changed rows are cut by the ~30k-char output budget and the optional `limit`, whichever comes first, extended to the end of a version group; a cut response carries `truncated:true`, `omitted:N`, a `hint`, and `currentVersion` = the watermark of the delivered prefix — pass it back as `sinceVersion` and REPEAT until a response has no `truncated` (a loop that instead runs until added and updated are empty also reaches the end). Never take `currentVersion` from anywhere but the response you are consuming. `removed` is returned whole on every page (idempotent). Requires tasks:read.")]
	public static async Task<CommentsUpsertResult> DeltaAsync(
		IHttpContextAccessor http, FeatureFlags features, ICommentService comments,
		string projectKey, string board, long sinceVersion,
		[Description("Body length knob (uniform contract): omitted = NO body (compact default); 0 = no body; N>0 = the first N chars (\"…\" when cut); -1 = the full body.")] int? bodyLen = null,
		[Description("Max changed rows (added + updated) per page, optional. The response is ALSO cut by the ~30k-char output budget, whichever comes first; the cut is extended to the end of a version group (a batch is never split; one giant batch is returned whole). A cut page sets truncated/omitted/hint and returns `currentVersion` = the watermark of what it delivered: pass it back as `sinceVersion`.")] int? limit = null,
		CancellationToken ct = default)
	{
		ModuleMcp.AssertFeature(features, Feature.Tasks);
		var d = await comments.DeltaAsync(projectKey, board, sinceVersion, ct);
		var added = d.Added.Select(c => Shape(c, bodyLen, ModuleMcp.NoBody)).ToList();
		var updated = d.Updated.Select(c => Shape(c, bodyLen, ModuleMcp.NoBody)).ToList();
		var page = McpDeltaPage.Cut(added, updated, d.CurrentVersion, c => c.Version, limit);
		return page.Omitted == 0
			? new CommentsUpsertResult(Applied: true, d.CurrentVersion, added, updated, d.Removed, [])
			: new CommentsUpsertResult(Applied: true, page.CurrentVersion, page.Added, page.Updated, d.Removed, [],
				Truncated: true, Omitted: page.Omitted, Hint: McpDeltaPage.Hint);
	}

	[RequiresScope(ApiKeyScopes.TasksRead)]
	[McpServerTool(Name = "comments_get", Title = "Get one comment in full", ReadOnly = true, UseStructuredContent = true, OutputSchemaType = typeof(CommentView))]
	[Description("Return ONE comment in FULL by ONE of two PEER address forms (the addressed single read; mirrors memory_get/tasks_node_get): `id` — the comment's 32-hex id — OR the pair `node` + `slug`, where `node` is the owning node as a node reference — its slug key or its 32-hex NodeId, both accepted — and `slug` is the comment's human-readable address within that node, the thing a body quotes as `[[#slug]]` (normalized exactly as a write normalized it: trim + lowercase, so `[[#My-Slug]]` finds `my-slug`). The two forms are MUTUALLY EXCLUSIVE and exactly one is needed: `id` alone, or `node` + `slug`. Sending both, sending neither, or sending only half of the slug pair (`node` without `slug`, or `slug` without `node`) is REFUSED with a message naming the alternatives — never answered as a not-found. `board` is optional, exactly as on comments_search: with it the `node` slug resolves on that board; without it the slug resolves PROJECT-WIDE and must be unambiguous (a slug on 2+ boards is an error naming them — pass the NodeId then). A comment that is not there — a missing/deleted id, or no ACTIVE comment carrying that slug under that node — is a not-found ERROR (never a bare null or an empty answer: a declared outputSchema demands structured content, so the error rides the isError channel). The body is COMPLETE by default; the uniform bodyLen knob still applies. `includeUrl` adds an absolute `url` — the owner node's page plus this comment's `#comment-{id}` anchor, the SAME anchor however the comment was addressed (the slug does not replace it). Requires tasks:read.")]
	public static async Task<CommentView> GetAsync(
		IHttpContextAccessor http, FeatureFlags features, ICommentService comments, ITasksService tasks,
		string projectKey,
		[Description("A comment's 32-hex id — the first of the two address forms. Mutually exclusive with the `node` + `slug` pair: send ONE form, not both. Omit it and pass `node` + `slug` to read the comment by its human-readable address instead.")] string? id = null,
		[Description("The owning node of the comment you are addressing by `slug` — a node reference: its slug key or its 32-hex NodeId, both accepted. The slug resolves on `board` when `board` is given; when `board` is omitted it resolves project-wide and must be unambiguous (2+ boards sharing the slug is an error naming them — pass the NodeId then). Needs `slug`; mutually exclusive with `id`.")] string? node = null,
		[Description("The comment's human-readable address WITHIN its owning node — what a body quotes as `[[#slug]]` (unique per owning node, not globally). Normalized exactly as it was written (trim + lowercase), so `[[#My-Slug]]` finds `my-slug`. Needs `node`; mutually exclusive with `id`.")] string? slug = null,
		[Description("Board the `node` slug resolves on (optional, as on comments_search). Omit it and the node slug resolves project-wide, which must then be unambiguous. Ignored by the `id` form.")] string? board = null,
		[LogArg][Description("Body length knob (uniform contract): omitted = the FULL body (this is the pointed full read); 0 = no body; N>0 = the first N chars (\"…\" when cut); -1 = the full body.")] int? bodyLen = null,
		[Description("Include an absolute `url` permalink to this comment (off by default) — the owner node's page plus its own `#comment-{id}` anchor.")] bool includeUrl = false,
		CancellationToken ct = default)
	{
		ModuleMcp.AssertFeature(features, Feature.Tasks);

		// comments-get-slug-addressing: TWO peer address forms, never a mixture. The refusals below are
		// about the REQUEST (what the call asked for), so they name the alternatives the caller can
		// still send — a caller that sent neither form must not be told its comment "was not found".
		var byId = !string.IsNullOrWhiteSpace(id);
		var hasNode = !string.IsNullOrWhiteSpace(node);
		var hasSlug = !string.IsNullOrWhiteSpace(slug);
		var bySlug = hasNode || hasSlug;
		if (byId && bySlug)
			throw new ArgumentException(
				"comments_get takes ONE address form — either `id` (a comment id) or the pair `node` + `slug` — not both. "
				+ "Drop `node`/`slug` to read by id, or drop `id` to read by (node, slug).");
		if (!byId && !bySlug)
			throw new ArgumentException(
				"comments_get needs an address: either `id` (a comment id) or the pair `node` + `slug` "
				+ "(`node` = the owning node — a slug key or a 32-hex NodeId — and `slug` = the comment's human-readable address within it).");
		if (bySlug && !(hasNode && hasSlug))
			throw new ArgumentException(
				$"comments_get by slug needs BOTH `node` and `slug` — got only `{(hasNode ? "node" : "slug")}`. "
				+ "`node` is the owning node (a slug key or a 32-hex NodeId) and `slug` is the comment's address within it; "
				+ "if you already hold the comment id, pass `id` instead.");

		CommentView? c;
		if (byId)
			c = await comments.GetAsync(projectKey, id!, ct)
				?? throw new InvalidOperationException($"comment '{id}' not found or already deleted in project '{projectKey}'");
		else
		{
			// The SAME uniform node-reference resolver comments_search uses (the adapter's door to the task
			// board): a slug on `board` when given, else project-wide and required to be unambiguous (2+
			// boards → the resolver's own "ambiguous slug … boards: […]" error). Strict, not soft: this
			// is an ADDRESSED read, so a node that matches nothing is an error, never an empty answer.
			var nodeId = await tasks.ResolveNodeRefAsync(projectKey, node!, board, ct);
			c = await comments.GetBySlugAsync(projectKey, nodeId, slug!, ct)
				?? throw new InvalidOperationException(
					$"no active comment with slug '{slug}' under node '{node}' (NodeId '{nodeId}') in project '{projectKey}' — "
					+ "a comment slug is unique within its owning node; comments_search with that node lists the thread's slugs");
		}
		return Shape(c, bodyLen, ModuleMcp.FullBody, await UrlPrefixAsync(http, tasks, projectKey, includeUrl, ct));
	}

	[RequiresScope(ApiKeyScopes.TasksWrite)]
	[McpServerTool(Name = "comments_delete", Title = "Delete a node comment", Destructive = true, UseStructuredContent = true, OutputSchemaType = typeof(CommentDeleteResult))]
	[Description("Soft-delete a comment. REJECTED if it still has active replies — delete the children first. Returns {deleted}. Requires tasks:write.")]
	public static async Task<CommentDeleteResult> DeleteAsync(
		IHttpContextAccessor http, FeatureFlags features, ICommentService comments,
		string projectKey, string board, string id,
		CancellationToken ct = default)
	{
		ModuleMcp.AssertFeature(features, Feature.Tasks);
		return new CommentDeleteResult(await comments.DeleteAsync(projectKey, board, id, ct));
	}

	// With a query the answer is capped even when the caller asks for nothing specific.
	const int DefaultSearchLimit = 20;

	// Apply the uniform bodyLen contract to one comment's wire body (null → the serializer omits it),
	// and attach the permalink when the caller asked for one (`urlPrefix` null = they did not).
	static CommentView Shape(CommentView c, int? bodyLen, int dflt, string? urlPrefix = null) =>
		c with
		{
			Body = ModuleMcp.Body(c.Body, bodyLen, dflt) ?? string.Empty,
			Url = urlPrefix is null ? null : urlPrefix + c.NodeId + "#comment-" + c.Id,
		};

	// The absolute prefix a comment permalink is built on — `{scheme}://{host}/ui/{ws}/{project}/
	// tasks/node/` — mirroring TasksTools.UrlPrefixAsync (same shape, same "no HttpContext / no
	// workspace ⇒ no url" refusals, one workspace resolution for the whole response).
	//
	// It addresses the owner node by its stable NodeId alias, NOT by the {board}/{slug} URL nodes'
	// own includeUrl emits. Two reasons, both structural: a CommentView carries the owner's NodeId
	// and no board at all (comments_search can span boards), so the slug form would need a node read
	// PER DISTINCT OWNER — an N+1 on a read verb whose whole job is to be cheap; and the alias route
	// is board-independent, so the link keeps working if the node later moves boards. The `#comment-`
	// anchor is the one _CommentThread already renders, so the link lands on the comment itself.
	//
	// This URL is the SIGNED-IN one. A reader without an account still needs a share token minted for
	// them (the client report asked for a link that resolves in the shared view too — that is a
	// different object, deliberately not derivable from a comment id).
	static async Task<string?> UrlPrefixAsync(
		IHttpContextAccessor http, ITasksService tasks, string projectKey, bool includeUrl, CancellationToken ct)
	{
		if (!includeUrl) return null;
		var req = http.HttpContext?.Request;
		if (req is null) return null;
		var ws = await tasks.ResolveWorkspaceAsync(projectKey, ct);
		if (string.IsNullOrEmpty(ws)) return null;
		return $"{req.Scheme}://{req.Host}{Routes.ProjectTasks(ws, projectKey)}/node/";
	}

	// Surfaced on CommentsSearchResult.Hint when the rows were cut by the response budget.
	// Surfaced ONLY on stop:"pool-boundary" - the case a caller must not read as "that was everything".
	const string PoolBoundaryHintText =
		"Ranking depth reached (see poolLimit): more comments matched than relevance ranking looked at, so " +
		"this is a PREFIX of the match set, NOT the whole of it — and there is no further page, because the " +
		"rest was never ranked. NARROW the read (`board`, `node`, a more specific `q`), or enumerate a " +
		"board's comments with comments_delta (sinceVersion:0).";

	const string SearchBudgetHint =
		"Output budget exceeded: comment rows were truncated (see truncated/omitted). The rest is " +
		"reachable: pass `nextCursor` back as `cursor` with the same arguments. Or narrow the " +
		"read: `node` (one node's thread), `board` (one board), `q` (a relevance selection), " +
		"`bodyLen` (snippet bodies), a smaller `limit`, comments_get for one full comment — or, " +
		"for the COMPLETE set, comments_delta (sinceVersion:0 enumerates from scratch).";
}
