using PetBox.Core.Contract;
using PetBox.Core.Models;
using PetBox.Tasks.Data;
using PetBox.Tasks.Workflow;

namespace PetBox.Tasks.Contract;

// The single entry point to the Tasks module for every caller (MCP tools, Razor
// pages, REST). It owns all reads/writes of the task store plus the domain rules
// (spec validation, workflow application, blockers, delivery roll-up, FSM effects),
// so those rules live in exactly one place instead of being re-implemented by each
// surface. Adapters stay thin: parse input, call the service, shape the response.
// A NetArchTest forbids Web tools/pages from reaching ITaskBoardStore / IRelationStore
// / TasksDb directly, so this interface is the only door.
// It also implements the generic uniform-read contract (ISearchService — spec
// uniform-entity-verbs v2): list = search without a query, relevance = a sort option
// available only with a query. SearchNodesAsync is the richer per-family overload (board
// context + URL prefix); the generic SearchAsync is its plain-envelope projection.
public interface ITasksService : ISearchService<TaskSearchHit, TaskNodeFilter, TaskSortBy>
{
	// --- board lifecycle ---

	// Create a board, validating the spec link first. Returns the new metadata row.
	// `methodologyInstance` selects the board's WORLD (spec methodology-utility-kinds: a
	// board is a member of exactly one) — a real instance key, or the reserved
	// `TaskBoardMeta.UtilityWorld` ("$utility") for the project's utility layer, always
	// legal regardless of how many instances exist. Omitted/null is legacy: legal only
	// for a project with no methodology instance yet (pre-backfill bootstrap); once any
	// instance exists, a caller MUST say which world explicitly. Process-role singleton
	// is enforced inside whichever world is targeted (instance, or the utility bucket).
	// `declaredRole` declares the board's DELIVERY role for usage telemetry — "index" or
	// "corpus" (spec: task-usage-layer-with-declared-role); null = corpus.
	Task<TaskBoardMeta> CreateBoardAsync(string projectKey, string board, string? kind, string? description, string? wiredBoard, string? methodologyInstance = null, string? declaredRole = null, CancellationToken ct = default);
	// Move/adopt a board into a (different) open methodology instance, OR release it into
	// the project's utility layer when `methodologyInstance` is the reserved
	// `TaskBoardMeta.UtilityWorld` sentinel (spec methodology-utility-kinds) — the board's
	// world changes exactly once per call, never to "no world". Enforces process-role
	// singleton inside the target (instance, or the utility bucket).
	Task<TaskBoardMeta> AdoptBoardAsync(string projectKey, string board, string methodologyInstance, CancellationToken ct = default);
	// Set (or clear, when wiredBoard is null/empty) a work board's spec board. Returns
	// whether the row changed and the normalized spec board value.
	Task<(bool Set, string? WiredBoard)> SetWiredBoardAsync(string projectKey, string board, string? wiredBoard, CancellationToken ct = default);
	Task<IReadOnlyList<TaskBoardMeta>> ListBoardsAsync(string projectKey, CancellationToken ct = default);
	Task<bool> DeleteBoardAsync(string projectKey, string board, CancellationToken ct = default);

	// --- observation recurrence signal (work observation-kind-and-dedup) ---
	// Thin doors onto IObservationSignalStore, kept on this interface because Web may not
	// reach the data-layer store directly (see the NetArchTest note above) — the actual
	// dedup DECISION (AutocaptureDedup.FindDuplicateKeyAsync) lives in PetBox.Web and calls
	// these around it.

	// Every ACTIVE node's dedup pool entry on a kind-`observation` board: its slug key,
	// stable NodeId, live status (so the caller can tell a hit landed on an already-`fixed`
	// node — the regression signal) and dedup TEXT (title + body, textual — not semantic —
	// per spec observation-recurrence-is-ranked). Empty board or a board that isn't kind
	// `observation` yields an empty list, never an error (the caller is expected to have
	// already checked the board's kind before bothering to call this).
	Task<IReadOnlyList<ObservationDedupCandidate>> ListObservationDedupCandidatesAsync(string projectKey, string board, CancellationToken ct = default);
	// Seed the signal row for a BRAND NEW observation node (no dedup match found) —
	// RecurrenceCount starts at 1. No-op if no IObservationSignalStore was wired (DI-optional,
	// see TasksService's constructor comment).
	Task RecordObservationFirstSeenAsync(string projectKey, string nodeId, CancellationToken ct = default);
	// A dedup hit landed on an existing node instead of creating a new one: bump its
	// RecurrenceCount/LastSeenAt (and RecurredAfterFixAt when `currentlyFixed`). Returns the
	// new RecurrenceCount (0 if no store was wired).
	// `sessionId` (work observation-recurrence-session-provenance, spec
	// observation-recurrence-carries-session-provenance): the session that produced THIS
	// sighting — unioned onto the existing node's accumulating provenance (originSessions),
	// the SAME plan_node_sessions mechanism a normal upsert touch uses (TaskUpsertAssociations.
	// SetOriginSessionsAsync), reused rather than reinvented. Optional and structurally
	// incomplete by design (see spec body): null/empty records nothing and never errors.
	Task<long> RecordObservationRecurrenceAsync(string projectKey, string nodeId, bool currentlyFixed, string? sessionId = null, CancellationToken ct = default);
	// Attach a `seen` observation to an EXISTING obligation node (slug or 32-hex NodeId,
	// resolved project-wide) instead of creating a new one — the attach half of
	// tasks_observation_promote (work observation-promote-to-existing-obligation). Refused
	// BEFORE any write: the observation itself, a node on a system board, or a node already
	// in a terminal-cancel status under ITS OWN board's runtime. An open obligation moves
	// the observation seen -> promoted (the existing terminal hook then applies as usual);
	// an already terminal-ok obligation moves it promoted -> fixed in the same call and
	// stamps FixedByNodeId/FixedAt — never parked at `promoted`. A pre-existing
	// observation_obligation edge (e.g. made earlier via relations_create) is completed,
	// not duplicated. Returns both nodes' details after the move.
	Task<ObservationObligationAttachView> AttachObservationObligationAsync(string projectKey, string observation, string existingObligation, string? sessionId = null, CancellationToken ct = default);

	// --- observation dedupe queue + off-write merge (work chore-dedupe-off-write) ---
	// The semantic leg and its judge are no longer on the write path: a create with no EXACT
	// normalized-text twin is queued (Enqueue) and a background sweep decides later. Every door
	// below is a no-op-safe fallback (empty/false/0) when no IObservationDedupQueueStore was wired,
	// the same posture as the observation-signal doors above.

	// Queue created nodes against the revision they landed on — `Version`/`Status` are the CAS
	// baseline and the "has anybody touched it since?" test the sweep later applies.
	Task EnqueueObservationDedupAsync(string projectKey, string board, IReadOnlyList<ObservationDedupPendingInput> nodes, string? sessionId = null, CancellationToken ct = default);
	// EVERY queued row for the project (the table is bounded by writes since the last sweep); the
	// sweep filters due-ness + orders oldest-first itself, so the schedule stays one readable place.
	Task<IReadOnlyList<ObservationDedupPendingView>> ListObservationDedupPendingAsync(string projectKey, CancellationToken ct = default);
	// The queue entry is done with — NONE, merged, skipped, or given up on. Clearing is what makes a
	// decision FINAL, so it happens last, after whatever the decision caused.
	Task ClearObservationDedupPendingAsync(string projectKey, string nodeId, CancellationToken ct = default);
	// A judge attempt that could not answer: count it and stamp when the next one may run. Returns
	// the NEW attempt count (0 when the node is not queued), so the caller can tell the last
	// attempt from the ones before it. The count moves in ONE atomic UPDATE ... RETURNING: two
	// overlapping sweeps increment the same row instead of both reading the old value and writing
	// it + 1 (which would let the attempt budget be spent twice over).
	Task<int> RecordObservationDedupAttemptAsync(string projectKey, string nodeId, DateTime nextAttemptAt, string? lastError = null, CancellationToken ct = default);
	// The per-project sweep lease: TRUE only for the one caller that won it. Expires on its own, so
	// a sweep that dies mid-pass cannot block the next one forever.
	Task<bool> TryAcquireObservationDedupLeaseAsync(string projectKey, string owner, TimeSpan ttl, CancellationToken ct = default);
	// Push this owner's lease out by `ttl` — the sweep renews per item because one pass can outlive
	// the TTL. FALSE means the lease is no longer ours (it expired and somebody else took it), and
	// the pass must stop rather than keep deciding under a lease it does not hold.
	Task<bool> RenewObservationDedupLeaseAsync(string projectKey, string owner, TimeSpan ttl, CancellationToken ct = default);
	Task ReleaseObservationDedupLeaseAsync(string projectKey, string owner, CancellationToken ct = default);
	// The domain MERGE behind the sweep's SAME verdict (see the implementation for what moves):
	// recurrence + session provenance onto `canonicalNodeId`, then a SOFT delete of the pending
	// node with a `merged into <key>` audit comment. `expectedVersion` is the CAS baseline — a node
	// edited since enqueue is answered `node-changed` and left alone.
	Task<ObservationMergeView> MergeObservationDedupAsync(string projectKey, string board, string pendingNodeId, long expectedVersion, string canonicalNodeId, string? sessionId = null, CancellationToken ct = default);

	// --- methodology quartet (intake+ideas+spec+work as a per-project singleton unit) ---

	// Provision a methodology preset's board(s) if missing and (quartet only) auto-wire
	// work->spec. `preset` selects the board set (default MethodologyPresets.
	// DefaultProvisioningPreset = "quartet" = intake/ideas/spec/work; unknown slug is a clear
	// error). Idempotent for the quartet (its kinds are one-per-project); a non-singleton preset
	// (e.g. "classic") just leaves an existing board alone. Returns what THIS preset provisioned
	// — NOT the quartet surface (GetMethodologyAsync's job; irrelevant to a non-quartet preset).
	Task<MethodologyEnableResult> EnableMethodologyAsync(string projectKey, string preset = MethodologyPresets.DefaultProvisioningPreset, CancellationToken ct = default);
	// The quartet as one compact INDEX (intake→ideas→spec→work): header rows (no body by
	// default) + a status histogram per board. `bodyLen`>0 slices the first N body chars into
	// each row; `includeBoards` (kind names) restricts which quartet boards return. Enabled =
	// all four exist (independent of the filter). Node rows share one response-wide output
	// budget (status histograms are always complete); an over-budget board is prefix-cut and
	// flagged Truncated/Omitted, with a narrowing Hint on the view — never silently.
	Task<MethodologyView> GetMethodologyAsync(string projectKey, int bodyLen = 0, string[]? includeBoards = null, string? urlPrefix = null, CancellationToken ct = default);
	// The workspace owning a project, or null if unknown. Adapters use it to assemble per-node
	// UI permalinks (the URL is workspace-scoped but the MCP surface carries only projectKey).
	Task<string?> ResolveWorkspaceAsync(string projectKey, CancellationToken ct = default);
	// --- the project's utility layer of kinds (spec methodology-utility-kinds) ---
	//     Storage predates the instance model (it was the project's one-and-only
	//     methodology definition before methodology-instance-core); reclaimed here as the
	//     LIVE home for kinds that are project-homed rather than instance-declared — a kind
	//     this document declares resolves types/statuses/transitions from data for any board
	//     carrying the explicit TaskBoardMeta.UtilityWorld sentinel membership
	//     (TaskBoardMeta.IsUtilityMembership) — NEVER a legacy null-membership board (that
	//     stays on the untouched pre-instance-core presets/active-instance path); any other
	//     kind, or a project with no utility document yet, falls back to the built-in
	//     presets. Exposed over MCP as tasks_methodology_utility_get/_upsert.

	// Validate and store the project's utility-layer definition as a new temporal revision.
	// `version` is the baseline the author last saw (0 = "I believe none exists yet");
	// optimistic concurrency: a moved baseline throws, naming the current version so the
	// caller re-reads and rebases. An identical resubmit is a no-op (Changed=false).
	// A CHANGE is checked against live data first (spec primitives-schema-migration):
	// every active node on a board whose kind the old or new definition declares must fit
	// the NEW resolution; `migration` declares per-kind {from,to} type/status repairs for
	// values that don't (applied only where invalid). Any node still incompatible rejects
	// the whole call naming the offenders — nothing is written. When everything is mapped,
	// the definition commits first and the repaired nodes are rewritten as new temporal
	// revisions (a system write — no FSM guards; the mapping IS the sanctioned transition);
	// Migrated counts them.
	Task<MethodologyDefAck> DefineMethodologyAsync(string projectKey, MethodologyDefinition def, long version, IReadOnlyList<MethodologyMigration>? migration = null, CancellationToken ct = default);
	// The project's active methodology definition + its revision metadata, or null when
	// the project has none (it is then on the built-in MethodologyPresets).
	Task<MethodologyDefView?> GetMethodologyDefinitionAsync(string projectKey, CancellationToken ct = default);
	// The agent-facing PROCESS GUIDE derived at runtime from OPEN methodology instances
	// (instance rules + preset kinds not overridden): markdown prose + structured invariants.
	// Optional `key` selects one instance explicitly. When null, resolution is the SAME
	// seam GetRuntimeAsync uses (spec methodology-active-instance): the active pointer when
	// set and pointing at an open instance, else the single open instance when there is
	// exactly one, else an explicit "N open, none active" guide — NEVER a silent
	// kind/linkKind/tagAxis merge across several open instances (the old heuristic this
	// replaced). Source is "instance" (named, or the single unambiguous open one) | "active"
	// (resolved via the pointer) | "ambiguous" (N open, no valid pointer) | "presets" (0
	// open). Deterministic and bounded — no truncation.
	Task<MethodologyGuideView> GetMethodologyGuideAsync(string projectKey, string? key = null, CancellationToken ct = default);

	// --- named methodology templates (independent of live process / instances) ---
	// Templates are reusable MethodologyDefinition documents. Write NEVER provisions
	// boards, never rewrites live nodes, and never mutates live instance rules. Builtins
	// (quartet|classic|simple) are readable via the same get/list contract (source=
	// "builtin"); the legacy singleton methodology_defs dual-reads as source="definition"
	// under key "methodology" when no stored template owns that key (history only — not
	// the live process path).

	// Upsert a named template. `version` is the watermark baseline (0 = create). Builtin
	// keys are rejected. Validates the definition document; stores only.
	Task<MethodologyTemplateAck> UpsertMethodologyTemplateAsync(string projectKey, string key, MethodologyDefinition def, long version, CancellationToken ct = default);
	// Soft-delete a stored template (temporal close). Builtin keys rejected. Missing key
	// is an idempotent no-op (Changed=false).
	Task<MethodologyTemplateAck> DeleteMethodologyTemplateAsync(string projectKey, string key, long version, CancellationToken ct = default);
	// Get one template by key: stored → builtin → dual-read definition (key "methodology"
	// only) → null. Builtins always resolve.
	Task<MethodologyTemplateView?> GetMethodologyTemplateAsync(string projectKey, string key, CancellationToken ct = default);
	// List builtins + stored templates (+ dual-read definition entry when present).
	Task<IReadOnlyList<MethodologyTemplateListItem>> ListMethodologyTemplatesAsync(string projectKey, CancellationToken ct = default);
	// Snapshot source rules into a named template (write-only of the template; source is
	// never mutated). `from`: null/"effective" = singleton def if present else builtin
	// quartet; "preset:quartet|classic|simple" (or bare builtin slug); "instance:<key>" =
	// snapshot the named instance's rules.
	Task<MethodologyTemplateAck> SnapshotMethodologyTemplateAsync(string projectKey, string key, long version, string? from = null, CancellationToken ct = default);

	// --- methodology instances (named live process automata) ---
	// create from explicit source (builtin|template|instance) → rules + boards in one act.
	// list/get = compact index (identity, boards, status, summary; no node bodies).
	// close = close instance + all member boards (history readable, no new work).

	Task<MethodologyInstanceAck> CreateMethodologyInstanceAsync(string projectKey, string key, string source, string sourceKey, CancellationToken ct = default);
	Task<IReadOnlyList<MethodologyInstanceView>> ListMethodologyInstancesAsync(string projectKey, CancellationToken ct = default);
	Task<MethodologyInstanceView?> GetMethodologyInstanceAsync(string projectKey, string key, CancellationToken ct = default);
	Task<MethodologyInstanceAck> CloseMethodologyInstanceAsync(string projectKey, string key, CancellationToken ct = default);
	// Full rules document of one instance (baseline for rules_upsert), or null when missing.
	Task<MethodologyInstanceRulesView?> GetMethodologyInstanceRulesAsync(string projectKey, string key, CancellationToken ct = default);
	// Replace a LIVE instance's rules with optimistic concurrency + declarative live-node
	// migration (same `migration` map as DefineMethodologyAsync). Scoped to this instance's
	// member boards only. Closed instances reject the write. Unmapped stranded values reject
	// the whole call naming the offenders — nothing is written. Template edits never call this.
	Task<MethodologyInstanceRulesAck> DefineMethodologyInstanceRulesAsync(
		string projectKey, string key, MethodologyDefinition def, long version,
		IReadOnlyList<MethodologyMigration>? migration = null, CancellationToken ct = default);

	// --- active instance pointer (spec methodology-active-instance) ---
	// The project's explicit "which instance is active" default: controls DEFAULT
	// surfaces (UI, MCP verbs without an explicit instance, tasks_methodology_guide with no
	// `key`) — NEVER board membership rules, which always resolve through a board's own
	// TaskBoards.MethodologyInstance regardless of what is active here.

	// The raw stored pointer (Name null when never set / cleared) + its CAS version.
	Task<MethodologyActiveInstanceView> GetActiveMethodologyInstanceAsync(string projectKey, CancellationToken ct = default);
	// Set (key not null) or clear (key null) the pointer. `key` MUST reference an OPEN
	// instance — a missing or closed instance is rejected, nothing is written. `version` is
	// the watermark baseline from GetActiveMethodologyInstanceAsync (0 = no prior read).
	Task<MethodologyActiveInstanceAck> SetActiveMethodologyInstanceAsync(string projectKey, string? key, long version, CancellationToken ct = default);

	// The EFFECTIVE default instance KEY — same resolution seam GetRuntimeAsync/
	// GetMethodologyGuideAsync use internally (the active pointer when set and open, else the
	// single open instance when there is exactly one, else null for 0-or-ambiguous), exposed as
	// a bare key for surfaces that need to ask "is board X's own instance the project's current
	// default?" (spec methodology-inactive-visibility) without re-deriving a whole
	// MethodologyRuntime just to compare identity. Never touches board membership.
	Task<string?> ResolveDefaultMethodologyInstanceAsync(string projectKey, CancellationToken ct = default);

	// Close (closed=true) or reopen (closed=false) a board.
	Task<bool> SetClosedAsync(string projectKey, string board, bool closed, CancellationToken ct = default);
	Task<bool> BoardExistsAsync(string projectKey, string board, CancellationToken ct = default);

	// --- nodes ---

	// The active task nodes of one board (flat slugs + part_of projection) with links and
	// (spec boards) delivery. Kept for the Razor board UI and as the enrichment core the
	// unified SearchNodesAsync composes; the MCP read verb is tasks_search.
	// `status` (slugs, case-insensitive) filters on top of the selection; a terminal status
	// named in the filter returns its nodes even when includeClosed is false (an explicit
	// ask overrides the default hiding); an unknown slug for the board's kind is rejected.
	// `includeBody` (board-page-cost, default true = the historical behavior): false lets a
	// caller that already knows nothing on its render shows Body (a board view with the body
	// field off) skip the column in the DB read entirely — every TaskNodeView.Body comes back
	// "" instead. Callers that need the real body (GetNodeAsync, tasks_search, …) never set this.
	Task<PlanBoardView> GetAsync(string projectKey, string board, bool includeClosed = false, bool includeBody = true, string? under = null, string? urlPrefix = null, string[]? status = null, CancellationToken ct = default);
	// board-search-stem-lookup: a SCALAR "has this board changed at all" probe — two independent
	// SQL aggregates (MAX(Version) over plan_nodes, MAX(ValidFrom/ValidTo) over node_tag), NO row
	// materialization. Exists specifically for a cache/ETag check that must stay cheap on EVERY
	// call (including a 304 revalidation) — GetAsync(includeBody:false) is already lean (no Body
	// column), but it still selects and materializes every node row, which is the wrong cost for
	// "did anything change" alone. Node tags are the reason this isn't just MAX(Version): they live
	// in a SEPARATE SCD-2 table (node_tag: ValidFrom/ValidTo) that TagStore.SetAsync never threads
	// back into the owning TaskNode's own Version column, so a probe over plan_nodes alone would
	// miss a tag-only edit (add/remove a tag with no other change) and serve a stale cached
	// lookup after one.
	Task<BoardChangeStamp> GetBoardChangeStampAsync(string projectKey, string board, CancellationToken ct = default);
	// One node by its stable NodeId alone (cross-board): the enriched node view + its owning
	// board + part_of ancestor chain (root→parent). null when no active node carries the id.
	// Powers the per-node detail page (addresses a node by id, not by board/slug).
	Task<NodeDetailView?> GetNodeAsync(string projectKey, string nodeId, CancellationToken ct = default);
	// One node by its human-readable (board, slug) address — the canonical slug-URL form
	// (node-slug-addressable). Resolves the slug to its NodeId then reuses GetNodeAsync. null
	// when no active node on that board carries the slug.
	Task<NodeDetailView?> GetNodeBySlugAsync(string projectKey, string board, string slug, CancellationToken ct = default);
	// One node of a named board addressed by slug OR NodeId (32-hex = NodeId, mirroring
	// specRef/partOf resolution), returned in FULL — an addressed read, so terminal-status
	// nodes come back too (no includeClosed here). Throws a clear error naming the board
	// when the node doesn't exist (never an empty answer). Composes GetNodeAsync /
	// GetNodeBySlugAsync (the node-detail-page precedent).
	Task<NodeDetailView> GetNodeOnBoardAsync(string projectKey, string board, string node, string? urlPrefix = null, CancellationToken ct = default);
	// Batch sibling of GetNodeOnBoardAsync (tasks_node_get `nodes[]`, mirrors memory_get
	// key/keys): SOFT — a slug/NodeId that doesn't resolve on `board` (miss, or a hit that
	// lives on a different board) is silently dropped rather than throwing, and the answer
	// preserves the CALLER'S requested order (not dedup/sort order). An empty `nodes` or an
	// all-miss batch returns an empty list — never an error.
	Task<IReadOnlyList<NodeDetailView>> GetNodesOnBoardAsync(string projectKey, string board, IReadOnlyList<string> nodes, string? urlPrefix = null, CancellationToken ct = default);
	// Resolve a node reference (slug or 32-hex NodeId) to its stable NodeId — the uniform
	// slug-or-NodeId convention (uniform-node-refs) for surfaces that take a bare node ref
	// (relations, comments). A NodeId-shaped value passes through untouched. A slug resolves
	// over the ACTIVE nodes: on `board` when given (board-unique, so never ambiguous), else
	// across EVERY board in the project — unambiguous resolves; the same slug on 2+ boards
	// is an error naming the boards (pass the NodeId); a miss is a clear error, never null.
	Task<string> ResolveNodeRefAsync(string projectKey, string nodeRef, string? board = null, CancellationToken ct = default);

	// Miss-tolerant sibling for SOFT single-node reads (relations_list/comments_search): null on a
	// no-match (caller returns an empty result), ambiguous cross-board slug still throws. NodeId
	// form passes through unchecked.
	Task<string?> ResolveNodeRefOrNullAsync(string projectKey, string nodeRef, string? board = null, CancellationToken ct = default);
	// Batch-resolve `[[slug]]` node mentions for the read surfaces (node-ref-autolink). Each
	// input slug resolves over the project's ACTIVE nodes to its current location, matching BOTH
	// current keys AND former keys (rename history via PrevKey lineage) so a mention survives a
	// rename. A current key takes precedence over a former key of the same spelling; a slug that
	// resolves to 2+ boards (ambiguous) or to nothing is OMITTED from the map (the renderer then
	// leaves the mention literal). One batched read of the project's node history — no per-slug
	// loop. The key of each returned entry is the REQUESTED slug (as mentioned).
	Task<IReadOnlyDictionary<string, NodeRefResolution>> ResolveSlugsAsync(string projectKey, IReadOnlyCollection<string> slugs, CancellationToken ct = default);
	// Validate a relation kind against the INSTANCE vocabulary of the from-node's board
	// (methodology-instance-scoped-axes): builtin process kinds
	// (task_spec|issue_task|idea_spec|blocks|part_of|supersedes), builtin neutral kinds
	// (relates_to|depends_on|mirrors — free semantic edges, no FSM effects), and the kinds
	// the board's methodology instance declares (linkKinds). When `fromNodeId` is omitted
	// or the node/board has no instance membership, falls back to open-instance merge /
	// presets (never methodology_defs). Returns the normalized (lowercased) kind; an
	// unknown kind throws, listing every valid kind for that scope. RelationTools calls
	// this after resolving the from-node (the store itself is not definition-aware).
	Task<string> ValidateRelationKindAsync(string projectKey, string kind, string? fromNodeId = null, string? toNodeId = null, CancellationToken ct = default);
	// Project a board by an ORDERED list of tag namespaces (e.g. [area, concern]): nodes
	// bucketed by their tag value in each namespace ("(none)" for untagged), nested in
	// dimension order, each group with a delivery roll-up. The projection is a view — it
	// never touches part_of (tag-grouping-is-projection).
	Task<GroupedBoardView> GetGroupedAsync(string projectKey, string board, IReadOnlyList<string> groupBy, CancellationToken ct = default);
	// Declarative temporal upsert of task nodes (workflow + spec/blocker rules + effects).
	// The result is a pure write-ack (spec sinceversion-contract): the echoed Added/Updated/
	// Removed cover ONLY this call — the patched nodes plus rows revised/closed by the call's
	// own cascade effects (a superseded node obsoleted, an unblocked task, a deleted
	// subtree). The write carries NO cursor parameter and never returns other writers'
	// history; CurrentVersion is the board-wide cursor to feed DeltaAsync (the only
	// delta/catch-up surface).
	// `actor` carries the caller's CAPABILITIES (null = TasksActor.None): transitions whose
	// methodology declares EnforceApproval demand an approving actor — the doors translate
	// their auth (tasks:approve scope at the MCP door, the cookie-authenticated owner in
	// the UI) into it; the module itself never reads the request.
	// `atomic` (default TRUE) is the batch policy: all-or-nothing — any conflict, guard refusal
	// or stale baseline aborts the WHOLE call and nothing is written. `atomic: false` is an
	// explicit opt-in to PARTIAL apply: the valid nodes land, each refused node comes back in
	// `conflicts[]` with its own reason, and a node that references a refused node of the SAME
	// call (partOf/blockedBy/supersedes, transitively) is refused too — so a partial write never
	// leaves a dangling reference.
	// `sessionId` (node-origin-provenance) is the CALLER'S session, passed EXPLICITLY — there is
	// no server-side source to infer it from. The MCP transport's own `Mcp-Session-Id` is empty on
	// 100% of real calls (measured: 3750 MCP calls over 30 days, every one of them stateless), and
	// the delivery_events session id lives in a DIFFERENT identifier space, so auto-filling from
	// either would mint provenance pointing at nothing. It does two things and only these two:
	// stamps OriginSessionId on nodes this call CREATES (write-once), and unions itself into every
	// touched node's provenance association. Omitted/blank is LEGAL — the write proceeds, the node
	// simply carries no origin — and is reported by the missing-sid detector (a warning naming
	// board+key per created node, plus a per-call count on the tasks_upsert span). Refusing the
	// write instead was considered and REJECTED: it would break every existing caller at once.
	Task<UpsertOutcome> UpsertAsync(string projectKey, string board, IReadOnlyList<NodePatch> nodes, TasksActor? actor = null, bool atomic = true, string? sessionId = null, CancellationToken ct = default);
	// Nodes added/updated/removed since the cursor (no writes).
	Task<UpsertOutcome> DeltaAsync(string projectKey, string board, long sinceVersion, CancellationToken ct = default);
	// The unified tasks read (spec uniform-entity-verbs v2) behind tasks_search — the one
	// read verb where list = search without a query.
	//   No Query  → deterministic LISTING: the filter's board (or every board — rows then
	//     carry their board), default order priority-then-key, overridable by Sort
	//     (created/updated/title/priority; Relevance is rejected without a query).
	//   With Query → relevance SELECTION over the hybrid machinery (lexical FTS ⊕ semantic
	//     vectors, RRF-fused): the lexical/filter side is a PREDICATE, the fused ranking
	//     supplies a bounded CANDIDATE POOL of max(3×limit, 50); default order = fused
	//     relevance, an explicit Sort reorders WITHIN the selected set. Retrievers provenance
	//     is filled. search-hides-terminal-nodes: a default query already reaches terminal-OK
	//     (accepted/Done — a success state); terminal-CANCEL (rejected/cancelled) needs
	//     StatusKind naming it, same as listing.
	// Filter fields (board/under/status/keys/statusKind) narrow the pool in both modes;
	// a terminal status named in Status — and any node addressed via Keys — returns without
	// any StatusKind widening (an explicit ask). BodyLen slices row bodies (0 = full); Limit caps rows
	// (0 = unbounded listing / the adapter's query default). Board context (kind/wiredBoard/
	// currentVersion) is filled when the read is board-scoped.
	Task<TaskSearchResult> SearchNodesAsync(string projectKey, SearchRequest<TaskNodeFilter, TaskSortBy> request, string? urlPrefix = null, CancellationToken ct = default);
	// Exact-identifier surfacing for SEARCH surfaces (spec exact-identifier-search-surfacing):
	// resolve `identifier` (a slug or 32-hex NodeId) to EVERY exactly-matching node — including
	// terminal/closed nodes a default query-mode search would otherwise hide — each carrying its
	// board. `identifier` is tried literally AND as a kebab-normalized candidate (trim, collapse
	// internal whitespace/underscores to one hyphen, casefold — search-hides-terminal-nodes),
	// so "methodology redesign" also reaches the `methodology-redesign` slug. Unlike
	// ResolveNodeRefAsync (a WRITE-addressing resolver that throws on a miss/ambiguity), this is
	// a soft read: a miss is an empty list, and a slug living on several boards returns ALL of
	// them (ambiguity is not an error in search). Ordered by board for a stable multi-board
	// result; `board` narrows to one board. Backs the tasks_search escape hatch and the UI
	// cross-scope identifier leg.
	// `statusKindFacet` (tasks-search-drop-terminal-default): the visibility facet the exact leg is
	// subject to — null/empty = neutral (the raw resolver, terminal included); a non-empty set keeps
	// only hits whose StatusKind (from search_meta) is in it (a no-meta hit kept). The exact leg no
	// longer force-surfaces terminal nodes past the facet (supersedes exact-identifier-search-surfacing).
	Task<IReadOnlyList<TaskSearchHit>> ExactIdentifierHitsAsync(string projectKey, string identifier, string? board = null, string? urlPrefix = null, IReadOnlyList<string>? statusKindFacet = null, CancellationToken ct = default);
	// The board's workflow surface, DATA-DRIVEN: a kind the project's methodology definition
	// declares resolves from the definition (blocks as declared, transitions carrying
	// preconditionArtifact); any other kind falls back to the built-in presets exactly as
	// before (identical FSMs collapsed into one block). Powers tasks_workflow.
	Task<BoardWorkflowView> GetBoardWorkflowAsync(string projectKey, string board, CancellationToken ct = default);
	// The project's data-driven FSM resolution seam — the SAME MethodologyRuntime the MCP
	// tools resolve through (spec methodology-active-instance): the active-instance pointer
	// when set and open; else the single open instance when there is exactly one
	// (unambiguous without a pointer); else the built-in presets — NEVER a merge across
	// several open instances with no pointer (that silent heuristic is gone; see
	// GetMethodologyGuideAsync for the human-readable "ambiguous" explanation of that state).
	// UI pages resolve kind name / quick-add / terminality / next-statuses off this so a
	// custom kind behaves the same on UI, MCP and REST. Prefer GetRuntimeForBoardAsync when a
	// board is known (instance membership). Immutable and cheap (built once per call).
	Task<MethodologyRuntime> GetRuntimeAsync(string projectKey, CancellationToken ct = default);
	// Board-scoped resolution: the board's methodology instance rules when membership is
	// set, else the project-level active-instance resolution (legacy unassigned boards).
	Task<MethodologyRuntime> GetRuntimeForBoardAsync(string projectKey, string board, CancellationToken ct = default);

	// --- UI helpers (board page renders the raw active nodes in its own tree order) ---

	Task<IReadOnlyList<TaskNode>> ListActiveNodesAsync(string projectKey, string board, CancellationToken ct = default);
	// Quick-add from the board UI: drops a node into the `incoming` phase with a
	// generated key, the kind's initial status/type, and a stable NodeId.
	Task QuickAddAsync(string projectKey, string board, string name, string? body, long priority, CancellationToken ct = default);

	// --- system surface (petbox_report_issue: report-to-maintainer, not project-scoped) ---

	// File an issue node onto a triage board (auto-created), returning its key. `reporter` is the
	// RESOLVED reporting project (never a raw "*" claim) and is recorded as a `reporter:<project>`
	// tag so the reporter can read its own reports back (petbox_report_issue_status); null files
	// the report untagged rather than failing the write.
	Task<string> ReportIssueAsync(string project, string board, string title, string body, string? reporter = null, CancellationToken ct = default);
}
