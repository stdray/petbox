using System.Text.RegularExpressions;
using LinqToDB;
using LinqToDB.Data;
using Microsoft.Extensions.Logging;
using PetBox.Core.Contract;
using PetBox.Core.Data.Temporal;
using PetBox.Core.Models;
using PetBox.Core.Observability;
using PetBox.Core.Search;
using PetBox.Core.Settings;
using PetBox.LlmRouter.Contract;
using PetBox.Tasks.Contract;
using PetBox.Tasks.Data;
using PetBox.Tasks.Services.Methodology;
using PetBox.Tasks.Services.NodeRef;
using PetBox.Tasks.Services.Search;
using PetBox.Tasks.Services.Upsert;
using PetBox.Tasks.Validation;
using PetBox.Tasks.Workflow;

namespace PetBox.Tasks.Services;

// The one implementation of ITasksService: the single door to the task store. All the
// domain logic that used to live in the MCP tool layer (spec validation, workflow
// application, blocker/spec-link invariants, delivery roll-up, FSM effects) lives here,
// so the MCP tools, Razor pages and REST share exactly one code path into the data.
public sealed partial class TasksService : ITasksService
{
	readonly ITaskBoardStore _boards;
	readonly IRelationStore _relations;
	readonly ITagStore _tags;
	readonly ICommentService _comments;
	// Optional embedding capability (DI auto-fills when an LLM router is registered).
	// Null → semantic search disabled and embed-on-write skipped (lexical-only); never throws.
	readonly ILlmClient? _llm;
	// Relevance re-ranking policy — here only the semantic-noise floor is consumed (query search).
	// Optional (DI fills it). Handed to the per-query SearchService so a degraded retriever leg
	// (e.g. no Embed route → semantic never ran) is logged, not merely flagged in the response.
	readonly ILogger<TasksService>? _log;
	// Node identity (slug / NodeId) resolution — private collaborator, not DI-registered.
	readonly NodeRefResolver _nodeRefs;
	// Post-write stages for UpsertAsync (associations + FSM/delete effects).
	readonly TaskTransitionEffects _effects;
	readonly TaskUpsertAssociations _associations;
	// Methodology definition storage + live schema migration — private collaborator.
	readonly MethodologyDefinitionService _methodologyDefs;
	// Named methodology templates (independent of live process / instances).
	readonly MethodologyTemplateService _methodologyTemplates;
	// Named methodology instances (live process automata + board membership).
	readonly MethodologyInstanceService _methodologyInstances;
	// The ordered relevance POOL cache (spec: result-set-pageable) — what keeps page 2 from paying for
	// the cross-encoder a second time. When DI supplies nothing (tests, direct construction) the
	// fallback is SearchPoolCache.Disabled, which stores nothing and says so: the feature stays CORRECT
	// (every page re-materializes the pool deterministically) and loses only the latency win. It used
	// to be a private per-instance cache instead, which — on a service that is SCOPED per request —
	// could never be read back by anyone and was therefore quiet slowness dressed as a cache.
	readonly SearchPoolCache _poolCache;
	// Rerank candidate budget inputs (rerank-budget-params-to-settings), read per query at
	// Scope.Project via RerankCandidateBudget.ResolveAsync — null (DI absent, direct/test
	// construction) falls back to the compiled-in RerankCandidateBudget() default, same posture as
	// _llm/_log above.
	readonly ISettingsResolver? _settings;
	// Recurrence signal store for kind `observation` nodes (work observation-kind-and-dedup).
	// Optional (DI fills it — see Program.cs) so the other 60-odd direct `new TasksService(...)`
	// test construction sites do not all need updating; every method that reads/writes it is a
	// no-op-safe fallback when it is null, same posture as _llm/_settings above. The dedup
	// DECISION itself (AutocaptureDedup.FindDuplicateKeyAsync) lives one layer up, in
	// PetBox.Web (internal to that assembly) — this service only stores the pool the decision
	// reads and the counter it bumps.
	readonly IObservationSignalStore? _observationSignals;
	// The durable queue behind the observation dedupe guard's OFF-WRITE semantic leg (work
	// chore-dedupe-off-write) — same optional posture as _observationSignals above: null keeps every
	// queue door a no-op, so the ~60 direct `new TasksService(...)` construction sites stay valid.
	readonly IObservationDedupQueueStore? _observationDedupQueue;

	// Dependency-free declarative invariants (immutable NodeId/type). Static — no state.
	static readonly TaskNodeChangeValidator ChangeValidator = new();

	// MRL truncation dim for the vector index (must match TasksVectorizationJob). The fusion
	// candidate depth is per-request: max(3×limit, 50) — see SearchNodesAsync.
	const int VectorDim = 1024;

	// The per-leg candidate depth a PAGED (WholePool) query uses — fixed, so the pool a caller walks
	// cannot change shape when they change page size (spec: result-set-pageable). 50 is the floor a
	// default read already used, so the common path is unchanged.
	public const int PagedCandidateDepth = 50;

	public TasksService(ITaskBoardStore boards, IRelationStore relations, ITagStore tags, ICommentService comments, ILlmClient? llm = null,
		ILogger<TasksService>? log = null, SearchPoolCache? poolCache = null, ISettingsResolver? settings = null,
		IObservationSignalStore? observationSignals = null, IObservationDedupQueueStore? observationDedupQueue = null)
	{
		_boards = boards;
		_relations = relations;
		_tags = tags;
		_comments = comments;
		_llm = llm;
		_log = log;
		_poolCache = poolCache ?? SearchPoolCache.Disabled;
		_settings = settings;
		_observationSignals = observationSignals;
		_observationDedupQueue = observationDedupQueue;
		_nodeRefs = new NodeRefResolver(boards);
		_effects = new TaskTransitionEffects(boards, relations, tags, log);
		// Per-board methodology resolution for effects that reach a node on ANOTHER board (the
		// terminal-blocker rule and the delete unblock both judge the DEPENDENT by the
		// dependent's own document). Bound after construction — circular-safe via delegate, the
		// same shape as BindInstanceRules below.
		_effects.BindBoardRuntime(GetRuntimeForBoardAsync);
		_associations = new TaskUpsertAssociations(boards, relations, tags, _effects);
		_methodologyDefs = new MethodologyDefinitionService(boards);
		_methodologyTemplates = new MethodologyTemplateService(boards, _methodologyDefs, instanceRules: null);
		// instance service needs template source resolution + optional counts for list/get.
		_methodologyInstances = new MethodologyInstanceService(boards, _methodologyTemplates, CountActiveStatusesAsync);
		// Wire instance snapshot source into templates after both exist (circular-safe via delegate).
		_methodologyTemplates.BindInstanceRules(async (projectKey, instanceKey, ct) =>
			await _methodologyInstances.GetDefinitionAsync(projectKey, instanceKey, allowClosed: true, ct));
	}

	// Status histogram for one board's active nodes (instance list/get summary).
	Task<IReadOnlyDictionary<string, int>> CountActiveStatusesAsync(string projectKey, string board, CancellationToken ct)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var statuses = ctx.TaskNodes
			.Where(n => n.Board == board && n.ActiveTo == null)
			.Select(n => n.Status)
			.ToList();
		IReadOnlyDictionary<string, int> counts = statuses.GroupBy(s => s, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
		return Task.FromResult(counts);
	}

	// ---- board lifecycle ----

	public async Task<TaskBoardMeta> CreateBoardAsync(string projectKey, string board, string? kind, string? description, string? wiredBoard, string? methodologyInstance = null, string? declaredRole = null, CancellationToken ct = default)
	{
		// World: a real instance key, the reserved UtilityWorld sentinel (spec methodology-
		// utility-kinds — always legal, first-class regardless of how many instances exist),
		// or null (legacy: legal ONLY before the project has entered the instance world —
		// MethodologyInstanceBackfill sweeps that bootstrap state into a real membership at
		// startup, so it is never a steady state once any instance exists).
		var instanceKey = string.IsNullOrWhiteSpace(methodologyInstance)
			? null
			: methodologyInstance.Trim().ToLowerInvariant();
		var isUtilitySentinel = instanceKey == TaskBoardMeta.UtilityWorld;
		if (instanceKey is null || isUtilitySentinel)
		{
			if (instanceKey is null && await _methodologyInstances.AnyAsync(projectKey, ct))
				throw new ArgumentException(
					$"methodology instance is required — pass methodologyInstance (an instance key — its slug address, or '{TaskBoardMeta.UtilityWorld}' for the project's utility layer); board_create without one is rejected once the project has any methodology instance");
		}
		else
		{
			var inst = await _methodologyInstances.GetAsync(projectKey, instanceKey, ct)
				?? throw new ArgumentException($"methodology instance '{instanceKey}' not found in project '{projectKey}'");
			if (inst.Closed)
				throw new ArgumentException($"methodology instance '{instanceKey}' is closed — cannot create boards on a closed instance");
		}

		var kindSlug = (kind ?? "simple").Trim().ToLowerInvariant();
		// Instance rules for a named world; the project's utility layer (spec methodology-
		// utility-kinds) for the explicit sentinel ONLY. A bare null stays on the OLD
		// RuntimeAsync path UNCHANGED (methodology-instance-core's "drop dual-read": a legacy
		// pre-backfill board never reads methodology_defs, see
		// LegacyUnassignedBoard_IgnoresProjectSingletonAxes) — the utility layer is a NEW,
		// deliberate world reached only by explicitly naming the sentinel, never inherited by
		// the transient bootstrap state.
		var runtime = isUtilitySentinel
			? await UtilityRuntimeAsync(projectKey, ct)
			: instanceKey is not null
				? await RuntimeForInstanceAsync(projectKey, instanceKey, ct)
				: await RuntimeAsync(projectKey, ct);
		string canonical;
		if (runtime.IsDefinedKind(kindSlug))
		{
			// A definition-declared kind is stored VERBATIM. Process-role singleton is DATA on
			// the kind (MethodologyKindDef.Singleton, spec methodology-kind-singleton) — a
			// custom-declared kind can opt in too, not just the four quartet enum names.
			canonical = kindSlug;
			await _methodologyInstances.AssertProcessRoleSingletonAsync(projectKey, kindSlug, instanceKey, runtime, ct: ct);
		}
		else if (Enum.TryParse<BoardKind>(kindSlug, ignoreCase: true, out var k))
		{
			canonical = k.ToString().ToLowerInvariant();
			await _methodologyInstances.AssertProcessRoleSingletonAsync(projectKey, canonical, instanceKey, runtime, ct: ct);
		}
		else
		{
			throw new ArgumentException(
				$"unknown board kind '{kind}' — valid kinds: {string.Join("|", runtime.KnownKinds())}" +
				" (a custom kind must first be declared — on a methodology instance's rules via" +
				" tasks_methodology_create/tasks_methodology_rules_upsert for a process kind, or on" +
				" the project's utility layer via tasks_methodology_utility_upsert for a project-homed one)");
		}
		// `runtime` here is ALREADY the board's own (isUtilitySentinel/instanceKey-aware) resolution
		// from above — pass it through rather than letting the validator re-derive a project-level
		// one (custom-kind-route-undiscoverable's WiredBoard-validation sibling: a work-like kind
		// declared only in the utility layer or a non-active instance must not read as "not a work
		// board" here).
		await ValidateWiredBoardAsync(projectKey, runtime, canonical, wiredBoard, ct);
		var meta = await _boards.CreateAsync(projectKey, board, description, canonical, wiredBoard, instanceKey, declaredRole, ct);
		await AutoWireSpecAsync(projectKey, ct); // a fresh spec or work board may complete the link
		return meta;
	}

	public Task<TaskBoardMeta> AdoptBoardAsync(string projectKey, string board, string methodologyInstance, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(methodologyInstance))
			throw new ArgumentException("methodologyInstance is required", nameof(methodologyInstance));
		// Releasing INTO the utility world (spec methodology-utility-kinds) is a different
		// act from moving between two instances — there is no instance row to look up, and
		// singleton is enforced against the utility bucket instead of an instance's rules.
		if (string.Equals(methodologyInstance.Trim(), TaskBoardMeta.UtilityWorld, StringComparison.OrdinalIgnoreCase))
			return AdoptToUtilityAsync(projectKey, board, ct);
		return _methodologyInstances.AdoptBoardAsync(projectKey, board, methodologyInstance, ct);
	}

	// Release an existing board FROM instance membership INTO the project's utility world
	// (spec methodology-utility-kinds) — first-classes what today's TaskBoardMeta.
	// MethodologyInstance = null path only reaches as a transient, pre-backfill fallback:
	// this is a deliberate, permanent world, not "no membership yet". Idempotent when the
	// board is already utility-homed. Rejects a kind the utility layer does not (yet)
	// declare and no builtin resolves — releasing a board whose kind cannot be resolved in
	// its new world would strand every node on it, so the release itself is the gate: fix
	// the utility layer first (tasks_methodology_utility_upsert), then release the board.
	async Task<TaskBoardMeta> AdoptToUtilityAsync(string projectKey, string board, CancellationToken ct)
	{
		var meta = await _boards.FindAsync(projectKey, board, ct)
			?? throw new InvalidOperationException($"task board '{board}' not found in project '{projectKey}'");
		if (string.Equals(meta.MethodologyInstance, TaskBoardMeta.UtilityWorld, StringComparison.OrdinalIgnoreCase))
			return meta; // already a member

		var utilityRuntime = await UtilityRuntimeAsync(projectKey, ct);
		if (!utilityRuntime.IsDefinedKind(meta.Kind) && !Enum.TryParse<BoardKind>(meta.Kind, ignoreCase: true, out _))
			throw new ArgumentException(
				$"board '{board}' has kind '{meta.Kind}', which the project's utility layer does not declare and no builtin kind resolves — " +
				"declare it first (tasks_methodology_utility_upsert) before releasing the board from its instance");
		await _methodologyInstances.AssertProcessRoleSingletonAsync(
			projectKey, meta.Kind, TaskBoardMeta.UtilityWorld, utilityRuntime, excludeBoard: meta.Name, ct: ct);

		var ok = await _boards.UpdateAsync(projectKey, board, m => m with { MethodologyInstance = TaskBoardMeta.UtilityWorld }, ct);
		if (!ok)
			throw new InvalidOperationException($"task board '{board}' not found in project '{projectKey}'");
		return (await _boards.FindAsync(projectKey, board, ct))!;
	}

	// The project's utility layer of kinds (spec methodology-utility-kinds): the singleton
	// methodology_defs document when present, else built-in presets only. Used ONLY for a
	// board carrying the explicit UtilityWorld sentinel (TaskBoardMeta.IsUtilityMembership) —
	// NEVER the legacy null bucket (that keeps RuntimeAsync below, untouched) and NEVER the
	// active-instance pointer or "single open instance" heuristic RuntimeAsync uses — that is
	// the whole point of the utility world existing independently of whichever methodology is
	// active (spec's "переживают switch методологии").
	async Task<MethodologyRuntime> UtilityRuntimeAsync(string projectKey, CancellationToken ct)
	{
		var view = await _methodologyDefs.GetAsync(projectKey, ct);
		return view is null ? MethodologyRuntime.PresetsOnly : new MethodologyRuntime(view.Definition);
	}

	// Project-level FSM resolution (spec methodology-active-instance): the explicit active-
	// instance pointer when set and pointing at an OPEN instance (an explicit win, whatever
	// else is open); else the single open instance when there is exactly one (unambiguous
	// without any pointer — a one-instance project needs no explicit default); else the
	// built-in presets. Replaces the former heuristic ("N open → merge kinds/linkKinds/
	// tagAxes, first open by name wins on conflict"): several open instances with no active
	// pointer is now an EXPLICIT, visible state (presets here; GetMethodologyGuideAsync
	// surfaces it as "ambiguous" with the open names, rather than silently blending their
	// rules). For a call with no board in hand (guide/quick-add default with no board yet
	// picked) ONLY — a board that already exists resolves through RuntimeForBoardAsync below,
	// which never reaches here for a utility-homed board (spec methodology-utility-kinds:
	// this pointer governs the ACTIVE PROCESS, and a utility board is deliberately outside
	// any process, so it must never inherit whichever instance this resolves to today and a
	// different one after the next switch).
	async Task<MethodologyRuntime> RuntimeAsync(string projectKey, CancellationToken ct)
	{
		var active = await _methodologyInstances.ResolveActiveKeyAsync(projectKey, ct);
		if (active is not null)
			return await RuntimeForInstanceAsync(projectKey, active, ct);

		var open = await ListOpenInstancesAsync(projectKey, ct);
		return open.Count == 1
			? await RuntimeForInstanceAsync(projectKey, open[0].Name, ct)
			: MethodologyRuntime.PresetsOnly;
	}

	// Board-scoped runtime — THREE ways, not two: the explicit UtilityWorld sentinel (spec
	// methodology-utility-kinds) resolves against the project's utility layer, stable across
	// a methodology switch by construction; a real instance key resolves that instance's
	// rules; a bare null (the legacy pre-backfill bootstrap state — never a board reaches it
	// deliberately) keeps the OLD RuntimeAsync active-instance/presets heuristic UNCHANGED
	// (methodology-instance-core's "drop dual-read" — see
	// LegacyUnassignedBoard_IgnoresProjectSingletonAxes — never methodology_defs).
	async Task<MethodologyRuntime> RuntimeForBoardAsync(string projectKey, TaskBoardMeta meta, CancellationToken ct)
	{
		if (TaskBoardMeta.IsUtilityMembership(meta.MethodologyInstance))
			return await UtilityRuntimeAsync(projectKey, ct);
		if (!string.IsNullOrWhiteSpace(meta.MethodologyInstance))
			return await RuntimeForInstanceAsync(projectKey, meta.MethodologyInstance, ct);
		return await RuntimeAsync(projectKey, ct);
	}

	// custom-kind-route-undiscoverable (search-kind-resolution-ignores-utility-layer): a read that
	// spans SEVERAL boards (tasks_search's listing/query modes) can span several WORLDS too — one
	// board homed in the project's utility layer, another in an instance, a third in a DIFFERENT
	// instance than whichever is active. RuntimeAsync's single project-level answer (the active
	// instance, or presets) is the wrong authority for any board whose own membership disagrees
	// with it; RuntimeForBoardAsync is the one place that already gets this right per board
	// (tasks_board_list / tasks_workflow / tasks_node_get all resolve through it). This collects
	// that SAME per-board answer for a whole board set, loading each distinct membership bucket
	// (an instance key, the utility sentinel, or the legacy null bucket) only once.
	async Task<Dictionary<string, MethodologyRuntime>> RuntimesByBoardAsync(
		string projectKey, IReadOnlyList<TaskBoardMeta> boardsMeta, CancellationToken ct)
	{
		var byMembership = new Dictionary<string, MethodologyRuntime>(StringComparer.OrdinalIgnoreCase);
		var byBoard = new Dictionary<string, MethodologyRuntime>(StringComparer.Ordinal);
		foreach (var meta in boardsMeta)
		{
			var membershipKey = meta.MethodologyInstance ?? "";
			if (!byMembership.TryGetValue(membershipKey, out var runtime))
				byMembership[membershipKey] = runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
			byBoard[meta.Name] = runtime;
		}
		return byBoard;
	}

	async Task<MethodologyRuntime> RuntimeForInstanceAsync(string projectKey, string instanceKey, CancellationToken ct)
	{
		var def = await _methodologyInstances.GetDefinitionAsync(projectKey, instanceKey, allowClosed: true, ct);
		// Missing rules → presets only. Never fall back to methodology_defs.
		return def is null ? MethodologyRuntime.PresetsOnly : new MethodologyRuntime(def);
	}

	// Open instances ordered by key (deterministic listing — the "ambiguous" guide and any
	// other multi-instance enumeration read them in this order). Empty when none open.
	async Task<IReadOnlyList<MethodologyInstanceView>> ListOpenInstancesAsync(string projectKey, CancellationToken ct)
	{
		var all = await _methodologyInstances.ListAsync(projectKey, ct);
		return all.Where(i => !i.Closed).OrderBy(i => i.Name, StringComparer.Ordinal).ToList();
	}

	// The public door to the project-level resolution seam (active-instance pointer, spec
	// methodology-active-instance). UI pages hold it for a request to answer kind/
	// terminality/quick-add/next-status the SAME way the MCP path does. Prefer
	// GetRuntimeForBoardAsync when a board is in hand.
	public Task<MethodologyRuntime> GetRuntimeAsync(string projectKey, CancellationToken ct = default) =>
		RuntimeAsync(projectKey, ct);

	// Board-scoped public door: instance rules when the board has membership, else the
	// project's utility layer (spec methodology-utility-kinds).
	public async Task<MethodologyRuntime> GetRuntimeForBoardAsync(string projectKey, string board, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		return await RuntimeForBoardAsync(projectKey, meta, ct);
	}

	// Data-driven WiredBoard auto-wire (primitives-enum-residual): for every kind that
	// declares AutoWireFrom, when exactly one active board of that kind and one of the
	// target kind exist WITHIN THE SAME INSTANCE membership bucket and WiredBoard is empty,
	// wire them. The quartet work→spec rule is preset DATA on the work KindDef.
	async Task AutoWireSpecAsync(string projectKey, CancellationToken ct)
	{
		var all = (await _boards.ListAsync(projectKey, ct)).Where(b => b.ClosedAt == null).ToList();
		// Group by RAW membership (empty key = legacy null bucket, unchanged) so multi-
		// instance projects never cross-wire work→spec across instances, the utility sentinel
		// gets its OWN group (never merged with the null bucket — see RuntimeForBoardAsync),
		// and a utility board never cross-wires against an instance's boards either.
		foreach (var group in all.GroupBy(b => b.MethodologyInstance ?? "", StringComparer.OrdinalIgnoreCase))
		{
			var runtime = group.Key.Length == 0
				? await RuntimeAsync(projectKey, ct)
				: TaskBoardMeta.IsUtilityMembership(group.Key)
					? await UtilityRuntimeAsync(projectKey, ct)
					: await RuntimeForInstanceAsync(projectKey, group.Key, ct);
			var active = group.ToList();
			foreach (var kind in runtime.EffectiveKinds())
			{
				if (kind.AutoWireFrom is not { Length: > 0 } fromKind) continue;
				var self = active.Where(b => string.Equals(b.Kind, kind.Kind, StringComparison.OrdinalIgnoreCase)).ToList();
				var target = active.Where(b => string.Equals(b.Kind, fromKind, StringComparison.OrdinalIgnoreCase)).ToList();
				if (self.Count == 1 && target.Count == 1 && string.IsNullOrWhiteSpace(self[0].WiredBoard))
					await _boards.UpdateAsync(projectKey, self[0].Name, m => m with { WiredBoard = target[0].Name }, ct);
			}
		}
	}

	public async Task<(bool Set, string? WiredBoard)> SetWiredBoardAsync(string projectKey, string board, string? wiredBoard, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		// This board's OWN runtime (utility layer / its instance / the legacy heuristic) — the
		// same custom-kind-route-undiscoverable reasoning as CreateBoardAsync's call above applies
		// here too, and this is the path with an EXISTING board's meta already in hand for it.
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		await ValidateWiredBoardAsync(projectKey, runtime, meta.Kind, wiredBoard, ct);
		var norm = string.IsNullOrWhiteSpace(wiredBoard) ? null : wiredBoard;
		var set = await _boards.UpdateAsync(projectKey, board, m => m with { WiredBoard = norm }, ct);
		return (set, norm);
	}

	public Task<IReadOnlyList<TaskBoardMeta>> ListBoardsAsync(string projectKey, CancellationToken ct = default) =>
		_boards.ListAsync(projectKey, ct);

	public async Task<bool> DeleteBoardAsync(string projectKey, string board, CancellationToken ct = default)
	{
		// System-board guard (work observation-kind-and-dedup, SystemBoards.IsSystem): the
		// `observations` board is code-declared plumbing, auto-provisioned per project — like a
		// memory system store, it must not be casually destroyed by any caller (MCP tool, admin
		// UI) reaching this one service door.
		if (SystemBoards.IsSystem(board))
			throw new InvalidOperationException($"board '{board}' is a built-in system board and cannot be deleted");
		if (!await _boards.DeleteAsync(projectKey, board, ct)) return false;

		// The board's rows are gone, but its search docs are not: _boards.DeleteAsync bulk-deletes
		// the TaskNodes rows without the per-node FTS/vector hygiene the upsert path runs, so every
		// search_fts/search_vec doc keyed (Scope=project, Type=board) is now orphaned. Left behind,
		// those docs keep matching queries and then crash HybridCandidatesAsync (GetAsync on the
		// vanished board). Purge them board-wide. Vector docs only exist when an embedder was
		// configured — the same `_llm is not null` gate the search path uses.
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var fts = new SqliteFtsIndex(() => ctx);
		using var tx = await ctx.BeginTransactionAsync(ct);
		try
		{
			await fts.DeleteByTypeAsync(ctx, projectKey, board, ct);
			// The reference layer is keyed the same (Scope=project, Type=board) and orphans the same
			// way — purge its facet/alias rows board-wide too (search-index-authority).
			await SqliteMetaIndex.DeleteByTypeAsync(ctx, projectKey, board, ct);
			if (_llm is not null)
				await new VectorSearchIndex(() => ctx, new LlmClientEmbedder(_llm, projectKey), VectorDim)
					.DeleteByTypeAsync(ctx, projectKey, board, ct);
			// work tasks-vectorization-skips-soft-emptied-boards: the board's Class-B vector cursor
			// (search_cursor, keyed by the BARE board name — TasksVectorizationJob/TasksCursors.cs) is
			// now orphaned too — the board can never own another delta once its plan_nodes rows are
			// physically gone. Not itself a re-drive risk (board enumeration reads plan_nodes, never
			// search_cursor), but leaving it behind is dead state for a board that no longer exists;
			// purge it alongside the FTS/meta/vector purge above, same invariant: a board drains
			// exactly as long as it owes undelivered deltas.
			await ctx.GetTable<LexicalCursorRow>().Where(r => r.IndexName == board).DeleteAsync(ct);
			await tx.CommitAsync(ct);
		}
		catch
		{
			await tx.RollbackAsync(ct);
			throw;
		}
		return true;
	}

	public Task<bool> SetClosedAsync(string projectKey, string board, bool closed, CancellationToken ct = default)
	{
		// Same system-board guard as DeleteBoardAsync, closing half only — reopening a system
		// board (closed:false) is never blocked, only freezing one.
		if (closed && SystemBoards.IsSystem(board))
			throw new InvalidOperationException($"board '{board}' is a built-in system board and cannot be closed");
		return _boards.UpdateAsync(projectKey, board, m => m with { ClosedAt = closed ? DateTime.UtcNow : null }, ct);
	}

	public Task<bool> BoardExistsAsync(string projectKey, string board, CancellationToken ct = default) =>
		_boards.ExistsAsync(projectKey, board, ct);

	// ---- observation recurrence signal (work observation-kind-and-dedup) ----

	public async Task<IReadOnlyList<ObservationDedupCandidate>> ListObservationDedupCandidatesAsync(string projectKey, string board, CancellationToken ct = default)
	{
		var meta = await _boards.FindAsync(projectKey, board, ct);
		if (meta is null || !string.Equals(meta.Kind, SystemBoards.ObservationKind, StringComparison.OrdinalIgnoreCase))
			return [];
		// includeClosed:true is the point — the dedup pool must include `fixed`/`declined`
		// nodes too, not just `seen`/`promoted`: a candidate matching an already-`fixed`
		// observation IS the regression signal (RecordObservationRecurrenceAsync's
		// `currentlyFixed`), and one matching a `declined` observation still means "we said
		// this before" even though nobody acted on it.
		var view = await GetAsync(projectKey, board, includeClosed: true, includeBody: true, ct: ct);
		return view.Nodes.Select(n => new ObservationDedupCandidate(n.Key, n.NodeId, n.Status, ObservationDedupText(n.Title, n.Body), n.Version)).ToList();
	}

	static string ObservationDedupText(string? title, string? body)
	{
		var parts = new List<string>(2);
		if (!string.IsNullOrWhiteSpace(title)) parts.Add(title.Trim());
		if (!string.IsNullOrWhiteSpace(body)) parts.Add(body.Trim());
		return string.Join("\n\n", parts);
	}

	// work observation-recurrence-after-fix-signal: the read-side gate every enrichment call
	// site below shares — null (never an empty dict) for any board whose kind isn't
	// `observation`, so GetAsyncCore/GetNodeAsync/ProjectBoardLeanOpenAsync can tell "not this
	// kind, skip entirely" apart from "this kind, genuinely nothing recorded yet" without a
	// second predicate at each call site. Mirrors Delivery's own "gated by kind DATA" shape
	// (deliveryDef is not null ? ... : null) just above in GetAsyncCore.
	async Task<IReadOnlyDictionary<string, ObservationSignal>?> ObservationSignalsForBoardAsync(string projectKey, string? kind, CancellationToken ct) =>
		_observationSignals is not null && string.Equals(kind, SystemBoards.ObservationKind, StringComparison.OrdinalIgnoreCase)
			? await _observationSignals.GetAllAsync(projectKey, ct)
			: null;

	public Task RecordObservationFirstSeenAsync(string projectKey, string nodeId, CancellationToken ct = default) =>
		_observationSignals?.RecordFirstSeenAsync(projectKey, nodeId, ct) ?? Task.CompletedTask;

	// work observation-recurrence-after-fix-signal: the regression half of the dedup guard.
	// `currentlyFixed` false is the plain "seen again" case — bump and return, unchanged from
	// before this card. `currentlyFixed` true is "fixed, and it came back": on top of the same
	// bump (which stamps RecurredAfterFixAt — see ObservationSignalStore.RecordRecurrenceAsync),
	// two more system writes fire, per the owner's split decision (reopen the OBSERVATION
	// automatically, never the TASK that fixed it):
	//   - the observation itself moves fixed -> seen (a system action, no FSM gate — same
	//     posture as SyncObservationOnObligationTerminalAsync's own promoted -> seen move) so it
	//     re-enters the default OPEN view exactly when it matters most, instead of sitting
	//     terminal and invisible;
	//   - the obligation named by FixedByNodeId (read BEFORE the bump — RecordRecurrenceAsync
	//     never touches that column) gets decisionPending:true, so the owner sees "fixed, and it
	//     came back" in their OWN queue without a manual sweep. The obligation's status/FSM is
	//     never touched — reopening a closed task would distort cycle metrics, an explicit owner
	//     call-out, not an oversight.
	public async Task<long> RecordObservationRecurrenceAsync(string projectKey, string nodeId, bool currentlyFixed, string? sessionId = null, CancellationToken ct = default)
	{
		if (_observationSignals is null) return 0;

		// work observation-recurrence-session-provenance / spec
		// observation-recurrence-carries-session-provenance: union THIS sighting's session
		// onto the existing node's accumulating provenance, reusing the same
		// plan_node_sessions mechanism a normal upsert touch already writes
		// (TaskUpsertAssociations.SetOriginSessionsAsync) rather than a second table. A
		// dedup hit never re-materializes a TaskNode, so this calls the nodeId-list overload
		// directly. No sessionId → no-op, same contract as the normal upsert path (never a
		// refusal, never a required argument — see the spec body's structural-limit clause).
		using (var ctx = _boards.NewEnsuredConnection(projectKey))
			await TaskUpsertAssociations.SetOriginSessionsAsync(ctx, SystemBoards.Observations, sessionId, [nodeId], ct);

		if (!currentlyFixed)
			return await _observationSignals.RecordRecurrenceAsync(projectKey, nodeId, currentlyFixed: false, ct);

		var prior = await _observationSignals.GetAsync(projectKey, nodeId, ct);
		var count = await _observationSignals.RecordRecurrenceAsync(projectKey, nodeId, currentlyFixed: true, ct);
		await ApplyRecurrenceAfterFixAsync(projectKey, nodeId, prior, ct);
		return count;
	}

	// The "fixed, and it came back" EFFECT half of RecordObservationRecurrenceAsync, pulled out so
	// the off-write domain merge (MergeObservationDedupAsync) fires exactly the same two writes
	// when the node it folds onto is already `fixed` — a merged recurrence IS a recurrence, and two
	// copies of this would drift. `prior` is the signal row read BEFORE the counter moved (it names
	// the obligation through FixedByNodeId; neither count-write touches that column).
	async Task ApplyRecurrenceAfterFixAsync(string projectKey, string nodeId, ObservationSignal? prior, CancellationToken ct)
	{
		var runtime = await GetRuntimeForBoardAsync(projectKey, SystemBoards.Observations, ct);
		await _effects.SetActiveNodeStatusAsync(projectKey, nodeId, runtime,
			(_, obsNode, _, _) => string.Equals(obsNode.Status, "fixed", StringComparison.OrdinalIgnoreCase) ? "seen" : null, ct);

		if (prior?.FixedByNodeId is { Length: > 0 } fixedByNodeId)
			await _effects.SetDecisionPendingAsync(projectKey, fixedByNodeId, ct);
	}

	// ---- observation dedupe queue (work chore-dedupe-off-write) ----
	//
	// The semantic leg + judge no longer run on the write path: a create that found no EXACT
	// normalized-text twin is queued here and a background sweep (PetBox.Web's
	// ObservationDedupSweepJob) decides later. These doors are the ONLY way Web touches the queue —
	// same posture (and same reason) as the observation-signal doors above, and every one of them is
	// a no-op-safe fallback when no IObservationDedupQueueStore was wired.

	public async Task EnqueueObservationDedupAsync(string projectKey, string board, IReadOnlyList<ObservationDedupPendingInput> nodes,
		string? sessionId = null, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null || nodes.Count == 0) return;
		await _observationDedupQueue.EnqueueAsync(projectKey, board, nodes, sessionId, DateTime.UtcNow, ct);
	}

	public async Task<IReadOnlyList<ObservationDedupPendingView>> ListObservationDedupPendingAsync(string projectKey, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return [];
		return (await _observationDedupQueue.ListAsync(projectKey, ct))
			.Select(p => new ObservationDedupPendingView(p.NodeId, p.Board, p.NodeKey, p.EnqueuedVersion, p.EnqueuedStatus,
				p.ExcludeNodeId, p.SessionId, p.Attempts, p.EnqueuedAt, p.NextAttemptAt))
			.ToList();
	}

	public async Task ClearObservationDedupPendingAsync(string projectKey, string nodeId, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return;
		await _observationDedupQueue.ClearAsync(projectKey, nodeId, ct);
	}

	public async Task<int> RecordObservationDedupAttemptAsync(string projectKey, string nodeId, DateTime nextAttemptAt,
		string? lastError = null, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return 0;
		// One statement, counted BY THE STORE: reading the row here and writing back what we read is
		// exactly the lost-update two overlapping sweeps used to perform on the attempt budget.
		return await _observationDedupQueue.IncrementAttemptAsync(projectKey, nodeId, nextAttemptAt, lastError, ct);
	}

	public async Task<bool> TryAcquireObservationDedupLeaseAsync(string projectKey, string owner, TimeSpan ttl, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return false;
		return await _observationDedupQueue.TryAcquireLeaseAsync(projectKey, owner, DateTime.UtcNow, ttl, ct);
	}

	public async Task<bool> RenewObservationDedupLeaseAsync(string projectKey, string owner, TimeSpan ttl, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return false;
		return await _observationDedupQueue.RenewLeaseAsync(projectKey, owner, DateTime.UtcNow, ttl, ct);
	}

	public async Task ReleaseObservationDedupLeaseAsync(string projectKey, string owner, CancellationToken ct = default)
	{
		if (_observationDedupQueue is null) return;
		await _observationDedupQueue.ReleaseLeaseAsync(projectKey, owner, ct);
	}

	// The domain MERGE behind the sweep's SAME verdict: the duplicate node is retired without
	// losing what it recorded. Concretely: its sighting count and its session provenance move onto
	// the canonical node (and the canonical reopens if it was `fixed` — the ordinary recurrence
	// effect), and the duplicate is SOFT-deleted (a temporal close: no new revision, history kept)
	// with one audit comment naming where it went. It is deliberately NOT a physical delete and NOT
	// `declined`: neither is a merge, and both would lose the fact that this was a repeat sighting.
	//
	// ORDER MATTERS and is the race guard: the soft-delete runs FIRST and carries the enqueued
	// version as its CAS baseline, so a node that anybody touched since enqueue loses the CAS and no
	// counter is double-counted. Everything after it is idempotent-by-absence (the queue entry is
	// cleared only after the whole merge returns), so a crash mid-merge leaves a pending row that
	// the next sweep clears as `node-gone`, never a second fold.
	public async Task<ObservationMergeView> MergeObservationDedupAsync(string projectKey, string board, string pendingNodeId,
		long expectedVersion, string canonicalNodeId, string? sessionId = null, CancellationToken ct = default)
	{
		if (_observationSignals is null) return new(ObservationMergeResults.Unavailable);
		if (string.Equals(pendingNodeId, canonicalNodeId, StringComparison.Ordinal)) return new(ObservationMergeResults.Unavailable);

		TaskNode? pending, canonical;
		// One connection for both rows: the pair has to be read at the same instant for the CAS
		// below to mean anything.
		using (var ctx = _boards.NewEnsuredConnection(projectKey))
		{
			pending = await ctx.TaskNodes.FirstOrDefaultAsync(n => n.ActiveTo == null && n.NodeId == pendingNodeId, ct);
			canonical = await ctx.TaskNodes.FirstOrDefaultAsync(n => n.ActiveTo == null && n.NodeId == canonicalNodeId, ct);
		}
		if (pending is null) return new(ObservationMergeResults.NodeGone, canonical?.Key, canonical?.NodeId);
		if (canonical is null) return new(ObservationMergeResults.CanonicalGone, null, canonicalNodeId);
		if (pending.Version != expectedVersion) return new(ObservationMergeResults.NodeChanged, canonical.Key, canonical.NodeId);

		// Provenance FIRST (it is additive and harmless if the CAS below then refuses): every session
		// the duplicate was seen in, plus this sweep's own, joins the canonical's accumulating set.
		List<string> pendSessions;
		using (var ctx = _boards.NewEnsuredConnection(projectKey))
		{
			pendSessions = await ctx.TaskNodeOriginSessions
				.Where(o => o.NodeId == pendingNodeId)
				.Select(o => o.SessionId)
				.Distinct()
				.ToListAsync(ct);
			foreach (var sid in pendSessions.Append(sessionId ?? ""))
				await TaskUpsertAssociations.SetOriginSessionsAsync(ctx, board, sid, [canonicalNodeId], ct);
		}

		var deleted = await UpsertAsync(projectKey, board,
			[new NodePatch { Key = pending.Key, Version = expectedVersion, Deleted = true }], sessionId: sessionId, ct: ct);
		if (!deleted.Result.Applied || deleted.Result.Conflicts.Count > 0)
			return new(ObservationMergeResults.NodeChanged, canonical.Key, canonical.NodeId);

		var currentlyFixed = string.Equals(canonical.Status, "fixed", StringComparison.OrdinalIgnoreCase);
		var priorSignal = currentlyFixed ? await _observationSignals.GetAsync(projectKey, canonicalNodeId, ct) : null;
		var count = await _observationSignals.MergeRecurrenceAsync(projectKey, canonicalNodeId, pendingNodeId, currentlyFixed, ct);
		if (currentlyFixed)
			await ApplyRecurrenceAfterFixAsync(projectKey, canonicalNodeId, priorSignal, ct);

		// The audit trail lives on the node that MOVED, not on the canonical: whoever opens the
		// duplicate's URL learns in one line where its history went.
		await _comments.AddAsync(projectKey, board, pendingNodeId, parentId: null, author: "system",
			body: $"merged into {canonical.Key}", tags: ["artifact:merge"], ct);

		return new(ObservationMergeResults.Merged, canonical.Key, canonical.NodeId, count);
	}

	public async Task<BoardWorkflowView> GetBoardWorkflowAsync(string projectKey, string board, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		return new BoardWorkflowView(runtime.KindName(meta.Kind), runtime.Blocks(meta.Kind));
	}

	// Pipeline order of the quartet kinds — read from MethodologyRuntime data instead of a
	// fourth hardcoded literal (MethodologyDefinition.cs already documents two such arrays
	// removed: `Methodological` here, `ProcessRoleKinds` in MethodologyInstanceService,
	// spec methodology-kind-singleton). EnableMethodologyAsync/GetMethodologyAsync are a
	// deliberately QUARTET-ONLY compat surface — not project-scoped — so this reads the
	// PRESETS-ONLY runtime's pipeline order (Intake, Ideas, Spec, Work, Classic, Simple) and
	// keeps only the Singleton (process-role) members. Classic/Simple never declare
	// Singleton, so they never leak into this compat surface even though they're both in
	// MethodologyRuntime's own pipeline order — the filter, not a fresh literal, is what
	// keeps this quartet-only.
	static readonly BoardKind[] Quartet = MethodologyRuntime.PresetsOnly.EffectiveKinds()
		.Where(k => k.Singleton == true)
		.Select(k => MethodologyPresets.ParseKind(k.Kind))
		.ToArray();

	public async Task<MethodologyEnableResult> EnableMethodologyAsync(string projectKey, string preset = MethodologyPresets.DefaultProvisioningPreset, CancellationToken ct = default)
	{
		// Compat layer (methodology-instance-core): enable still works for $system / legacy
		// callers by ensuring a named instance from the builtin preset, then reporting the
		// boards that instance owns. New code should prefer tasks_methodology_create.
		// The preset selects WHICH board kinds to provision; an unknown slug is rejected
		// before any board is created.
		var provisioning = MethodologyPresets.ResolveProvisioningPreset(preset);
		var instanceKey = provisioning.Slug; // "quartet" | "classic"
		if (!await _methodologyInstances.ExistsAsync(projectKey, instanceKey, ct))
		{
			// One-act create: rules + boards for the preset kinds.
			var ack = await _methodologyInstances.CreateAsync(projectKey, instanceKey, MethodologyInstanceService.SourceBuiltin, provisioning.Slug, ct);
			var runtimeNew = await RuntimeForInstanceAsync(projectKey, instanceKey, ct);
			var reportNew = new List<MethodologyEnableBoard>(provisioning.Kinds.Count);
			foreach (var kind in provisioning.Kinds)
			{
				var kindSlug = kind.ToString().ToLowerInvariant();
				var board = ack.Boards.FirstOrDefault(b => string.Equals(b.Kind, kindSlug, StringComparison.OrdinalIgnoreCase));
				var counts = EmptyCounts;
				if (board is not null)
				{
					var view = await GetAsync(projectKey, board.Name, includeClosed: false, ct: ct);
					counts = view.Nodes.GroupBy(n => n.Status, StringComparer.Ordinal)
						.ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
				}
				reportNew.Add(new MethodologyEnableBoard(kindSlug, board?.Name, Created: board is not null, counts, runtimeNew.Blocks(kindSlug)));
			}
			return new MethodologyEnableResult(provisioning.Slug, reportNew);
		}

		// Instance already exists: idempotent re-provision of any missing kinds into it.
		var boards = await _boards.ListAsync(projectKey, ct);
		var createdKinds = new HashSet<BoardKind>();
		foreach (var kind in provisioning.Kinds)
		{
			if (boards.Any(b => b.ClosedAt == null
				&& MethodologyPresets.ParseKind(b.Kind) == kind
				&& string.Equals(b.MethodologyInstance, instanceKey, StringComparison.OrdinalIgnoreCase)))
				continue;
			var name = kind.ToString().ToLowerInvariant();
			if (await _boards.ExistsAsync(projectKey, name, ct))
				name = $"{instanceKey}-{name}";
			if (await _boards.ExistsAsync(projectKey, name, ct)) continue;
			await CreateBoardAsync(projectKey, name, kind.ToString().ToLowerInvariant(), $"methodology {name}", null, instanceKey, ct: ct);
			createdKinds.Add(kind);
		}
		await AutoWireSpecAsync(projectKey, ct);

		var runtime = await RuntimeForInstanceAsync(projectKey, instanceKey, ct);
		var after = await _boards.ListAsync(projectKey, ct);
		var report = new List<MethodologyEnableBoard>(provisioning.Kinds.Count);
		foreach (var kind in provisioning.Kinds)
		{
			var kindSlug = kind.ToString().ToLowerInvariant();
			var board = after.FirstOrDefault(b => b.ClosedAt == null
				&& MethodologyPresets.ParseKind(b.Kind) == kind
				&& string.Equals(b.MethodologyInstance, instanceKey, StringComparison.OrdinalIgnoreCase));
			var counts = EmptyCounts;
			if (board is not null)
			{
				var view = await GetAsync(projectKey, board.Name, includeClosed: false, ct: ct);
				counts = view.Nodes.GroupBy(n => n.Status, StringComparer.Ordinal)
					.ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
			}
			report.Add(new MethodologyEnableBoard(kindSlug, board?.Name, createdKinds.Contains(kind), counts, runtime.Blocks(kindSlug)));
		}
		return new MethodologyEnableResult(provisioning.Slug, report);
	}

	public Task<string?> ResolveWorkspaceAsync(string projectKey, CancellationToken ct = default) =>
		_boards.FindProjectWorkspaceAsync(projectKey, ct);

	static readonly IReadOnlyDictionary<string, int> EmptyCounts = new Dictionary<string, int>();

	// Surfaced on MethodologyView.Hint when any board's rows were cut by the budget.
	const string TruncationHint =
		"Output budget exceeded: node rows were truncated (see truncated/omitted per board); " +
		"the status histograms (counts) are complete. Narrow the query with includeBoards " +
		"(one board at a time), keep bodyLen:0, or drill into a subtree with tasks_search " +
		"(board + under) for details.";

	// The quartet as one COMPACT INDEX. By default each node is a header row (no body);
	// `bodyLen > 0` slices the first N chars of each body into the row, `includeBoards` (kind
	// names) restricts which quartet boards are returned. `Enabled` reflects true provisioning
	// (all four exist) regardless of the filter. Node rows share one response-wide char
	// budget spent in pipeline order; a board whose rows no longer fit is cut at the first
	// over-budget row and marked Truncated/Omitted — never silently (spec bounded-result-sets).
	public async Task<MethodologyView> GetMethodologyAsync(string projectKey, int bodyLen = 0, string[]? includeBoards = null, string? urlPrefix = null, CancellationToken ct = default)
	{
		var want = ResolveBoardFilter(includeBoards); // null = all quartet boards
		var boards = await _boards.ListAsync(projectKey, ct);
		var result = new List<MethodologyBoard>(Quartet.Length);
		var all = true;
		// One response-wide budget across the four boards, spent in pipeline order; only the
		// node rows are subject to it (the status histograms are always complete).
		var budget = new ResponseBudget();
		var anyTruncated = false;
		foreach (var kind in Quartet)
		{
			var b = boards.FirstOrDefault(x => x.ClosedAt == null && MethodologyPresets.ParseKind(x.Kind) == kind);
			if (b is null) all = false; // existence is a global fact, independent of the filter
			if (want is not null && !want.Contains(kind)) continue;
			var kindName = kind.ToString().ToLowerInvariant();
			if (b is null) { result.Add(new MethodologyBoard(kindName, null, EmptyCounts, [])); continue; }
			var view = await GetAsync(projectKey, b.Name, includeClosed: false, urlPrefix: urlPrefix, ct: ct);
			var counts = view.Nodes
				.GroupBy(n => n.Status, StringComparer.Ordinal)
				.ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
			// Prefix cut: rows keep the board's order (priority then key); the first row that
			// blows the budget stops the board and everything after it counts as omitted.
			var (headers, omitted) = budget.Take(view.Nodes.Select(n => ToHeader(n, bodyLen)).ToList());
			anyTruncated |= omitted > 0;
			result.Add(omitted > 0
				? new MethodologyBoard(kindName, b.Name, counts, headers, Truncated: true, Omitted: omitted)
				: new MethodologyBoard(kindName, b.Name, counts, headers));
		}
		return new MethodologyView(all, result, anyTruncated ? TruncationHint : null);
	}

	// Project the full node view down to an index header, slicing the body to `bodyLen`.
	static TaskNodeHeader ToHeader(TaskNodeView n, int bodyLen) => new(
		n.Key, n.NodeId, n.ParentNodeId, n.ParentSlug, n.Depth,
		n.Status, n.Type, n.Title, n.Priority,
		SliceBody(n.Body, bodyLen), n.Delivery,
		n.Spec, n.BlockedBy, n.LinkedTasks, n.Supersedes, n.Tags, n.Url);

	// bodyLen <= 0 -> no body (pure index). Otherwise the first N chars, with "…" appended
	// when the body was cut. Char-based and predictable (no word-boundary cleverness).
	static string? SliceBody(string? body, int bodyLen)
	{
		if (bodyLen <= 0 || string.IsNullOrEmpty(body)) return null;
		return BodySnippets.TruncateWithEllipsis(body, bodyLen);
	}

	// Map include_boards (quartet kind names) to a BoardKind set; null/empty = all (no filter). A
	// SOFT filter: an unknown name is silently dropped (not an error) — but if names were PROVIDED
	// and none are quartet boards, the set is EMPTY (→ an empty result at the caller's `!want.Contains`
	// guard), distinct from "none given" (→ null, all boards).
	static HashSet<BoardKind>? ResolveBoardFilter(string[]? includeBoards)
	{
		if (includeBoards is null || includeBoards.Length == 0) return null;
		var set = new HashSet<BoardKind>();
		var anyProvided = false;
		foreach (var raw in includeBoards)
		{
			var name = (raw ?? "").Trim();
			if (name.Length == 0) continue;
			anyProvided = true;
			var match = Quartet.Cast<BoardKind?>().FirstOrDefault(k => k!.Value.ToString().Equals(name, StringComparison.OrdinalIgnoreCase));
			if (match is not null) set.Add(match.Value); // unknown board name → silently dropped (soft filter)
		}
		return anyProvided ? set : null;
	}

	// ---- user-defined methodology definition (storage + live migration via collaborator) ----

	public Task<MethodologyDefAck> DefineMethodologyAsync(
		string projectKey, MethodologyDefinition def, long version,
		IReadOnlyList<MethodologyMigration>? migration = null, CancellationToken ct = default) =>
		_methodologyDefs.DefineAsync(projectKey, def, version, migration, ct);

	public Task<MethodologyDefView?> GetMethodologyDefinitionAsync(string projectKey, CancellationToken ct = default) =>
		_methodologyDefs.GetAsync(projectKey, ct);

	// ---- named methodology templates (storage only — never boards / live nodes) ----

	public Task<MethodologyTemplateAck> UpsertMethodologyTemplateAsync(
		string projectKey, string key, MethodologyDefinition def, long version, CancellationToken ct = default) =>
		_methodologyTemplates.UpsertAsync(projectKey, key, def, version, ct);

	public Task<MethodologyTemplateAck> DeleteMethodologyTemplateAsync(
		string projectKey, string key, long version, CancellationToken ct = default) =>
		_methodologyTemplates.DeleteAsync(projectKey, key, version, ct);

	public Task<MethodologyTemplateView?> GetMethodologyTemplateAsync(
		string projectKey, string key, CancellationToken ct = default) =>
		_methodologyTemplates.GetAsync(projectKey, key, ct);

	public Task<IReadOnlyList<MethodologyTemplateListItem>> ListMethodologyTemplatesAsync(
		string projectKey, CancellationToken ct = default) =>
		_methodologyTemplates.ListAsync(projectKey, ct);

	public Task<MethodologyTemplateAck> SnapshotMethodologyTemplateAsync(
		string projectKey, string key, long version, string? from = null, CancellationToken ct = default) =>
		_methodologyTemplates.SnapshotAsync(projectKey, key, version, from, ct);

	// ---- methodology instances (named live process automata) ----

	public Task<MethodologyInstanceAck> CreateMethodologyInstanceAsync(
		string projectKey, string key, string source, string sourceKey, CancellationToken ct = default) =>
		_methodologyInstances.CreateAsync(projectKey, key, source, sourceKey, ct);

	public Task<IReadOnlyList<MethodologyInstanceView>> ListMethodologyInstancesAsync(
		string projectKey, CancellationToken ct = default) =>
		_methodologyInstances.ListAsync(projectKey, ct);

	public Task<MethodologyInstanceView?> GetMethodologyInstanceAsync(
		string projectKey, string key, CancellationToken ct = default) =>
		_methodologyInstances.GetAsync(projectKey, key, ct);

	public Task<MethodologyInstanceAck> CloseMethodologyInstanceAsync(
		string projectKey, string key, CancellationToken ct = default) =>
		_methodologyInstances.CloseAsync(projectKey, key, ct);

	public Task<MethodologyInstanceRulesView?> GetMethodologyInstanceRulesAsync(
		string projectKey, string key, CancellationToken ct = default) =>
		_methodologyInstances.GetRulesAsync(projectKey, key, ct);

	public Task<MethodologyInstanceRulesAck> DefineMethodologyInstanceRulesAsync(
		string projectKey, string key, MethodologyDefinition def, long version,
		IReadOnlyList<MethodologyMigration>? migration = null, CancellationToken ct = default) =>
		_methodologyInstances.DefineRulesAsync(projectKey, key, def, version, migration, ct);

	public Task<MethodologyActiveInstanceView> GetActiveMethodologyInstanceAsync(
		string projectKey, CancellationToken ct = default) =>
		_methodologyInstances.GetActiveAsync(projectKey, ct);

	public Task<MethodologyActiveInstanceAck> SetActiveMethodologyInstanceAsync(
		string projectKey, string? key, long version, CancellationToken ct = default) =>
		_methodologyInstances.SetActiveAsync(projectKey, key, version, ct);

	// Same resolution as RuntimeAsync (spec methodology-active-instance), returning just the
	// winning instance's key instead of its whole runtime — the "is this board's instance the
	// project's current default" question (methodology-inactive-visibility) needs only identity.
	public async Task<string?> ResolveDefaultMethodologyInstanceAsync(string projectKey, CancellationToken ct = default)
	{
		var active = await _methodologyInstances.ResolveActiveKeyAsync(projectKey, ct);
		if (active is not null) return active;

		var open = await ListOpenInstancesAsync(projectKey, ct);
		return open.Count == 1 ? open[0].Name : null;
	}

	// Product surface over open methodology instance rules (guide is derived presentation).
	// Optional `key` selects one instance explicitly; when null, resolution mirrors
	// RuntimeAsync (spec methodology-active-instance) — active pointer, else the single open
	// instance, else an explicit "ambiguous" guide naming every open instance (never a silent
	// kind merge). Source: "instance" | "active" | "ambiguous" | "presets".
	public async Task<MethodologyGuideView> GetMethodologyGuideAsync(string projectKey, string? key = null, CancellationToken ct = default)
	{
		if (!string.IsNullOrWhiteSpace(key))
		{
			var rules = await GetMethodologyInstanceRulesAsync(projectKey, key, ct);
			return rules is null
				? PresetsGuide()
				: MethodologyGuide.Render(rules.Definition.Name, new MethodologyRuntime(rules.Definition), "instance", rules.Version);
		}

		var active = await _methodologyInstances.ResolveActiveKeyAsync(projectKey, ct);
		if (active is not null)
		{
			var rules = await GetMethodologyInstanceRulesAsync(projectKey, active, ct);
			// ResolveActiveKeyAsync already checked existence + open state, so a miss here
			// would mean a race (the instance closed/vanished between the two reads) —
			// defensive fallback to presets rather than surfacing a null-ref.
			return rules is null
				? PresetsGuide()
				: MethodologyGuide.Render(rules.Definition.Name, new MethodologyRuntime(rules.Definition), "active", rules.Version);
		}

		var open = await ListOpenInstancesAsync(projectKey, ct);
		if (open.Count == 0)
			return PresetsGuide();

		if (open.Count == 1)
		{
			var rules = await GetMethodologyInstanceRulesAsync(projectKey, open[0].Name, ct);
			return rules is null
				? PresetsGuide()
				: MethodologyGuide.Render(rules.Definition.Name, new MethodologyRuntime(rules.Definition), "instance", rules.Version);
		}

		// N open instances, no valid active pointer: an EXPLICIT, visible state (spec
		// methodology-active-instance) — never the old silent kind/linkKind/tagAxis merge.
		return AmbiguousInstancesGuide(open);
	}

	static MethodologyGuideView PresetsGuide() =>
		MethodologyGuide.Render(MethodologyPresets.Name, MethodologyRuntime.PresetsOnly, "presets", null);

	// The guide for "several open instances, none active" — names them and tells the caller
	// how to resolve the ambiguity (address one explicitly, or set the project default) instead
	// of silently blending their rules the way the pre-methodology-active-instance merge did.
	//
	// This prose is a PRODUCT SURFACE, not a comment: it is the markdown an agent reads when the
	// project is in this state, and it names a live parameter. When `name` became `key` across the
	// tasks_methodology_* family (mcp-surface-naming-cleanup wave 5) this sentence had to move with
	// it — a guide that teaches a parameter the surface no longer accepts sends the reader into an
	// unknown-parameter refusal.
	static MethodologyGuideView AmbiguousInstancesGuide(IReadOnlyList<MethodologyInstanceView> open)
	{
		var keys = string.Join(", ", open.Select(o => o.Name));
		var md = $"""
			# Process guide: no active methodology instance

			This project has {open.Count} OPEN methodology instances ({keys}) and none is marked
			active (spec methodology-active-instance) — this is an EXPLICIT, visible state, not a
			silent merge of their rules. A board's own methodology instance always resolves its
			rules regardless of this (tasks_workflow / a board-scoped call already works). To pick
			a project-wide default:

			- Pass `key` (an instance's slug, one of {keys}) to tasks_methodology_guide — or to any
			  other tasks_methodology_* verb — to see one instance's rules explicitly, or
			- Call tasks_methodology_set_active to make one of {keys} the project default.
			""";
		return new MethodologyGuideView(md, [], "ambiguous", null);
	}

	// A wiredBoard link only makes sense on a work board (a kind that auto-wires to a target) and
	// must point at a board of exactly that target kind. Both checks are DATA now, not the BoardKind
	// enum: the source is a work board iff its kind declares AutoWireFrom, and the target board's
	// kind must equal that AutoWireFrom slug — the SAME kind the auto-wire would pin. This is the
	// precise set-target check (it accepts a custom-named target kind and rejects any other kind),
	// not "is the target named spec": ParseKind == BoardKind.Spec reads wrong for a custom-named
	// target, and a bare name check would accept a spec board that isn't THIS work kind's target.
	// `runtime` is the CALLER's responsibility now (custom-kind-route-undiscoverable): this board's
	// own resolution, not a fresh project-level RuntimeAsync — a work-like kind whose AutoWireFrom
	// is declared only in the project's utility layer, or in an instance other than the active one,
	// must still validate correctly here.
	async Task ValidateWiredBoardAsync(string projectKey, MethodologyRuntime runtime, string kind, string? wiredBoard, CancellationToken ct)
	{
		if (string.IsNullOrWhiteSpace(wiredBoard)) return;
		var wanted = runtime.AutoWireFrom(kind);
		if (wanted is null)
			throw new ArgumentException($"wiredBoard applies only to a work board (this board's kind is '{kind}')");
		var target = await _boards.FindAsync(projectKey, wiredBoard, ct)
			?? throw new ArgumentException($"board '{wiredBoard}' not found in project '{projectKey}'");
		if (!string.Equals(target.Kind, wanted, StringComparison.OrdinalIgnoreCase))
			throw new ArgumentException($"'{wiredBoard}' is not a {wanted} board (kind is '{target.Kind}')");
	}

	async Task EnsureBoard(string projectKey, string board, CancellationToken ct)
	{
		if (!await _boards.ExistsAsync(projectKey, board, ct))
			throw new InvalidOperationException($"task board '{board}' not found in project '{projectKey}'");
	}

	// ---- read: tree view ----

	// node-page-not-a-board-scan: GetNodeAsync (below) used to render a single card by calling
	// this SAME whole-board builder and throwing away every node but one — this is the board LIST
	// page's own path, board-page-cost's territory, untouched by that finding. GetAsyncCore is now
	// a plain single-purpose builder again (no shared tuple with the node page).
	public Task<PlanBoardView> GetAsync(string projectKey, string board, bool includeClosed = false, bool includeBody = true, string? under = null, string? urlPrefix = null, string[]? status = null, CancellationToken ct = default) =>
		GetAsyncCore(projectKey, board, includeClosed, includeBody, under, urlPrefix, status, ct);

	async Task<PlanBoardView> GetAsyncCore(string projectKey, string board, bool includeClosed, bool includeBody, string? under, string? urlPrefix, string[]? status, CancellationToken ct)
	{
		await EnsureBoard(projectKey, board, ct);

		using var ctx = _boards.NewEnsuredConnection(projectKey);
		// board-read-loads-all-bodies: Body is the fattest column on plan_nodes (full markdown per
		// node, every revision). A caller that already knows nothing on this render will show a
		// body (a view mode with Fields.Body off, or Outline in navigate reveal — see
		// TaskBoardModel.LoadAsync) passes includeBody:false. `includeBody` is a plain closed-over
		// bool, not a per-row value, so linq2db's expression parser resolves the untaken branch of
		// `includeBody ? n.Body : ""` BEFORE SQL translation — verified empirically (ToSqlQuery().Sql)
		// against the alternative "two full Select branches" shape: both compile to the IDENTICAL
		// SELECT list, `Body` entirely absent from it when includeBody is false, no CASE expression,
		// nothing evaluated per row. Every other caller (GetNodeAsync, tasks_search, …) keeps
		// includeBody's default (true), which selects every column exactly as before this change.
		var all = await ctx.TaskNodes.Where(n => n.Board == board)
			.Select(n => new TaskNode
			{
				Key = n.Key,
				Version = n.Version,
				ActiveFrom = n.ActiveFrom,
				ActiveTo = n.ActiveTo,
				PrevKey = n.PrevKey,
				Created = n.Created,
				Updated = n.Updated,
				Board = n.Board,
				NodeId = n.NodeId,
				Status = n.Status,
				Type = n.Type,
				Name = n.Name,
				Body = includeBody ? n.Body : "",
				Priority = n.Priority,
				// Both are real columns and must be named here: this projection is EXPLICIT, so a
				// field left out of it silently reads back as its default — every node would look
				// "not waiting on the owner, no origin session" no matter what is stored.
				DecisionPending = n.DecisionPending,
				OriginSessionId = n.OriginSessionId,
				// node-snooze-until: same rule — an explicit projection that forgot these would
				// show every node as never snoozed.
				SnoozeUntil = n.SnoozeUntil,
				SnoozeReason = n.SnoozeReason,
				SnoozeWakeTo = n.SnoozeWakeTo,
				WokeAt = n.WokeAt,
			}).ToListAsync(ct);
		var lineage = BuildLineage(all);
		var active = all.Where(n => n.ActiveTo == null).OrderBy(n => n.Priority).ThenBy(n => n.Key).ToList();
		var current = all.Count == 0 ? 0 : all.Max(n => n.Version);

		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		var parentOf = await ParentMapAsync(projectKey, ct);
		// node-index-scan-one-select-per-board: ONE project-wide active-node scan feeds both the
		// delivery roll-up below and the link index right after — not two separate per-board loops
		// (delivery-scan-duplicates-node-index-scan).
		var allActiveNodes = await AllActiveProjectNodesAsync(projectKey, ct);

		// Delivery is gated by kind DATA (MethodologyDeliveryDef), not BoardKind.Spec.
		var deliveryDef = runtime.DeliveryOf(meta.Kind);
		var delivery = deliveryDef is not null
			? await ComputeSpecDeliveryAsync(projectKey, active, allActiveNodes, parentOf, runtime, deliveryDef, ct)
			: null;

		var index = BuildNodeIndex(allActiveNodes, await _boards.ListAsync(projectKey, ct));
		var tagsByNode = await _tags.BoardTagsAsync(projectKey, board, ct);
		var commitsByNode = await BoardCommitsAsync(ctx, board, ct);
		// One extra board-wide read, the same shape and cost class as BoardTagsAsync/
		// BoardCommitsAsync above — a constant, NOT a per-node query, so the board page's cost
		// stays independent of how many nodes it renders.
		var originsByNode = await BoardOriginSessionsAsync(ctx, board, ct);
		// work observation-recurrence-after-fix-signal: same board-wide-batch shape as
		// tagsByNode/commitsByNode/originsByNode just above, gated to kind `observation` only —
		// every other board pays nothing here (ObservationSignalsForBoardAsync short-circuits
		// before touching the store).
		var signalsByNode = await ObservationSignalsForBoardAsync(projectKey, meta.Kind, ct);
		var underId = ResolveUnderNodeId(under, active);
		// A status filter is an EXPLICIT ask: naming a terminal status returns its nodes even
		// with includeClosed=false (widen the pool first, then keep only the named slugs).
		var statusFilter = TaskSearchFilter.ResolveStatusForKind(status, runtime, meta.Kind);
		var visible = statusFilter is null
			? FilterVisible(active, includeClosed, underId, parentOf, runtime, meta.Kind)
			: FilterVisible(active, includeClosed: true, underId, parentOf, runtime, meta.Kind)
				.Where(n => statusFilter.Contains(n.Status)).ToList();

		// board-page-cost: was 2 x visible.Count separate ListAsync calls (each opening its OWN
		// connection — ~954 opens+queries on the 477-node $system `work` board) collapsed into ONE
		// batched read (RelationStore.ListForNodesAsync — one connection, 1-2 chunked IN queries),
		// then grouped in memory into the SAME per-node from/to shape ListAsync used to return.
		// The edge-classification logic below (spec/blockedBy/blocks/linkedTasks/supersedes) is
		// untouched — only where the edges come from changed.
		var nodeIds = visible.Where(n => n.NodeId.Length > 0).Select(n => n.NodeId).ToList();
		var allEdges = await _relations.ListForNodesAsync(projectKey, nodeIds, ct);
		var fromByNode = allEdges.ToLookup(e => e.FromNodeId, StringComparer.Ordinal);
		var toByNode = allEdges.ToLookup(e => e.ToNodeId, StringComparer.Ordinal);

		// The typed link fields are DATA-driven now (methodology-link-kinds-declared), not the
		// task_spec literal: `Spec` = this node's OUTGOING edges of any declared link kind that
		// POINTS AT a DELIVERY-BEARING kind (quartet: task_spec, work→spec — a spec kind is exactly
		// one that carries a delivery roll-up) — kind-agnostic on the source, so a task linked to a
		// spec surfaces its spec on any board; `LinkedTasks` = the INCOMING edges of the spec kind's
		// delivery link (deliveryDef.Link, task_spec) — non-null only on a delivery-bearing (spec)
		// board.
		var specLinkKinds = runtime.EffectiveLinkKinds()
			.Where(lk => lk.Direction is { ToKind: { } tk } && runtime.DeliveryOf(tk) is not null)
			.Select(lk => lk.Slug).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var deliveryLink = deliveryDef?.Link;

		var nodes = new List<TaskNodeView>();
		foreach (var n in visible)
		{
			// resharper-clt-step3-defect-shaped (PossibleMultipleEnumeration): each is read 2-3 times
			// below (spec/blockedBy/blocks/linkedTasks/supersedes). The ILookup indexer already
			// returns a materialized, array-backed grouping — re-enumeration was never actually
			// costly — but a concrete List<T> says so to the reader AND the analyzer instead of
			// an IEnumerable<Relation> cast that looks exactly like the lazy-requery shape this
			// rule exists to catch.
			var fromEdges = n.NodeId.Length > 0 ? fromByNode[n.NodeId].ToList() : [];
			var toEdges = n.NodeId.Length > 0 ? toByNode[n.NodeId].ToList() : [];
			var spec = fromEdges.Where(e => specLinkKinds.Contains(e.Kind)).Select(e => LinkRef(e.ToNodeId, index)).ToList();
			var blockedBy = toEdges.Where(e => e.Kind == "blocks").Select(e => LinkRef(e.FromNodeId, index)).ToList();
			// Symmetric counterpart (kanban-blocked-signal review finding): this node's OWN
			// outgoing "blocks" edges — the nodes IT holds up, not the nodes holding it up.
			var blocks = fromEdges.Where(e => e.Kind == "blocks").Select(e => LinkRef(e.ToNodeId, index)).ToList();
			var linkedTasks = deliveryLink is not null ? toEdges.Where(e => e.Kind == deliveryLink).Select(e => LinkRef(e.FromNodeId, index)).ToList() : null;
			var supersedes = fromEdges.Where(e => e.Kind == "supersedes").Select(e => LinkRef(e.ToNodeId, index)).ToList();
			var parentId = parentOf.GetValueOrDefault(n.NodeId);
			nodes.Add(new TaskNodeView(
				Key: n.Key,
				NodeId: n.NodeId,
				ParentNodeId: parentId,
				ParentSlug: parentId is not null && index.TryGetValue(parentId, out var pr) ? pr.Slug : null,
				Depth: DepthOf(n.NodeId, parentOf),
				Status: n.Status,
				Type: n.Type,
				Title: n.Name,
				Body: n.Body,
				Commits: commitsByNode.TryGetValue(n.NodeId, out var cs) ? cs : [],
				Priority: n.Priority,
				Version: n.Version,
				Delivery: delivery is not null && delivery.TryGetValue(n.NodeId, out var dv) ? dv : null,
				Spec: spec.Count > 0 ? spec : null,
				BlockedBy: blockedBy.Count > 0 ? blockedBy : null,
				LinkedTasks: linkedTasks is { Count: > 0 } ? linkedTasks : null,
				Supersedes: supersedes.Count > 0 ? supersedes : null,
				RenamedFrom: lineage.TryGetValue(n.Key, out var p) ? p : [],
				Tags: tagsByNode[n.NodeId].OrderBy(t => t, StringComparer.Ordinal).ToList(),
				// Canonical slug-URL: prefix ends with "/tasks/", append "{board}/{slug}"
				// (node-slug-addressable). board/key are validated slugs → URL-safe.
				Url: urlPrefix is null ? null : urlPrefix + board + "/" + n.Key,
				CreatedAt: n.Created,
				UpdatedAt: n.Updated,
				Blocks: blocks.Count > 0 ? blocks : null,
				DecisionPending: n.DecisionPending,
				OriginSessionId: n.OriginSessionId,
				// [] (not null) here: this projection DID look, and found none. null is reserved
				// for the lean query projection, which does not look at all.
				OriginSessions: originsByNode.TryGetValue(n.NodeId, out var os) ? os : [],
				Observation: signalsByNode is not null && signalsByNode.TryGetValue(n.NodeId, out var sig) ? ObservationSignalView.From(sig) : null,
				Snooze: NodeSnooze.View(n)));
		}
		return new PlanBoardView(current, runtime.KindName(meta.Kind), meta.WiredBoard, nodes);
	}

	// board-search-stem-lookup: see ITasksService's own doc comment for why this exists (a
	// cache/ETag probe that must stay a scalar SQL aggregate, not a node materialization) and why
	// it composes TWO sources, NOT just plan_nodes.Version. plan_nodes.Version covers
	// title/body/status/priority/type (TaskNode.SamePayload) AND node deaths (TemporalStore stamps
	// a closed row's ActiveTo with the batch's nextVersion, > any prior Version). What it does NOT
	// cover: a tag-ONLY edit. Tags are not part of TaskNode.SamePayload — adding/removing a tag
	// (TagStore.SetAsync) writes node_tag directly and never touches plan_nodes at all, so the
	// node's own Version is UNCHANGED. A probe over plan_nodes.Version alone would therefore serve
	// a 304 with a stale cached index after a pure tag edit — BoardChangeStampTests.cs
	// (TagOnlyChange_ChangesTheStamp_EvenWithNoNodeEdit) pins exactly this.
	//
	// The tag leg is ONE query, not two: `max(coalesce(ValidTo, ValidFrom))` — monotonic over BOTH
	// operations an SCD-2 row can undergo (an add moves ValidFrom; a remove stamps ValidTo on the
	// SAME row without touching its ValidFrom), because time only moves forward — whichever
	// happened MOST RECENTLY for a row is exactly what coalesce(ValidTo, ValidFrom) reports for
	// it, and MAX over that finds the board's most recent tag mutation either way. (Review
	// finding: an earlier draft computed max(ValidFrom) and max(ValidTo) as TWO separate queries —
	// functionally equivalent, but real-prod EXPLAIN QUERY PLAN showed the coalesce form alone
	// resolves through node_tag's index while the split form did not; one query, one index hit.)
	//
	// Two LINQ scalar aggregates total, sequential — NOT Task.WhenAll (conn-safety: a linq2db
	// DataConnection is one ADO.NET connection, not thread-safe for concurrent commands; parallel
	// awaits on the SAME `ctx` race, and there is nothing real to win — measured ~0.5ms combined
	// on real prod data, 3439 plan_nodes / 1548 node_tag rows). No raw SQL either
	// (query-through-linq2db-only) — each stays a typed LINQ query the provider translates to its
	// own `SELECT max(...)`, no row materialization.
	public async Task<BoardChangeStamp> GetBoardChangeStampAsync(string projectKey, string board, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		using var ctx = _boards.NewEnsuredConnection(projectKey);

		var nodeVersion = await ctx.TaskNodes.Where(n => n.Board == board)
			.Select(n => (long?)n.Version).MaxAsync(ct) ?? 0;

		var tagStamp = await ctx.NodeTags.Where(t => t.Board == board)
			.Select(t => (DateTime?)(t.ValidTo ?? t.ValidFrom)).MaxAsync(ct);

		return new BoardChangeStamp(nodeVersion, tagStamp);
	}

	// node-page-cost-bounded-by-degree: this used to render ONE card by calling GetAsyncCore — the
	// WHOLE-BOARD builder — and discarding every node but one (node-page-full-board-fetch's
	// "includeBody:false + patch back" dance was already a symptom of that mismatch, and
	// node-index-scan-one-select-per-board's first pass just made the SAME whole-board-then-
	// project-scan shape cheaper per round trip, not smaller in what it read). Owner review
	// (2026-07-26): "такое ощущение, что там опять работает логика в стиле 'собрать доску и
	// отсечь лишь одну ноду'" — correct; this rewrite drops GetAsyncCore entirely for the node
	// page. Cost is now bounded by THIS node's own relation degree and its part_of ancestor
	// depth, not by board or project size — see ResolveNodeRefsAsync/NodeLineageAsync below for
	// the two point-query walks that replace the project-wide index and the whole-board temporal
	// scan. The one residual project-wide read is delivery (see the `deliveryDef` branch) — kept
	// and justified there, not silently reintroduced.
	public async Task<NodeDetailView?> GetNodeAsync(string projectKey, string nodeId, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(nodeId)) return null;
		var board = await _boards.FindBoardByNodeIdAsync(projectKey, nodeId, ct);
		if (board is null) return null;
		var row = await GetActiveNodeRowAsync(projectKey, nodeId, ct);
		if (row is null) return null; // closed between the two reads above — same race the old path had

		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);

		// This node's OWN edges, both directions — bounded by ITS degree, never the board or the
		// project. Feeds the typed link fields below AND the exhaustive relation panel.
		var fromEdges = await _relations.ListAsync(projectKey, nodeId, "from", ct: ct);
		var toEdges = await _relations.ListAsync(projectKey, nodeId, "to", ct: ct);

		// Ancestor walk: part_of is child --part_of--> parent (FromNodeId=child, matching
		// ParentMapAsync's own grouping), so THIS node's parent is already sitting in `fromEdges` —
		// no query for the first hop. Each further hop is ONE point query for that ancestor's OWN
		// "from" edges (bounded by chain depth, guarded against cycles) — never a project- or
		// board-wide part_of sweep just to find 0-3 ancestors. (Side effect, not a regression: this
		// walk no longer stops early at a board boundary — the OLD code's ancestor loop matched
		// against the current board's node list only, so a cross-board part_of parent silently
		// truncated the breadcrumb; a point query has no such board scoping.)
		var parentId = fromEdges.FirstOrDefault(e => e.Kind == "part_of")?.ToNodeId;
		var ancestorIds = new List<string>();
		var cur = parentId; var guard = 0;
		while (cur is not null && guard++ < 1000)
		{
			ancestorIds.Add(cur);
			var parentEdges = await _relations.ListAsync(projectKey, cur, "from", ct: ct);
			cur = parentEdges.FirstOrDefault(e => e.Kind == "part_of")?.ToNodeId;
		}

		// ONE targeted batch resolve (board-page-cost's own `IN (...)` form, chunked) for every
		// node this render can possibly reference: the relation panel's targets (both directions,
		// every kind) plus the ancestor chain — NOT every active node of the project. A degree-8
		// node with a 3-deep ancestor chain resolves ~11 ids here, not the whole project.
		var refIds = fromEdges.Select(e => e.ToNodeId)
			.Concat(toEdges.Select(e => e.FromNodeId))
			.Concat(ancestorIds)
			.Where(id => id.Length > 0)
			.Distinct(StringComparer.Ordinal)
			.ToList();
		var index = await ResolveNodeRefsAsync(projectKey, refIds, ct);

		// Typed link fields — same classification GetAsyncCore uses for the board view, applied to
		// this one node's already-fetched edges (methodology-link-kinds-declared / delivery quartet).
		var specLinkKinds = runtime.EffectiveLinkKinds()
			.Where(lk => lk.Direction is { ToKind: { } tk } && runtime.DeliveryOf(tk) is not null)
			.Select(lk => lk.Slug).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var deliveryDef = runtime.DeliveryOf(meta.Kind);
		var deliveryLink = deliveryDef?.Link;
		var spec = fromEdges.Where(e => specLinkKinds.Contains(e.Kind)).Select(e => LinkRef(e.ToNodeId, index)).ToList();
		var blockedBy = toEdges.Where(e => e.Kind == "blocks").Select(e => LinkRef(e.FromNodeId, index)).ToList();
		var blocks = fromEdges.Where(e => e.Kind == "blocks").Select(e => LinkRef(e.ToNodeId, index)).ToList();
		var linkedTasks = deliveryLink is not null ? toEdges.Where(e => e.Kind == deliveryLink).Select(e => LinkRef(e.FromNodeId, index)).ToList() : null;
		var supersedes = fromEdges.Where(e => e.Kind == "supersedes").Select(e => LinkRef(e.ToNodeId, index)).ToList();

		// Delivery: the ONE residual project-wide read, and only paid on a delivery-bearing (spec)
		// board kind — most boards have no MethodologyDeliveryDef and skip this entirely.
		// DeliveryEngine.Rollup walks this node's FULL part_of subtree (which may cross boards) and
		// every linked task reachable in it, bottom-up — that walk needs the project's part_of
		// edges (ParentMapAsync, already ONE query) and, for each candidate task id the walk turns
		// up, its Status/Type (AllActiveProjectNodesAsync, already collapsed to ONE query earlier
		// in this same card). Narrowing that second read to just the reachable subtree is possible
		// in principle (childrenOf inverts the already-fetched parentOf in memory; the reachable
		// task ids could be collected before fetching Status/Type) but was NOT done here — for a
		// value the UI renders as a status badge, getting the reachability walk wrong would silently
		// misreport delivery, and that narrowing has no dedicated test coverage yet. Left as a
		// follow-up, not a silent scope cut: specNodeIds is at least trimmed to JUST this one node
		// (was the board's entire active list, computing N-1 outputs never used by this page).
		string? delivery = null;
		if (deliveryDef is not null)
		{
			var parentOfForDelivery = await ParentMapAsync(projectKey, ct);
			var allActiveNodes = await AllActiveProjectNodesAsync(projectKey, ct);
			var rollup = await ComputeSpecDeliveryAsync(projectKey, [row], allActiveNodes, parentOfForDelivery, runtime, deliveryDef, ct);
			delivery = rollup.GetValueOrDefault(nodeId);
		}

		// Read ONCE, before the view is built: both are per-node point queries on one connection
		// (node-page-cost-bounded-by-degree), never the board-wide reads GetAsync uses.
		var (nodeCommits, nodeOriginSessions) = await NodeAttachmentsAsync(projectKey, nodeId, ct);
		// work observation-recurrence-after-fix-signal: a per-NODE point read (IObservationSignalStore.
		// GetAsync), not GetAllAsync's board-wide batch — this path already stays bounded by the
		// node's own degree, not board size, and a single-node render has no board list to batch
		// against. Gated to kind `observation` like every other enrichment on this path.
		var nodeSignal = _observationSignals is not null && string.Equals(meta.Kind, SystemBoards.ObservationKind, StringComparison.OrdinalIgnoreCase)
			? await _observationSignals.GetAsync(projectKey, nodeId, ct)
			: null;
		var node = new TaskNodeView(
			Key: row.Key,
			NodeId: row.NodeId,
			ParentNodeId: parentId,
			ParentSlug: parentId is not null && index.TryGetValue(parentId, out var pr) ? pr.Slug : null,
			Depth: ancestorIds.Count,
			Status: row.Status,
			Type: row.Type,
			Title: row.Name,
			Body: row.Body,
			Commits: nodeCommits,
			Priority: row.Priority,
			Version: row.Version,
			Delivery: delivery,
			Spec: spec.Count > 0 ? spec : null,
			BlockedBy: blockedBy.Count > 0 ? blockedBy : null,
			LinkedTasks: linkedTasks is { Count: > 0 } ? linkedTasks : null,
			Supersedes: supersedes.Count > 0 ? supersedes : null,
			RenamedFrom: await NodeLineageAsync(projectKey, board, row.PrevKey, ct),
			Tags: (await _tags.ActiveTagsAsync(projectKey, nodeId, ct)).OrderBy(t => t, StringComparer.Ordinal).ToList(),
			CreatedAt: row.Created,
			UpdatedAt: row.Updated,
			Blocks: blocks.Count > 0 ? blocks : null,
			DecisionPending: row.DecisionPending,
			OriginSessionId: row.OriginSessionId,
			// Per-NODE read, not the board-wide one: a single-node render must issue no per-board
			// work (node-page-cost-bounded-by-degree), and it shares the ONE connection the commits
			// read already opened rather than paying a second.
			OriginSessions: nodeOriginSessions,
			Observation: ObservationSignalView.From(nodeSignal),
			Snooze: NodeSnooze.View(row));

		// Root→parent order for the breadcrumb (ancestorIds was collected bottom-up). A miss in
		// `index` (a dangling/deleted ancestor) still gets a crumb — falls back to the raw id,
		// mirroring LinkRef's own "still show it" philosophy for a relation target that resolves to
		// "missing", rather than silently truncating the trail.
		var ancestors = ancestorIds.AsEnumerable().Reverse()
			.Select(id => index.TryGetValue(id, out var ar) ? new NodeCrumb(id, ar.Slug, ar.Title) : new NodeCrumb(id, id, id))
			.ToList();

		// The EXHAUSTIVE relation panel (node-relations-panel): every relation kind in both
		// directions — the process builtins, every declared link kind, AND the neutral trio
		// (relates_to/depends_on/mirrors) — resolved against the SAME scoped `index` built above,
		// not a project-wide one.
		var relations = new List<NodeRelationGroup>();
		foreach (var (kind, fromSide, label) in RelationPanelSpecs(runtime))
		{
			var targets = fromSide
				? fromEdges.Where(e => e.Kind == kind).Select(e => e.ToNodeId)
				: toEdges.Where(e => e.Kind == kind).Select(e => e.FromNodeId);
			var links = targets
				.Select(id => LinkRef(id, index))
				.OrderBy(l => l.Board ?? "", StringComparer.Ordinal)
				.ThenBy(l => l.Slug ?? "", StringComparer.Ordinal)
				.ToList();
			if (links.Count > 0) relations.Add(new NodeRelationGroup(label, links));
		}

		return new NodeDetailView(board, runtime.KindName(meta.Kind), node, ancestors, relations);
	}

	// The node detail page's relation panel: every relation kind × direction, in reading order.
	// FromSide=true → this node is the edge's FROM (target = ToNodeId); false → this node is the TO
	// (target = FromNodeId). part_of-forward (the parent) is intentionally absent — the breadcrumb
	// already shows the ancestor chain. The direction-less structural builtins (part_of/blocks/
	// supersedes) keep fixed reading labels; the declared/directed kinds are DATA now
	// (methodology-link-kinds-declared) — each contributes an outgoing and an incoming row labelled
	// from its Direction.Label (falling back to the slug), so a project-declared kind shows up in
	// the panel without a code change. The three NEUTRAL kinds (relates_to/depends_on/mirrors,
	// MethodologyRuntime.NeutralRelationKinds — free semantic edges, no FSM effects) are included
	// too, after the declared kinds and before supersedes, with fixed reading labels — they are
	// available on every project the same way the structural builtins are, so they get the same
	// always-present treatment rather than a per-project Direction.Label. Deduped by (kind,
	// fromSide) against the declared loop above: a methodology COULD declare a link kind whose slug
	// collides with a neutral one (EffectiveLinkKinds is project data, not validated against this
	// list), and that must not double the row.
	// Fixed reading labels for the neutral trio, keyed by slug so the SET of kinds itself still
	// comes from MethodologyRuntime.NeutralRelationKinds below — this is a label lookup, not a
	// second source of truth for which kinds are neutral.
	static readonly Dictionary<string, (string OutLabel, string InLabel)> NeutralPanelLabels = new(StringComparer.OrdinalIgnoreCase)
	{
		["relates_to"] = ("relates to", "related by"),
		["depends_on"] = ("depends on", "depended on by"),
		["mirrors"] = ("mirrors", "mirrored by"),
	};

	static IEnumerable<(string Kind, bool FromSide, string Label)> RelationPanelSpecs(MethodologyRuntime runtime)
	{
		yield return ("part_of", false, "children");
		yield return ("blocks", false, "blocked by");
		yield return ("blocks", true, "blocks");
		var seen = new HashSet<(string Kind, bool FromSide)>();
		foreach (var lk in runtime.EffectiveLinkKinds())
		{
			if (lk.Direction is not { } d) continue;
			var label = d.Label is { Length: > 0 } ? d.Label : lk.Slug;
			seen.Add((lk.Slug, true));
			seen.Add((lk.Slug, false));
			yield return (lk.Slug, true, $"{lk.Slug}: {label} →");
			yield return (lk.Slug, false, $"{lk.Slug}: ← {label}");
		}
		foreach (var kind in MethodologyRuntime.NeutralRelationKinds)
		{
			var (outLabel, inLabel) = NeutralPanelLabels.TryGetValue(kind, out var l) ? l : (kind, kind);
			if (seen.Add((kind, true))) yield return (kind, true, outLabel);
			if (seen.Add((kind, false))) yield return (kind, false, inLabel);
		}
		yield return ("supersedes", true, "supersedes");
		yield return ("supersedes", false, "superseded by");
	}

	public async Task<NodeDetailView?> GetNodeBySlugAsync(string projectKey, string board, string slug, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(board) || string.IsNullOrWhiteSpace(slug)) return null;
		var nodeId = await _boards.FindNodeIdBySlugAsync(projectKey, board, slug, ct);
		if (nodeId is null) return null;
		return await GetNodeAsync(projectKey, nodeId, ct);
	}

	// Addressed single-node read for the MCP surface: `node` is a slug on this board or a
	// 32-hex NodeId (the specRef/partOf convention). Rides the enriched GetNodeAsync path
	// (includeClosed inside), so a TERMINAL node is returned like any other — an addressed
	// ask never gets an empty answer, only the node or a board-naming error.
	public async Task<NodeDetailView> GetNodeOnBoardAsync(string projectKey, string board, string node, string? urlPrefix = null, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var v = (node ?? "").Trim();
		if (v.Length == 0)
			throw new ArgumentException("node is required — a slug key on the board, or a 32-hex NodeId");
		var detail = NodeRefResolver.LooksLikeNodeId(v)
			? await GetNodeAsync(projectKey, v, ct)
			: await GetNodeBySlugAsync(projectKey, board, v.ToLowerInvariant(), ct);
		if (detail is null)
			throw new ArgumentException($"node '{node}' not found on board '{board}' in project '{projectKey}'");
		if (!string.Equals(detail.Board, board, StringComparison.Ordinal))
			throw new ArgumentException($"node '{node}' is on board '{detail.Board}', not '{board}'");
		if (urlPrefix is not null)
			detail = detail with { Node = detail.Node with { Url = urlPrefix + detail.Board + "/" + detail.Node.Key } };
		return detail;
	}

	// Soft batch sibling of GetNodeOnBoardAsync (tasks_node_get `nodes[]`) — same slug-or-NodeId
	// resolution per entry, but a miss (or a resolved node that lives on a DIFFERENT board) is
	// dropped rather than thrown, and the result is emitted in the CALLER'S requested order —
	// mirrors MemoryTools.GetAsync's key/keys batch contract.
	public async Task<IReadOnlyList<NodeDetailView>> GetNodesOnBoardAsync(string projectKey, string board, IReadOnlyList<string> nodes, string? urlPrefix = null, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var results = new List<NodeDetailView>(nodes.Count);
		foreach (var raw in nodes)
		{
			ct.ThrowIfCancellationRequested();
			var v = (raw ?? "").Trim();
			if (v.Length == 0) continue;
			var detail = NodeRefResolver.LooksLikeNodeId(v)
				? await GetNodeAsync(projectKey, v, ct)
				: await GetNodeBySlugAsync(projectKey, board, v.ToLowerInvariant(), ct);
			if (detail is null || !string.Equals(detail.Board, board, StringComparison.Ordinal))
				continue;
			if (urlPrefix is not null)
				detail = detail with { Node = detail.Node with { Url = urlPrefix + detail.Board + "/" + detail.Node.Key } };
			results.Add(detail);
		}
		return results;
	}

	// Uniform slug-or-NodeId resolution for bare node refs — NodeRefPolicy.Strict.
	public Task<string> ResolveNodeRefAsync(string projectKey, string nodeRef, string? board = null, CancellationToken ct = default) =>
		_nodeRefs.ResolveStrictAsync(projectKey, nodeRef, board, ct);

	// Soft single-node reads — NodeRefPolicy.SoftNull.
	public Task<string?> ResolveNodeRefOrNullAsync(string projectKey, string nodeRef, string? board = null, CancellationToken ct = default) =>
		_nodeRefs.ResolveSoftNullAsync(projectKey, nodeRef, board, ct);

	// Batch `[[slug]]` mention resolution — NodeRefPolicy.BatchRename.
	public Task<IReadOnlyDictionary<string, NodeRefResolution>> ResolveSlugsAsync(string projectKey, IReadOnlyCollection<string> slugs, CancellationToken ct = default) =>
		_nodeRefs.ResolveBatchRenameAsync(projectKey, slugs, ct);

	// exact-identifier-search-surfacing / search-identity-leg (spec): the IDENTITY leg of the search
	// pipeline. Identity is now a plain EQUALITY predicate over the search_meta_alias reference table
	// (SqliteMetaIndex.ResolveIdentityAsync) — NOT a read of the temporal store off the side of the
	// ranking. Index membership is the single truth about findability by identifier: the alias set of a
	// node carries BOTH its slug AND its NodeId, so ONE predicate resolves either, and a NodeId query
	// lands the same rank-1 identity hit a slug query does (slug↔NodeId SYMMETRY — the NodeId the
	// lexical index never carried). Empty list on a miss; `board` narrows; a slug shared across boards
	// returns ALL matches ordered by board. Terminality is IGNORED here by construction — a terminal
	// node stays in the index (search-hides-terminal-nodes), so its aliases still resolve, and the
	// enrichment rides GetNodeBySlugAsync (includeClosed inside) so an accepted/Cancelled node surfaces
	// like any other. Cross-scope isolation: the predicate is scoped to `projectKey`.
	//
	// `statusKindFacet` (tasks-search-drop-terminal-default): the visibility facet the identity leg is
	// SUBJECT TO — the exact leg no longer force-surfaces terminal nodes past the facet (its old
	// terminal-override is the last of the five drop-terminal-default mechanisms to die). Null/empty =
	// NEUTRAL (every kind — the raw resolver, e.g. the UI cross-scope leg). A non-empty set keeps only
	// hits whose StatusKind (read from the ОПОРНЫЙ СЛОЙ, search_meta — no live recompute) is in the set;
	// a hit with no meta row is KEPT, matching the pushdown's "a facet it does not carry cannot hide it".
	//
	// TWO candidates, deduplicated: the LITERAL identifier (trim + casefold, so it lines up with the
	// stored alias set — slug is lowercase kebab, NodeId is lowercase hex) and, when it differs, the
	// KEBAB normalization (collapse internal whitespace/underscores to one hyphen) — the dominant
	// "typed the slug's words with spaces" case (search-hides-terminal-nodes defect 1), preserved.
	public async Task<IReadOnlyList<TaskSearchHit>> ExactIdentifierHitsAsync(string projectKey, string identifier, string? board = null, string? urlPrefix = null, IReadOnlyList<string>? statusKindFacet = null, CancellationToken ct = default)
	{
		var raw = (identifier ?? "").Trim();
		if (raw.Length == 0) return [];

		using var ctx = _boards.NewEnsuredConnection(projectKey);
		// Self-heal on the same read-time trigger the lexical floor uses: a file predating search_meta
		// (or behind its projection version) has no alias rows yet — rebuild them once BEFORE the
		// identity predicate reads them. Direct callers (the cross-scope leg, the MCP escape hatch)
		// reach this leg without going through the hybrid path, so the backfill must live here too.
		var runtime = await RuntimeAsync(projectKey, ct);
		await EnsureMetaBackfillAsync(ctx, projectKey, runtime, ct);

		// Candidate alias strings, deduped. Both are lowercased to match the stored (lowercase) alias set.
		var candidates = new List<string> { raw.ToLowerInvariant() };
		var kebab = KebabCandidate(raw);
		if (kebab is not null && !candidates.Contains(kebab)) candidates.Add(kebab);

		// Equality over the alias table → (board, slug) addresses; dedup across candidates.
		var targets = new List<(string Board, string Slug)>();
		var seen = new HashSet<(string, string)>();
		foreach (var cand in candidates)
			foreach (var (b, slug) in await SqliteMetaIndex.ResolveIdentityAsync(ctx, projectKey, cand, board, ct))
				if (seen.Add((b, slug))) targets.Add((b, slug));

		var hits = new List<TaskSearchHit>();
		foreach (var (b, slug) in targets)
		{
			var detail = await GetNodeBySlugAsync(projectKey, b, slug, ct);
			if (detail is null) continue;
			var node = urlPrefix is null ? detail.Node : detail.Node with { Url = urlPrefix + detail.Board + "/" + detail.Node.Key };
			hits.Add(new TaskSearchHit(detail.Board, node));
		}
		// tasks-search-drop-terminal-default: subject the exact hits to the statusKind facet, read from
		// the опорный слой (search_meta — already backfilled above), NOT a live classifier. A no-meta hit
		// is kept. Neutral facet (null/empty) skips this — the raw identity resolver, terminal or not.
		if (statusKindFacet is { Count: > 0 } allowed && hits.Count > 0)
		{
			var metaByBoard = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
			var kept = new List<TaskSearchHit>();
			foreach (var h in hits)
			{
				if (!metaByBoard.TryGetValue(h.Board, out var kinds))
					metaByBoard[h.Board] = kinds = await SqliteMetaIndex.StatusKindsByTypeAsync(ctx, projectKey, h.Board, ct);
				if (!kinds.TryGetValue(h.Node.Key, out var facet) || allowed.Contains(facet))
					kept.Add(h);
			}
			hits = kept;
		}
		// Deterministic order between exact matches (spec: by board) so a multi-board slug is stable.
		return hits.OrderBy(h => h.Board, StringComparer.Ordinal).ToList();
	}

	// Trim, collapse a run of whitespace/underscores into ONE hyphen, casefold — turns the
	// dominant "typed the slug's words with spaces" case into the kebab candidate the exact
	// resolver already knows how to match. Null on an empty/whitespace-only input (nothing to try).
	static string? KebabCandidate(string? identifier)
	{
		var v = (identifier ?? "").Trim();
		if (v.Length == 0) return null;
		return Regex.Replace(v, @"[\s_]+", "-").ToLowerInvariant();
	}

	// Instance-scoped relation-kind vocabulary check (primitives-link-kinds +
	// methodology-instance-scoped-axes): builtin process + neutral kinds plus the
	// linkKinds declared on the FROM node's board instance. The store no longer validates
	// the vocabulary itself — this is the one door for user-supplied kinds.
	// Transitional: no fromNodeId / no board membership → project-singleton definition.
	public async Task<string> ValidateRelationKindAsync(string projectKey, string kind, string? fromNodeId = null, string? toNodeId = null, CancellationToken ct = default)
	{
		var k = (kind ?? "").Trim().ToLowerInvariant();
		var (runtime, scopeLabel) = await RuntimeForRelationAsync(projectKey, fromNodeId, ct);
		if (!runtime.IsValidRelationKind(k))
			throw new ArgumentException(
				$"invalid relation kind '{kind}'; valid for {scopeLabel}: {string.Join("|", runtime.KnownRelationKinds())}" +
				" (declare additional kinds on the methodology instance's linkKinds)");
		// Direction enforcement (spec methodology-link-kinds-declared): a kind with a non-empty
		// Direction constrains the KINDS at the ends of the stored edge — the `from` node must be a
		// FromKind node, the `to` node a ToKind node (a null end is unconstrained). Only checkable
		// when both endpoints are in hand (relations_create resolves them before calling).
		if (fromNodeId is not null && toNodeId is not null && runtime.LinkKind(k)?.Direction is { } dir
			&& (dir.FromKind is not null || dir.ToKind is not null))
		{
			var fromKind = await NodeBoardKindAsync(projectKey, fromNodeId, ct);
			var toKind = await NodeBoardKindAsync(projectKey, toNodeId, ct);
			if (dir.FromKind is not null && fromKind is not null && !string.Equals(runtime.KindName(fromKind), dir.FromKind, StringComparison.OrdinalIgnoreCase))
				throw new ArgumentException($"relation '{k}' runs {dir.FromKind}->{dir.ToKind ?? "*"}, but its `from` node is a '{runtime.KindName(fromKind)}' node (expected a {dir.FromKind} node) — reverse the edge or fix the kind");
			if (dir.ToKind is not null && toKind is not null && !string.Equals(runtime.KindName(toKind), dir.ToKind, StringComparison.OrdinalIgnoreCase))
				throw new ArgumentException($"relation '{k}' runs {dir.FromKind ?? "*"}->{dir.ToKind}, but its `to` node is a '{runtime.KindName(toKind)}' node (expected a {dir.ToKind} node) — reverse the edge or fix the kind");
		}
		return k;
	}

	// A node's board kind (for relation direction enforcement), or null when the node/board is gone.
	async Task<string?> NodeBoardKindAsync(string projectKey, string nodeId, CancellationToken ct)
	{
		var boardName = await _boards.FindBoardByNodeIdAsync(projectKey, nodeId, ct);
		if (boardName is null) return null;
		return (await _boards.FindAsync(projectKey, boardName, ct))?.Kind;
	}

	// Resolve the runtime that owns a relation's declared-kind vocabulary: the FROM
	// node's board → its methodology instance when membership is set; else the project's
	// legacy singleton definition (boards without MethodologyInstance still exist during
	// the dual-read transition).
	async Task<(MethodologyRuntime Runtime, string ScopeLabel)> RuntimeForRelationAsync(
		string projectKey, string? fromNodeId, CancellationToken ct)
	{
		if (!string.IsNullOrWhiteSpace(fromNodeId))
		{
			var boardName = await _boards.FindBoardByNodeIdAsync(projectKey, fromNodeId, ct);
			if (boardName is not null && await _boards.FindAsync(projectKey, boardName, ct) is { } meta)
			{
				var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
				var label = !string.IsNullOrWhiteSpace(meta.MethodologyInstance)
					? $"methodology instance '{meta.MethodologyInstance}'"
					: "this project";
				return (runtime, label);
			}
		}
		return (await RuntimeAsync(projectKey, ct), "this project");
	}

	// nodeId -> its active part_of parent nodeId (single parent). One query, project-wide.
	async Task<Dictionary<string, string>> ParentMapAsync(string projectKey, CancellationToken ct) =>
		(await _relations.ListByKindAsync(projectKey, "part_of", ct))
			.GroupBy(e => e.FromNodeId, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => g.First().ToNodeId, StringComparer.Ordinal);

	// Distance from a root along part_of (0 = root). Guarded against cycles.
	static int DepthOf(string nodeId, Dictionary<string, string> parentOf)
	{
		var d = 0; var cur = nodeId; var guard = 0;
		while (parentOf.TryGetValue(cur, out var par) && guard++ < 1000) { d++; cur = par; }
		return d;
	}

	// Resolve `under` (a flat slug on this board) to its nodeId, or null if absent/unset.
	static string? ResolveUnderNodeId(string? under, List<TaskNode> active)
	{
		if (string.IsNullOrWhiteSpace(under)) return null;
		var slug = TaskSlug.Validate(under);
		return active.FirstOrDefault(n => n.Key == slug)?.NodeId;
	}

	// Tag-projection: bucket the board's active nodes by their tag value in each `groupBy`
	// namespace, nested in dimension order (e.g. [area, concern] → area buckets, each split
	// by concern). A node with several values in a dimension lands in several buckets;
	// untagged nodes go to "(none)" (ordered last). Every group — at every level — carries a
	// delivery roll-up over its nodes (spec boards). This is a VIEW: part_of is never touched
	// (tag-grouping-is-projection).
	public async Task<GroupedBoardView> GetGroupedAsync(string projectKey, string board, IReadOnlyList<string> groupBy, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		// Board → instance membership scopes tagAxes (methodology-instance-scoped-axes);
		// unassigned boards fall back to the project-singleton definition.
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);

		// Grouping dimensions validate against the board kind's tag axes; an axis-less
		// (free-form) kind keeps the builtin preset pair as its grouping namespaces —
		// free-form nodes may carry any namespace, and area/concern grouping has always
		// worked on simple boards.
		var axes = runtime.TagAxes(meta.Kind);
		var allowed = (axes.Count > 0 ? axes : MethodologyPresets.BuiltinAxes).Select(a => a.Namespace).ToList();
		var dims = (groupBy ?? []).Select(d => (d ?? "").Trim().ToLowerInvariant()).Where(d => d.Length > 0).ToList();
		if (dims.Count == 0)
			throw new ArgumentException($"groupBy needs at least one tag namespace ({string.Join("|", allowed)})");
		foreach (var ns in dims)
			if (!allowed.Contains(ns))
				throw new ArgumentException($"groupBy must be tag namespaces ({string.Join("|", allowed)}); got '{ns}'");

		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var active = ctx.TaskNodes.Where(n => n.Board == board && n.ActiveTo == null).ToList();
		var tagsByNode = await _tags.BoardTagsAsync(projectKey, board, ct);
		var deliveryDef = runtime.DeliveryOf(meta.Kind);
		var delivery = deliveryDef is not null
			? await ComputeSpecDeliveryAsync(projectKey, active, await AllActiveProjectNodesAsync(projectKey, ct), await ParentMapAsync(projectKey, ct), runtime, deliveryDef, ct)
			: null;

		var groups = ProjectByTags(active, dims, 0, tagsByNode, delivery);
		return new GroupedBoardView(dims, runtime.KindName(meta.Kind), groups);
	}

	// Recursively bucket `nodes` by dimension `dims[depth]`, then by the remaining dimensions.
	// The final dimension yields leaf groups (NodeKeys filled, SubGroups empty); earlier ones
	// yield nesting groups (SubGroups filled, NodeKeys empty). Each group's delivery rolls up
	// over all its nodes regardless of depth.
	static List<TagGroup> ProjectByTags(
		List<TaskNode> nodes, IReadOnlyList<string> dims, int depth,
		ILookup<string, string> tagsByNode, IReadOnlyDictionary<string, string>? delivery)
	{
		var prefix = dims[depth] + ":";
		var buckets = new Dictionary<string, List<TaskNode>>(StringComparer.Ordinal);
		foreach (var n in nodes)
		{
			var vals = tagsByNode[n.NodeId].Where(t => t.StartsWith(prefix, StringComparison.Ordinal)).ToList();
			foreach (var key in vals.Count > 0 ? vals : ["(none)"])
				(buckets.TryGetValue(key, out var l) ? l : buckets[key] = []).Add(n);
		}

		var last = depth == dims.Count - 1;
		return buckets
			.OrderBy(b => b.Key == "(none)" ? 1 : 0) // "(none)" last
			.ThenBy(b => b.Key, StringComparer.Ordinal)
			.Select(b => new TagGroup(
				b.Key,
				delivery is null ? null : DeliveryEngine.Combine(b.Value.Select(n => delivery.GetValueOrDefault(n.NodeId))),
				last ? b.Value.OrderBy(n => n.Priority).ThenBy(n => n.Key, StringComparer.Ordinal).Select(n => n.Key).ToList() : [],
				last ? [] : ProjectByTags(b.Value, dims, depth + 1, tagsByNode, delivery)))
			.ToList();
	}

	public Task<IReadOnlyList<TaskNode>> ListActiveNodesAsync(string projectKey, string board, CancellationToken ct = default)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		IReadOnlyList<TaskNode> active = ctx.TaskNodes.Where(n => n.Board == board && n.ActiveTo == null).ToList();
		return Task.FromResult(active);
	}

	// Hide terminal (closed) nodes unless includeClosed; keep terminal part_of ancestors of
	// any visible node so the tree stays connected. `underId` restricts to a part_of subtree.
	// Terminality is per the board's kind (a definition kind classifies by its own vocab).
	static List<TaskNode> FilterVisible(List<TaskNode> active, bool includeClosed, string? underId, Dictionary<string, string> parentOf, MethodologyRuntime runtime, string? kindSlug)
	{
		IEnumerable<TaskNode> scoped = active;
		if (underId is not null)
			scoped = active.Where(n => TaskSearchFilter.InSubtree(n.NodeId, underId, parentOf));
		var pool = scoped.ToList();
		if (includeClosed) return pool;

		var keep = new HashSet<string>(StringComparer.Ordinal); // nodeIds
		foreach (var n in pool.Where(n => !runtime.IsTerminalStatus(kindSlug, n.Status)))
		{
			keep.Add(n.NodeId);
			var cur = n.NodeId; var guard = 0;
			while (parentOf.TryGetValue(cur, out var par) && guard++ < 1000) { keep.Add(par); cur = par; }
		}
		return pool.Where(n => keep.Contains(n.NodeId)).ToList();
	}

	// A resolvable reference to a node anywhere in the project (links cross boards).
	sealed record NodeRef(string Board, string BoardKind, string Slug, string Title, string Status, string Type);

	// node-index-scan-one-select-per-board: Board is a plain column on plan_nodes (every board of
	// a project shares one file/table, partitioned by Board — same fact board-page-cost already
	// leaned on for RelationStore.ListForNodesAsync), so "every active node of the project" is ONE
	// query with the per-board split done in memory, not a foreach-board loop issuing one SELECT
	// per board (was 1 + N queries — N board-page-cost-shaped round trips this scan never needed).
	// Only the columns NodeRef actually reads are projected (NOT Body — this scan used to pull
	// every active node's full markdown project-wide on EVERY board/node page render, silently
	// undoing includeBody:false's savings for every OTHER caller of this method; see
	// tasks-ui-pages-getting-slower / 83fe36df).
	async Task<IReadOnlyList<TaskNode>> AllActiveProjectNodesAsync(string projectKey, CancellationToken ct)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		return await ctx.TaskNodes.Where(n => n.ActiveTo == null)
			.Select(n => new TaskNode
			{
				Board = n.Board,
				NodeId = n.NodeId,
				Key = n.Key,
				PrevKey = n.PrevKey,
				Status = n.Status,
				Type = n.Type,
				Name = n.Name,
			}).ToListAsync(ct);
	}

	// nodeId -> NodeRef across every board in the project (links bind to nodeId, which is
	// globally unique, so a link target may live on another board). Board kind comes from the
	// (already fetched elsewhere by most callers) board list — a lookup, never a per-board query.
	async Task<Dictionary<string, NodeRef>> BuildNodeIndexAsync(string projectKey, CancellationToken ct) =>
		BuildNodeIndex(await AllActiveProjectNodesAsync(projectKey, ct), await _boards.ListAsync(projectKey, ct));

	static Dictionary<string, NodeRef> BuildNodeIndex(IReadOnlyList<TaskNode> activeNodes, IReadOnlyList<TaskBoardMeta> boards)
	{
		var kindOf = boards.ToDictionary(b => b.Name, b => b.Kind, StringComparer.Ordinal);
		var index = new Dictionary<string, NodeRef>(StringComparer.Ordinal);
		foreach (var n in activeNodes)
			if (n.NodeId.Length > 0)
				index[n.NodeId] = new NodeRef(n.Board, kindOf.GetValueOrDefault(n.Board, ""), n.Key, n.Name, n.Status, n.Type);
		return index;
	}

	static LinkDto LinkRef(string nodeId, Dictionary<string, NodeRef> index) =>
		index.TryGetValue(nodeId, out var r)
			? new LinkDto(nodeId, r.Board, r.Slug, r.Title, r.Status)
			: new LinkDto(nodeId, null, null, null, "missing");

	// node-page-cost-bounded-by-degree: the ONE row GetNodeAsync needs — this node's own active
	// revision, every column, in one query. Replaces the old "whole board without Body, then a
	// separate single-column Body fetch, patched back" dance — that shape only existed because the
	// node page used to route through the whole-board builder at all.
	async Task<TaskNode?> GetActiveNodeRowAsync(string projectKey, string nodeId, CancellationToken ct)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		return await ctx.TaskNodes.Where(n => n.NodeId == nodeId && n.ActiveTo == null).FirstOrDefaultAsync(ct);
	}

	// node-page-cost-bounded-by-degree: resolve EXACTLY the node ids a single node's render can
	// reference (its own relation targets + its ancestor chain) — board-page-cost's own `IN (...)`
	// form (chunked at the same 400 RelationStore.ListForNodesAsync uses for SQLite's 999-param
	// cap), not BuildNodeIndex's whole-project scan. BoardKind is left "" — LinkRef (below) never
	// reads it; only the write-path's NodeIndexEntry (BuildEngineContextAsync) needs it, and that
	// caller goes through BuildNodeIndexAsync, not this method.
	async Task<Dictionary<string, NodeRef>> ResolveNodeRefsAsync(string projectKey, IReadOnlyCollection<string> nodeIds, CancellationToken ct)
	{
		var ids = nodeIds.Where(id => id.Length > 0).Distinct(StringComparer.Ordinal).ToList();
		var index = new Dictionary<string, NodeRef>(StringComparer.Ordinal);
		if (ids.Count == 0) return index;

		using var ctx = _boards.NewEnsuredConnection(projectKey);
		const int ChunkSize = 400;
		for (var i = 0; i < ids.Count; i += ChunkSize)
		{
			var chunk = ids.Skip(i).Take(ChunkSize).ToList();
			var rows = await ctx.TaskNodes.Where(n => n.ActiveTo == null && chunk.Contains(n.NodeId))
				.Select(n => new TaskNode { Board = n.Board, NodeId = n.NodeId, Key = n.Key, Status = n.Status, Type = n.Type, Name = n.Name })
				.ToListAsync(ct);
			foreach (var n in rows) index[n.NodeId] = new NodeRef(n.Board, "", n.Key, n.Name, n.Status, n.Type);
		}
		return index;
	}

	// node-page-cost-bounded-by-degree: one node's rename chain, walked one point query per hop
	// (bounded by how many times this Key was renamed — typically 0, rarely more than 1-2) instead
	// of BuildLineage's whole-board temporal scan (every version of every node on the board) just
	// to read one node's short PrevKey chain. `prevKey` is the node's OWN active-row PrevKey (set
	// once at birth, never touched by AsRevision — the same value BuildLineage reads off each key's
	// birth row), so the first hop needs no extra query either.
	async Task<IReadOnlyList<string>> NodeLineageAsync(string projectKey, string board, string? prevKey, CancellationToken ct)
	{
		var chain = new List<string>();
		if (string.IsNullOrEmpty(prevKey)) return chain;
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var cur = (string?)prevKey; var guard = 0;
		while (cur is not null && guard++ < 1000)
		{
			chain.Add(cur);
			cur = await ctx.TaskNodes.Where(n => n.Board == board && n.Key == cur)
				.OrderBy(n => n.Version).Select(n => n.PrevKey).FirstOrDefaultAsync(ct);
		}
		return chain;
	}

	// node-page-cost-bounded-by-degree: this node's own active commit set — BoardCommitsAsync
	// reads every commit on the whole board just to pick one node's rows back out.
	// Both of a node's small point-query attachments — commits and provenance sessions — on ONE
	// connection. They are read together (the node page needs both) and separately they would be
	// two OPENS for two tiny queries: NodePageCostTests pins the node render's connection count AT
	// its measured value precisely so a second open cannot slip in unnoticed, and paying one for a
	// single-row lookup is the shape that test exists to refuse.
	async Task<(IReadOnlyList<string> Commits, IReadOnlyList<string> OriginSessions)> NodeAttachmentsAsync(
		string projectKey, string nodeId, CancellationToken ct)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var commits = await ctx.TaskNodeCommits.Where(c => c.NodeId == nodeId && c.ValidTo == null)
			.Select(c => c.Sha).OrderBy(s => s, StringComparer.Ordinal).ToListAsync(ct);
		var sessions = await ctx.TaskNodeOriginSessions.Where(o => o.NodeId == nodeId)
			.Select(o => o.SessionId).OrderBy(v => v, StringComparer.Ordinal).ToListAsync(ct);
		return (commits, sessions);
	}

	// The IO half of the delivery roll-up: SELECT, then hand the raw candidates to the pure
	// DeliveryEngine.Rollup, which owns the judgement (methodology-engine-extraction, slice 5).
	// `allActiveNodes` is every active node of the project (a linked task normally lives on
	// another board, and part_of decomposition may cross boards) — the CALLER fetches it (one
	// query, AllActiveProjectNodesAsync) and passes it in, because GetAsyncCore needs that exact
	// same project-wide scan for BuildNodeIndexAsync too; this used to run its OWN identical
	// foreach-board scan a second time right next to BuildNodeIndexAsync's
	// (delivery-scan-duplicates-node-index-scan) — sharing the one fetch absorbs that finding.
	// One query here now: the task_spec edge sweep, plus `parentOf`, which the caller already paid
	// for.
	async Task<Dictionary<string, string>> ComputeSpecDeliveryAsync(
		string projectKey, IReadOnlyList<TaskNode> specNodes, IReadOnlyList<TaskNode> allActiveNodes,
		Dictionary<string, string> parentOf, MethodologyRuntime runtime, MethodologyDeliveryDef def, CancellationToken ct)
	{
		var nodes = allActiveNodes.Where(n => n.NodeId.Length > 0)
			.Select(n => new NodeState(n.Key, n.PrevKey, n.NodeId, n.Status, n.Type)).ToList();

		// tasksOf: inbound delivery-link edges (def.Link — DATA, the quartet spec's task_spec),
		// grouped at the boundary — Relation is a linq2db entity and does not cross into the engine.
		var tasksOf = (await _relations.ListByKindAsync(projectKey, def.Link, ct))
			.GroupBy(e => e.ToNodeId, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => (IReadOnlyList<string>)g.Select(e => e.FromNodeId).ToList(), StringComparer.Ordinal);

		return DeliveryEngine.Rollup(
			runtime, def, specNodes.Select(s => s.NodeId).ToList(), nodes, parentOf, tasksOf);
	}

	// ---- write: upsert ----

	public async Task<UpsertOutcome> UpsertAsync(string projectKey, string board, IReadOnlyList<NodePatch> nodes, TasksActor? actor = null, bool atomic = true, string? sessionId = null, CancellationToken ct = default)
	{
		actor ??= TasksActor.None;
		var sid = (sessionId ?? "").Trim();
		using var op = PetBoxActivitySources.Tasks.StartActivity("tasks_upsert");
		op?.SetTag("petbox.project", projectKey);
		op?.SetTag("petbox.board", board);
		op?.SetTag("petbox.node_count", nodes.Count);
		op?.SetTag("petbox.atomic", atomic);

		await _boards.EnsureAsync(projectKey, board, ct); // auto-vivify on first write
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		if (meta.ClosedAt != null)
			throw new InvalidOperationException($"board '{board}' is closed — reopen it (tasks_board_reopen) before writing");

		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		var kindSlug = meta.Kind;
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var prior = ctx.TaskNodes.Where(n => n.Board == board && n.ActiveTo == null).ToList()
			.ToDictionary(n => n.Key, n => n, StringComparer.Ordinal);

		// Split the batch: a deleted patch carries only Key + Version (a temporal-close, no new
		// revision), so everything downstream — workflow, guards, links, tags, partOf, supersedes —
		// is built from the upsert patches only. That also means a spec-node delete needs no
		// ideaRef: erasing junk is not a spec change (retiring a real requirement is `deprecated`).
		var deletePatches = nodes.Where(p => p.Deleted).DistinctBy(p => p.Key, StringComparer.Ordinal).ToList();
		var upsertPatches = nodes.Where(p => !p.Deleted).ToList();
		if (deletePatches.Count > 0)
		{
			if (deletePatches.Any(p => p.PrevKey is not null))
				throw new ArgumentException("a node cannot be renamed and deleted in the same patch");
			var both = deletePatches.Select(p => p.Key)
				.Intersect(upsertPatches.Select(p => p.Key), StringComparer.Ordinal).FirstOrDefault();
			if (both is not null)
				throw new ArgumentException($"node '{both}' is both deleted and upserted in one batch — pick one");
		}

		// The intra-batch reference graph, built from the patches AS SUBMITTED (before any of them
		// drops out): key -> the keys of THIS call it points at (partOf / blockedBy / supersedes;
		// specRef/ideaRef always cross boards, and a batch is one board, so they can never be
		// intra-batch). It is what the engine's cascade rides — a node whose parent/blocker/
		// superseded target is rejected cannot land without dangling.
		var dependsOn = IntraBatchRefs(nodes, prior);

		// Guard rejections that must not fail the whole call in PARTIAL mode. Empty in atomic
		// mode by construction (the first refusal still throws).
		var rejected = new List<TemporalConflict>();
		var rejectedGuardKeys = new HashSet<string>(StringComparer.Ordinal);
		var batchKeys = nodes.Select(p => p.Key).Distinct(StringComparer.Ordinal).ToList();
		var baselineOf = nodes.GroupBy(p => p.Key, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => g.First().Version, StringComparer.Ordinal);
		var live = upsertPatches;

		// ── write-fragment-patch ────────────────────────────────────────────────────────────
		// Resolve every `fragment` list into a concrete Body BEFORE the guard loop, against
		// `prior` — the SAME read Merge() inherits an omitted body from, looked up by the SAME
		// key/prevKey rule. That co-location is the whole safety argument: the substitution is not
		// a second read that could disagree with the write, it is the write's own read. The
		// baseline the caller supplied is still checked downstream by TemporalStore exactly as it
		// is for a full-body write, and the close is a compare-and-swap on (Key, Version), so a
		// writer that lands in between turns this into Stale/CloseRace — not a lost update.
		//
		// A refusal here is a CONFLICT, never an exception, in atomic AND partial mode alike: a
		// fragment that no longer matches means the body moved under the caller, which is the same
		// class of failure as a stale watermark and must be reported through the same
		// applied:false + conflicts[] channel.
		// ── write-body-by-reference ─────────────────────────────────────────────────────────
		// Resolved BEFORE fragments, and the order is not arbitrary: a bodyRef becomes an ordinary
		// Body, so running it second would make a `bodyRef` + `fragment` collision surface as
		// FragmentPatch.BodyAndFragment — a message naming a `body` the caller never sent. Doing it
		// first lets the collision be reported in the caller's own vocabulary and leaves
		// ResolveFragments looking at a perfectly ordinary full-body write, exactly as before.
		//
		// The lookup ITSELF already happened, in the adapter, against the caller's claims (see
		// BodyRefResolution); what is decided here is only what the verdict means for the write. A
		// refusal is a CONFLICT and not an exception, in atomic and partial mode alike — same channel
		// and same reasoning as a fragment refusal.
		var bodyRefConflicts = new List<TemporalConflict>();
		live = ResolveBodyRefs(live, prior, bodyRefConflicts);
		if (bodyRefConflicts.Count > 0)
		{
			rejected.AddRange(bodyRefConflicts);
			foreach (var c in bodyRefConflicts) rejectedGuardKeys.Add(c.Key);
			if (!atomic)
				rejected.AddRange(TemporalStore.Cascade(batchKeys, k => baselineOf.GetValueOrDefault(k), rejectedGuardKeys, dependsOn));
			live = live.Where(p => !rejectedGuardKeys.Contains(p.Key)).ToList();
		}

		var fragmentConflicts = new List<TemporalConflict>();
		live = ResolveFragments(live, prior, fragmentConflicts);
		if (fragmentConflicts.Count > 0)
		{
			rejected.AddRange(fragmentConflicts);
			foreach (var c in fragmentConflicts) rejectedGuardKeys.Add(c.Key);
			// Only PARTIAL mode needs the dependents retired: in atomic mode nothing is written at
			// all, and naming collateral nodes there would bury the one conflict that explains why.
			if (!atomic)
				rejected.AddRange(TemporalStore.Cascade(batchKeys, k => baselineOf.GetValueOrDefault(k), rejectedGuardKeys, dependsOn));
			live = live.Where(p => !rejectedGuardKeys.Contains(p.Key)).ToList();
		}
		// ── node-snooze-until ───────────────────────────────────────────────────────────────
		// A malformed snooze is a REFUSAL through conflicts[] (same channel and same reasoning as a
		// fragment refusal): a snooze without a date would never surface, and one on a node that is
		// closed by this very write would be dropped in silence the moment it landed.
		var snoozeConflicts = new List<TemporalConflict>();
		live = ResolveSnoozes(live, prior, status => runtime.IsTerminalStatus(kindSlug, status), snoozeConflicts);
		if (snoozeConflicts.Count > 0)
		{
			rejected.AddRange(snoozeConflicts);
			foreach (var c in snoozeConflicts) rejectedGuardKeys.Add(c.Key);
			if (!atomic)
				rejected.AddRange(TemporalStore.Cascade(batchKeys, k => baselineOf.GetValueOrDefault(k), rejectedGuardKeys, dependsOn));
			live = live.Where(p => !rejectedGuardKeys.Contains(p.Key)).ToList();
		}
		TaskNode[] desired;
		IReadOnlyList<ResolvedLink> resolvedLinks;

		// EVERY row the resolvers and guards need, fetched ONCE for the whole call
		// (methodology-engine-extraction, slice 3): the node index, the boards, the inbound
		// `blocks` edges, the active part_of children, the board's comment tags. This is the
		// context the pure engine judges on — it is retry-loop-STABLE (built from `prior` and the
		// patches AS SUBMITTED, neither of which the loop narrows), so re-running the engine after
		// a rejection costs no IO and can never see a different world than the pass before.
		var engineContext = await BuildEngineContextAsync(projectKey, meta, board, runtime, kindSlug, nodes, prior, ct);
		var priorStates = prior.ToDictionary(kv => kv.Key, kv => ToNodeState(kv.Value), StringComparer.Ordinal);

		while (true)
		{
			try
			{
				desired = live.Select(p => ApplyWorkflow(runtime, kindSlug, Merge(p, prior, sid), prior, actor, p.Reason) with { Board = board }).ToArray();
				ValidateChanges(desired, prior);
				using (PetBoxActivitySources.Tasks.StartActivity("tasks_upsert_guards"))
				{
					// ONE pure decision replaces the inline resolve/guard calls that each used to
					// fetch for themselves. The engine resolves every link (the generic links:{} door
					// plus the blockedBy sugar) and judges, in the historical order, STOPPING at the
					// first refusal — so this seam still produces exactly one exception per pass,
					// naming one node, which is all the partial-mode catch below ever saw.
					var decision = GuardEngine.Decide(engineContext, desired.Select(ToNodeState).ToList(), priorStates,
						LinksRaw(live), LinkFields(live, p => p.BlockedBy));
					if (decision.Verdicts.Count > 0) throw ToRefusal(decision.Verdicts[0]);
					// The resolved edges hold NodeIds only — the post-write edge writes (LinkRefsAsync)
					// read them and must never see a raw slug.
					resolvedLinks = decision.Links;
				}
				break;
			}
			// PARTIAL mode only: a guard that indicted ONE node retires that node from the batch —
			// AND, through the engine's cascade, everything in this call that references it. The
			// dependents are dropped HERE rather than left to fail the re-run, because a re-run
			// would indict them with a misleading reason ("blockedBy 'x' does not resolve") instead
			// of the true one ("'x' was rejected"). Each pass drops at least one patch, so this
			// terminates. In ATOMIC mode the filter is false and the refusal propagates exactly as
			// it always did.
			catch (Exception ex) when (!atomic && ex.RejectedNode() is { } refused
				&& live.Any(p => string.Equals(p.Key, refused, StringComparison.Ordinal)))
			{
				var refused2 = ex.RejectedNode()!;
				rejectedGuardKeys.Add(refused2);
				rejected.Add(new(refused2, TemporalConflictKind.Rejected, baselineOf.GetValueOrDefault(refused2),
					prior.GetValueOrDefault(refused2)?.Version, ex.Message));
				rejected.AddRange(TemporalStore.Cascade(batchKeys, k => baselineOf.GetValueOrDefault(k), rejectedGuardKeys, dependsOn));
				live = live.Where(p => !rejectedGuardKeys.Contains(p.Key)).ToList();
			}
		}

		// Children guard: a node with active part_of children is not deletable — unless its
		// children die in the SAME batch (so a subtree can go in one call, bottom-up implied).
		// Refusals ride the conflict shape (applied:false, nothing written), not an exception,
		// so the caller gets the per-key reason plus the fresh delta to rebase on.
		var dels = new List<(string Key, long Version)>();
		if (deletePatches.Count > 0)
		{
			var guardConflicts = new List<TemporalConflict>();
			var dyingIds = deletePatches
				.Select(p => prior.GetValueOrDefault(p.Key)?.NodeId)
				.Where(id => !string.IsNullOrEmpty(id)).Cast<string>()
				.ToHashSet(StringComparer.Ordinal);
			foreach (var p in deletePatches)
			{
				if (!prior.TryGetValue(p.Key, out var row))
					continue; // idempotent: nothing active to delete
							  // The children come from the prefetched context (condition 2) — the guard's own
							  // per-delete relation+node round-trip is gone, the judgement is unchanged.
				if (engineContext.PartOfChildrenByNodeId.GetValueOrDefault(row.NodeId, []).Any(c => !dyingIds.Contains(c)))
					guardConflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, row.Version,
						"node has active part_of children — delete them first (or in the same batch)"));
				else
					dels.Add((p.Key, p.Version));
			}
			if (guardConflicts.Count > 0)
			{
				if (atomic)
				{
					// Not applied; the ack still carries the fresh cursor + the caller's own rows.
					var delta = await TemporalStore.UpsertAsync(ctx, Array.Empty<TaskNode>(), 0,
						partition: n => n.Board == board, ct: ct);
					delta = delta with { Applied = false, Conflicts = guardConflicts };
					return new UpsertOutcome(ScopeEchoToCall(delta, nodes, delta.CurrentVersion, prior), runtime.KindName(kindSlug));
				}
				// PARTIAL: the refused delete is just another per-entry rejection — `dels` already
				// excludes it, and the rest of the batch goes on (minus anything that referenced it).
				rejected.AddRange(guardConflicts);
				foreach (var c in guardConflicts) rejectedGuardKeys.Add(c.Key);
				rejected.AddRange(TemporalStore.Cascade(batchKeys, k => baselineOf.GetValueOrDefault(k), rejectedGuardKeys, dependsOn));
				live = live.Where(p => !rejectedGuardKeys.Contains(p.Key)).ToList();
				desired = desired.Where(n => !rejectedGuardKeys.Contains(n.Key)).ToArray();
				dels = dels.Where(d => !rejectedGuardKeys.Contains(d.Key)).ToList();
			}
		}
		// Class-A lexical floor written INSIDE the entity tx: every node with an identity is
		// (re)indexed, terminal or not (search-hides-terminal-nodes — IsIndexable no longer forks
		// on terminality; only an actually-removed row is dropped), committing/rolling back with the
		// entity. Tags read in-tx are the pre-upsert set; SetTagsAsync (below) is reflected by the
		// post-commit RefreshFtsTagsAsync. Vectors are materialized by the worker, not here.
		var fts = new SqliteFtsIndex(() => ctx);
		// The Class-A META reference layer, written in the SAME entity transaction as the FTS floor
		// (search-index-authority): every FTS index/delete below is mirrored to search_meta, so a
		// node's facets/aliases commit and roll back exactly with its text row. StatusKind comes from
		// the runtime authority; `kindSlug` (the board's kind) gives per-board classification.
		TemporalUpsertResult<TaskNode> r;
		using (var temporalSpan = PetBoxActivitySources.Tasks.StartActivity("tasks_upsert_temporal"))
		{
			// ONE engine decides the batch outcome: atomicity, the guard rejections, and the
			// topological cascade over this call's own references all live in TemporalStore —
			// tasks_upsert only supplies the graph and the refusals it alone can compute.
			r = await TemporalStore.UpsertAsync(ctx, desired, dels,
				new TemporalBatchPolicy(atomic, rejected, dependsOn), 0,
				onWithinTx: async (tx, upserted, deletedKeys, c) =>
				{
					var tags = await NodeTagsAsync(tx, board, upserted.Where(n => TasksSearchDocs.IsIndexable(n, runtime)).Select(n => n.NodeId), c);
					foreach (var n in upserted)
						if (TasksSearchDocs.IsIndexable(n, runtime))
						{
							await fts.IndexAsync(tx, TasksSearchDocs.ToDoc(n, projectKey, tags.GetValueOrDefault(n.NodeId, [])), c);
							await SqliteMetaIndex.IndexAsync(tx, TasksSearchDocs.ToMetaDoc(n, projectKey, runtime, kindSlug), c);
						}
						else
						{
							await fts.DeleteAsync(tx, projectKey, board, n.Key, c); // lost its identity (rare)
							await SqliteMetaIndex.DeleteAsync(tx, projectKey, board, n.Key, c);
						}
					foreach (var key in deletedKeys)
					{
						await fts.DeleteAsync(tx, projectKey, board, key, c);
						await SqliteMetaIndex.DeleteAsync(tx, projectKey, board, key, c);
					}
				},
				partition: n => n.Board == board, ct: ct);
			// Concurrency outcomes as COUNTS/kinds only (privacy contract: forms and sizes,
			// never values) — before this, a Stale outcome was invisible in telemetry
			// (intake stale-baseline-blind-retry).
			if (r.Conflicts.Count > 0)
			{
				temporalSpan?.SetTag("petbox.conflicts", r.Conflicts.Count);
				temporalSpan?.SetTag("petbox.conflict_kinds", string.Join(",", r.Conflicts.Select(c => c.Kind.ToString()).Distinct()));
			}
			if (r.AutoResolved.Count > 0)
				temporalSpan?.SetTag("petbox.auto_resolved", r.AutoResolved.Count);
		}
		// What actually LANDED. In atomic mode this is the whole batch by construction (Applied
		// implies no conflicts), so every stage below sees exactly what it always saw. In partial
		// mode the engine may have rejected entries — by a guard, by the watermark, or by the
		// cascade — and every post-write stage (edges, FSM effects, tags, part_of, supersedes,
		// FTS) must run for the APPLIED SUBSET only; otherwise a rejected node would still get
		// its edges and tags written, which is precisely the dangling state partial-apply exists
		// to prevent.
		var rejectedKeys = r.Conflicts.Select(c => c.Key).ToHashSet(StringComparer.Ordinal);
		var landed = desired
			.Where(n => !rejectedKeys.Contains(n.Key) && (n.PrevKey is null || !rejectedKeys.Contains(n.PrevKey)))
			.ToArray();
		var landedPatches = live.Where(p => !rejectedKeys.Contains(p.Key)).ToList();
		var landedDeletes = deletePatches.Where(p => !rejectedKeys.Contains(p.Key)).ToList();

		// The main write's cursor: any row revision beyond it was written by THIS call's
		// cascade effects below (supersedes obsoletion, unblocking) — the echo scoping keys on it.
		var mainCursor = r.CurrentVersion;
		if (r.Applied)
			using (PetBoxActivitySources.Tasks.StartActivity("tasks_upsert_links"))
			{
				await _boards.TouchAsync(projectKey, board, ct);
				await LinkRefsAsync(projectKey, landed, resolvedLinks, ct);
				await CloseBlocksOnLeaveAsync(projectKey, runtime, kindSlug, landed, prior, ct);
				await _effects.RunTransitionEffectsAsync(projectKey, kindSlug, runtime, landed, prior, ct);
				// AFTER the declared effects, never before (work blocks-edge-closes-on-terminal-blocker):
				// a kind that declares its own `blocks` effect runs it with its own Set/OnlyFrom
				// first, and this universal sweep then finds no active edge left to close. Order
				// reversed, the generic rule would pre-empt a kind's declared semantics.
				await _effects.RunTerminalBlocksReleaseAsync(projectKey, kindSlug, runtime, landed, prior, ct);
				await SyncObservationOnObligationTerminalAsync(projectKey, runtime, kindSlug, landed, prior, ct);
				await _effects.RunDeleteEffectsAsync(projectKey, board, landedDeletes, prior, runtime, ct);
			}
		// Tags + part_of are node metadata, not a content revision — apply whenever the
		// upsert landed (so a pure tag/parent change on an unchanged node still takes effect;
		// on a no-op the NodeId in `desired` is the existing one). In atomic mode `Applied` is
		// exactly the old `Conflicts.Count == 0` (applied ⟺ no conflicts).
		if (r.Applied)
			using (PetBoxActivitySources.Tasks.StartActivity("tasks_upsert_meta"))
			{
				await _associations.SetTagsAsync(projectKey, board, runtime, kindSlug, landedPatches, landed, ct);
				await TaskUpsertAssociations.SetCommitsAsync(ctx, board, landedPatches, landed, ct);
				await TaskUpsertAssociations.SetOriginSessionsAsync(ctx, board, sid, landed, ct);
				await _associations.SetPartOfAsync(projectKey, board, landedPatches, landed, ct);
				await _associations.SetSupersedesAsync(projectKey, board, landedPatches, landed, runtime, ct);
				// A supplied `reason` lands as a comment after the node write (same post-tx
				// style as tags/partOf — not inside the temporal node transaction), on EVERY
				// applied write of the node, not only a RequiresReason transition.
				await PersistReasonCommentsAsync(projectKey, board, landedPatches, landed, ct);
			}
		// node-origin-provenance, the MISSING-SID DETECTOR. A caller that forgets `sessionId`
		// produces a node indistinguishable from a legitimately session-less one, and the omission
		// is invisible at the call site — it looks like an ordinary stateless write. So it is
		// REPORTED, not refused: refusing was considered and rejected, because the MCP transport's
		// own session id is empty on 100% of today's calls (3750 over 30 days), so a refusal would
		// break every caller at once.
		//
		// Two observables, both on surfaces this file already uses: one warning per node naming
		// board+key (locatable in the self-log by board and key), and a per-call COUNT on the
		// tasks_upsert span, beside petbox.conflicts / petbox.auto_resolved.
		//
		// Only CREATES are reported. An edit without a sid loses nothing that was ever promised —
		// OriginSessionId is write-once, so it is already set or permanently empty — and warning on
		// every edit would bury the one signal this exists to raise. A RENAME is not a create
		// either: the node keeps the identity, and the provenance, it was born with.
		if (r.Applied && sid.Length == 0)
		{
			var bornWithoutSession = landed
				.Where(n => !prior.ContainsKey(n.Key) && (n.PrevKey is null || !prior.ContainsKey(n.PrevKey)))
				.ToList();
			if (bornWithoutSession.Count > 0)
			{
				op?.SetTag("petbox.origin_sid_missing", bornWithoutSession.Count);
				foreach (var n in bornWithoutSession)
					_log?.LogWarning(
						"tasks_upsert created a node with no origin session: board={Board} key={Key}. " +
						"Pass sessionId so the node carries provenance.", board, n.Key);
			}
		}

		// Refresh the FTS Tags column now that SetTagsAsync (above) has run: the in-tx index wrote
		// content + pre-upsert tags transactionally; re-index this batch's open nodes with the
		// now-current tags. Content/membership are already committed with the entity; vectors are
		// materialized off the write path by the async-vectorization worker.
		if (r.Applied)
			using (PetBoxActivitySources.Tasks.StartActivity("tasks_upsert_fts-tags"))
				await RefreshFtsTagsAsync(ctx, projectKey, board, landed, runtime, ct);
		if (r.Applied)
		{
			// Post-effects re-read: cascade revisions (a superseded node moved to terminal-cancel,
			// a Blocked task unblocked) land AFTER the main temporal write, so refresh the delta
			// and cursor once the effects have run — the echo then reflects what this call actually
			// did, and CurrentVersion is a cursor an immediate DeltaAsync returns nothing for.
			var (added, updated, removed, current) = await TemporalStore.ChangesSinceAsync<TaskNode>(
				ctx, 0, partition: n => n.Board == board, ct: ct);
			r = r with
			{
				CurrentVersion = current,
				Added = await AttachCommitsAsync(ctx, board, added, ct),
				Updated = await AttachCommitsAsync(ctx, board, updated, ct),
				Removed = removed,
			};
		}
		// idea discipline-rules-warn-in-tool-response: two of the three discipline-rule warnings
		// (convention-approval-gate, terminal-ok-without-commits) are judged HERE, from the FINAL
		// landed+committed state, restricted to the CALLER'S OWN patches (`landed`, not a cascade
		// side-effect a declared Effect drove — see ComputeDisciplineWarnings). Never allowed to
		// turn `r.Applied:true` into a refusal: a judging exception is caught, logged, and simply
		// yields no warning (same posture the spec_plan demands of the embedder-based third rule).
		// The third rule (unlinked-intake-twin) needs an LLM embedder, which PetBox.Tasks cannot
		// see the concrete client of the way PetBox.Web's ObservationDedupService does — it is
		// computed by the MCP adapter (TasksTools.UpsertAsync) and merged onto this same list.
		IReadOnlyList<UpsertWarningView>? warnings = null;
		if (r.Applied)
		{
			try
			{
				var landedKeys = landed.Select(n => n.Key).ToHashSet(StringComparer.Ordinal);
				var touched = r.Added.Concat(r.Updated).Where(n => landedKeys.Contains(n.Key)).ToList();
				var computed = new List<UpsertWarningView>(ComputeDisciplineWarnings(runtime, kindSlug, touched, prior, actor));
				computed.AddRange(await ComputeUnlinkedIntakeCloseWarningsAsync(projectKey, runtime, kindSlug, touched, prior, ct));
				if (computed.Count > 0) warnings = computed;
			}
			catch (Exception ex)
			{
				_log?.LogWarning(ex, "discipline-rule warning computation failed: project={Project} board={Board}", projectKey, board);
			}
		}
		return new UpsertOutcome(ScopeEchoToCall(r, nodes, mainCursor, prior), runtime.KindName(kindSlug), warnings);
	}

	// The convention-approval-gate and terminal-ok-without-commits rules (idea
	// discipline-rules-warn-in-tool-response, spec write-response-warnings): judged from the
	// FINAL, already-persisted state of nodes THIS call directly wrote (never a cascade-only
	// touch), against the transition the node actually made (`prior` status -> its new one).
	// Both rules read PURELY methodology DATA — WorkflowTransition.RequiresApproval/
	// EnforceApproval (already how the actual gate is enforced/not-enforced) and
	// MethodologyRuntime.CommitBearingTypes (a project's own declaration of which types carry
	// commits) — nothing here hardcodes "quartet"; a project's own definition drives the exact
	// same two checks its methodology declares.
	static List<UpsertWarningView> ComputeDisciplineWarnings(
		MethodologyRuntime runtime, string? kindSlug, IEnumerable<TaskNode> touched,
		Dictionary<string, TaskNode> prior, TasksActor actor)
	{
		var warnings = new List<UpsertWarningView>();
		var commitBearing = runtime.CommitBearingTypes(kindSlug);
		foreach (var n in touched)
		{
			var fromStatus = prior.GetValueOrDefault(n.Key)?.Status;
			// Birth (no prior row) or an edit that left Status unchanged is not a TRANSITION —
			// nothing here judges against one.
			if (string.IsNullOrEmpty(fromStatus) || string.Equals(fromStatus, n.Status, StringComparison.OrdinalIgnoreCase))
				continue;
			var type = n.Type.Length == 0 ? null : n.Type;
			var wf = runtime.For(kindSlug, type);
			if (wf is null) continue;
			var tr = wf.Transition(fromStatus, n.Status);
			if (tr is null) continue;

			if (tr.RequiresApproval && !tr.EnforceApproval && !actor.CanApprove)
				warnings.Add(new UpsertWarningView("convention-approval-gate", n.Key,
					$"'{fromStatus}' -> '{n.Status}' is an owner-only transition by convention (RequiresApproval, not mechanically enforced) — applied by an actor without approval scope."));

			var toStatus = wf.Status(n.Status);
			if (toStatus?.Kind == StatusKind.TerminalOk
				&& commitBearing.Contains(n.Type, StringComparer.OrdinalIgnoreCase)
				&& n.Commits.Count == 0)
				warnings.Add(new UpsertWarningView("terminal-ok-without-commits", n.Key,
					$"reached terminal-ok status '{n.Status}' with an empty commits[], though type '{n.Type}' is declared to carry commits."));
		}
		return warnings;
	}

	// The "unlinked-intake-twin" rule's SECOND branch (idea discipline-rules-warn-in-tool-
	// response, spec unlinked-intake-twin-warns): a node closing into TerminalOk on a board
	// whose kind is the declared SOURCE of a process link (the quartet's `issue_task`:
	// intake -> work) with no outgoing edge of that kind — a request resolved with nothing on
	// record showing what resolved it. Needs only `_relations` (no embedder), so it lives here;
	// the rule's FIRST branch (a freshly created node resembling an unlinked source-board node)
	// needs semantic comparison and is computed by PetBox.Web's UnlinkedIntakeTwinWarnService
	// (PetBox.Tasks cannot see a concrete ILlmClient — see ObservationDedupService's header
	// comment for the identical reasoning). Both branches share ONE rule slug: one leaf, two
	// ways to trip it. Reads the link kind/pair from `runtime.EffectiveLinkKinds()` — nothing
	// here hardcodes "issue_task"/"intake"/"work"; a project's own declared link plays the same
	// role.
	async Task<IReadOnlyList<UpsertWarningView>> ComputeUnlinkedIntakeCloseWarningsAsync(
		string projectKey, MethodologyRuntime runtime, string? kindSlug,
		IReadOnlyList<TaskNode> touched, Dictionary<string, TaskNode> prior, CancellationToken ct)
	{
		bool ClosedIntoTerminalOk(TaskNode n)
		{
			var fromStatus = prior.GetValueOrDefault(n.Key)?.Status;
			if (string.IsNullOrEmpty(fromStatus) || string.Equals(fromStatus, n.Status, StringComparison.OrdinalIgnoreCase))
				return false;
			var wf = runtime.For(kindSlug, n.Type.Length == 0 ? null : n.Type);
			return wf?.Status(n.Status)?.Kind == StatusKind.TerminalOk;
		}
		var closing = touched.Where(ClosedIntoTerminalOk).ToList();
		if (closing.Count == 0) return [];

		var thisKind = runtime.KindName(kindSlug);
		// live false positive (2026-09-25): a work `chore` closing Review->Done tripped this rule
		// against `task_spec` — work IS the FromKind of task_spec too (work -> spec), and a naive
		// "any process link whose FromKind is this kind" match picked it, checking a work node for
		// an outgoing task_spec edge it was never obliged to carry (chores don't even have that
		// LinkConstraint). The fix reads BOTH declarations together, as the spec_plan asks: a
		// promotion-closing link (issue_task's role) is populated LATER, at resolution time, and is
		// therefore NEVER one of this kind's own CREATION-time LinkConstraints — unlike task_spec,
		// which work's LinkConstraints requires at birth for feature/bug. Excluding every
		// constraint-required link leaves exactly the promotion link for a genuine "intake-shaped"
		// kind (intake has no LinkConstraints at all) and leaves NONE for "work" (task_spec is its
		// only outbound process link, and it's constraint-required) — so this branch now silently
		// no-ops on work/spec/ideas closes instead of misfiring, with no kind/board literal anywhere.
		var creationRequiredLinks = runtime.LinkConstraints(kindSlug)
			.Select(c => c.Link).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var link = runtime.EffectiveLinkKinds().FirstOrDefault(l =>
			l.Category == LinkCategory.Process
			&& l.Direction?.FromKind is not null
			&& string.Equals(l.Direction.FromKind, thisKind, StringComparison.OrdinalIgnoreCase)
			&& !creationRequiredLinks.Contains(l.Slug));
		if (link is null) return [];

		var linkedFrom = (await _relations.ListByKindAsync(projectKey, link.Slug, ct))
			.Select(rel => rel.FromNodeId).ToHashSet(StringComparer.Ordinal);
		return closing.Where(n => !linkedFrom.Contains(n.NodeId))
			.Select(n => new UpsertWarningView("unlinked-intake-twin", n.Key,
				$"closed into '{n.Status}' carrying no outgoing '{link.Slug}' edge — nothing on record shows what this resolved into."))
			.ToList();
	}

	// Scope a write echo to THIS call (spec sinceversion-contract — the write-ack carries no
	// delta): keep only rows whose key the call mentioned (patch keys + rename sources) plus
	// rows revised by the call's own cascade effects (Version > the main write's cursor —
	// e.g. a `supersedes` target obsoleted, an unblocked task). Other writers' history is
	// never echoed — a full board delta is DeltaAsync's job; CurrentVersion (the cursor) is
	// untouched.
	static TemporalUpsertResult<TaskNode> ScopeEchoToCall(
		TemporalUpsertResult<TaskNode> r, IReadOnlyList<NodePatch> patches, long mainCursor, Dictionary<string, TaskNode> prior)
	{
		// A write that did NOT apply changed nothing — the echo must be empty so the ack reads
		// unambiguously as "not applied" (spec upsert-ack-echo-clean). The whole story is in
		// Conflicts (each with its baseline/active version); a caller rebases via tasks_delta.
		// Without this, Added/Updated carry the mentioned nodes' CURRENT state and read as if
		// the write landed.
		if (!r.Applied)
			return r with { Added = [], Updated = [], Removed = [] };

		// The echo describes what THIS call WROTE — so a REJECTED key is never echoed, even when
		// the call as a whole applied. In atomic mode Applied ⟹ no conflicts, so this set is empty
		// and the echo is byte-identical to before; in partial mode it is what keeps
		// upsert-ack-echo-clean true at the granularity partial-apply introduced: the ack claims
		// exactly the entries that landed, and conflicts[] explains every one that did not.
		var refused = r.Conflicts.Select(c => c.Key).ToHashSet(StringComparer.Ordinal);
		var mentioned = patches.Select(p => p.Key)
			.Concat(patches.Where(p => p.PrevKey is not null).Select(p => p.PrevKey!))
			.Where(k => !refused.Contains(k))
			.ToHashSet(StringComparer.Ordinal);
		bool Own(TaskNode n) => !refused.Contains(n.Key) && (mentioned.Contains(n.Key) || n.Version > mainCursor);

		// Added vs Updated is NOT the generic Created==Updated split here (that heuristic only
		// means "brand new" against a REAL sinceVersion cursor; this echo re-reads the delta
		// from a hardcoded 0, so Created==Updated only says "this row has never been revised
		// EVER" — true for a genuine create, but ALSO true for a node that was mentioned this
		// call yet is still sitting on its original revision because the edit never touched
		// the versioned row at all: TaskNode.SamePayload is deliberately blind to links/tags/
		// commits (they live in separate SCD-2 association tables — see TaskNode.SamePayload's
		// own doc comment), so a links-only edit is a genuine Inserted:0 no-op at the temporal
		// layer even though the relation store DID write something (tasks-upsert-edit-reported-
		// as-added). The only question that actually answers "did THIS call create a new
		// identity" is whether the key had an active row BEFORE the call started — `prior`,
		// captured at the top of UpsertAsync. A key present in `prior` is being EDITED (with or
		// without a new TaskNode revision); only a key absent from `prior` is a genuine CREATE.
		// This also restores the invariant added.length <= Inserted: every `prior`-absent Own
		// key must have gone through Classify's create branch (ToInsert), which is exactly what
		// Inserted counts; a mentioned no-op key never inflates Added.
		var ownAdded = r.Added.Where(Own).ToList();
		var trueAdded = ownAdded.Where(n => !prior.ContainsKey(n.Key)).ToList();
		var reclassifiedAsUpdated = ownAdded.Where(n => prior.ContainsKey(n.Key));
		var ownUpdated = r.Updated.Where(Own).Concat(reclassifiedAsUpdated).ToList();

		return r with
		{
			Added = trueAdded,
			Updated = ownUpdated,
			Removed = r.Removed.Where(k => mentioned.Contains(k)).ToList(),
		};
	}

	// The INTRA-BATCH reference graph the partial-apply cascade rides: key -> the keys of THIS
	// call that this node points at. Only same-board, same-call references can dangle, so only
	// they are edges:
	//   • partOf     — a child whose parent is rejected would hang off nothing;
	//   • blockedBy  — a task whose blocker is rejected would claim a blocker that does not exist;
	//   • supersedes — a node that replaces a rejected node would obsolete nothing.
	// specRef/ideaRef always point at ANOTHER board (spec/ideas) and a batch is one board, so they
	// can never be intra-batch — they are validated against the store, not against the call.
	// A reference is an edge only when it names another entry OF THIS CALL, by slug or by the
	// NodeId that slug currently resolves to; a reference to an already-stored node is not this
	// call's business. Deleted patches take part as targets (their key is in the batch) — a delete
	// refused by the children guard therefore also cascades to whatever this call pointed at it.
	static Dictionary<string, IReadOnlyList<string>> IntraBatchRefs(
		IReadOnlyList<NodePatch> patches, Dictionary<string, TaskNode> prior)
	{
		var inBatch = patches.Select(p => p.Key).ToHashSet(StringComparer.Ordinal);
		// NodeId -> key, for the batch's own nodes that already exist (a ref may quote either).
		var idToKey = new Dictionary<string, string>(StringComparer.Ordinal);
		foreach (var key in inBatch)
			if (prior.GetValueOrDefault(key) is { NodeId.Length: > 0 } row)
				idToKey[row.NodeId] = key;

		string? Target(string? raw)
		{
			if (string.IsNullOrWhiteSpace(raw)) return null;
			var v = raw.Trim();
			if (idToKey.TryGetValue(v, out var byId)) return byId;
			var slug = v.ToLowerInvariant();
			return inBatch.Contains(slug) ? slug : null;
		}

		var graph = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
		foreach (var p in patches)
		{
			var deps = new[] { Target(p.PartOf), Target(p.BlockedBy), Target(p.Supersedes) }
				.OfType<string>()
				.Where(k => !string.Equals(k, p.Key, StringComparison.Ordinal)) // a self-reference is not a dependency
				.Distinct(StringComparer.Ordinal)
				.ToList();
			if (deps.Count > 0) graph[p.Key] = deps;
		}
		return graph;
	}

	public async Task<UpsertOutcome> DeltaAsync(string projectKey, string board, long sinceVersion, CancellationToken ct = default)
	{
		await EnsureBoard(projectKey, board, ct);
		var meta = (await _boards.FindAsync(projectKey, board, ct))!;
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var r = await TemporalStore.UpsertAsync(ctx, Array.Empty<TaskNode>(), sinceVersion, partition: n => n.Board == board, ct: ct);
		r = r with
		{
			Added = await AttachCommitsAsync(ctx, board, r.Added, ct),
			Updated = await AttachCommitsAsync(ctx, board, r.Updated, ct),
		};
		return new UpsertOutcome(r, (await RuntimeForBoardAsync(projectKey, meta, ct)).KindName(meta.Kind));
	}

	// ---- read: unified search (list = search without a query; uniform-entity-verbs v2) ----

	// The generic uniform-read seam (implemented EXPLICITLY — the contract is a shared shape,
	// not a DI dispatch point): the plain envelope of the rich SearchNodesAsync. Budget
	// markers stay null here — the response budget is measured on the WIRE rows, so it
	// belongs to the adapter that shapes them.
	async Task<SearchEnvelope<TaskSearchHit>> ISearchService<TaskSearchHit, TaskNodeFilter, TaskSortBy>.SearchAsync(
		string projectKey, SearchRequest<TaskNodeFilter, TaskSortBy> request, CancellationToken ct)
	{
		var r = await SearchNodesAsync(projectKey, request, urlPrefix: null, ct: ct);
		return new SearchEnvelope<TaskSearchHit>(r.Hits, Retrievers: r.Retrievers);
	}

	public async Task<TaskSearchResult> SearchNodesAsync(string projectKey, SearchRequest<TaskNodeFilter, TaskSortBy> request, string? urlPrefix = null, CancellationToken ct = default)
	{
		var req = request;
		var f = req.Filter ?? new TaskNodeFilter();
		var query = string.IsNullOrWhiteSpace(req.Query) ? null : req.Query.Trim();
		if (query is null && req.Sort is { By: TaskSortBy.Relevance })
			throw new ArgumentException("sort by relevance needs a query (q) — without one the read is a deterministic listing (default order: priority then key)");

		var boardFilter = string.IsNullOrWhiteSpace(f.Board) ? null : f.Board;
		if (boardFilter is not null) await EnsureBoard(projectKey, boardFilter, ct);

		// The boards in scope (one, or the whole project) — kinds drive status validation,
		// metas carry the board context of a board-scoped read.
		var boardsMeta = await _boards.ListAsync(projectKey, ct);
		if (boardFilter is not null)
			boardsMeta = boardsMeta.Where(b => string.Equals(b.Name, boardFilter, StringComparison.Ordinal)).ToList();

		// Soft identifier filters (keys/under): miss-tolerant multi-hit NodeIds via the NodeRef
		// MultiHit policy — NOT strict addressing (that stays on ResolveNodeRefAsync / tasks_node_get).
		// A key that matches nothing contributes nothing; an ambiguous slug contributes ALL matches.
		// under-not-given → null (no filter); under-given-but-missed → empty roots → no node passes.
		HashSet<string>? keyIds = null;
		if (f.Keys is { Count: > 0 })
		{
			keyIds = new HashSet<string>(StringComparer.Ordinal);
			foreach (var k in f.Keys)
				foreach (var id in _nodeRefs.ResolveMultiHitIds(projectKey, k, boardFilter))
					keyIds.Add(id);
		}
		HashSet<string>? underRoots = null;
		if (!string.IsNullOrWhiteSpace(f.Under))
		{
			underRoots = new HashSet<string>(StringComparer.Ordinal);
			foreach (var id in _nodeRefs.ResolveMultiHitIds(projectKey, f.Under, boardFilter))
				underRoots.Add(id);
		}
		var parentOf = underRoots is null ? null : await ParentMapAsync(projectKey, ct);
		// `runtime` here is the PROJECT-LEVEL resolution (active instance, or presets) — it stays
		// the right authority for the generic index-backfill calls below (EnsureLexicalBackfillAsync/
		// EnsureMetaBackfillAsync run once per project file, not per board), but it must NOT be read
		// as "the kind rules for board X" — see RuntimesByBoardAsync for why and RuntimeForBoardAsync
		// for the per-board answer every OTHER per-board kind resolution in this file already uses.
		var runtime = await RuntimeAsync(projectKey, ct);
		var runtimeByBoard = await RuntimesByBoardAsync(projectKey, boardsMeta, ct);
		var statusFilter = TaskSearchFilter.ResolveStatusAcross(f.Status, boardsMeta.Select(b => (b.Kind, runtimeByBoard[b.Name])));

		// Reverse commit lookup (node-commits-impl): NodeIds carrying the commit, resolved once
		// into criteria so the post-select applicator stays pure.
		HashSet<string>? commitNodeIds = null;
		if (!string.IsNullOrWhiteSpace(f.Commit))
		{
			using var commitCtx = _boards.NewEnsuredConnection(projectKey);
			commitNodeIds = await NodesCarryingCommitAsync(commitCtx, f.Commit, ct);
		}

		var criteria = new TaskSearchCriteria(
			UnderRoots: underRoots,
			ParentOf: parentOf,
			StatusSlugs: statusFilter,
			KeyNodeIds: keyIds,
			CommitNodeIds: commitNodeIds,
			DecisionPending: f.DecisionPending,
			Snoozed: f.Snoozed,
			Woke: f.Woke);

		List<TaskSearchHit> hits;
		SearchRetrievers? retrievers = null;
		long? currentVersion = null;
		// Pool facts of a RELEVANCE selection (spec: result-set-pageable) — null in listing mode, which
		// has no ranked pool and no ranking-depth boundary to declare.
		int? poolLimit = null;
		bool poolBounded = false;
		// The stamp of the data this result was computed over. The adapter folds it into the cursor
		// fingerprint, which is what turns "the board changed under an in-flight walk" into a loud
		// refusal instead of two orderings spliced together.
		string? dataVersion = null;
		// The identity of the ORDER this result was ranked in — the other half of that guard, for the
		// case where nothing was written but the ranking still moved (a rerank route recovering or
		// failing between pages). Rides into the cursor beside the fingerprint.
		string? poolOrderHash = null;
		// Whether that order was rebuilt by a cross-encoder just now instead of being read back from the
		// materialized pool — the fact that ends an in-flight walk (KeysetCursor.AssertPoolAlive).
		var poolRebuiltByRerank = false;
		// search-echo-effective-statuskind-filter: the facet ResolveStatusKindFacet ACTUALLY
		// resolved for this read, captured verbatim from whichever branch below computes it — so
		// the response echoes the true applied value (including when defaulted), never a recompute.
		IReadOnlyList<string>? effectiveStatusKind;
		if (query is null)
		{
			// LISTING: full TaskNodeView enrichment per board (links/delivery/parent/commits).
			// MCP listing wire keeps the full row; lean projection would strip fields callers need.
			// A status filter or explicit keys are an EXPLICIT ask — widen the pool to terminal
			// nodes first (mirrors GetAsync's own status handling), then criteria keep only what
			// was asked for.
			// The statusKind facet is a predicate in BOTH modes (spec tasks-search-statuskind-facet).
			// An EXPLICIT statusKind widens the pool to every terminal node, then selects by the facet;
			// otherwise the listing MODE DEFAULT applies (the [open] set, which the existing
			// FilterVisible already yields — so the default path is
			// unchanged). PARITY (spec tasks-listing-search-predicate-parity): an explicit statusKind is
			// evaluated against the ОПОРНЫЙ СЛОЙ (search_meta) — the SAME authority the query leg's facet
			// pushdown joins — NOT a live classifier recompute on read (one fact, one authority). The
			// listing still HYDRATES + ORDERS entity-side (default priority/key is an entity
			// specialization); only the facet SELECTION moved onto the reference layer.
			var listingFacet = TasksSearchDocs.ResolveStatusKindFacet(f.StatusKind, hasQuery: false);
			effectiveStatusKind = listingFacet;
			var explicitStatusKind = f.StatusKind is { Count: > 0 };
			var widen = statusFilter is not null || keyIds is not null || explicitStatusKind;
			Dictionary<string, Dictionary<string, string>>? statusKindByBoard = null;
			if (explicitStatusKind)
			{
				// Self-heal the reference layer once on the same read-time trigger the query path uses,
				// then read the stored StatusKind facet per board (Id → facet). A node with no meta row
				// is KEPT — matching the pushdown's "a facet it does not carry cannot hide it".
				using var metaCtx = _boards.NewEnsuredConnection(projectKey);
				await EnsureLexicalBackfillAsync(metaCtx, projectKey, runtime, ct);
				await EnsureMetaBackfillAsync(metaCtx, projectKey, runtime, ct);
				statusKindByBoard = new(StringComparer.Ordinal);
				foreach (var b in boardsMeta)
					statusKindByBoard[b.Name] = await SqliteMetaIndex.StatusKindsByTypeAsync(metaCtx, projectKey, b.Name, ct);
			}
			hits = new List<TaskSearchHit>();
			foreach (var b in boardsMeta)
			{
				var view = await GetAsync(projectKey, b.Name, includeClosed: widen, urlPrefix: urlPrefix, ct: ct);
				if (boardFilter is not null) currentVersion = view.CurrentVersion;
				var rows = view.Nodes.AsEnumerable();
				if (explicitStatusKind)
				{
					var kinds = statusKindByBoard![b.Name];
					rows = rows.Where(n => !kinds.TryGetValue(n.Key, out var facet) || listingFacet!.Contains(facet));
				}
				hits.AddRange(rows.Select(n => new TaskSearchHit(b.Name, n)));
			}
		}
		else
		{
			// QUERY: hybrid selection over the indexed set. Candidates are LEAN-projected (no
			// per-node relation panel) — enough for sort + the MCP lean wire cut. The fused ranking
			// supplies a bounded CANDIDATE POOL of max(limit, 50). search-facet-pushdown killed the
			// old 3× compensation: terminal-CANCEL candidates used to survive into this pool and get
			// dropped only at resolve time (search-hides-terminal-nodes), so the pool was inflated 3×
			// to still fill `limit` after those hidden nodes ate slots. Now each leg excludes them by
			// FACET before it truncates (SearchFilter.Facets below), so the pool arrives already free
			// of that pollution and needs no compensating multiplier. The 50 floor stays for its own
			// reason — recall at small limits — not to cover the visibility filter. terminal-OK
			// (accepted/Done) is never excluded — it is a success state, not "closed", so a default
			// query reaches it; an explicit statusKind naming all three facets widens the ask further.
			var queryFacet = TasksSearchDocs.ResolveStatusKindFacet(f.StatusKind, hasQuery: true);
			effectiveStatusKind = queryFacet;
			// CANDIDATE DEPTH, and why paging pins it. `Limit` normally sizes the per-leg top-K, which is
			// fine when a call is a one-shot answer. It is NOT fine while paging: the depth decides WHICH
			// entities are candidates, so letting it follow the page size means page 2 with a different
			// `limit` ranks a DIFFERENT POOL — and since neither the fingerprint nor the tool contract
			// treats `limit` as part of the query (both promise it may vary between pages), the cursor is
			// accepted and the identity seek runs against an ordering it never saw. Skips and duplicates,
			// no error anywhere.
			//
			// So a paged read uses a FIXED depth. Pinning it (rather than binding `limit` into the token)
			// keeps the documented freedom to change page size mid-walk, and makes the pool a property of
			// the QUERY instead of a property of how you happened to ask for it. The constant is the depth
			// a default read already got, so nothing changes for it; only an explicit `limit > 50` now
			// gets the same pool as everyone else instead of a private, wider one.
			var legK = req.WholePool ? PagedCandidateDepth : Math.Max(req.Limit, 50);

			// The DATA VERSION of everything this query can see (spec: result-set-pageable, требование 4).
			// GetBoardChangeStampAsync is the scalar "has this board changed at all" probe — two SQL
			// aggregates, no row materialization — so stamping every board in scope stays cheap enough to
			// do on EVERY q-mode call, which is what it has to be: the stamp is both the pool cache's
			// identity and (echoed to the adapter) part of the cursor fingerprint, so it must be recomputed
			// per request or it would certify an ordering that has since moved.
			var stamps = new List<string>(boardsMeta.Count);
			foreach (var b in boardsMeta)
			{
				var stamp = await GetBoardChangeStampAsync(projectKey, b.Name, ct);
				stamps.Add($"{b.Name}:{stamp.NodeVersion}:{stamp.TagStamp?.Ticks ?? 0}");
			}
			dataVersion = string.Join('|', stamps);

			// The pool cache key covers exactly what decides the POOL's membership and order — not the
			// post-filters (under/status/keys/commit) or the presentation sort, which are applied below
			// over whatever the pool contains and are therefore free to vary between pages without
			// invalidating it.
			var poolKey = KeysetCursor.FingerprintOf(
				"tasks-pool", projectKey, query, boardFilter,
				queryFacet is null ? null : string.Join(',', queryFacet.Order(StringComparer.Ordinal)),
				legK.ToString(System.Globalization.CultureInfo.InvariantCulture),
				req.RankingMode.ToString(), dataVersion);

			// The FRESH computation's by-product, kept only when THIS caller ran it. On a cache hit —
			// and equally when a concurrent caller's in-flight computation was joined instead of run
			// twice — this stays null and the stored ADDRESSES are hydrated instead.
			List<TaskSearchHit>? freshHits = null;

			var lookup = await _poolCache.GetOrComputeAsync(poolKey, async innerCt =>
			{
				// The core pool's own hash is DELIBERATELY discarded here (`_`). It addresses raw index
				// docs — a comment is `c:<key>`, and a doc that resolves to nothing still holds a slot —
				// whereas what gets cached, hydrated and WALKED is the RESOLVED pool: comment docs mapped
				// onto their owner node, duplicates dropped. Minting the token from the core hash while
				// page 2 recomputes the resolved one is TWO STRINGS FOR ONE UNCHANGED ORDERING, and it
				// refused every cursor on the live box (work/tasks-search-order-hash-nondeterministic)
				// while both pages returned byte-identical rows. The hash has to come off the same list
				// the walk seeks in, so the pool is built ONCE here and both the token and the cache read
				// their identity from it.
				var (candidates, freshRetrievers, freshLimit, freshBounded, _) = await HybridCandidatesAsync(
					projectKey, query, boardFilter, legK, urlPrefix, runtime, queryFacet, req.RankingMode, innerCt);
				freshHits = candidates;
				// Store the ADDRESSES + fused order only (never the rendered rows): a page re-hydrates its
				// own bodies, so a cached pool can go stale in ORDER — refused by the order hash — but
				// never in CONTENT. MatchedIn rides along so a hydrated page reproduces page 1.
				var resolvedPool = new SearchPool(
					[.. candidates.Select(h => new Hit(h.Board, h.Node.Key, h.Score ?? 0, h.Retriever))],
					freshLimit, freshBounded, freshRetrievers,
					[.. candidates.Select(h => h.MatchedIn)]);
				// A DEGRADED pool is never KEPT. It is cheap to recompute (the reranker did not run
				// anyway) and expensive to keep: storing it pins a half-answer — plus its now-stale
				// provenance — for the whole TTL, so every repeat of the query keeps hitting the outage
				// long after the route came back. That turns a self-healing blip into ten minutes of
				// quietly worse results, a direct worsening of search-degraded-returns-empty-not-lexical
				// rather than a new trade-off.
				var cacheable = !freshRetrievers.Degraded && freshRetrievers.Ranking != SearchRankingOutcome.DegradedRrf;
				// The SAME object whose hash goes into the token below — not a second one built from the
				// same rows. Two constructions are two chances to drift apart, and that drift is exactly
				// the defect this fixes.
				return new SearchPoolCache.PoolComputation(resolvedPool, cacheable);
			}, ct);

			// THE POOL COMMITMENT (KeysetCursor.AssertPoolAlive): a cross-encoder order built JUST NOW is
			// not the one an in-flight cursor was issued against, and no second pass can be promised to
			// reproduce it (work/rerank-route-nondeterministic-order). A cache HIT is the same pool by
			// construction, and an RRF order rebuilds identically — so only this combination ends a walk.
			poolRebuiltByRerank = !lookup.FromCache
				&& lookup.Pool.Retrievers.Ranking == SearchRankingOutcome.Reranked;

			if (freshHits is not null)
			{
				hits = freshHits;
				retrievers = lookup.Pool.Retrievers;
				poolLimit = lookup.Pool.PoolLimit;
				poolBounded = lookup.Pool.PoolBounded;
				poolOrderHash = lookup.Pool.OrderHash;
			}
			else
			{
				// PAGE 2+ ON A LIVE POOL — HYDRATE THE STORED ADDRESSES. Emphatically NOT "re-run the
				// search and re-sort by the cached order", which is what this did first and which lost
				// rows: an unchanged `dataVersion` means the DATA did not move, it does NOT mean the world
				// did not. A transient Embed outage between pages is AVAILABILITY, not data — the cache
				// key still matches, but the re-derived union comes back without the vector leg's
				// candidates, and every cached row missing from that union silently evaporated. If the
				// remainder of the walk happened to be semantic-only rows, the page came back EMPTY and
				// reported `stop:"exhausted"` — the consumer reading "we stopped looking" as "there is no
				// more", which is the exact lie this feature was built to make impossible.
				//
				// Hydrating by address cannot express that bug: the pool IS the answer, and the only
				// question left is what each row's current body says. Storing addresses rather than rows
				// was always what made this possible — this is that decision being cashed in. It is also
				// strictly cheaper: no second index query and no reranker, ever.
				hits = await HydratePoolAsync(projectKey, lookup.Pool, urlPrefix,
					PoolKeepsTerminalCancel(queryFacet), ct);
				// Provenance describes the pass that actually DECIDED this order — the cached one, which by
				// the cacheable guard above is never a degraded pool.
				retrievers = lookup.Pool.Retrievers;
				poolLimit = lookup.Pool.PoolLimit;
				poolBounded = lookup.Pool.PoolBounded;
				poolOrderHash = lookup.Pool.OrderHash;
			}

			// search-identity-leg (spec): a query that exactly matches a node's slug OR its NodeId reads
			// as an addressed ask in disguise — the identity leg (equality over search_meta_alias)
			// surfaces every exact match ahead of the fused ranking. tasks-search-drop-terminal-default:
			// the exact leg no longer carries a TERMINAL-OVERRIDE — it is SUBJECT TO the SAME statusKind
			// facet as every other leg (the last of the five terminal mechanisms to die). The frame
			// invariant (accepted/Done findable by default) is now held by the facet default, so exact
			// need not force-surface terminal-OK; a terminal-CANCEL node by exact id is expressible as
			// statusKind:[terminalcancel]. This SUPERSEDES the old exact-identifier-search-surfacing rule
			// ("exact ignores visibility"). Still subject to the criteria predicates below like any hit.
			var exactHits = await ExactIdentifierHitsAsync(projectKey, query, boardFilter, urlPrefix, statusKindFacet: queryFacet, ct: ct);
			// An addressed match has no fused score (Score stays null); it is confirmed by identity.
			// An exact match PREEMPTS its own fused copy rather than yielding to it: since the slug's
			// words are lexical terms (search-slug-words-gap), a verbatim-slug query now ALSO matches
			// that node lexically, and a "skip the ones already fused" rule would have demoted the
			// addressed hit to whatever rank the fused pool gave it, labelled `lexical`. The spec is
			// the other way round — exact goes ahead of the fused ranking, labelled by identity — so
			// the fused duplicate is dropped and every exact match is (re)inserted at the front.
			var exact = exactHits.Select(e => e with { Retriever = "exact" }).ToList();
			var addressed = exact.Select(e => (e.Board, e.Node.Key)).ToHashSet();
			hits.RemoveAll(h => addressed.Contains((h.Board, h.Node.Key)));
			hits.InsertRange(0, exact);
		}

		hits = TaskSearchFilter.Apply(hits, criteria);

		hits = SortHits(projectKey, hits, req.Sort, hasQuery: query is not null);
		// Recurrence-after-a-fix ranking boost (spec observation-recurrence-is-ranked, work
		// observation-recurrence-after-fix-signal): "повторная находка повышает вес" — a STABLE
		// PARTITION over the SAME primitive the statusKind tiering right below already uses
		// (Tiering.StablePartition), spliced into the existing order rather than a parallel
		// ranking pass. Recurred-after-fix observation hits move to the FRONT, preserving
		// whatever order SortHits just produced within each tier — the SAME "policy in the
		// presentation slot, changes ORDER never SELECTION" posture the statusKind tiering
		// documents below. It runs BEFORE that tiering (not after) so statusKind stays the
		// OUTER/primary grouping exactly as it is today — a recurred observation still cannot
		// outrank an unrelated terminalOk/open hit's tier, it only rises WITHIN its own tier.
		// Scoped to the axis's own NATURAL default (no explicit sort, or the mode's own default
		// axis named explicitly), the same restriction the statusKind tiering applies just
		// below: an explicit `sort:{by:title}` (or similar) is the caller overriding the natural
		// order for their own purpose, and a boost has no business clobbering that ask. A no-op
		// for every board but `observations` — every other hit's Node.Observation is null (never
		// loaded for a non-observation kind, see ObservationSignalsForBoardAsync), so its tier is
		// always 1 and the partition changes nothing about their relative order.
		var recurrenceNaturalAxis = query is not null ? TaskSortBy.Relevance : TaskSortBy.Priority;
		if (req.Sort is null || req.Sort.Value.By == recurrenceNaturalAxis)
			hits = Tiering.StablePartition(hits, h => h.Node.Observation?.RecurredAfterFixAt is not null ? 0 : 1);
		// Presentation tiers (spec tasks-search-status-tiers, Option A): OVER the fused relevance
		// order — query mode, and only when the order IS the rerank order (no explicit sort, or the
		// relevance sort). A STABLE PARTITION by StatusKind tier — TWO tiers: {open, terminalok} → 0,
		// terminalcancel → 1 — preserving the relevance order WITHIN each tier: it demotes only dead
		// work (terminalcancel), it never re-sorts the whole list, applies no score multiplier, and
		// hides nothing (a tier is not a cliff). It is a POLICY in the presentation slot — it changes
		// ORDER, never SELECTION (the facet already selected). Named only by StatusKind, so
		// terminalok/accepted never folds in with terminalcancel.
		if (query is not null && (req.Sort is null || req.Sort.Value.By == TaskSortBy.Relevance))
		{
			var kindByBoard = boardsMeta.ToDictionary(b => b.Name, b => b.Kind, StringComparer.Ordinal);
			// Per-board runtime (not the single project-level `runtime` — same reasoning as
			// RuntimesByBoardAsync's doc comment): a hit's own board may be utility-homed or on a
			// non-active instance, and StatusKindOf must classify it against the world it actually
			// belongs to, or a custom terminal status silently tiers as StatusKind.Open's default.
			hits = Tiering.StablePartition(hits, h => TasksSearchDocs.StatusKindTier(
				runtimeByBoard.GetValueOrDefault(h.Board, runtime).StatusKindOf(kindByBoard.GetValueOrDefault(h.Board), h.Node.Status) ?? StatusKind.Open));
		}
		// WholePool (spec: result-set-pageable) suppresses the truncation entirely — the caller is paging
		// and will seek + slice the full order itself. `Limit` still did its OTHER job upstream (it sized
		// the candidate depth), so suppressing the cut here changes no row's rank and no candidate's
		// membership; it only stops the tail from being discarded.
		if (!req.WholePool && req.Limit > 0 && hits.Count > req.Limit) hits = hits.Take(req.Limit).ToList();
		if (req.BodyLen > 0)
			hits = hits.Select(h => h with { Node = h.Node with { Body = SnippetBody(h.Node.Body, req.BodyLen) } }).ToList();

		var meta = boardFilter is null || boardsMeta.Count == 0 ? null : boardsMeta[0];
		// custom-kind-route-undiscoverable: this board's OWN runtime (RuntimesByBoardAsync), not the
		// project-level `runtime` above — the defect this fixes was exactly this field reporting
		// "simple" for a board whose kind is declared only in the project's utility layer, because
		// the active-instance-only `runtime` never looks there.
		return new TaskSearchResult(
			hits,
			Board: meta?.Name,
			Kind: meta is null ? null : runtimeByBoard.GetValueOrDefault(meta.Name, runtime).KindName(meta.Kind),
			WiredBoard: meta?.WiredBoard,
			CurrentVersion: currentVersion,
			Retrievers: retrievers,
			EffectiveStatusKind: effectiveStatusKind,
			PoolLimit: poolLimit,
			PoolBounded: poolBounded,
			DataVersion: dataVersion,
			PoolOrderHash: poolOrderHash,
			PoolRebuiltByRerank: poolRebuiltByRerank);
	}

	// Hybrid candidate pool: Class-A lexical floor ⊕ Class-B vectors, RRF-fused with
	// provenance by the facade. Entity address is (Scope=project, Type=board, Id=slug); the
	// board filter is applied at the index level (SearchFilter(Type=board)). No embedder →
	// the vector index is simply absent (semantic=false, not degraded); a query-time embed
	// failure is caught by the facade and flagged degraded.
	async Task<(List<TaskSearchHit> Hits, SearchRetrievers Retrievers, int PoolLimit, bool PoolBounded, string OrderHash)> HybridCandidatesAsync(
		string projectKey, string query, string? boardFilter, int k, string? urlPrefix, MethodologyRuntime runtime,
		IReadOnlyList<string>? statusKindFacet, SearchRankingMode mode, CancellationToken ct)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		await EnsureLexicalBackfillAsync(ctx, projectKey, runtime, ct);
		// The reference layer self-heals on the same read-time trigger as the lexical floor
		// (search-index-authority): a file predating search_meta (or behind its projection version)
		// gets its facet/alias rows rebuilt here, once, before the first query reads them.
		await EnsureMetaBackfillAsync(ctx, projectKey, runtime, ct);

		Func<DataConnection> connect = () => _boards.NewEnsuredConnection(projectKey);
		var indexes = new List<ISearchIndex> { new SqliteFtsIndex(connect) };
		if (_llm is not null)
			indexes.Add(new VectorSearchIndex(connect, new LlmClientEmbedder(_llm, projectKey), VectorDim));

		// search-facet-pushdown / tasks-search-statuskind-facet: the visibility rule is a statusKind
		// facet predicate each leg applies against the опорный слой (search_meta) BEFORE it truncates.
		// The effective set was resolved upstream (TasksSearchDocs.ResolveStatusKindFacet — the single
		// place the deprecated includeClosed alias maps onto statusKind): null/empty = NEUTRAL (no
		// facet filter, every kind); a non-empty set keeps only those statusKinds.
		var facets = statusKindFacet is { Count: > 0 }
			? new FacetFilter(StatusKinds: statusKindFacet)
			: (FacetFilter?)null;
		// The hit-resolve pool below must AGREE with the leg's selection: keep terminal-CANCEL nodes in
		// the pool iff the facet admits them (neutral set, or a set naming terminalcancel). A comment
		// hit whose owner is an excluded terminal-CANCEL node then resolves to nothing and drops, as before.
		bool poolKeepsTerminalCancel = PoolKeepsTerminalCancel(statusKindFacet);

		// PRECISION mode (spec: search-rerank-in-loop): the cross-encoder reranks the candidate union
		// as the штатный path when an LLM route is configured. The candidate-text resolver fetches each
		// candidate's INDEXED text for the budget-capped pool, aligned to candidate order — a NODE
		// (Type=board, Id=slug) resolves to Name + Body (the ToDoc shape) and a COMMENT (Id "c:"+key)
		// to its Body (CommentToDoc's shape); two reads over the ACTIVE rows, missing → "". No LLM
		// route → reranker null → honest RRF (DegradedRrf).
		// An explicit Speed ask (search-ranking-mode-is-caller-choice) short-circuits BEFORE any of
		// that: no reranker is constructed at all, so the facade never even probes
		// IsRerankAvailableAsync — RRF answers directly and provenance reports ChosenRrf, not a
		// degradation.
		IReranker? reranker = mode == SearchRankingMode.Speed ? null : _llm is not null ? new LlmClientReranker(_llm, projectKey) : null;
		CandidateTextResolver resolveText = (candidates, _) =>
		{
			var slugs = candidates
				.Where(h => !h.Id.StartsWith(TasksSearchDocs.CommentIdPrefix, StringComparison.Ordinal))
				.Select(h => h.Id).Distinct().ToList();
			var nodeText = slugs.Count == 0
				? new Dictionary<(string, string), string>()
				: ctx.TaskNodes
					.Where(n => n.ActiveTo == null && slugs.Contains(n.Key))
					.Select(n => new { n.Board, n.Key, n.Name, n.Body })
					.ToList()
					.ToDictionary(n => (n.Board, n.Key), n => n.Name + "\n" + n.Body);
			var cKeys = candidates
				.Where(h => h.Id.StartsWith(TasksSearchDocs.CommentIdPrefix, StringComparison.Ordinal))
				.Select(h => h.Id[TasksSearchDocs.CommentIdPrefix.Length..]).Distinct().ToList();
			var commentText = cKeys.Count == 0
				? new Dictionary<string, string>(StringComparer.Ordinal)
				: ctx.GetTable<CommentRow>()
					.Where(c => c.ActiveTo == null && cKeys.Contains(c.Key))
					.Select(c => new { c.Key, c.Body })
					.ToList()
					.ToDictionary(c => c.Key, c => c.Body, StringComparer.Ordinal);
			IReadOnlyList<string> texts = candidates.Select(h =>
				h.Id.StartsWith(TasksSearchDocs.CommentIdPrefix, StringComparison.Ordinal)
					? commentText.GetValueOrDefault(h.Id[TasksSearchDocs.CommentIdPrefix.Length..], "")
					: nodeText.GetValueOrDefault((h.Type, h.Id), "")).ToList();
			return Task.FromResult(texts);
		};
		// SearchPoolAsync, not SearchAsync (spec: result-set-pageable): take the WHOLE ranked pool rather
		// than its first k rows. `k` still bounds the per-leg top-K (it is what the vector leg needs —
		// cosine has no "all that matched"); the pool's own ceiling is the rerank candidate budget the
		// facade reports back as PoolLimit. Everything past the page the caller asked for used to be
		// computed and thrown away right here — that discarded tail IS the pagination.
		// Budget resolved from settings (rerank-budget-params-to-settings) at THIS project's scope, so
		// a Project-level override actually lands here rather than the compiled-in default only.
		var budget = await RerankCandidateBudget.ResolveAsync(_settings, projectKey, ct);
		// Rerank input size caps (bug rerank-oversize-falls-through-both-legs) — applied once, inside
		// SearchService.RankPoolAsync, not here: this resolver still hands the facade the raw
		// Name+Body / comment Body text unchanged.
		var truncation = await RerankInputTruncation.ResolveAsync(_settings, projectKey, ct);
		var pool = await new SearchService(indexes, _log, reranker, budget, truncation)
			.SearchPoolAsync(projectKey, query, new SearchFilter(boardFilter, Facets: facets), k, mode: mode, resolveCandidateText: resolveText, ct: ct);
		var resp = new SearchResponse(pool.Ordered, pool.Retrievers);
		if (resp.Hits.Count == 0) return ([], resp.Retrievers, pool.PoolLimit, pool.PoolBounded, pool.OrderHash);

		// No semantic floor (spec: search-leg-classification — the tau membership threshold is gone):
		// under this RELEVANCE selection a vector-only hit ENTERS as a peer, bounded only by the fused
		// pool `k` and the caller's limit. The whole fused pool flows through to resolve.
		var floored = resp.Hits;

		// Resolve comment hits (tasks-search-comments): a doc with Id "c:<key>" is a COMMENT, not
		// a node — map its key to the owner node (one query over the ACTIVE comment rows) and
		// surface the OWNER node row. A comment doc keeps Type=board, so it lands in the owning
		// board's group below like any node hit.
		var commentKeys = floored
			.Where(h => h.Id.StartsWith(TasksSearchDocs.CommentIdPrefix, StringComparison.Ordinal))
			.Select(h => h.Id[TasksSearchDocs.CommentIdPrefix.Length..]).Distinct().ToList();
		var ownerByComment = commentKeys.Count == 0
			? new Dictionary<string, string>()
			: (await ctx.GetTable<CommentRow>()
					.Where(c => commentKeys.Contains(c.Key) && c.ActiveTo == null)
					.Select(c => new { c.Key, c.NodeId }).ToListAsync(ct))
				.ToDictionary(c => c.Key, c => c.NodeId, StringComparer.Ordinal);

		// Hits carry Type=board, Id=slug (nodes) or "c:"+commentKey (comments) — group by board,
		// LEAN-project each owning board's resolvable nodes once (no relation panel — query wire is
		// lean), resolve each hit to a node row and thread fused score/retriever + MatchedIn.
		// Fused rank is the hit's index in `floored`; a group yields ascending rank, so the FIRST
		// time a (board, slug) target appears WINS its rank. search-hides-terminal-nodes:
		// terminal-CANCEL nodes are excluded from this resolve pool unless includeClosed — a fused
		// hit pointing at one then resolves to nothing and is dropped, same as any stale doc.
		var ranked = new List<(int Rank, TaskSearchHit Hit)>();
		var seen = new HashSet<(string Board, string Slug)>();
		foreach (var g in floored.Select((h, rank) => (h, rank)).GroupBy(x => x.h.Type, StringComparer.Ordinal))
		{
			// A hit's Type is its owning board. A deleted board can still leave orphan search docs
			// (pre-fix orphans / delete races) — skip the stale group instead of throwing.
			var meta = await _boards.FindAsync(projectKey, g.Key, ct);
			if (meta is null) continue;
			var (bySlug, byNodeId) = await ProjectBoardLeanOpenAsync(projectKey, meta, urlPrefix, poolKeepsTerminalCancel, ct);
			foreach (var (h, rank) in g)
			{
				var isComment = h.Id.StartsWith(TasksSearchDocs.CommentIdPrefix, StringComparison.Ordinal);
				TaskNodeView? node;
				if (isComment)
				{
					// A comment resolves to its owner in the SAME resolve pool; if the owner is
					// absent (a hidden terminal-CANCEL owner, or a stale FTS row) the hit is
					// dropped. This staleness is bounded and harmless.
					var key = h.Id[TasksSearchDocs.CommentIdPrefix.Length..];
					node = ownerByComment.TryGetValue(key, out var nodeId) && byNodeId.TryGetValue(nodeId, out var owner) ? owner : null;
				}
				else
				{
					node = bySlug.GetValueOrDefault(h.Id);
				}
				if (node is null) continue;
				if (!seen.Add((g.Key, node.Key))) continue; // target already surfaced at a better rank
				ranked.Add((rank, new TaskSearchHit(g.Key, node, h.Score, h.Retriever, isComment ? "comment" : null)));
			}
		}
		return (ranked.OrderBy(x => x.Rank).Select(x => x.Hit).ToList(), resp.Retrievers, pool.PoolLimit, pool.PoolBounded, pool.OrderHash);
	}

	// Keep terminal-CANCEL nodes in a query's resolve pool iff the facet admits them. Lifted out of
	// HybridCandidatesAsync so the cached-pool hydration path below computes it from the SAME facet by
	// the SAME rule — two copies of this predicate would let a hydrated page and a fresh one disagree
	// about which nodes exist.
	static bool PoolKeepsTerminalCancel(IReadOnlyList<string>? statusKindFacet) =>
		statusKindFacet is not { Count: > 0 } || statusKindFacet.Contains(TasksSearchDocs.TerminalCancelFacet);

	// Hydrate a CACHED pool: its stored addresses, in its stored order, with each row's CURRENT body.
	// No index query, no fusion, no reranker — the ordering was decided once and this only re-reads what
	// the rows say now.
	//
	// A stored address that no longer resolves (deleted, or hidden by the facet since) is DROPPED, not
	// faked. That is safe precisely because it is nearly unreachable: any such change moves the board's
	// change stamp, which is in the cursor fingerprint, so an in-flight walk is refused before it gets
	// here. What it must never do is what the old re-derivation did — drop a row because a RETRIEVER was
	// briefly unavailable, which is not a fact about the row at all.
	async Task<List<TaskSearchHit>> HydratePoolAsync(string projectKey, SearchPool pool, string? urlPrefix,
		bool keepsTerminalCancel, CancellationToken ct)
	{
		var hits = new List<TaskSearchHit>(pool.Count);
		// One lean projection per board, reused across every address on it.
		var byBoard = new Dictionary<string, Dictionary<string, TaskNodeView>>(StringComparer.Ordinal);
		for (var i = 0; i < pool.Ordered.Count; i++)
		{
			ct.ThrowIfCancellationRequested();
			var addr = pool.Ordered[i];
			if (!byBoard.TryGetValue(addr.Type, out var bySlug))
			{
				var meta = await _boards.FindAsync(projectKey, addr.Type, ct);
				// A board dropped since the pool was built leaves orphan addresses — skip the group
				// rather than throwing, exactly as the fresh resolve path does.
				bySlug = meta is null
					? new Dictionary<string, TaskNodeView>(StringComparer.Ordinal)
					: (await ProjectBoardLeanOpenAsync(projectKey, meta, urlPrefix, keepsTerminalCancel, ct)).BySlug;
				byBoard[addr.Type] = bySlug;
			}
			if (!bySlug.TryGetValue(addr.Id, out var node)) continue;
			hits.Add(new TaskSearchHit(addr.Type, node, addr.Score, addr.Retriever, pool.AnnotationAt(i)));
		}
		return hits;
	}

	// Lean projection for query-mode hit resolve: active nodes + tags, no per-node relation
	// ListAsync / delivery / lineage. search-hides-terminal-nodes: terminal-CANCEL is dropped
	// from this pool UNLESS includeClosed widened the ask; terminal-OK (accepted/Done) always
	// stays — it's a success state search-before-rework must reach, not "closed". No
	// terminal-ancestor keep here (query hits never address pure terminal ancestors via FTS).
	//
	// Takes the board's OWN meta (not a bare kindSlug + a caller-supplied runtime,
	// custom-kind-route-undiscoverable / search-kind-resolution-ignores-utility-layer): resolving
	// this board's runtime HERE, from its own MethodologyInstance membership, is what keeps a
	// utility-homed or non-active-instance board's terminal-CANCEL classification correct instead
	// of silently falling back through whatever world a single shared runtime happened to be built
	// from.
	async Task<(Dictionary<string, TaskNodeView> BySlug, Dictionary<string, TaskNodeView> ByNodeId)>
		ProjectBoardLeanOpenAsync(
			string projectKey, TaskBoardMeta meta, string? urlPrefix, bool includeClosed, CancellationToken ct)
	{
		var board = meta.Name;
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		var open = ctx.TaskNodes
			.Where(n => n.Board == board && n.ActiveTo == null)
			.ToList()
			.Where(n => includeClosed || !runtime.IsTerminalCancelStatus(meta.Kind, n.Status))
			.ToList();
		var tagsByNode = await _tags.BoardTagsAsync(projectKey, board, ct);
		// One extra board-wide read, the same shape and cost class as BoardTagsAsync above (not a
		// per-node query). Query rows carry commits because `commit` filters in query mode too —
		// see TaskSearchProjector.Lean and client-issues/tasks-tool-contract-friction-tas-c31570.
		var commitsByNode = await BoardCommitsAsync(ctx, board, ct);
		// work observation-recurrence-after-fix-signal: same gate as GetAsyncCore/GetNodeAsync —
		// query-mode (tasks_search q) rows are LEAN, but recurrence-after-a-fix is exactly the
		// signal that must survive that lean cut (see TaskNodeView.Observation's own doc comment),
		// so it rides the SAME per-board batch commits/tags already pay for here, not a parallel
		// per-node lookup.
		var signalsByNode = await ObservationSignalsForBoardAsync(projectKey, meta.Kind, ct);
		return TaskSearchProjector.LeanIndex(board, open, tagsByNode, urlPrefix, commitsByNode, signalsByNode);
	}

	// Final ordering of the selected set. No sort: query mode keeps the fused relevance
	// order, a listing defaults to priority-then-key (the board's canonical order). An
	// explicit sort reorders WITHIN the selected set (with a query the selection stays
	// relevance-driven — only the presentation order changes); Relevance = keep the fused
	// order (`desc` is meaningless there and ignored). Created/Updated read the active
	// revision's temporal columns; ties break on key then board for determinism.
	List<TaskSearchHit> SortHits(string projectKey, List<TaskSearchHit> hits, (TaskSortBy By, bool Desc)? sort, bool hasQuery)
	{
		if (sort is null)
			return hasQuery ? hits : Ordered(hits, h => h.Node.Priority, desc: false);
		var (by, desc) = sort.Value;
		switch (by)
		{
			case TaskSortBy.Relevance:
				return hits; // guarded to query mode; the fused order IS relevance
			case TaskSortBy.Priority:
				return Ordered(hits, h => h.Node.Priority, desc);
			case TaskSortBy.Title:
				return Ordered(hits, h => h.Node.Title, desc, StringComparer.OrdinalIgnoreCase);
			case TaskSortBy.Created:
			case TaskSortBy.Updated:
				var times = NodeTimes(projectKey);
				return by == TaskSortBy.Created
					? Ordered(hits, h => times.GetValueOrDefault(h.Node.NodeId).Created, desc)
					: Ordered(hits, h => times.GetValueOrDefault(h.Node.NodeId).Updated, desc);
			default:
				throw new ArgumentException($"unknown sort '{by}'");
		}
	}

	static List<TaskSearchHit> Ordered<TKey>(List<TaskSearchHit> hits, Func<TaskSearchHit, TKey> key, bool desc, IComparer<TKey>? cmp = null) =>
		(desc ? hits.OrderByDescending(key, cmp) : hits.OrderBy(key, cmp))
			.ThenBy(h => h.Node.Key, StringComparer.Ordinal)
			.ThenBy(h => h.Board, StringComparer.Ordinal)
			.ToList();

	// NodeId -> (Created, Updated) of the ACTIVE revisions, project-wide — the sort axes
	// the view rows don't carry (loaded only when a created/updated sort asks for it).
	Dictionary<string, (DateTime Created, DateTime Updated)> NodeTimes(string projectKey)
	{
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		return ctx.TaskNodes.Where(n => n.ActiveTo == null).ToList()
			.Where(n => n.NodeId.Length > 0)
			.ToDictionary(n => n.NodeId, n => (n.Created, n.Updated), StringComparer.Ordinal);
	}

	// READ snippet: bodyLen <= 0 -> the full body; otherwise the first N chars with "…"
	// appended when cut (BodySnippets.TruncateWithEllipsis in Core — read returns content by default).
	static string SnippetBody(string body, int bodyLen) =>
		bodyLen <= 0 ? body : BodySnippets.TruncateWithEllipsis(body, bodyLen);

	// Read-merge a patch against the prior active row: a field omitted from the patch
	// (null) inherits the prior value; a non-null value sets it ("" clears it).
	// `sessionId` is this CALL's session (node-origin-provenance). It reaches the node in exactly
	// one place — the CREATE branch of OriginSessionId below — and never anywhere else.
	static TaskNode Merge(NodePatch p, IReadOnlyDictionary<string, TaskNode> prior, string? sessionId = null)
	{
		var cur = prior.GetValueOrDefault(p.Key) ?? (p.PrevKey is not null ? prior.GetValueOrDefault(p.PrevKey) : null);
		var merged = new TaskNode
		{
			Key = p.Key,
			Version = p.Version,
			Status = p.Status ?? cur?.Status ?? string.Empty,
			Type = (p.Type ?? cur?.Type ?? string.Empty).ToLowerInvariant(),
			Name = p.Title ?? cur?.Name ?? string.Empty,
			Body = p.Body ?? cur?.Body ?? string.Empty,
			Priority = p.Priority ?? cur?.Priority ?? 0,
			// Ordinary PATCH merge: omitted (null) inherits, an explicit true/false sets, a new
			// node starts false.
			DecisionPending = p.DecisionPending ?? cur?.DecisionPending ?? false,
			// WRITE-ONCE. An existing node inherits its own value verbatim, whatever this call
			// supplies — that is what makes a re-write unable to change it. A node being CREATED
			// takes this call's session; if the call supplied none it is born with "" and stays
			// that way forever. It is deliberately NOT filled in on a later edit that happens to
			// carry a sid: the node was not created in that session, and a provenance field that
			// quietly records the wrong session is worse than an empty one.
			OriginSessionId = cur?.OriginSessionId ?? (sessionId ?? "").Trim(),
			PrevKey = p.PrevKey,
		};
		return MergeSnooze(merged, p.Snooze, cur);
	}

	// node-snooze-until. Already VALIDATED by ResolveSnoozes (a patch reaching here carries either
	// no edit, a well-formed SET, or a CLEAR). Omitted = inherit all four fields; SET = asleep until
	// the date, any earlier wake mark gone; CLEAR = neither asleep nor marked woken.
	static TaskNode MergeSnooze(TaskNode merged, NodeSnoozeEdit? edit, TaskNode? cur) => edit switch
	{
		null => merged with
		{
			SnoozeUntil = cur?.SnoozeUntil,
			SnoozeReason = cur?.SnoozeReason ?? string.Empty,
			SnoozeWakeTo = cur?.SnoozeWakeTo ?? string.Empty,
			WokeAt = cur?.WokeAt,
		},
		{ Clear: true } => merged with { SnoozeUntil = null, SnoozeReason = string.Empty, SnoozeWakeTo = string.Empty, WokeAt = null },
		_ => merged with
		{
			SnoozeUntil = NodeSnooze.Normalize(edit.Until!.Value),
			SnoozeReason = (edit.Reason ?? string.Empty).Trim(),
			SnoozeWakeTo = NodeSnooze.NormalizeWakeTo(edit.WakeTo),
			WokeAt = null,
		},
	};

	// Validate every patch's snooze edit before the write (see NodeSnoozeEdit for the shapes).
	// `isTerminal` classifies the node's RESULTING status through the board's own FSM — never a
	// status spelling. A patch without a snooze edit passes through untouched.
	static List<NodePatch> ResolveSnoozes(
		List<NodePatch> patches, IReadOnlyDictionary<string, TaskNode> prior, Func<string, bool> isTerminal,
		List<TemporalConflict> conflicts)
	{
		var resolved = new List<NodePatch>(patches.Count);
		foreach (var p in patches)
		{
			if (p.Snooze is not { } edit)
			{
				resolved.Add(p);
				continue;
			}
			var cur = prior.GetValueOrDefault(p.Key) ?? (p.PrevKey is not null ? prior.GetValueOrDefault(p.PrevKey) : null);
			var error = SnoozeError(edit, p.Status ?? cur?.Status, isTerminal);
			if (error is not null)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur?.Version, error));
				continue;
			}
			resolved.Add(p);
		}
		return resolved;
	}

	static string? SnoozeError(NodeSnoozeEdit edit, string? resultingStatus, Func<string, bool> isTerminal)
	{
		if (edit.Clear)
			return edit.Until is null && edit.Reason is null && edit.WakeTo is null
				? null
				: "'snooze': clear:true removes the snooze — do not combine it with until/reason/wakeTo";
		if (edit.Until is null)
			return "'snooze' needs 'until' (a date): the condition text is never checked by the machine, "
				+ "so a snooze without a date would never surface. To remove a snooze send {clear:true}";
		var wakeTo = NodeSnooze.NormalizeWakeTo(edit.WakeTo);
		if (!NodeSnooze.IsValidWakeTo(wakeTo))
			return $"'snooze.wakeTo' must be '{NodeSnooze.Agent}' (default) or '{NodeSnooze.Owner}' (got '{edit.WakeTo}')";
		if (resultingStatus is { Length: > 0 } status && isTerminal(status))
			return $"'snooze': the node is in terminal status '{status}' — only an open node can be snoozed";
		return null;
	}

	// Turn each patch's resolved `bodyRef` into an ordinary Body set, or record the refusal.
	//
	// `cur` is looked up with the SAME expression Merge() and ResolveFragments use (key, then
	// prevKey on a rename) — duplicated for the same reason it is duplicated there: what matters is
	// that they agree on WHICH ROW the write is about, and the assertion of that belongs beside each
	// use. `cur` is needed here only to report the ACTIVE version on a conflict; unlike a fragment, a
	// bodyRef needs no existing text to match against, so a create is perfectly legal.
	//
	// A returned patch carries BodyRef = null: past this point nothing downstream knows or needs to
	// know that the text arrived by reference.
	static List<NodePatch> ResolveBodyRefs(
		List<NodePatch> patches, IReadOnlyDictionary<string, TaskNode> prior, List<TemporalConflict> conflicts)
	{
		var resolved = new List<NodePatch>(patches.Count);
		foreach (var p in patches)
		{
			if (p.BodyRef is null)
			{
				resolved.Add(p);
				continue;
			}
			var cur = prior.GetValueOrDefault(p.Key) ?? (p.PrevKey is not null ? prior.GetValueOrDefault(p.PrevKey) : null);
			if (p.Body is not null)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur?.Version, BodyRefs.BodyAndBodyRef));
				continue;
			}
			if (p.Fragment is not null)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur?.Version, BodyRefs.FragmentAndBodyRef));
				continue;
			}
			if (p.BodyRef.Error is { } error)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur?.Version, error));
				continue;
			}
			resolved.Add(p with { Body = p.BodyRef.Text, BodyRef = null });
		}
		return resolved;
	}

	// Turn each patch's `fragment` list into an ordinary Body set, or record the refusal.
	//
	// `cur` is resolved with the EXACT expression Merge() uses (key, then prevKey on a rename) —
	// duplicated deliberately rather than shared, because the invariant that matters is that these
	// two agree on WHICH ROW the edit applies to, and the assertion of that invariant belongs next
	// to each use. A returned patch carries Fragment = null: past this point the rest of the
	// pipeline sees a perfectly ordinary full-body write and needs to know nothing about fragments.
	static List<NodePatch> ResolveFragments(
		List<NodePatch> patches, IReadOnlyDictionary<string, TaskNode> prior, List<TemporalConflict> conflicts)
	{
		var resolved = new List<NodePatch>(patches.Count);
		foreach (var p in patches)
		{
			if (p.Fragment is null)
			{
				resolved.Add(p);
				continue;
			}
			var cur = prior.GetValueOrDefault(p.Key) ?? (p.PrevKey is not null ? prior.GetValueOrDefault(p.PrevKey) : null);
			if (p.Body is not null)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur?.Version, FragmentPatch.BodyAndFragment));
				continue;
			}
			if (cur is null)
			{
				// Nothing to match against. Refused rather than treated as an empty body, which
				// would report success for an edit that silently created the node from scratch.
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, null,
					$"'fragment' needs existing text to patch — node '{p.Key}' has no active revision; send 'body' to create it"));
				continue;
			}
			var r = FragmentPatch.Apply(cur.Body, p.Fragment);
			if (!r.Ok)
			{
				conflicts.Add(new(p.Key, TemporalConflictKind.Rejected, p.Version, cur.Version, r.Error));
				continue;
			}
			resolved.Add(p with { Body = r.Body, Fragment = null });
		}
		return resolved;
	}

	static Dictionary<string, string> LinkFields(IReadOnlyList<NodePatch> nodes, Func<NodePatch, string?> pick)
	{
		var map = new Dictionary<string, string>(StringComparer.Ordinal);
		foreach (var p in nodes)
		{
			var v = pick(p);
			if (!string.IsNullOrWhiteSpace(v)) map[p.Key] = v!;
		}
		return map;
	}

	// The generic links door as the engine reads it: nodeKey -> (kind slug -> refs). Empty-ref
	// kinds are dropped; only nodes carrying at least one link appear.
	static Dictionary<string, IReadOnlyDictionary<string, IReadOnlyList<string>>> LinksRaw(IReadOnlyList<NodePatch> nodes)
	{
		var map = new Dictionary<string, IReadOnlyDictionary<string, IReadOnlyList<string>>>(StringComparer.Ordinal);
		foreach (var p in nodes)
		{
			if (p.Links is not { Count: > 0 }) continue;
			var byKind = new Dictionary<string, IReadOnlyList<string>>(StringComparer.OrdinalIgnoreCase);
			foreach (var (kind, refs) in p.Links)
			{
				var vals = (refs ?? []).Where(r => !string.IsNullOrWhiteSpace(r)).ToList();
				if (vals.Count > 0) byKind[kind] = vals;
			}
			if (byKind.Count > 0) map[p.Key] = byKind;
		}
		return map;
	}

	// A pure verdict, re-raised as the exception the guard used to throw at this very spot: same
	// TYPE (load-bearing — NodeRejection.cs), same message, same indicted node key. This is the
	// ONLY glue between the engine's verdict contract and UpsertAsync's exception-driven partial
	// cascade: the engine judges, the service raises, and `ex.RejectedNode()` / TemporalStore.
	// Cascade / the atomic passthrough downstream stay bit-for-bit what they were.
	static Exception ToRefusal(MethodologyVerdict v) =>
		(v.Kind switch
		{
			VerdictKind.InvalidOperation => new InvalidOperationException(v.Message),
			_ => (Exception)new ArgumentException(v.Message),
		}).ForNode(v.Node);

	// Default status, assign/carry the stable NodeId (new = fresh, edit = keep, rename =
	// inherit from source), and validate status/transition — the single workflow point.
	// The workflow resolves through the runtime: definition-declared kinds from data,
	// everything else from the built-in presets exactly as before.
	// `reason` is the call-scoped RequiresReason payload (NodePatch.Reason) — never the body.
	static TaskNode ApplyWorkflow(MethodologyRuntime runtime, string? kindSlug, TaskNode node, Dictionary<string, TaskNode> prior, TasksActor actor, string? reason)
	{
		var type = node.Type.Length == 0 ? null : node.Type;
		var wf = runtime.For(kindSlug, type);
		// Materialize the resolved default type at WRITE time (spec quick-add-stores-default-
		// type): a single-FSM kind (every preset kind but Work — ideas/spec/intake/classic)
		// treats an empty type as its declared default for RESOLUTION (`wf` is non-null here
		// even though `type` is still null), but until now only READS re-derived that default
		// (RequireDefinitionLinks, below) — the STORED row (and so the UI) kept the empty
		// string the caller sent. Persist the same default the resolution already uses, so the
		// store/UI agree with it. Work and a definition-declared kind still demand an explicit
		// type (`wf` stays null on an empty type there — WorkflowEngine.Validate rejects the
		// write below, unchanged).
		if (type is null && wf is not null) type = runtime.DefaultType(kindSlug);
		if (type is not null) node = node with { Type = type };
		var n = node.Status.Length > 0 ? node : node with { Status = wf?.Initial ?? "Pending" };

		var current = prior.GetValueOrDefault(n.Key);
		var source = n.PrevKey is not null ? prior.GetValueOrDefault(n.PrevKey) : null;
		var nodeId = current?.NodeId is { Length: > 0 } cid ? cid
			: source?.NodeId is { Length: > 0 } sid ? sid
			: Guid.NewGuid().ToString("N");
		n = n with { NodeId = nodeId };

		var from = current?.Status ?? source?.Status;
		// Per-transition enforcement only (the global enforceApproval flag stays off): a
		// transition whose methodology declares EnforceApproval demands an approving actor.
		// RequiresReason is gated on the call-scoped `reason` field — never the node body.
		var res = WorkflowEngine.Validate(wf, runtime.KindName(kindSlug), runtime.ValidTypes(kindSlug),
			type, from, n.Status, actorCanApprove: actor.CanApprove, hasReason: !string.IsNullOrWhiteSpace(reason));
		if (!res.Ok) throw new ArgumentException(res.Error!).ForNode(n.Key);

		// A CLOSED NODE WAITS FOR NOBODY (card decision-pending-survives-closure). The owner's
		// decision flag is cleared IN THIS SAME REVISION — the one the status change already mints —
		// so a closure never costs a second revision and never leaves the decision queue holding a
		// node nothing can be decided about. It matters because `tasks_search` in QUERY mode
		// defaults to open+terminalok: a stale flag would keep surfacing a Done node from
		// `decisionPending:true` forever (the LISTING default is open, which is why the owner
		// digest never saw this — see OwnerDigestService.AwaitingAsync's own comment).
		// Terminality is read from the board's OWN FSM — `wf` is this node's type-resolved state
		// machine and Workflow.IsTerminal covers BOTH terminal kinds, terminalok AND terminalcancel
		// — never from a status SPELLING: `work` closes as Done/Cancelled, `intake` as
		// done/wontfix/duplicate, and a project-declared methodology spells its own. That is the
		// same authority OwnerDigestService.StatusKindMapAsync resolves through tasks_workflow,
		// taken here from the runtime this write path already holds instead of a second board read.
		// A NON-terminal transition is untouched: Review -> InProgress keeps the flag.
		if (n.DecisionPending && wf?.IsTerminal(n.Status) is true) n = n with { DecisionPending = false };
		// snooze-wakes-without-a-human: "a node that became terminal before its date loses the snooze
		// WITHOUT a wake". Done here, in the revision the closure already mints, on the same terminal
		// authority as the flag above; the daily job's own terminal sweep covers any other door.
		if (n.SnoozeUntil is not null && wf?.IsTerminal(n.Status) is true) n = n with { SnoozeUntil = null };
		return n;
	}

	// Persist the call-scoped `reason` field as an `artifact:reason` comment on EVERY applied
	// write of this node — birth, any transition (gated or not), or a plain field edit alike
	// (mcp-surface-naming-cleanup wave 3, defect class 4: a `reason` the caller sends must
	// either land or be refused, never vanish in silence). RequiresReason is untouched by this:
	// it still gates whether a GATED TRANSITION is allowed at all (WorkflowEngine.Validate /
	// hasReason, in ApplyWorkflow above) — it no longer gates whether a supplied reason gets
	// recorded. Best-effort post-write (same style as tags/partOf associations).
	async Task PersistReasonCommentsAsync(
		string projectKey, string board, IReadOnlyList<NodePatch> patches, TaskNode[] desired, CancellationToken ct)
	{
		foreach (var p in patches)
		{
			if (string.IsNullOrWhiteSpace(p.Reason)) continue;
			var d = desired.FirstOrDefault(n => string.Equals(n.Key, p.Key, StringComparison.Ordinal));
			if (d is null || d.NodeId.Length == 0) continue;

			var body = p.Reason.Trim();
			// Dedup: an idempotent retry of the identical write (or any resubmit that happens to
			// carry the same reason text back-to-back) must not fork a second identical comment.
			// Guard only against the MOST RECENT artifact:reason — a later write that genuinely
			// repeats the same text after other history in between (e.g. re-blocked twice for the
			// same cause) still lands, which is the honest read of "this write's reason".
			var existing = await _comments.ListForNodeAsync(projectKey, board, d.NodeId, ct);
			var lastReason = existing
				.Where(c => c.Tags.Contains("artifact:reason"))
				.OrderByDescending(c => c.Created)
				.FirstOrDefault();
			if (lastReason is not null && string.Equals(lastReason.Body, body, StringComparison.Ordinal)) continue;

			await _comments.AddAsync(projectKey, board, d.NodeId, parentId: null, author: "system",
				body: body, tags: ["artifact:reason"], ct);
		}
	}

	// Declarative immutable-field invariants (NodeId/type once set). The prior row is the
	// active node at this key, or — for a rename — at its PrevKey; null means a new node.
	static void ValidateChanges(TaskNode[] desired, Dictionary<string, TaskNode> prior)
	{
		foreach (var n in desired)
		{
			var old = prior.GetValueOrDefault(n.Key)
				?? (n.PrevKey is not null ? prior.GetValueOrDefault(n.PrevKey) : null);
			var result = ChangeValidator.Validate(new EntityChange<TaskNode>(old, n));
			if (!result.IsValid)
				throw new ArgumentException(result.Errors[0].ErrorMessage).ForNode(n.Key);
		}
	}

	// The methodology engine's IO-free input, assembled ONCE per upsert (methodology-engine-
	// extraction, slice 3). Every fetch here used to sit INSIDE a guard or a resolver, re-run per
	// pass of the retry loop and, for the edge/comment reads, per node:
	//   ResolveSpecRefs      — a connection + a spec-board query
	//   ResolveIdeaRefs      — _boards.ListAsync + a connection + a query per slug ref
	//   ValidateLinkTargets  — BuildNodeIndexAsync (_boards.ListAsync + a scan per board)
	//   RequireBlockers      — _relations.ListAsync per Blocked node
	//   RequirePrecondition  — _comments.ListForNodeAsync per gated node
	//   the delete guard     — _relations.ListAsync + a connection per deleted node
	// They are now one board list, one node scan, one relation query and (only for a kind that
	// gates on artifacts) one comment query — shared by all of them, for every pass.
	//
	// LAZINESS IS PART OF THE PARITY, not an optimization on top of it: each of those reads was
	// guarded by an early return (no refs -> no index; not a work kind -> no edges), so a plain
	// upsert paid for none of them. The `needs*` predicates below reproduce exactly those gates
	// from data that does NOT narrow across the retry loop — the patches AS SUBMITTED and `prior`
	// — so the context is stable even though it is cheap.
	//
	// THE INVARIANT, and it is load-bearing: this method reads `nodes` (the patches AS SUBMITTED)
	// and `prior`, and NEVER `live` or `desired`. Those two are the loop's working set — each pass
	// that indicts a node drops it, so a context sourced from them would shrink underneath a
	// decision that claims to be prefetched ONCE, and pass 2 would judge a smaller world than pass
	// 1. The `needs*` gates below are batch-WIDE booleans, so this is not a style preference: gate
	// on `live` and a patch that dropped can take a survivor's prefetched data down with it, with
	// no error anywhere — the call reports `applied:true` and a verdict that was never earned. The
	// delete path shows it plainly: `live` is the UPSERTS, so deletes are not in it at all, and a
	// context built from `live` hands the delete guard an empty child map and orphans a subtree in
	// silence. EngineContextStabilityTests (tests/PetBox.Tests/Tasks) stands on exactly that seam —
	// a partial batch that both spends a retry pass and carries a guarded delete. If you are here
	// to make this cheaper, narrow the CONTENT of a fetch (fewer ids, fewer columns); never narrow
	// the SET of patches it is derived from.
	async Task<MethodologyEngineContext> BuildEngineContextAsync(
		string projectKey, TaskBoardMeta meta, string board, MethodologyRuntime runtime, string? kindSlug,
		IReadOnlyList<NodePatch> nodes, Dictionary<string, TaskNode> prior, CancellationToken ct)
	{
		var upserts = nodes.Where(p => !p.Deleted).ToList();
		var deletes = nodes.Where(p => p.Deleted).ToList();

		// The node index + the board list serve the generic links resolution and the link-target
		// guard alike; both are dead unless the batch carries a `links` field (the blockedBy sugar
		// resolves same-board off prior, needing neither), which is precisely when the old code
		// built the index at all.
		var needsIndex = upserts.Any(p => p.Links is { Count: > 0 });
		IReadOnlyDictionary<string, NodeIndexEntry> nodeIndex = new Dictionary<string, NodeIndexEntry>(StringComparer.Ordinal);
		IReadOnlyList<EngineBoard> boards = [];
		if (needsIndex)
		{
			var metas = await _boards.ListAsync(projectKey, ct);
			boards = metas.Select(b => new EngineBoard(b.Name, b.Kind, b.MethodologyInstance ?? "", b.ClosedAt != null)).ToList();
			nodeIndex = (await BuildNodeIndexAsync(projectKey, ct))
				.ToDictionary(kv => kv.Key, kv => new NodeIndexEntry(kv.Key, kv.Value.Board, kv.Value.BoardKind, kv.Value.Slug, kv.Value.Status, kv.Value.Type), StringComparer.Ordinal);
		}

		// Edge prefetch, ONE query for both consumers. The blocker invariant only fires on a kind
		// that declares a blocking gate (methodology-blocks-gate-data — was IsWorkKind); the
		// delete guard only fires when something is deleted. A node born in this call has a fresh
		// NodeId and no edges, so only rows that ALREADY exist can contribute — the ids come
		// from `prior` (via the patch key and, for a rename, its PrevKey), which the loop never narrows.
		var blockerIds = runtime.BlocksGate(kindSlug) is not null ? PriorNodeIds(upserts, prior) : [];
		var deleteIds = PriorNodeIds(deletes, prior);
		var blockerEdges = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
		var partOfChildren = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
		var edgeIds = blockerIds.Concat(deleteIds).ToHashSet(StringComparer.Ordinal);
		if (edgeIds.Count > 0)
		{
			var edges = await _relations.ListForNodesAsync(projectKey, edgeIds, ct);
			foreach (var id in blockerIds)
			{
				var into = edges.Where(e => e.Kind == "blocks" && string.Equals(e.ToNodeId, id, StringComparison.Ordinal))
					.Select(e => e.FromNodeId).ToList();
				if (into.Count > 0) blockerEdges[id] = into;
			}
			// part_of children, then ONE liveness query for all of them at once: a child edge whose
			// own row is already gone would dangle nothing (ActivePartOfChildrenAsync's rule —
			// terminal-status children still count, they are active rows).
			var childrenOf = deleteIds.ToDictionary(id => id,
				id => edges.Where(e => e.Kind == "part_of" && string.Equals(e.ToNodeId, id, StringComparison.Ordinal))
					.Select(e => e.FromNodeId).ToList(), StringComparer.Ordinal);
			var allChildren = childrenOf.Values.SelectMany(x => x).Distinct(StringComparer.Ordinal).ToList();
			if (allChildren.Count > 0)
			{
				using var ctx = _boards.NewEnsuredConnection(projectKey);
				var alive = ctx.TaskNodes.Where(n => n.ActiveTo == null && allChildren.Contains(n.NodeId))
					.Select(n => n.NodeId).ToList().ToHashSet(StringComparer.Ordinal);
				foreach (var (id, kids) in childrenOf)
				{
					var live = kids.Where(alive.Contains).ToList();
					if (live.Count > 0) partOfChildren[id] = live;
				}
			}
		}

		// The artifact gate reads comment tags. The ENGINE declares whether this kind can gate at
		// all (GuardEngine.NeedsCommentTags — pure runtime data); only then does the service pay,
		// and then for the whole board in one pass instead of a read per gated node mid-decision.
		var commentTags = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
		if (upserts.Count > 0 && GuardEngine.NeedsCommentTags(runtime, kindSlug))
			foreach (var g in await _comments.ListForBoardAsync(projectKey, board, ct))
				commentTags[g.Key] = g.SelectMany(c => c.Tags).ToList();

		return new MethodologyEngineContext(
			runtime, kindSlug, board, meta.Name, meta.WiredBoard, meta.MethodologyInstance ?? "",
			nodeIndex, boards, blockerEdges, partOfChildren, commentTags);
	}

	// The already-active NodeIds these patches address (a rename addresses its source row) —
	// the only ids an edge of THIS batch's world can already point at.
	static List<string> PriorNodeIds(IReadOnlyList<NodePatch> patches, Dictionary<string, TaskNode> prior)
	{
		var ids = new List<string>();
		foreach (var p in patches)
		{
			var row = prior.GetValueOrDefault(p.Key) ?? (p.PrevKey is not null ? prior.GetValueOrDefault(p.PrevKey) : null);
			if (row is { NodeId.Length: > 0 } && !ids.Contains(row.NodeId, StringComparer.Ordinal)) ids.Add(row.NodeId);
		}
		return ids;
	}

	// Create the relation edges the engine RESOLVED, after the upsert applies. Each ResolvedLink
	// carries its own kind, target NodeId and orientation (WriterIsFrom) — so the once-hardcoded
	// task_spec/blocks/idea_spec calls collapse into one generic sweep over every declared/builtin
	// link the batch expressed. Idempotent (RelationStore.CreateAsync returns an identical edge).
	async Task LinkRefsAsync(string projectKey, TaskNode[] desired, IReadOnlyList<ResolvedLink> links, CancellationToken ct)
	{
		if (links.Count == 0) return;
		var byKey = desired.ToDictionary(n => n.Key, n => n.NodeId, StringComparer.Ordinal);
		foreach (var link in links)
			if (byKey.TryGetValue(link.WriterKey, out var nid) && nid.Length > 0)
			{
				var (from, to) = link.WriterIsFrom ? (nid, link.TargetNodeId) : (link.TargetNodeId, nid);
				await _relations.CreateAsync(projectKey, link.Kind, from, to, ct);
			}
	}

	// Active (ValidTo == null) commits for a whole board, nodeId -> sorted sha list.
	static async Task<Dictionary<string, List<string>>> BoardCommitsAsync(TasksDb ctx, string board, CancellationToken ct)
	{
		var rows = await ctx.TaskNodeCommits.Where(c => c.Board == board && c.ValidTo == null)
			.Select(c => new { c.NodeId, c.Sha }).ToListAsync(ct);
		return rows.GroupBy(r => r.NodeId, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => g.Select(x => x.Sha).OrderBy(s => s, StringComparer.Ordinal).ToList(), StringComparer.Ordinal);
	}

	// Active provenance sessions for a whole board, nodeId -> sorted session list. Mirrors
	// BoardCommitsAsync: one board-wide read, grouped in memory — never a query per node.
	static async Task<Dictionary<string, List<string>>> BoardOriginSessionsAsync(TasksDb ctx, string board, CancellationToken ct)
	{
		var rows = await ctx.TaskNodeOriginSessions.Where(o => o.Board == board)
			.Select(o => new { o.NodeId, o.SessionId }).ToListAsync(ct);
		return rows.GroupBy(r => r.NodeId, StringComparer.Ordinal)
			.ToDictionary(g => g.Key, g => g.Select(x => x.SessionId).OrderBy(v => v, StringComparer.Ordinal).ToList(), StringComparer.Ordinal);
	}

	// Populate TaskNode.Commits (the NotColumn enrichment field) for an echo batch so the
	// write-ack / delta projection carries a node's attached commits.
	static async Task<IReadOnlyList<TaskNode>> AttachCommitsAsync(TasksDb ctx, string board, IReadOnlyList<TaskNode> nodes, CancellationToken ct)
	{
		if (nodes.Count == 0) return nodes;
		var byNode = await BoardCommitsAsync(ctx, board, ct);
		return nodes.Select(n => n with { Commits = byNode.TryGetValue(n.NodeId, out var cs) ? cs : [] }).ToList();
	}

	// nodeId -> its active commit set (reverse lookup + attach helper), read on ctx.
	static async Task<HashSet<string>> NodesCarryingCommitAsync(TasksDb ctx, string commit, CancellationToken ct)
	{
		var v = (commit ?? "").Trim().ToLowerInvariant();
		if (v.Length == 0) return [];
		// EXACT match always; PREFIX match on a stored full sha only when the query is a >=7
		// hex short id (a short query finds the long commit — spec: prefix match on stored value).
		var prefixable = v.Length >= 7 && v.All(Uri.IsHexDigit);
		var rows = await ctx.TaskNodeCommits
			.Where(c => c.ValidTo == null && (c.Sha == v || (prefixable && c.Sha.StartsWith(v))))
			.Select(c => c.NodeId).ToListAsync(ct);
		return rows.ToHashSet(StringComparer.Ordinal);
	}

	// Leaving the kind's blocking-gate status (MethodologyKindDef.BlocksGate, spec
	// methodology-blocks-gate-data) manually closes the active `blocks` edges into the node
	// (history kept — no status forced on the blocker). Kept IMPERATIVE, deliberately NOT folded
	// into the declared Effects list (MethodologyRuntime.Effects(kindSlug) resolves WHOLE-OBJECT:
	// a real quartet-provisioned project materialized `work`'s Effects verbatim before this field
	// existed, so an entry added to the WorkKind PRESET would silently never reach it — see the
	// comment on MethodologyPresets.WorkKind.Effects). Only the STATUS literal is now data
	// (gate.Status, via the SAME field-level-merged BlocksGate resolver RequireBlockers uses) —
	// was the hardcoded literal "Blocked".
	async Task CloseBlocksOnLeaveAsync(
		string projectKey, MethodologyRuntime runtime, string? kindSlug,
		TaskNode[] desired, Dictionary<string, TaskNode> prior, CancellationToken ct)
	{
		if (runtime.BlocksGate(kindSlug) is not { } gate) return;
		foreach (var n in desired)
		{
			var wasGated = prior.TryGetValue(n.Key, out var cur) && string.Equals(cur.Status, gate.Status, StringComparison.OrdinalIgnoreCase);
			if (!wasGated || string.Equals(n.Status, gate.Status, StringComparison.OrdinalIgnoreCase)) continue;
			foreach (var e in (await _relations.ListAsync(projectKey, n.NodeId, "to", ct: ct)).Where(e => e.Kind == "blocks"))
				await _relations.CloseAsync(projectKey, "blocks", e.FromNodeId, e.ToNodeId, ct);
		}
	}

	// The automatic half of observation promotion (work observation-edges-promote-and-nail): an
	// obligation (the work/ideas node a promoted observation points at via the
	// observation_obligation edge — MethodologyPresets.ObservationObligationLinkKind) reaching a
	// terminal status on the NORMAL tasks_upsert path — no separate tool call — closes the loop:
	//   - terminalOK (Done/accepted/…)      -> the observation moves promoted -> fixed, and its
	//     observation_signal row is stamped FixedByNodeId/FixedAt (the obligation that fixed it).
	//   - terminalCANCEL (Cancelled/rejected) -> the observation moves promoted -> seen (the
	//     problem wasn't fixed, it was abandoned — it stays open for another attempt), no
	//     FixedByNodeId stamp.
	// Kept IMPERATIVE, deliberately NOT a declared Effects entry on WorkKind/IdeasKind — the SAME
	// reason CloseBlocksOnLeaveAsync just above stays imperative: MethodologyRuntime.Effects
	// resolves WHOLE-OBJECT per kind, and this edge is not scoped to any one kind's Effects list
	// (an obligation may be a work OR an ideas node) nor to any single methodology instance (the
	// `observations` board lives outside every instance). Runs for EVERY board's upsert (any kind
	// can in principle be promoted-into), gated entirely by the presence of an incoming
	// observation_obligation edge — cheap to skip when there is none (RunTransitionEffectsAsync's
	// own Effects.Count==0 short-circuit doesn't apply here since this isn't Effects-data-driven).
	// Reuses TaskTransitionEffects.SetActiveNodeStatusAsync (the same system-write primitive the
	// Done/delete effects use) for the actual status mutation — no FSM guard check, a system
	// action — gated by the observation's OWN current status via the `pick` callback: only a node
	// currently `promoted` is touched, so this can never clobber a `fixed`/`declined`/`seen`
	// observation (isTerminal already excludes fixed/declined; the explicit status check also
	// excludes seen, matching "return to seen" being a no-op once already there).
	//
	// TWO runtimes, deliberately: `runtime`/`kindSlug` (the OBLIGATION board's, as they arrived in
	// UpsertAsync) classify the obligation's NEW status, and the observations board's OWN runtime —
	// re-resolved here, exactly as RecordObservationRecurrenceAsync already does — classifies the
	// OBSERVATION's. Passing the obligation's runtime through to SetActiveNodeStatusAsync was a live
	// defect (found on 2f89092 by an end-to-end sweep): the `observations` board lives in the
	// project's `$utility` world, OUTSIDE every methodology instance, so an instance runtime holds no
	// `observation` kind and falls back to a project-wide SLUG scan — where an unrelated kind that
	// happens to own the same slug answers instead. On `$system` that is the wiki kind, whose
	// `promoted` means "promoted to /doc" and is TERMINALOK; the observation's `promoted` read back
	// as terminal, `isTerminal` short-circuited the pick, and the fix never nailed the observation.
	// Resolved ONCE per call and only once an edge is actually in hand, so the no-observation upsert
	// (the overwhelming majority) still costs nothing.
	async Task SyncObservationOnObligationTerminalAsync(
		string projectKey, MethodologyRuntime runtime, string? kindSlug,
		TaskNode[] desired, Dictionary<string, TaskNode> prior, CancellationToken ct)
	{
		MethodologyRuntime? observationRuntime = null;
		foreach (var n in desired)
		{
			if (n.NodeId.Length == 0) continue;
			var cur = prior.GetValueOrDefault(n.Key) ?? (n.PrevKey is not null ? prior.GetValueOrDefault(n.PrevKey) : null);
			var statusChanged = cur is null || !string.Equals(cur.Status, n.Status, StringComparison.OrdinalIgnoreCase);
			if (!statusChanged) continue;
			var newKind = runtime.StatusKindOf(kindSlug, n.Status);
			if (newKind is not (StatusKind.TerminalOk or StatusKind.TerminalCancel)) continue;
			var fixedNow = newKind == StatusKind.TerminalOk;

			var incoming = (await _relations.ListAsync(projectKey, n.NodeId, "to", ct: ct))
				.Where(e => string.Equals(e.Kind, MethodologyPresets.ObservationObligationLinkKind, StringComparison.OrdinalIgnoreCase));
			foreach (var edge in incoming)
			{
				var observationId = edge.FromNodeId;
				var applied = false;
				observationRuntime ??= await GetRuntimeForBoardAsync(projectKey, SystemBoards.Observations, ct);
				await _effects.SetActiveNodeStatusAsync(projectKey, observationId, observationRuntime,
					(_, obsNode, isTerminal, _) =>
					{
						if (isTerminal || !string.Equals(obsNode.Status, "promoted", StringComparison.OrdinalIgnoreCase))
							return null;
						applied = true;
						return fixedNow ? "fixed" : "seen";
					}, ct);
				if (applied && fixedNow)
					await RecordObservationFixedAsync(projectKey, observationId, n.NodeId, ct);
			}
		}
	}

	// Stamp observation_signal.FixedByNodeId/FixedAt (M024) — the counterpart write to the status
	// move SyncObservationOnObligationTerminalAsync just made. No-op-safe when no
	// IObservationSignalStore was wired, same posture as RecordObservationRecurrenceAsync.
	Task RecordObservationFixedAsync(string projectKey, string observationNodeId, string fixedByNodeId, CancellationToken ct) =>
		_observationSignals?.MarkFixedAsync(projectKey, observationNodeId, fixedByNodeId, ct) ?? Task.CompletedTask;

	// Attach a `seen` observation to an EXISTING obligation (work
	// observation-promote-to-existing-obligation) — the attach half of
	// tasks_observation_promote; creating a NEW obligation stays the caller's ordinary
	// upsert + this same observation patch, exactly as the MCP tool's create mode does.
	// This lives HERE, not in the MCP layer, because classifying the existing node's status
	// and stamping the fix are TasksService-private: the classification runs under the
	// OBLIGATION board's own runtime (RuntimeForBoardAsync + its meta.Kind, the same pair
	// UpsertAsync hands SyncObservationOnObligationTerminalAsync), while the observation's
	// own move is classified/applied under the OBSERVATIONS board's runtime — the two-
	// runtime lesson from the comment above SyncObservationOnObligationTerminalAsync.
	// Every refusal below fires BEFORE any write, so a refused attach leaves no edge and
	// the observation untouched in `seen`.
	public async Task<ObservationObligationAttachView> AttachObservationObligationAsync(
		string projectKey, string observation, string existingObligation, string? sessionId = null, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(existingObligation))
			throw new ArgumentException("existingObligation is required — pass the slug or 32-hex NodeId of an existing node to attach the observation to");

		var obs = await GetNodeOnBoardAsync(projectKey, SystemBoards.Observations, observation, ct: ct);
		if (!string.Equals(obs.Node.Status, "seen", StringComparison.OrdinalIgnoreCase))
			throw new ArgumentException(
				$"observation '{obs.Node.Key}' is in status '{obs.Node.Status}', not 'seen' — only a freshly-seen observation can be promoted");

		var obligationNodeId = await ResolveNodeRefAsync(projectKey, existingObligation.Trim(), ct: ct);
		var obligation = await GetNodeAsync(projectKey, obligationNodeId, ct)
			?? throw new ArgumentException($"existingObligation '{existingObligation}' not found in project '{projectKey}' — pass a slug or 32-hex NodeId of an existing node");
		if (string.Equals(obligation.Node.NodeId, obs.Node.NodeId, StringComparison.Ordinal))
			throw new ArgumentException(
				$"existingObligation '{existingObligation}' is the observation itself ('{obs.Node.Key}') — an observation cannot be its own obligation");
		if (SystemBoards.IsSystem(obligation.Board))
			throw new ArgumentException(
				$"existingObligation '{obligation.Node.Key}' is on system board '{obligation.Board}' — an observation cannot be attached to a node on a system board as its obligation");

		var meta = (await _boards.FindAsync(projectKey, obligation.Board, ct))!;
		var obligationRuntime = await RuntimeForBoardAsync(projectKey, meta, ct);
		var statusKind = obligationRuntime.StatusKindOf(meta.Kind, obligation.Node.Status) ?? StatusKind.Open;
		if (statusKind == StatusKind.TerminalCancel)
			throw new ArgumentException(
				$"existingObligation '{obligation.Node.Key}' ({obligation.Node.NodeId}) is already in terminal-cancel status '{obligation.Node.Status}' on board '{obligation.Board}' — it can never fix the observation, so nothing was written: the observation stays '{obs.Node.Status}' with no observation_obligation edge. Attach an open or terminal-ok node instead");

		// The same observation patch create-mode writes (status + typed link through the
		// ordinary upsert path). Idempotent on the incident shape — an observation_obligation
		// edge made earlier via relations_create to this same node is found, not duplicated,
		// by LinkRefsAsync's CreateAsync.
		var promoted = await UpsertAsync(projectKey, SystemBoards.Observations,
		[
			new NodePatch
			{
				Key = obs.Node.Key,
				Version = obs.Node.Version,
				Status = "promoted",
				Links = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
				{
					[MethodologyPresets.ObservationObligationLinkKind] = [obligation.Node.NodeId],
				},
			},
		], sessionId: sessionId, ct: ct);
		if (!promoted.Result.Applied)
			throw new InvalidOperationException(
				$"could not attach observation '{obs.Node.Key}' to existing obligation '{obligation.Node.Key}' ({obligation.Node.NodeId}): "
				+ (promoted.Result.Conflicts.Count > 0
					? string.Join("; ", promoted.Result.Conflicts.Select(c => $"{c.Key}: {c.Reason}"))
					: "the write did not apply"));

		if (statusKind == StatusKind.TerminalOk)
		{
			// Already fixed by this node — the FSM has no seen -> fixed edge, so the move
			// lands as promoted (just written above) -> fixed through the same system-write
			// primitive the terminal hook uses, never parked at `promoted`. The incident
			// shape (edge pre-created via relations_create, observation still `seen`, node
			// already Done) completes here too: the Upsert above just performed the
			// seen -> promoted half of the same two-step move.
			var observationRuntime = await GetRuntimeForBoardAsync(projectKey, SystemBoards.Observations, ct);
			var applied = false;
			await _effects.SetActiveNodeStatusAsync(projectKey, obs.Node.NodeId, observationRuntime,
				(_, obsNode, isTerminal, _) =>
				{
					if (isTerminal || !string.Equals(obsNode.Status, "promoted", StringComparison.OrdinalIgnoreCase))
						return null;
					applied = true;
					return "fixed";
				}, ct);
			if (!applied)
				throw new InvalidOperationException(
					$"attached observation '{obs.Node.Key}' to already-terminal-ok obligation '{obligation.Node.Key}' ({obligation.Node.NodeId}) and moved it to 'promoted', but could not move it on to 'fixed'. "
					+ "The observation_obligation edge is already live — move the observation to 'fixed' with tasks_upsert on the observations board.");
			await RecordObservationFixedAsync(projectKey, obs.Node.NodeId, obligation.Node.NodeId, ct);
		}
		// Open obligation: the observation parks at `promoted` and the existing
		// SyncObservationOnObligationTerminalAsync hook fires when it later goes terminal.

		var observationAfter = await GetNodeAsync(projectKey, obs.Node.NodeId, ct)
			?? throw new InvalidOperationException($"observation '{obs.Node.Key}' ({obs.Node.NodeId}) vanished after being attached to '{obligation.Node.Key}'");
		var obligationAfter = await GetNodeAsync(projectKey, obligation.Node.NodeId, ct) ?? obligation;
		return new ObservationObligationAttachView(observationAfter, obligationAfter);
	}

	// TaskNode -> NodeState (methodology-engine-extraction, slice 2, condition 4): the IO-side
	// half of the mapping. TaskNode can't cross into PetBox.Tasks.Engine (linq2db-bound); this
	// projects onto the five fields the guards actually branch on. This is where UpsertAsync's
	// desired/prior TaskNode rows turn into the engine's input: the guards themselves now live in
	// GuardEngine and never see a linq2db type.
	static NodeState ToNodeState(TaskNode n) => new(n.Key, n.PrevKey, n.NodeId, n.Status, n.Type);

	// Active node key -> chain of prior keys it was renamed from.
	static Dictionary<string, List<string>> BuildLineage(List<TaskNode> all)
	{
		var edge = new Dictionary<string, string>(StringComparer.Ordinal);
		foreach (var g in all.GroupBy(n => n.Key, StringComparer.Ordinal))
		{
			var birth = g.OrderBy(n => n.Version).First();
			if (!string.IsNullOrEmpty(birth.PrevKey))
				edge[g.Key] = birth.PrevKey!;
		}

		var result = new Dictionary<string, List<string>>(StringComparer.Ordinal);
		foreach (var key in edge.Keys)
		{
			var chain = new List<string>();
			var cur = key;
			var guard = 0;
			while (edge.TryGetValue(cur, out var prev) && guard++ < 1000)
			{
				chain.Add(prev);
				cur = prev;
			}
			result[key] = chain;
		}
		return result;
	}

	// ---- UI quick-add ----

	public async Task QuickAddAsync(string projectKey, string board, string name, string? body, long priority, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(name)) return;

		// Status/type must fit the board's kind — a cold "Pending" is invalid on kinded
		// boards (ideas/spec/intake). One convention for preset and definition kinds alike:
		// quick-add writes the kind's DEFAULT TYPE (first type of the first block — ideas→
		// idea, spec→spec, intake→issue, simple→task) in that workflow's initial status.
		var meta = await _boards.FindAsync(projectKey, board, ct)
			?? throw new InvalidOperationException($"task board '{board}' not found in project '{projectKey}'");
		var runtime = await RuntimeForBoardAsync(projectKey, meta, ct);
		var type = runtime.DefaultType(meta.Kind);
		var status = runtime.For(meta.Kind, type)?.Initial ?? "Pending";

		var key = GenKey(name);
		using var ctx = _boards.NewEnsuredConnection(projectKey);
		// Assign a stable NodeId so the node can be linked (relations/specRef) later.
		await TemporalStore.UpsertAsync(ctx, new[]
		{
			new TaskNode { Board = board, Key = key, NodeId = Guid.NewGuid().ToString("N"), Version = 0, Status = status, Type = type, Name = name.Trim(), Body = body?.Trim() ?? string.Empty, Priority = priority },
		}, partition: n => n.Board == board, ct: ct);
		await _boards.TouchAsync(projectKey, board, ct);
	}

	static string GenKey(string name)
	{
		var ascii = Regex.Replace(name.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
		if (ascii.Length == 0 || !char.IsLetter(ascii[0])) ascii = "task-" + ascii;
		ascii = ascii.Trim('-');
		if (ascii.Length > 32) ascii = ascii[..32].Trim('-');
		return $"{ascii}-{Guid.NewGuid():N}"[..(Math.Min(ascii.Length, 32) + 7)];
	}

	// ---- system: petbox_report_issue ----

	// `reporter` is the RESOLVED reporting project (ModuleMcp.DefaultProjectOf: the key's `project`
	// claim, or a "*" key's `project_default`) — never the raw claim, because "*" is not an identity.
	// It is recorded as a `reporter:<project>` TAG here rather than only as the trailing body line the
	// adapter composes: petbox_report_issue_status filters on it, and a filter over prose is a filter
	// over something a maintainer's edit can reflow. The tag write lives in THIS method and not in
	// ReportTools because this path goes straight to TemporalStore and never touches the tag machinery
	// — an adapter cannot reach it. null (a "*" key with no default) files the report untagged: the
	// write must never fail for want of an identity, and the read side refuses that key explicitly
	// instead of silently showing it everyone's reports.
	public async Task<string> ReportIssueAsync(string project, string board, string title, string body, string? reporter = null, CancellationToken ct = default)
	{
		if (string.IsNullOrWhiteSpace(title)) throw new ArgumentException("title is required");
		var key = IssueSlug(title);
		// Assign a stable NodeId here: this path writes straight to TemporalStore and skips
		// ApplyWorkflow (the usual NodeId-assignment point), so without this the row lands with
		// an empty NodeId and the /tasks/{board}/{slug} permalink 404s (slug→NodeId→GetNode).
		var nodeId = Guid.NewGuid().ToString("N");
		await _boards.EnsureAsync(project, board, ct); // auto-create the triage board on first report
		using var ctx = _boards.NewEnsuredConnection(project);
		var r = await TemporalStore.UpsertAsync(ctx, new[]
		{
			// The issues board is a `simple` board → its preset vocab (Todo|InProgress|…), not the
			// intake `reported`. Type `issue` is in the simple type set.
			new TaskNode { Board = board, Key = key, NodeId = nodeId, Version = 0, Status = "Todo", Type = "issue", Name = title.Trim(), Body = body, Priority = 0 },
		}, partition: n => n.Board == board, ct: ct);
		if (r.Applied)
		{
			// enforceNamespaces:false — `client-issues` is a `simple` board (no tag axes), so its tags
			// are free-form and `reporter:` needs no vocabulary entry. Only after the node actually
			// landed: on a no-op upsert `nodeId` names a row that was never written.
			if (!string.IsNullOrWhiteSpace(reporter))
				await _tags.SetAsync(project, board, nodeId, [$"reporter:{reporter.Trim()}"], enforceNamespaces: false, ct: ct);
			await _boards.TouchAsync(project, board, ct);
		}
		return key;
	}

	// ---- search seam: Class-A FTS tag refresh + lexical backfill ----

	// Re-index this batch's OPEN nodes with their now-current tags. The in-tx write (onWithinTx in
	// UpsertAsync) already committed content + membership transactionally with pre-upsert tags; this
	// post-commit pass reflects SetTagsAsync into the FTS Tags column. Targeted (not a wholesale
	// board rebuild) so it only re-writes the changed nodes and never empties the board's index.
	static async Task RefreshFtsTagsAsync(TasksDb ctx, string projectKey, string board, IReadOnlyList<TaskNode> desired, MethodologyRuntime runtime, CancellationToken ct)
	{
		var open = desired.Where(n => TasksSearchDocs.IsIndexable(n, runtime)).ToList();
		if (open.Count == 0) return;
		var tags = await NodeTagsAsync(ctx, board, open.Select(n => n.NodeId), ct);
		var fts = new SqliteFtsIndex(() => ctx);
		using var tx = await ctx.BeginTransactionAsync(ct);
		try
		{
			foreach (var n in open)
				await fts.IndexAsync(ctx, TasksSearchDocs.ToDoc(n, projectKey, tags.GetValueOrDefault(n.NodeId, [])), ct);
			await tx.CommitAsync(ct);
		}
		catch
		{
			await tx.RollbackAsync(ct);
			throw;
		}
	}

	// Lexical backfill, VERSION-gated (reindex-as-first-class-mechanism): the guard is
	// TasksSearchDocs.LexicalProjectionVersion against a marker stored in search_cursor, not
	// "search_fts has any row" — that old guard could never re-fire once a file had ANY row, so a
	// ToDoc/CommentToDoc shape change (e.g. the slug joining the indexed text) needed an
	// empty-the-table migration to reach already-populated files (M015_SlugInLexicalText, now
	// gone — this gate IS the mechanism that migration was standing in for). Nodes and comments
	// share ONE marker: both projections live in TasksSearchDocs, so one version bump rebuilds
	// both in the same pass. Re-running IndexAsync for a doc that's already current is a no-op
	// cost (SqliteFtsIndex deletes-then-inserts per id), so this is safe to call every search —
	// the version read is a single indexed row lookup, cheaper than the old COUNT(*) scan.
	static async Task EnsureLexicalBackfillAsync(TasksDb ctx, string scope, MethodologyRuntime runtime, CancellationToken ct)
	{
		if (await LexicalVersionAsync(ctx, ct) >= TasksSearchDocs.LexicalProjectionVersion) return;

		var open = ctx.TaskNodes.Where(n => n.ActiveTo == null).ToList()
			.Where(n => TasksSearchDocs.IsIndexable(n, runtime)).ToList();
		var tagsByNode = (await ctx.GetTable<NodeTag>().Where(t => t.ValidTo == null)
				.Select(t => new { t.NodeId, t.Tag }).ToListAsync(ct))
			.GroupBy(r => r.NodeId).ToDictionary(g => g.Key, g => g.Select(x => x.Tag).ToList());

		var indexableIds = open.Select(n => n.NodeId).ToHashSet(StringComparer.Ordinal);
		var comments = (await ctx.GetTable<CommentRow>().Where(c => c.ActiveTo == null).ToListAsync(ct))
			.Where(c => indexableIds.Contains(c.NodeId)).ToList();

		var fts = new SqliteFtsIndex(() => ctx);
		using var tx = await ctx.BeginTransactionAsync(ct);
		try
		{
			foreach (var n in open)
				await fts.IndexAsync(ctx, TasksSearchDocs.ToDoc(n, scope, tagsByNode.GetValueOrDefault(n.NodeId, [])), ct);
			foreach (var c in comments)
				await fts.IndexAsync(ctx, TasksSearchDocs.CommentToDoc(c, scope), ct);
			await SetLexicalVersionAsync(ctx, TasksSearchDocs.LexicalProjectionVersion, ct);
			await tx.CommitAsync(ct);
		}
		catch
		{
			await tx.RollbackAsync(ct);
			throw;
		}
	}

	static async Task<long> LexicalVersionAsync(TasksDb ctx, CancellationToken ct) =>
		await ctx.GetTable<LexicalCursorRow>().Where(r => r.IndexName == TasksCursors.Lexical)
			.Select(r => (long?)r.Version).FirstOrDefaultAsync(ct) ?? 0;

	static Task<int> SetLexicalVersionAsync(TasksDb ctx, long version, CancellationToken ct) =>
		ctx.InsertOrReplaceAsync(new LexicalCursorRow { IndexName = TasksCursors.Lexical, Version = version }, token: ct);

	// Meta backfill, VERSION-gated (search-index-authority) — the reference-layer twin of
	// EnsureLexicalBackfillAsync: rebuild search_meta from the ToMetaDoc projection when this file's
	// stored version is behind TasksSearchDocs.MetaProjectionVersion (a fresh, empty table reads as 0).
	// Membership is IsIndexable (every identity-bearing node, terminal or not), the SAME set the write
	// path and the FTS floor index — so the two authorities agree. StatusKind is classified project-wide
	// (kindSlug: null): the backfill walks all boards' nodes on one project runtime without a board→kind
	// map, and the next per-board write re-projects the node with precise per-board classification, so
	// any difference self-heals. Comments carry no facets and are not part of the reference layer.
	static async Task EnsureMetaBackfillAsync(TasksDb ctx, string scope, MethodologyRuntime runtime, CancellationToken ct)
	{
		if (await MetaVersionAsync(ctx, ct) >= TasksSearchDocs.MetaProjectionVersion) return;

		var indexed = ctx.TaskNodes.Where(n => n.ActiveTo == null).ToList()
			.Where(n => TasksSearchDocs.IsIndexable(n, runtime)).ToList();

		using var tx = await ctx.BeginTransactionAsync(ct);
		try
		{
			foreach (var n in indexed)
				await SqliteMetaIndex.IndexAsync(ctx, TasksSearchDocs.ToMetaDoc(n, scope, runtime, kindSlug: null), ct);
			await SetMetaVersionAsync(ctx, TasksSearchDocs.MetaProjectionVersion, ct);
			await tx.CommitAsync(ct);
		}
		catch
		{
			await tx.RollbackAsync(ct);
			throw;
		}
	}

	static async Task<long> MetaVersionAsync(TasksDb ctx, CancellationToken ct) =>
		await ctx.GetTable<LexicalCursorRow>().Where(r => r.IndexName == TasksCursors.Meta)
			.Select(r => (long?)r.Version).FirstOrDefaultAsync(ct) ?? 0;

	static Task<int> SetMetaVersionAsync(TasksDb ctx, long version, CancellationToken ct) =>
		ctx.InsertOrReplaceAsync(new LexicalCursorRow { IndexName = TasksCursors.Meta, Version = version }, token: ct);

	[LinqToDB.Mapping.Table("search_cursor")]
	sealed class LexicalCursorRow
	{
		[LinqToDB.Mapping.Column, LinqToDB.Mapping.PrimaryKey] public string IndexName { get; set; } = string.Empty;
		[LinqToDB.Mapping.Column] public long Version { get; set; }
	}

	// Active (ValidTo == null) tags for the given nodes on a board, read on the supplied connection.
	static async Task<Dictionary<string, List<string>>> NodeTagsAsync(DataConnection db, string board, IEnumerable<string> nodeIds, CancellationToken ct)
	{
		var ids = nodeIds.Distinct().ToList();
		if (ids.Count == 0) return [];
		var rows = await db.GetTable<NodeTag>()
			.Where(t => t.Board == board && t.ValidTo == null && ids.Contains(t.NodeId))
			.Select(t => new { t.NodeId, t.Tag }).ToListAsync(ct);
		return rows.GroupBy(r => r.NodeId).ToDictionary(g => g.Key, g => g.Select(x => x.Tag).ToList());
	}

	[GeneratedRegex("[^a-z0-9]+")]
	private static partial Regex NonSlug();

	static string IssueSlug(string title)
	{
		var s = NonSlug().Replace(title.ToLowerInvariant(), "-").Trim('-');
		if (s.Length == 0 || !char.IsLetter(s[0])) s = "issue-" + s;
		if (s.Length > 32) s = s[..32].Trim('-');
		return $"{s}-{Guid.NewGuid():N}"[..(s.Length + 1 + 6)];
	}
}
