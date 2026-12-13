using PetBox.Core.Data.Temporal;
using PetBox.Tasks.Data;
using PetBox.Tasks.Workflow;

namespace PetBox.Tasks.Contract;

// Public response shapes for the Tasks service. Adapters serialize these (the MCP
// serializer camelCases them); the service owns how they are computed.

// Resolves a link target to its location (board + flat slug); a `Status` of "missing"
// means the target no longer exists.
public sealed record LinkDto(string NodeId, string? Board, string? Slug, string? Title, string Status);

// The recurrence signal for a kind `observation` node (work
// observation-recurrence-after-fix-signal), a straight mirror of the stored observation_signal
// row (PetBox.Tasks.Data.ObservationSignal): `RecurrenceCount`/`LastSeenAt` are the plain
// sighting counter; `RecurredAfterFixAt` is non-null exactly when the MOST RECENT sighting hit
// a `fixed` observation — "we fixed it and it came back" as opposed to a first-ever finding, a
// signal that would otherwise be invisible outside the store. `FixedByNodeId`/`FixedAt` name
// the obligation that (supposedly) fixed it and when — the node RecordObservationRecurrenceAsync
// flags decisionPending on when a recurrence lands on it.
public sealed record ObservationSignalView(
	long RecurrenceCount, DateTime LastSeenAt, DateTime? RecurredAfterFixAt, string? FixedByNodeId, DateTime? FixedAt)
{
	public static ObservationSignalView? From(ObservationSignal? s) =>
		s is null ? null : new ObservationSignalView(s.RecurrenceCount, s.LastSeenAt, s.RecurredAfterFixAt, s.FixedByNodeId, s.FixedAt);
}

// A task node enriched with its links, enforced tags, and (on a spec board) computed
// delivery roll-up. Hierarchy is the part_of edge: ParentNodeId/ParentSlug name the
// parent (null = root); Depth is its computed distance from a root.
public sealed record TaskNodeView(
	string Key, string NodeId, string? ParentNodeId, string? ParentSlug, int Depth,
	string Status, string Type, string Title, string Body, IReadOnlyList<string> Commits, long Priority, long Version,
	string? Delivery, IReadOnlyList<LinkDto>? Spec, IReadOnlyList<LinkDto>? BlockedBy,
	IReadOnlyList<LinkDto>? LinkedTasks, IReadOnlyList<LinkDto>? Supersedes, IReadOnlyList<string> RenamedFrom, IReadOnlyList<string> Tags,
	string? Url = null,
	// The active revision's own Created/Updated (board-sort-impl): free on this read — GetAsync
	// already loads the TaskNode row these come from — so the board's client-side sort toggle
	// (created|updated, alongside priority|title) has real data instead of a NodeId proxy.
	DateTime? CreatedAt = null, DateTime? UpdatedAt = null,
	// The symmetric counterpart of BlockedBy (kanban-blocked-signal review finding): outgoing
	// "blocks" edges FROM this node (the nodes it holds up), vs BlockedBy's incoming edges (the
	// nodes holding it up). Same relation kind, opposite direction — see GetAsync.
	IReadOnlyList<LinkDto>? Blocks = null,
	// owner-decision-pending-flag: "waiting on a decision from the owner", orthogonal to Status.
	// Carried in EVERY projection, lean included — it is the axis `tasks_search`'s decisionPending
	// filter selects on, and a row selected by a field the response then hides is exactly the
	// friction the `commits` lean-cut exemption was written to end.
	bool DecisionPending = false,
	// node-origin-provenance, write-once half: the session the node was created in ("" = none
	// recorded — a permanent property of that node, never backfilled).
	string OriginSessionId = "",
	// node-origin-provenance, accumulating half: the union of sessions that have touched this
	// node. Enrichment, not a selector — nothing filters on it — so it is LEAN-CUT in query mode
	// (see TasksTools.SearchRow); listing mode and tasks_node_get carry it.
	IReadOnlyList<string>? OriginSessions = null,
	// work observation-recurrence-after-fix-signal: null on every board except `observations`
	// (SystemBoards.ObservationKind) — TasksService only loads observation_signal when the
	// OWNING board's kind is `observation`, mirroring Delivery's "gated by kind DATA" posture
	// just above. NOT lean-cut (see TasksTools.SearchRow): recurrence-after-a-fix is exactly
	// the signal that must survive the query-mode lean cut to be visible on a tasks_search row.
	ObservationSignalView? Observation = null,
	// node-snooze-until / snooze-wakes-without-a-human: null when the node was never snoozed (or
	// its snooze was cleared). `until` set = asleep; `until` null + `wokeAt` set = woken by the
	// daily job. Carried in every projection — `snoozed`/`woke` are filters on tasks_search.
	NodeSnoozeView? Snooze = null);

// A board's active task nodes (flat list; the tree is the part_of projection via
// ParentNodeId/Depth), plus the board's kind and (work boards) its spec board. This is
// the enrichment core: the Razor board renders it directly and the unified tasks read
// (SearchNodesAsync → tasks_search) composes per-board views from it; the wire budget
// markers live on the unified result, not here.
public sealed record PlanBoardView(
	long CurrentVersion, string Kind, string? WiredBoard, IReadOnlyList<TaskNodeView> Nodes);

// One dedup-pool entry for the observation recurrence guard (work observation-kind-and-dedup,
// ITasksService.ListObservationDedupCandidatesAsync): a candidate an incoming write's text
// may match against. `Text` is title+body, plain — the guard's textual identity, never a
// semantic embedding of it (spec observation-recurrence-is-ranked forbids a semantic
// fingerprint standing IN PLACE of the textual one; AutocaptureDedup.FindDuplicateKeyAsync's
// own optional semantic pass runs only as a fallback ON this text).
// `Version` (work chore-dedupe-off-write) is the node's BOARD revision — the durable queue stores
// the node's own revision at enqueue, and the off-write sweep keeps only candidates whose revision
// is older than it, so "OLDER observations only" is a comparison of two numbers rather than of two
// wall clocks.
public sealed record ObservationDedupCandidate(string Key, string NodeId, string Status, string Text, long Version = 0);

// board-search-stem-lookup: a SCALAR "has this board changed" probe for a cache/ETag check —
// see ITasksService.GetBoardChangeStampAsync for why it's TWO numbers, not one. Two boards with
// the same (NodeVersion, TagStamp) pair are guaranteed to have identical node payloads AND
// identical active tag sets; either one moving means SOMETHING changed.
public sealed record BoardChangeStamp(long NodeVersion, DateTime? TagStamp);

// One `[[slug]]` mention resolved to a live project node (node-ref-autolink): the node's
// CURRENT location (Board + Key — the mention may have named a FORMER slug that renamed) plus
// its stable NodeId and Title. A mention that is ambiguous (the slug lives on 2+ boards) or a
// miss is simply absent from the resolution map — the renderer then leaves it literal.
public sealed record NodeRefResolution(string Board, string Key, string NodeId, string Title);

// One node resolved by its stable NodeId alone (cross-board): its owning board + kind,
// the fully-enriched node view, its part_of ancestor chain ordered root→parent (for
// breadcrumbs), and the EXHAUSTIVE relation panel (`Relations`) — every relation kind in
// both directions (children, blocks/blocked-by, implements/linked, idea/spec, issue/tasks,
// supersedes/superseded-by, PLUS the neutral trio relates_to/depends_on/mirrors — related
// by/relates to, depended on by/depends on, mirrored by/mirrors), one group per non-empty
// kind×direction. Powers the per-node detail page, which addresses a node by id, not board.
public sealed record NodeDetailView(
	string Board, string Kind, TaskNodeView Node, IReadOnlyList<NodeCrumb> Ancestors,
	IReadOnlyList<NodeRelationGroup> Relations);

// The result of attaching a `seen` observation to an EXISTING obligation node
// (AttachObservationObligationAsync, work observation-promote-to-existing-obligation): the
// observation's detail AFTER the move (status `promoted`, or `fixed` when the obligation was
// already terminal-ok) and the obligation's detail as classified under ITS OWN board.
public sealed record ObservationObligationAttachView(NodeDetailView Observation, NodeDetailView Obligation);

// A lightweight node pointer (no body/links) — used for breadcrumb ancestors.
public sealed record NodeCrumb(string NodeId, string Slug, string Title);

// One relation kind × direction as a labelled bucket of resolved targets (node-relations-panel).
// `Label` is the human name for the direction ("children" = part_of reverse, "blocks" = blocks
// forward, "superseded by" = supersedes reverse, …); each LinkDto in `Links` carries the target's
// live status (so the detail page shows a status chip per row). Emitted only when non-empty, in a
// fixed reading order. Unlike TaskNodeView's typed link fields (spec/blockedBy/…) this is the
// COMPLETE two-way view, so the detail page renders the full graph around a node in one place.
public sealed record NodeRelationGroup(string Label, IReadOnlyList<LinkDto> Links);

// Delta projection of a node (no links/delivery/tags — that's GetAsync). `Body` is the
// compact-echo opt-in (spec echo-compact-by-default): null by default (the serializer
// omits it) so a write-echo carries only key/status/title; a sliced body is filled only
// when the caller passes bodyLen > 0.
public sealed record TaskNodeDelta(
	string Key, string NodeId, string Status, string Type, string Title, string? Body,
	IReadOnlyList<string> Commits, long Priority, long Version, string? Url = null,
	// owner-decision-pending-flag rides the delta projection because the flip IS a node revision
	// and tasks_delta is what the owner digest catches up on — a consumer that had to re-read
	// every changed node just to learn whether it now waits on the owner would defeat the point
	// of having the flag be cheap to ask about.
	bool DecisionPending = false);

// One row the caller could not apply (optimistic-concurrency miss, or a domain-guard
// refusal — then Reason says why), shaped for the wire. On a Stale conflict,
// ChangedFields names THIS node's payload fields that moved past the author's baseline
// (entity-scoped — never other nodes' noise), so the retry is informed, not blind.
public sealed record UpsertConflictView(
	string Key, string Kind, long BaselineVersion, long? ActiveVersion, string? Reason = null,
	IReadOnlyList<string>? ChangedFields = null);

// The tasks_upsert / tasks_delta response. For an upsert it is a pure write-ack: what was
// applied (counts), any Conflicts, and Added/Updated/Removed scoped to THIS call only —
// CurrentVersion is the board-wide cursor for tasks_delta. For a delta it carries the full
// board changes since the caller's cursor (Added/Updated as node projections, Removed keys).
// AutoResolved: keys whose stale baseline was accepted because the node's payload had not
// semantically moved since the author's read (bookkeeping bumps only) — applied, and
// reported so the resolution stays visible.
// `Warning` (card size-warning-not-wired-to-write-verbs, mirroring memory_upsert's
// MemoryUpsertResultView.Warning): set only on an upsert whose call APPLIED and whose request
// body's \uXXXX-escape inflation crossed the threshold ModuleMcp.SizeWarningOrNull measures (see
// ModuleMcp.SizeGuidanceText) — independent of size — never on a refused/conflicted
// call, where Conflicts is already the signal to act on. tasks_delta never sets it (no write).
// Null/omitted the rest of the time.
// One requested CREATE that landed on an existing observation instead of becoming a new node
// (work observation-kind-and-dedup, the tasks_upsert-facing shape of
// PetBox.Web.Tasks.ObservationDedupHit — TaskViews.cs stays Web-independent, so the adapter
// maps one onto the other rather than this file referencing the Web-layer record).
// `RequestedKey` never became a node; `ExistingKey`/`ExistingNodeId` name what absorbed the
// write; `RecurrenceCount` is the new total after this hit.
public sealed record UpsertDedupedView(string RequestedKey, string ExistingKey, string ExistingNodeId, long RecurrenceCount);

// A NON-blocking discipline-rule warning (idea discipline-rules-warn-in-tool-response, spec
// write-response-warnings): a rule the methodology declares but does not mechanically enforce
// fired on THIS write. The write already landed (`applied:true`) — a warning can never turn
// that into a refusal (conflicts[] is the channel for an actual refusal). `Rule` is the stable
// rule slug (e.g. "convention-approval-gate", "terminal-ok-without-commits",
// "unlinked-intake-twin"), `Key` the node the warning is ABOUT, `Message` a human-readable
// sentence naming what happened and what would clear it. Additive field, same posture as
// Warning/Deduped above: null/omitted whenever nothing fired.
public sealed record UpsertWarningView(string Rule, string Key, string Message);

public sealed record UpsertResultView(
	bool Applied, long CurrentVersion, string Kind, int Inserted, int Closed,
	IReadOnlyList<UpsertConflictView> Conflicts,
	IReadOnlyList<TaskNodeDelta> Added, IReadOnlyList<TaskNodeDelta> Updated, IReadOnlyList<string> Removed,
	IReadOnlyList<string> AutoResolved, string? Warning = null,
	// Observation dedup hits (work observation-kind-and-dedup): null/omitted on every board
	// except `observations`, and on that board whenever no requested create matched an
	// existing observation. Non-null only when at least one requested node was absorbed this
	// way — same "set only when it happened" posture as Warning above.
	IReadOnlyList<UpsertDedupedView>? Deduped = null,
	// Discipline-rule warnings (see UpsertWarningView) — a SEPARATE channel from Warning (the
	// size-inflation notice) and from Conflicts (an actual refusal): set only on an APPLIED call
	// that tripped at least one rule; null the rest of the time, including on a refused/conflicted
	// call, which never reaches the point these rules are judged from.
	IReadOnlyList<UpsertWarningView>? Warnings = null,
	// DELTA paging (card delta-verbs-response-cap) — set only by tasks_delta when the rows were cut by the
	// response budget or `limit`: `CurrentVersion` is then the watermark of the kept prefix, to pass back as
	// `sinceVersion`. Null/omitted on every upsert and on a complete delta.
	bool? Truncated = null, int? Omitted = null, string? Hint = null);

// The raw temporal upsert/delta result plus the board's resolved kind name (a defined
// kind's slug verbatim, else the preset name — lowercase either way), ready for an
// adapter to serialize. The service owns the logic; the adapter owns the wire shape.
// `Warnings` (idea discipline-rules-warn-in-tool-response): non-blocking discipline-rule
// findings judged AFTER the write already applied — empty on a DeltaAsync outcome (never
// judged there) and on an unapplied UpsertAsync outcome.
public sealed record UpsertOutcome(TemporalUpsertResult<TaskNode> Result, string Kind, IReadOnlyList<UpsertWarningView>? Warnings = null);

// The workflow surface of one board (tasks_workflow): the resolved kind name plus one
// block per DISTINCT state machine — preset kinds group identical FSMs (feature=bug=
// chore on a work board is one block), definition kinds group by declaration. Transitions
// carry PreconditionArtifact when the definition gates them on a comment artifact.
public sealed record BoardWorkflowView(string Kind, IReadOnlyList<WorkflowBlock> Workflows);

// A tag-projection group: nodes sharing one tag value in a grouped namespace (or the
// "(none)" bucket). `Delivery` is the combined roll-up over every node in the group (spec
// boards only). A node with several tags in the namespace appears in several groups.
// The projection nests by the ORDERED groupBy dimensions: a non-final dimension fills
// `SubGroups` (the next dimension's buckets, scoped to this group's nodes) and leaves
// `NodeKeys` empty; the final dimension is a leaf — `NodeKeys` filled, `SubGroups` empty.
public sealed record TagGroup(
	string Key, string? Delivery, IReadOnlyList<string> NodeKeys, IReadOnlyList<TagGroup> SubGroups);

// A board projected by an ORDERED list of tag namespaces (e.g. [area, concern]): the
// "tree" is a grouping view, not stored hierarchy (spec-flat-tags) — switching it is
// reversible and never touches part_of (tag-grouping-is-projection). Dimension order
// sets nesting; within each level groups are ordered by key, "(none)" last.
public sealed record GroupedBoardView(IReadOnlyList<string> GroupBy, string Kind, IReadOnlyList<TagGroup> Groups);

// A compact INDEX projection of a task node for the methodology surface: identity,
// part_of navigation, status/type/title, tags (always), links and the computed delivery
// roll-up — but NO `Body` by default (sliced to the requested length, else null). The full
// untruncated body is fetched per board/subtree via GetAsync. This is the index altitude
// (spec read-index-altitude): orientation without paying for every node's body.
public sealed record TaskNodeHeader(
	string Key, string NodeId, string? ParentNodeId, string? ParentSlug, int Depth,
	string Status, string Type, string Title, long Priority,
	string? Body, string? Delivery,
	IReadOnlyList<LinkDto>? Spec, IReadOnlyList<LinkDto>? BlockedBy,
	IReadOnlyList<LinkDto>? LinkedTasks, IReadOnlyList<LinkDto>? Supersedes,
	IReadOnlyList<string> Tags, string? Url = null);

// One unified-read hit: the enriched node view plus its owning board (a read may span
// boards, and TaskNodeView itself doesn't carry the board). Query mode fills Score (the fused
// RRF relevance) and Retriever provenance ("lexical"|"semantic"|"exact"); listing mode leaves
// both null (no relevance ran). MatchedIn = "comment" when this node surfaced because a COMMENT
// under it matched the query (tasks-search-comments) — the hit points at the owner node; null
// when the node itself matched (name/body/tags).
public sealed record TaskSearchHit(string Board, TaskNodeView Node, double? Score = null, string? Retriever = null, string? MatchedIn = null);

// The sort axis of the unified tasks read. Priority = the deterministic listing default
// (priority then key); Relevance = the fused hybrid order, valid ONLY with a query (it is
// the query mode's default); Created/Updated/Title reorder the selected set by node fields.
public enum TaskSortBy
{
	Priority,
	Created,
	Updated,
	Title,
	Relevance,
}

// The filter axis of the unified tasks read — every field is a PREDICATE that narrows the
// pool in both modes (listing and query). `Board` scopes to one board (null = the whole
// project, each row then carries its board). `Under` restricts to a part_of subtree (a
// slug or NodeId; resolved cross-board when Board is null). `Status` keeps only the named
// slugs — naming a TERMINAL slug is an explicit ask and returns those nodes without any
// statusKind widening. `Keys` addresses specific nodes (a slug key or a 32-hex NodeId, both
// accepted, mixed; resolved like tasks_node_get; terminal nodes included — explicit addressing).
// `StatusKind` is the ONLY visibility axis (spec tasks-search-statuskind-facet): a SET over
// {open, terminalok, terminalcancel} evaluated against the опорный слой (search_meta) in BOTH
// modes. Absence = the MODE DEFAULT (query → [open, terminalok]; listing → [open]); to select
// every kind, name all three explicitly.
// The `IncludeClosed` boolean that used to sit here was a DEPRECATED ALIAS onto StatusKind and
// was REMOVED (drop-legacy-aliases) together with the `includeClosed` MCP parameter that was its
// only caller. There is no boolean visibility axis any more — one fact, one spelling.
public sealed record TaskNodeFilter(
	string? Board = null,
	string? Under = null,
	IReadOnlyList<string>? Status = null,
	IReadOnlyList<string>? Keys = null,
	// Reverse commit lookup (node-commits-impl): keep only nodes carrying this commit. An
	// EXACT match on a stored sha, or — when the query is >=7 hex chars — a PREFIX match on a
	// stored full sha (a short query finds the long commit). null/empty = no filter.
	string? Commit = null,
	// The statusKind visibility facet (see the doc above). null/empty = the mode default; a
	// non-empty set is the caller's explicit ask.
	IReadOnlyList<string>? StatusKind = null,
	// owner-decision-pending-flag: keep only nodes whose flag matches. null = NO FILTER (the
	// default — the flag never narrows a read that did not ask about it); true = only nodes
	// waiting on the owner; false = only nodes that are NOT. An ENTITY predicate like `under` and
	// `commit`: the опорный слой (search_meta) does not carry this fact, so it is applied at the
	// pipeline's re-filter step over the already-selected pool — it narrows, never widens, and
	// never reaches a row the statusKind facet excluded. Applies in BOTH modes (listing and
	// query); without it the owner digest's "waiting on you" section would be a full board scan.
	bool? DecisionPending = null,
	// node-snooze-until / snooze-wakes-without-a-human: null = no filter; true = only nodes that
	// are asleep (a wake date is set) / only nodes the daily job has woken; false = the complement.
	// Entity predicates like DecisionPending — applied at the re-filter step, narrowing only.
	bool? Snoozed = null,
	bool? Woke = null);

// The unified tasks read result (list = search without query): the selected hits in their
// final order, the board context when the read was board-scoped (Kind/WiredBoard/
// CurrentVersion — null on a project-wide read), and retriever provenance (null in listing
// mode; filled in query mode — which retrievers ran and whether the answer is degraded,
// e.g. embedding unavailable so only lexical ran).
//
// `EffectiveStatusKind` (spec search-echo-effective-statuskind-filter): the statusKind facet
// that ACTUALLY applied — echoed EXACTLY as TasksSearchDocs.ResolveStatusKindFacet resolved it
// (one authority, never a parallel recompute), so a caller relying on the DEFAULT never guesses
// the visibility it got. Set in BOTH modes (listing and query) — not just query, unlike
// Retrievers — because the default facet narrows in listing too ([open]) and that default must
// be observable there as well. null = the resolver returned NEUTRAL (includeClosed:true — no
// facet applied, every kind); a non-empty set is the resolved facet, defaulted or explicit alike.
public sealed record TaskSearchResult(
	IReadOnlyList<TaskSearchHit> Hits,
	string? Board = null,
	string? Kind = null,
	string? WiredBoard = null,
	long? CurrentVersion = null,
	PetBox.Core.Search.SearchRetrievers? Retrievers = null,
	IReadOnlyList<string>? EffectiveStatusKind = null,
	// Pool facts of a RELEVANCE selection (spec: result-set-pageable). PoolLimit is how deep ranking
	// was allowed to look; PoolBounded says the candidate union actually REACHED that depth, so the
	// rows are a PREFIX of the match set and not the whole of it. Both null/false in listing mode.
	int? PoolLimit = null,
	bool PoolBounded = false,
	// The change stamp of every board this query could see. Opaque to callers except as a cursor
	// fingerprint ingredient — it is what makes a mid-walk data change an error, not a silent restart.
	string? DataVersion = null,
	// The identity of the ORDER this result was ranked in (spec: result-set-pageable). DataVersion
	// answers "did the data move"; this answers "did the RANKING move", which it can do with nothing
	// written at all — a rerank route recovering or failing between pages rebuilds the same rows in a
	// different sequence. Carried into the cursor so that becomes a loud refusal instead of a splice.
	string? PoolOrderHash = null,
	// Whether this order came out of a FRESH cross-encoder pass rather than out of the stored pool
	// (KeysetCursor.AssertPoolAlive). A reranked order is a property of ONE PASS — measured, not assumed:
	// the same query over the same data comes back in a different order on the next call — so a cursor is
	// bound to the POOL that pass materialized, and this is what tells the adapter that pool is gone.
	// False for a cache hit, and false for any RRF order (Speed/degraded), which a rebuild DOES reproduce.
	bool PoolRebuiltByRerank = false);

// One board of the methodology quartet as a compact INDEX: a status histogram (`Counts`,
// status slug -> active-node count) plus the board's nodes as header rows (no bodies by
// default). null Name = not provisioned. `Counts` is ALWAYS complete; the node rows are
// subject to the response-wide output budget (spec bounded-result-sets) — when rows were
// cut, `Truncated` is true and `Omitted` says how many rows fell off (null = nothing cut,
// so a board that fits serializes exactly as before).
public sealed record MethodologyBoard(
	string Kind, string? Name, IReadOnlyDictionary<string, int> Counts, IReadOnlyList<TaskNodeHeader> Nodes,
	bool? Truncated = null, int? Omitted = null);

// The methodology quartet as one surface: intake → ideas → spec → work (the pipeline
// order). `Enabled` = all four singleton boards exist. Composes GetAsync per board.
// `Hint` is non-null only when some board's rows were cut by the output budget: a
// human/agent-readable pointer on how to narrow the query (null = complete answer).
public sealed record MethodologyView(bool Enabled, IReadOnlyList<MethodologyBoard> Boards, string? Hint = null);

// One board kind a PROVISIONING PRESET (legacy EnableMethodologyAsync) declares, as reported
// back by the enable call itself (methodology-enable-response-scope): `Name` is the board
// that now serves this kind (null only when another board already owns that name and
// nothing could be provisioned), `Created` is true only when THIS call created it (false on
// an idempotent rerun, or when nothing was created), `Counts` is the same cheap status
// histogram MethodologyBoard carries (no node dump), and `Workflow` is the kind's FSM blocks
// (the tasks_workflow shape) so the response is self-contained — no follow-up call needed to
// know how to use what was just provisioned.
public sealed record MethodologyEnableBoard(
	string Kind, string? Name, bool Created, IReadOnlyDictionary<string, int> Counts,
	IReadOnlyList<WorkflowBlock> Workflow);

// Legacy EnableMethodologyAsync response: the preset that was applied, and the board(s) IT
// provisions — NOT the methodology instance list (tasks_methodology_list); a
// non-quartet preset like `classic` has nothing to do with those four boards, so dumping
// them here described the wrong thing).
public sealed record MethodologyEnableResult(string Preset, IReadOnlyList<MethodologyEnableBoard> Boards);

// Ack of a methodology-definition write: the definition's current revision number (the
// baseline for the next edit), whether this call created a new revision (false = an
// identical resubmit collapsed to a no-op), and how many live nodes the declared
// `migration` rewrote onto the new resolution (0 = nothing needed repair). Conflicts
// throw instead — a singleton document has no partial-batch outcome to report.
public sealed record MethodologyDefAck(long Version, bool Changed, int Migrated = 0);

// The project's active methodology definition plus its revision metadata. A null view
// (from GetMethodologyDefinitionAsync) means the project has no definition and is on the
// built-in MethodologyPresets.
public sealed record MethodologyDefView(MethodologyDefinition Definition, long Version, DateTime Created, DateTime Updated);

// ---- named methodology templates (methodology-template-storage) ----------------------
// Independent of the live process singleton (MethodologyDefView) and of future instance
// entities. Source ∈ stored|builtin|definition:
//   stored     — a row in methodology_templates
//   builtin    — quartet|classic|simple rendered from MethodologyPresets (version 0)
//   definition — dual-read of the legacy singleton def under key "methodology" (compat
//                until instance core lands; def_get still owns the live process read)

// Ack of a template write/delete/snapshot: the template key, its current revision, and
// whether this call created a new revision (false = identical resubmit / delete no-op).
// Conflicts throw — same posture as MethodologyDefAck.
public sealed record MethodologyTemplateAck(string Key, long Version, bool Changed);

// One named template as a full document + envelope. Created/Updated are null for
// builtins (never stored). Version is 0 for builtins.
public sealed record MethodologyTemplateView(
	string Key,
	string Source,
	MethodologyDefinition Definition,
	long Version,
	DateTime? Created,
	DateTime? Updated);

// Compact list row for tasks_methodology_template_list (no full definition body).
public sealed record MethodologyTemplateListItem(
	string Key,
	string Source,
	string Name,
	long Version,
	DateTime? Updated);

// ---- methodology instances (methodology-instance-core) --------------------------------
// A named live process automaton (rules + boards + open/closed). "methodology" without
// qualifier means instance. Process-role singleton (≤1 open board per process-role kind)
// applies INSIDE the instance, not project-wide.

// One board membership row on an instance index (no node bodies).
public sealed record MethodologyInstanceBoard(
	string Name, string Kind, bool Closed, string? WiredBoard = null);

// Compact INDEX of one instance: identity, boards, status, computed summary — no node bodies
// (spec methodology-instance-list-get). Counts = status histogram over open boards' active nodes.
public sealed record MethodologyInstanceView(
	string Name,
	bool Closed,
	long Version,
	DateTime Created,
	DateTime Updated,
	DateTime? ClosedAt,
	// Display name from the stored definition document (may differ from the instance key).
	string DefinitionName,
	IReadOnlyList<string> Kinds,
	IReadOnlyList<MethodologyInstanceBoard> Boards,
	// Active-node status histogram across the instance's open boards (empty when none).
	IReadOnlyDictionary<string, int> Counts,
	// How this instance was created (builtin|template|instance) — informational; may be null
	// for rows written before the field was recorded.
	string? Source = null,
	string? SourceKey = null);

// The project's explicit "active methodology instance" pointer (spec
// methodology-active-instance): controls DEFAULTS only (UI, MCP verbs without an explicit
// instance, tasks_methodology_guide with no `key`) — board membership rules always
// resolve through TaskBoards.MethodologyInstance regardless of what is active here. This is
// the DOMAIN view, whose field keeps the storage-side spelling `Name`; the MCP wire result
// (MethodologyActiveGetResult) exposes it as `key`, the slug address every
// tasks_methodology_* verb takes (mcp-surface-naming-cleanup wave 5 renamed the SURFACE, not
// the stored column — the card forbids data migration). Name is
// null when no pointer is set (resolution then falls back to the single-open-instance case,
// or an explicit "no default" state — never a silent merge). Version is the CAS baseline
// for tasks_methodology_set_active.
public sealed record MethodologyActiveInstanceView(string? Name, long Version);

// Ack of tasks_methodology_set_active: the resulting pointer (null when cleared), whether
// this call changed the stored value, and the new CAS version.
public sealed record MethodologyActiveInstanceAck(string? Name, bool Changed, long Version);

// Ack of instance create/close: the instance key (field kept spelled Name — storage-side
// alignment, see MethodologyActiveInstanceView above), whether this call changed state, and
// the boards that were provisioned (create) or closed (close).
public sealed record MethodologyInstanceAck(
	string Name,
	bool Changed,
	bool Closed,
	IReadOnlyList<MethodologyInstanceBoard> Boards,
	long Version = 0);

// Full rules document of one instance (tasks_methodology_rules_get) — the
// baseline for rules_upsert. Closed instances still return their last rules (read-only).
public sealed record MethodologyInstanceRulesView(
	string Name,
	MethodologyDefinition Definition,
	long Version,
	DateTime Created,
	DateTime Updated,
	bool Closed);

// Ack of instance rules edit: version cursor, whether a new revision was written, and
// how many live nodes the declared `migration` rewrote (0 = none needed). Conflicts /
// unmapped stranded values throw — nothing partially applied.
public sealed record MethodologyInstanceRulesAck(
	string Name,
	long Version,
	bool Changed,
	int Migrated = 0);

// MethodologyGuideView moved to PetBox.Tasks.Engine (methodology-engine-extraction, slice
// 2) — see src/PetBox.Tasks.Engine/Contract/MethodologyGuideView.cs. Namespace unchanged
// (PetBox.Tasks.Contract); PetBox.Tasks references Engine, so this using still resolves it.
