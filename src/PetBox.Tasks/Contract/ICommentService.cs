using PetBox.Core.Contract;

namespace PetBox.Tasks.Contract;

// The single door to node comments — a generic, editable, tree-structured comment thread
// under any task node, on any board. Deliberately SEPARATE from ITasksService: comments
// are not TaskNodes, so keeping them off the tasks door guarantees they never leak into
// tasks_search / the workflow FSM / delivery roll-ups. The Web layer (MCP tools + the board
// page) depends only on this interface (TasksBoundaryTests forbids touching the store/db).
public interface ICommentService
{
	// Batch declarative upsert of comments on a board (uniform-entity-verbs, mirrors
	// tasks_upsert). Each item with a null/empty Id is a CREATE (needs a RESOLVED NodeId +
	// author; ParentId optional = reply); an item with an Id is a PATCH of body/tags under a
	// `version` WATERMARK. NodeId is the already-resolved 32-hex owner (the adapter resolves a
	// slug on `board`).
	// `atomic` (default TRUE) = one all-or-nothing batch: any conflict aborts it, none is written.
	// `atomic: false` opts into PARTIAL apply — valid items land, each refused item (a stale
	// baseline included) comes back in `conflicts[]` with its own reason. A comment's parentId must
	// address an ALREADY-ACTIVE comment (an intra-batch forward reference is not expressible), so
	// nothing cascades here: every item is independent. A rejected CREATE has no id yet, so its
	// conflict is keyed by the item's POSITION ("#0", "#1", …).
	// `slug` (comment-slug-and-refs) is the only write door for a comment's human-readable address:
	// unique among the ACTIVE comments of its owning node, WRITE-ONCE once set, and refused with a
	// reason on a duplicate, an invalid shape, or an attempted change/clear — see CommentItem.Slug.
	Task<CommentBatchResult> UpsertAsync(
		string projectKey, string board, IReadOnlyList<CommentItem> items, bool atomic = true, CancellationToken ct = default);

	// THE comment read verb (list = search without a query). Without `query`: a deterministic
	// chronological listing of the active comments (optionally scoped to one `board` and/or one
	// owner `nodeId` — both already resolved). With `query`: a lexical FTS relevance selection
	// over comment bodies in the same scope. Semantic retrieval is not wired for comments yet,
	// so a query degrades to the lexical floor (Retrievers reports semantic=false, degraded=false).
	Task<CommentSearchResult> SearchAsync(
		string projectKey, string? board, string? nodeId, string? query, int limit, CancellationToken ct = default);

	// Comments added/updated/removed on a board since a `sinceVersion` cursor (no writes) —
	// mirrors ITasksService.DeltaAsync. The comment version cursor is per-board (the upsert
	// batch partitions by Board), so a caller passes the board's comment `currentVersion`.
	Task<CommentDelta> DeltaAsync(
		string projectKey, string board, long sinceVersion, CancellationToken ct = default);

	// One active comment by its (project-unique) id, or null when it is missing/deleted — the
	// addressed single read that completes the uniform-entity matrix (mirrors memory_get).
	Task<CommentView?> GetAsync(string projectKey, string id, CancellationToken ct = default);

	// One active comment by its human-readable ADDRESS inside its owning node (work
	// comments-get-slug-addressing) — the `(node, slug)` form comments_get accepts beside the
	// comment id, so a body's `[[#slug]]` mention is readable without a search + manual match.
	// `nodeId` is the ALREADY-RESOLVED 32-hex owner (the adapter resolves the uniform node ref —
	// ITasksService never enters this module); `slug` is normalized here exactly as a WRITE
	// normalizes it (CommentSlug.Validate: trim + lowercase), so `[[#My-Slug]]` finds `my-slug`.
	// Uniqueness of (node, slug) is per owning node among its ACTIVE comments (checked on write),
	// so at most one row answers; null when there is none (the caller decides if that is an error).
	Task<CommentView?> GetBySlugAsync(string projectKey, string nodeId, string slug, CancellationToken ct = default);

	// Add a comment under a node. parentId (a comment Key) makes it a reply; it must be an
	// active comment under the SAME (board, nodeId), else the call is rejected. New Key.
	// Retained as the low-ceremony single-write door the board UI uses (comments_upsert is the
	// MCP batch verb); the UI inline editor calls this + EditAsync directly.
	Task<CommentUpsertResult> AddAsync(
		string projectKey, string board, string nodeId, string? parentId, string author, string body,
		IReadOnlyList<string>? tags, CancellationToken ct = default);

	// Edit a comment's body (and, if `tags` is non-null, replace its tag set). `version` is
	// the revision the caller last saw — a stale baseline yields a conflict, not a clobber.
	Task<CommentUpsertResult> EditAsync(
		string projectKey, string board, string id, string body,
		IReadOnlyList<string>? tags, long version, CancellationToken ct = default);

	// Soft-close a comment (and its tags). REJECTED if it still has active replies — the
	// caller must delete the children first. Returns false if it was already gone.
	Task<bool> DeleteAsync(string projectKey, string board, string id, CancellationToken ct = default);

	// The whole thread under one node: a FLAT list of active comments (each carrying its
	// parentId + tags), chronological. The caller builds the tree from parentId.
	Task<IReadOnlyList<CommentView>> ListForNodeAsync(
		string projectKey, string board, string nodeId, CancellationToken ct = default);

	// Every active comment on a board, grouped by owning NodeId — ONE pass for the board UI
	// (no per-node N+1). Mirrors TagStore.BoardTagsAsync.
	Task<ILookup<string, CommentView>> ListForBoardAsync(
		string projectKey, string board, CancellationToken ct = default);

	// board-page-cost: the count-only counterpart of ListForBoardAsync — the board page shows a
	// "💬 N" chip per card, never the thread body/markdown, so this never selects Body/Author/tags
	// at all: ONE `GROUP BY NodeId, COUNT(*)` query. A node with zero active comments is simply
	// absent from the map (GetValueOrDefault(0) at the read site).
	Task<IReadOnlyDictionary<string, int>> CountForBoardAsync(
		string projectKey, string board, CancellationToken ct = default);
}

// A comment as seen by callers (MCP/UI) — the Data row stays internal to the service.
public sealed record CommentView(
	string Id,
	string NodeId,
	string? ParentId,
	string Author,
	string Body,
	IReadOnlyList<string> Tags,
	long Version,
	DateTime Created,
	DateTime Updated,
	// comment-slug-and-refs: the comment's optional human-readable address within its OWNING NODE
	// (see CommentRow.Slug). Null — the normal state — means it has none and is addressed by `Id`.
	string? Slug = null,
	// An absolute permalink to this comment, filled ONLY when the caller asked for it
	// (comments_get / comments_search `includeUrl`, mirroring tasks_node_get). Null otherwise —
	// the service itself has no idea what host it is served from, so this is an ADAPTER field.
	string? Url = null);

// Outcome of add/edit, mirroring the temporal upsert result shape used by sessions/tasks.
public sealed record CommentUpsertResult(
	bool Applied,
	long CurrentVersion,
	string? Id,
	IReadOnlyList<CommentConflict> Conflicts);

// ChangedFields (Stale only): mirrors UpsertConflictView/MemoryConflictView — the payload
// fields CommentRow.ChangedPayloadFields found different from the caller's baseline. The
// TemporalStore conflict already computes this; comments_upsert was the one adapter that
// dropped it before this field existed (card comments-upsert-conflict-drops-changedfields).
public sealed record CommentConflict(string Id, string Kind, long BaselineVersion, long? ActiveVersion, string? Reason = null, IReadOnlyList<string>? ChangedFields = null);

// One item of a comments_upsert batch. Id null/empty ⇒ CREATE (NodeId is the RESOLVED 32-hex
// owner, Author required, ParentId optional = reply); Id present ⇒ PATCH body/tags of that
// comment under the `Version` watermark. Tags: null = leave as-is on an edit (a create with
// null tags starts empty), a non-null list REPLACES the set.
public sealed record CommentItem(
	string? Id,
	string? NodeId,
	string? ParentId,
	string? Author,
	// NULLABLE since write-fragment-patch: a PATCH may carry `Fragment` INSTEAD of a whole body,
	// so "no body" is now a legal item shape. Exactly one of Body/Fragment must be present.
	string? Body,
	IReadOnlyList<string>? Tags,
	long Version,
	// Point edit of an existing comment's body — see NodePatch.Fragment. PATCH only: a CREATE has
	// no current text to match against, so a fragment on a create is refused.
	IReadOnlyList<FragmentEdit>? Fragment = null,
	// A body carried by REFERENCE — see NodePatch.BodyRef. Already resolved by the adapter against
	// the CALLER's authority; mutually exclusive with Body and Fragment alike. Unlike Fragment this
	// is legal on a CREATE: a bodyRef REPLACES the text rather than patching it, so there is nothing
	// it needs to match against.
	BodyRefResolution? BodyRef = null,
	// comment-slug-and-refs: the comment's human-readable address within its owning node.
	//   null  = OMITTED — a create gets no slug, a patch keeps the one it has (the `tags` posture).
	//   ""    = an explicit CLEAR request, which is refused once a slug is set (see below).
	//   value = set it. Shape: `[a-z][a-z0-9_-]{0,99}`, the same flat-slug shape a board key has,
	//           because `[[#slug]]` mentions have to be able to carry it.
	// WRITE-ONCE by decision: a comment that already carries a slug refuses any DIFFERENT slug and
	// refuses a clear. The address exists to be quotable from other bodies; re-pointing it would
	// silently turn every existing `[[#slug]]` mention into plain text — the exact silent-breakage
	// class this feature was opened to remove. A node's rename survives because a node's Key IS its
	// slug and the temporal engine carries the old identity in PrevKey lineage; a comment's identity
	// is its GUID and its slug is payload, so there is no lineage edge here to reuse.
	string? Slug = null,
	// card write-verbs-retry-safety-gap: OPTIONAL caller-supplied retry token for a CREATE (id
	// absent). A create normally mints a random Key server-side, so a caller retrying a lost
	// response has nothing of its own to CAS against — unlike a PATCH, whose `id` + `Version`
	// already make a retry safe. When present on a CREATE, the comment's Key is DERIVED from
	// (board, nodeId, idempotencyKey) instead of a random guid, so a retry with the same
	// idempotencyKey addresses the SAME row and rides the ordinary temporal classifier: an
	// identical retry (same node/author/parentId/body/slug) is a silent no-op, a retry that
	// reuses the key with DIFFERENT content is a Stale conflict in `conflicts[]`. Ignored on a
	// PATCH (id present) — there `id` + `version` already give this guarantee.
	string? IdempotencyKey = null);

// Outcome of a comments_upsert batch, mirroring the tasks_upsert ack: `Applied` is the single
// source of truth (false ⇒ nothing written, `Conflicts` explains every rejected id); on success
// `Added`/`Updated` carry the created/edited comments (with their tags + assigned version).
public sealed record CommentBatchResult(
	bool Applied,
	long CurrentVersion,
	IReadOnlyList<CommentView> Added,
	IReadOnlyList<CommentView> Updated,
	IReadOnlyList<CommentConflict> Conflicts);

// A comments_search answer: the selected comments plus honest retrieval provenance (null in a
// deterministic listing; in query mode it reports the lexical floor — semantic is not wired yet).
// PAGING (card comments-search-cursor): the adapter asks for the WHOLE ordered set (limit 0) and seeks/pages
// it itself, so `limit` never reshapes a walk. In query mode `PoolBounded`/`PoolLimit` say whether ranking
// looked only PoolLimit deep (more may have matched behind it) and `OrderHash` commits the ranked order of
// the COMMENT rows returned — what a cursor binds to, so a re-ranked pool ends the walk instead of splicing.
public sealed record CommentSearchResult(
	IReadOnlyList<CommentView> Items,
	PetBox.Core.Search.SearchRetrievers? Retrievers = null,
	bool PoolBounded = false,
	int PoolLimit = 0,
	string? OrderHash = null);

// A comments_delta answer: the comments added/updated/removed on a board since a version cursor,
// plus the board's current comment cursor to advance to (mirrors the tasks delta split).
public sealed record CommentDelta(
	long CurrentVersion,
	IReadOnlyList<CommentView> Added,
	IReadOnlyList<CommentView> Updated,
	IReadOnlyList<string> Removed);
