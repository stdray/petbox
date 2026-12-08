using System.Text;
using PetBox.Tasks.Contract;

namespace PetBox.Tasks.Workflow;

// The machine-readable form of one process rule the guide derives from the methodology
// data (spec artifacts-from-definition): the same derivation the markdown renders as
// prose, kept structured so future consumers (memory invariants, artifact codegen) don't
// re-parse markdown. Rule ∈ approval_gate (owner-only by convention) |
// approval_gate_enforced (the server blocks it) | reason_required (server-enforced, the
// default) | reason_required_convention (schema v2: Enforce.Artifacts:false — declared, not
// blocked) | precondition_artifact (server-enforced) | precondition_artifact_convention
// (Enforce.Artifacts:false) | checklist | transition_effect | link_constraint | tag_axes |
// auto_wire | delivery; Detail is the rule's compact payload (e.g. "Review -> Done",
// "feature requires task_spec (specRef)", "area|concern", "spec",
// "required:feature; defects:bug").
public sealed record MethodologyInvariant(string Kind, string Rule, string Detail);

// Renders a methodology's DECLARED kinds (MethodologyRuntime.DeclaredKinds) as the
// agent-facing process guide: markdown prose plus the structured invariants behind it.
// Pure and deterministic (stable ordering: kinds in declaration order, blocks/statuses/
// transitions in declaration order), and NOTHING here is specific to a particular kind:
// the built-in quartet and a user-defined `support` kind go through the same derivation.
// This is how the hardcoded "agent never self-sets Done/accepted" invariant becomes
// data-born: a RequiresApproval transition renders it, whatever the kind.
//
// Deliberately NOT MethodologyRuntime.EffectiveKinds (guide-declared-kinds). That merge is
// correct for RESOLUTION — a board of an undeclared kind must still resolve, so every
// resolver falls back to the presets — but the guide is not a resolver. Rendering the merge
// told a project running the one-kind `classic` preset that its agent must carry
// `links.idea_spec`/`links.task_spec` onto nodes of `spec`/`work` boards it does not have,
// signed "source: instance" under the heading "How to work this project's boards". A
// methodology that declares NO kind at all (MethodologyRuntime.PresetsOnly — the project has
// no open instance) is the one case where the built-in catalog IS the effective process, and
// there the full merge renders, honestly labelled as defaults nobody chose.
public static class MethodologyGuide
{
	public static MethodologyGuideView Render(string name, MethodologyRuntime runtime, string source, long? definitionVersion)
	{
		var md = new StringBuilder();
		var invariants = new List<MethodologyInvariant>();

		// No declared kind = nothing of this project's own to render; the built-in catalog is
		// what its boards actually resolve against, so it renders in full. Derived from the
		// runtime rather than from `source` on purpose: the two callers cannot drift apart, and
		// a stored document that declares no kinds gets the honest answer either way.
		var declared = runtime.DeclaredKinds;
		var builtinCatalog = declared.Count == 0;
		var rendered = builtinCatalog ? runtime.EffectiveKinds() : declared;

		md.AppendLine($"# Process guide: {name}");
		md.AppendLine();
		md.AppendLine((builtinCatalog
				? $"NO methodology is chosen for this project — it has no open methodology instance, so what follows is the server's BUILT-IN default catalog (source: {source}), not rules this project has adopted. "
				: $"How to work this project's boards — derived at runtime from the project's methodology data (source: {source}). ")
			+ "This guide describes the data, it adds no rules of its own. Types, statuses, transitions and gates are ENFORCED by the server "
			+ "unless a rule is explicitly marked as a convention (a convention gate or a checklist is binding process, but the server does not block it).");

		foreach (var kind in rendered)
			AppendKind(md, runtime, kind, invariants);

		// The one board every project carries that NO methodology declares — see its own comment.
		// Rendered before "Other kinds this server knows" because this board EXISTS in every
		// project, while that section names kinds whose boards this project does not have.
		AppendUtilityObservationBoard(md);

		if (!builtinCatalog)
			AppendUndeclaredKinds(md, runtime, rendered);

		// Independent of whether "Other kinds this server knows" rendered above (that section
		// is about builtin presets and can legitimately be silent — e.g. a project that already
		// declares every preset kind) — the catalog above is never closed. Without this line the
		// only escape hatch is the two verb names, and a project whose declared kinds happen to
		// cover the full preset set would otherwise carry no hint that a NEW kind can be
		// declared at all (the defect this guide previously had: it read as a closed world of
		// server presets).
		AppendKindExtensibility(md);

		AppendRelationKinds(md, runtime, rendered);
		AppendBodyConventions(md);
		// A kind whose workflow is split into several blocks (types sharing one FSM each) can
		// carry the SAME status pair on two different blocks (e.g. a `ticket`/`incident` split
		// that both gate "Open -> Junk" with a reason) — the invariant's Detail names only the
		// status edge, not the block/type, so both blocks would otherwise contribute the
		// identical (Kind, Rule, Detail) tuple and a downstream consumer keying on the
		// invariants list would see the rule twice for one real rule. MethodologyInvariant is a
		// record (structural equality over Kind/Rule/Detail), so Distinct() is the exact dedup —
		// first occurrence wins, order preserved (Guide_IsDeterministic).
		return new MethodologyGuideView(md.ToString(), invariants.Distinct().ToList(), source, definitionVersion);
	}

	static void AppendKind(StringBuilder md, MethodologyRuntime runtime, MethodologyKindDef kind, List<MethodologyInvariant> invariants)
	{
		md.AppendLine();
		md.AppendLine($"## Kind: {kind.Kind}");
		md.AppendLine();

		if (kind.Description is { Length: > 0 } kindDescription)
		{
			md.AppendLine(kindDescription);
			md.AppendLine();
		}

		// The quick-add default is the first type of the first block (declaration order is
		// meaningful — the same convention MethodologyRuntime.DefaultType applies).
		var defaultType = kind.Workflows[0].Types[0];
		var types = kind.Workflows.SelectMany(b => b.Types)
			.Select(t => string.Equals(t, defaultType, StringComparison.OrdinalIgnoreCase) ? $"{t} (default)" : t);
		md.AppendLine($"- Types: {string.Join(", ", types)}");
		md.AppendLine(kind.QuickAddAllowed
			? $"- Quick-add: allowed — an untyped quick-add creates a `{defaultType}`."
			: "- Quick-add: rejected — create nodes via tasks_upsert with the required fields.");

		var axes = runtime.TagAxes(kind.Kind);
		if (axes.Count > 0)
		{
			var axisNames = axes.Select(a => a.Description is { Length: > 0 } d ? $"{a.Namespace} ({d})" : a.Namespace);
			md.AppendLine($"- Tags: namespaced only — `<axis>:value` with the axis one of: {string.Join(", ", axisNames)}.");
			invariants.Add(new(kind.Kind, "tag_axes", string.Join("|", axes.Select(a => a.Namespace))));
		}
		else
			md.AppendLine("- Tags: free-form (no axes declared).");

		var strictMode = runtime.StrictMode(kind.Kind);
		foreach (var block in kind.Workflows)
			AppendWorkflow(md, kind.Kind, block, strictMode, invariants);

		if (kind.LinkConstraints is { Count: > 0 } constraints)
			AppendLinkConstraints(md, kind.Kind, constraints, invariants);

		if (kind.Effects is { Count: > 0 } effects)
			AppendEffects(md, kind.Kind, effects, invariants);

		if (kind.AutoWireFrom is { Length: > 0 } from)
			AppendAutoWire(md, kind.Kind, from, invariants);

		if (kind.Delivery is { } delivery)
			AppendDelivery(md, kind.Kind, delivery, invariants);

		// idea discipline-rules-warn-in-tool-response, spec terminal-ok-without-commits-warns:
		// one line naming which types the write-response warning judges — data, never a
		// hardcoded "feature/bug" quartet special case.
		if (kind.CommitBearingTypes is { Count: > 0 } commitBearing)
		{
			md.AppendLine($"- Carries commits: {string.Join(", ", commitBearing)} — reaching a terminal-ok status with an empty commits[] warns (rule terminal-ok-without-commits).");
			invariants.Add(new(kind.Kind, "commit_bearing_types", string.Join("|", commitBearing)));
		}
	}

	// work observations-guide-omits-utility-board: the `observations` board is the ONE board every
	// project carries that NO methodology declares — a system built-in of kind `observation`,
	// homed in the project's `$utility` layer (TaskBoardMeta.UtilityWorld), deliberately outside
	// every methodology instance. It is absent from BOTH halves of the catalog above by design:
	// DeclaredKinds never names it, and EffectiveKinds() cannot, because MethodologyRuntime.
	// PipelineOrder omits BoardKind.Observation on purpose — adding it there would change
	// RESOLUTION and the meaning of "Other kinds this server knows". Rendering it here, from the
	// SAME MethodologyPresets data every preset kind renders from, keeps the guide a mirror of
	// the server's rules instead of a hardcoded blurb.
	//
	// Deliberately NOT AppendKind: the heading must not read `## Kind: observation` — that shape
	// means "a kind THIS methodology declares", and a project may legitimately declare its own
	// observation-kind (which belongs in the declared half). It also emits NO invariants:
	// MethodologyInvariant has no channel to mark a rule "not from your methodology", so anything
	// added here would reach a machine consumer as a rule of the project's own process.
	static void AppendUtilityObservationBoard(StringBuilder md)
	{
		var block = MethodologyPresets.KindDef(BoardKind.Observation).Workflows[0];
		md.AppendLine();
		md.AppendLine("## Built-in board: `observations` (kind `observation`, world `$utility`)");
		md.AppendLine();
		md.AppendLine("Every project has this board from birth — a SYSTEM built-in, not part of this project's methodology: it lives in the project's `$utility` layer, outside every methodology instance, so no rule above governs it, it never reaches the owner's decision queue or digest, and switching methodology never changes it. It holds defect-like findings: something broken, unexpected, or contradicting the docs.");
		md.AppendLine($"- Types: {string.Join(", ", block.Types)} — the only one; a write carrying any other type is refused before anything is stored.");
		md.AppendLine($"- Statuses (initial: {block.Initial}) — this board's own set, enforced: a move that is not one of the transitions below is refused:");
		AppendStatusSlugs(md, block, StatusKind.Open, "open");
		AppendStatusSlugs(md, block, StatusKind.TerminalOk, "terminal-ok (closes the node as delivered)");
		AppendStatusSlugs(md, block, StatusKind.TerminalCancel, "terminal-cancel (closes the node without delivery)");
		AppendTransitions(md, block, strictMode: false);
		md.AppendLine("- Deduplicated on create: a new observation is matched against every open, fixed and declined one first (normalized text, then semantic similarity); a hit grows that observation's recurrence count instead of creating a second node, and `deduped[]` in the write response names where the write went.");
		md.AppendLine("- Promotion: `tasks_observation_promote` turns a `seen` observation into a real node on an EXPLICIT, EXISTING board you name (`targetBoard`, never inferred; no name allowlist — a loose `classic`/`simple` project's single board is a legal target) over an `observation_obligation` relation; the system `observations` board is refused, `type` follows the TARGET board's own workflow (classic/simple materialize `task`; a `work` board still needs `feature|bug|chore`), and when that obligation reaches a terminal-ok status the server moves the observation to `fixed`, with a later recurrence of the same problem reopening it to `seen`.");
	}

	static void AppendWorkflow(StringBuilder md, string kind, MethodologyWorkflowDef block, bool strictMode, List<MethodologyInvariant> invariants)
	{
		md.AppendLine();
		md.AppendLine($"### Workflow: {string.Join(" | ", block.Types)}");
		md.AppendLine();
		md.AppendLine($"- Statuses (initial: {block.Initial}):");
		AppendStatusGroup(md, block, StatusKind.Open, "open");
		AppendStatusGroup(md, block, StatusKind.TerminalOk, "terminal-ok (closes the node as delivered)");
		AppendStatusGroup(md, block, StatusKind.TerminalCancel, "terminal-cancel (closes the node without delivery)");
		AppendTransitions(md, block, strictMode);
		AppendGates(md, kind, block, strictMode, invariants);
	}

	static void AppendStatusGroup(StringBuilder md, MethodologyWorkflowDef block, StatusKind kind, string label)
	{
		var statuses = block.Statuses.Where(s => s.Kind == kind).ToList();
		if (statuses.Count == 0) return;
		var rendered = statuses.Select(s => s.Description is { Length: > 0 } d ? $"{s.Slug} ({d})" : s.Slug);
		md.AppendLine($"  - {label}: {string.Join(", ", rendered)}");
	}

	// Same grouping as AppendStatusGroup, SLUGS ONLY: the observation preset's stored status
	// descriptions are just the capitalized slug ("seen (Seen)"), pure noise on a guide line.
	static void AppendStatusSlugs(StringBuilder md, MethodologyWorkflowDef block, StatusKind kind, string label)
	{
		var statuses = block.Statuses.Where(s => s.Kind == kind).Select(s => s.Slug).ToList();
		if (statuses.Count > 0) md.AppendLine($"  - {label}: {string.Join(", ", statuses)}");
	}

	static void AppendTransitions(StringBuilder md, MethodologyWorkflowDef block, bool strictMode)
	{
		if (IsFreeTransitions(block))
		{
			// The complete from≠to pairing with no gates IS "free transitions" (the `simple`
			// preset's shape) — say so instead of listing n·(n-1) edges.
			md.AppendLine($"- Transitions: free — any status may move to any other ({string.Join(" | ", block.Statuses.Select(s => s.Slug))}).");
			return;
		}
		md.AppendLine("- Transitions:");
		foreach (var t in block.Transitions)
		{
			var marks = new List<string>();
			if (t.RequiresApproval) marks.Add(t.EffectiveEnforceApproval(strictMode) ? "OWNER-ONLY (enforced)" : "OWNER-ONLY");
			var enforceArtifacts = t.EffectiveEnforceArtifacts();
			foreach (var a in t.EffectiveRequiredArtifacts())
				marks.Add(a.Inline
					? (enforceArtifacts ? "reason required" : "reason required (convention)")
					: (enforceArtifacts ? $"requires artifact:{a.Slug}" : $"requires artifact:{a.Slug} (convention)"));
			if (t.Checklist is { Count: > 0 }) marks.Add("checklist");
			if (t.Description is { Length: > 0 } d) marks.Add($"note: {d}");
			md.AppendLine($"  - {t.From} -> {t.To}{(marks.Count > 0 ? $" [{string.Join("; ", marks)}]" : "")}");
		}
	}

	// The gates as BEHAVIORAL invariants — the prose an agent must act on, each mirrored
	// into the structured list. Order: transitions in declaration order; a transition
	// carrying several gates emits them approval → reason → artifact → checklist.
	static void AppendGates(StringBuilder md, string kind, MethodologyWorkflowDef block, bool strictMode, List<MethodologyInvariant> invariants)
	{
		var gated = block.Transitions
			.Where(t => t.RequiresApproval || t.EffectiveRequiredArtifacts().Count > 0 || t.Checklist is { Count: > 0 })
			.ToList();

		// The absence of an approval gate must be an ASSERTION, not silence: an agent taught
		// "the ceiling is Review/an approval gate" must not have to infer "no gate" from "no
		// line here" — a rule it reliably fails to draw. When this block has a terminal-ok
		// status and NO RequiresApproval transition reaches it, say so explicitly, naming the
		// status the executor is expected to set unaccompanied.
		var terminalOk = block.Statuses.Where(s => s.Kind == StatusKind.TerminalOk).ToList();
		var hasApprovalIntoTerminalOk = terminalOk.Count > 0 && block.Transitions
			.Any(t => t.RequiresApproval && terminalOk.Any(s => string.Equals(s.Slug, t.To, StringComparison.OrdinalIgnoreCase)));
		var needsNoGateLine = terminalOk.Count > 0 && !hasApprovalIntoTerminalOk;

		if (gated.Count == 0 && !needsNoGateLine) return;
		md.AppendLine("- GATES (behavioral invariants):");
		if (needsNoGateLine)
		{
			var terminals = string.Join("/", terminalOk.Select(s => s.Slug));
			md.AppendLine($"  - No approval gate in this kind — the executor sets {terminals} themselves; nobody else is expected to approve.");
		}
		foreach (var t in gated)
		{
			if (t.RequiresApproval)
			{
				// The gate MODE, honestly: enforced = the server blocks a non-owner;
				// convention = the rule binds the agent but the server does not block it.
				var enforceApproval = t.EffectiveEnforceApproval(strictMode);
				var mode = enforceApproval
					? "owner-only (enforced by the server — it blocks the transition)"
					: "owner-only (convention — the server does not block it; this gate holds only because the agent is honest about it)";
				md.AppendLine($"  - The agent NEVER performs {t.From} -> {t.To} — that transition is the owner's/maintainer's call, {mode}. Stop at {t.From} and hand over.");
				invariants.Add(new(kind, enforceApproval ? "approval_gate_enforced" : "approval_gate", $"{t.From} -> {t.To}"));
			}
			var enforceArtifacts = t.EffectiveEnforceArtifacts();
			foreach (var a in t.EffectiveRequiredArtifacts())
			{
				// The artifacts gate MODE, honestly, same posture as approval above (spec
				// methodology-gate-strictness — the server's strictness must never be a secret
				// the guide keeps from the agent).
				var forceNote = enforceArtifacts ? "" : " (convention — the server does not block it)";
				if (a.Inline)
				{
					md.AppendLine($"  - {t.From} -> {t.To} requires a reason{forceNote}: provide the `reason` field on the status-changing upsert (never the node body).");
					invariants.Add(new(kind, enforceArtifacts ? "reason_required" : "reason_required_convention", $"{t.From} -> {t.To}"));
				}
				else
				{
					// spec-plan-definition-invisible-to-agents: the artifact's SLUG alone tells an
					// agent nothing about what to write into it — append the transition's own
					// Description (data, MethodologyTransitionDef.Description) when the definition
					// carries one, so the required CONTENT rides the same line as the requirement.
					var descNote = t.Description is { Length: > 0 } td ? $" — {td}" : "";
					md.AppendLine($"  - Add an `artifact:{a.Slug}` comment on the node before {t.From} -> {t.To}{descNote}{(enforceArtifacts ? " — the transition is rejected without it." : forceNote + ".")}");
					invariants.Add(new(kind, enforceArtifacts ? "precondition_artifact" : "precondition_artifact_convention", $"{t.From} -> {t.To} requires artifact:{a.Slug}{descNote}"));
				}
			}
			if (t.Checklist is { Count: > 0 } checklist)
			{
				// Free-text conditions — a convention block, not server-checked.
				md.AppendLine($"  - Before {t.From} -> {t.To} confirm (convention — the server does not check these):");
				foreach (var item in checklist)
					md.AppendLine($"    - {item}");
				invariants.Add(new(kind, "checklist", $"{t.From} -> {t.To}: {string.Join(" | ", checklist)}"));
			}
		}

		// guide-states-obligation-scope-and-absence (a): the NEVER lines above name a
		// PROHIBITION axis only — an agent that reads a single owner-only gate at the end of a
		// chain has no line here telling it the OTHER axis exists at all, and reads the ban
		// expansively: it freezes every status move, including the ones nothing forbids
		// (kek-devices-classic-status-freeze, recurrence 2, an open client report). Print the
		// obligation axis right next to the prohibition it qualifies, not in a different
		// section the agent must remember to consult.
		//
		// Two review findings this line must not reintroduce, both fixed in THIS same phrase
		// (a separate qualifying bullet below would repeat the umbrella's own failure mode —
		// text elsewhere is text the agent never reads):
		// 1. "any other non-terminal status" swept up a gate's OWN `From` (e.g. Review, whose
		//    only forward exit is the NEVER line above it) — that turned "stop and wait for the
		//    owner" into "you have a defect", pressure with no legitimate release valve. Named
		//    here explicitly, and the "stuck = defect" claim narrows to the workflow's Initial
		//    (the L2 role-notes phrasing, role-notes-name-the-obligation-axis, says the same
		//    thing as "starting status" — this is that same one rule, not a second one).
		// 2. "every OTHER transition ... is yours" was a blanket grant that, read literally,
		//    included closing without delivery (Cancelled/Duplicate/rejected/wontfix) and
		//    reopening a closed node — a decision about the work's FATE, not progress on it,
		//    and not the agent's call any more than Done/accepted is. Narrowed to movement
		//    between OPEN statuses; fate transitions are named OUT, not silently re-granted.
		var neverFrom = gated.Where(t => t.RequiresApproval)
			.Select(t => t.From)
			.Distinct(StringComparer.OrdinalIgnoreCase)
			.ToList();
		if (neverFrom.Count > 0)
		{
			var exceptions = string.Join("/", neverFrom);
			var waitingThere = neverFrom.Count == 1 ? "waiting there" : "waiting at any of those";
			// Degenerate guard: if the workflow's OWN Initial status is itself a gate's `From`
			// (no known preset does this today), asserting "stuck in Initial is a defect" would
			// directly contradict "waiting at Initial is the rule" one clause earlier — omit the
			// stuck-claim rather than print a self-contradiction.
			var initialIsGateFrom = neverFrom.Any(s => string.Equals(s, block.Initial, StringComparison.OrdinalIgnoreCase));
			var stuckClause = initialIsGateFrom ? "" : $" A card left sitting in {block.Initial} after the work behind it has already moved on is a defect.";
			md.AppendLine($"  - Every OTHER transition that moves work between two OPEN statuses is the agent's own to make: move the card forward through each intermediate status as work moves, then stop at {exceptions} and hand over — {waitingThere} is exactly the rule, not neglect. Closing without delivery or reopening a closed node is a separate decision this line does not grant.{stuckClause}");
		}
	}

	static void AppendLinkConstraints(StringBuilder md, string kind, IReadOnlyList<MethodologyLinkConstraintDef> constraints, List<MethodologyInvariant> invariants)
	{
		md.AppendLine();
		md.AppendLine("### Creation links");
		md.AppendLine();
		foreach (var c in constraints)
		{
			// Cadence follows the constraint's own data (mirrors RequireDefinitionLinks): a
			// constraint that pins a target STATUS is a PROVENANCE link required on every write; the
			// rest gate creation only. Every link is addressed through the generic `links.<kind>`
			// door — there are no sugar fields anymore.
			var everyWrite = c.TargetStatuses is { Count: > 0 };
			var cadence = everyWrite
				? $"- EVERY write of a `{c.Type}` must carry a `{c.Link}` link (provide `links.{c.Link}` in each upsert — it names the authorizing node)"
				: $"- A new `{c.Type}` must carry a `{c.Link}` link (provide `links.{c.Link}` in the creating upsert)";
			var note = c.Description is { Length: > 0 } d ? $" — {d}" : "";
			md.AppendLine($"{cadence}{TargetProse(c)}{note}.{(everyWrite ? "" : " Edits don't re-require it.")}");
			invariants.Add(new(kind, "link_constraint", $"{c.Type} requires {c.Link} (links.{c.Link}){TargetDetail(c)}"));
		}
	}

	// The declared link target as prose ("must link a <kind> node in status <s1|s2>") —
	// empty when the constraint declares none (the pre-v2 line, verbatim).
	static string TargetProse(MethodologyLinkConstraintDef c) =>
		(c.TargetKind, c.TargetStatuses) switch
		{
			(null, null or { Count: 0 }) => "",
			({ } k, null or { Count: 0 }) => $" — it must link a `{k}` node",
			(null, { } s) => $" — it must link a node in status {string.Join("|", s)}",
			({ } k, { } s) => $" — it must link a `{k}` node in status {string.Join("|", s)}",
		};

	// The same target compactly for the machine invariant (e.g. " -> spec[defined]").
	static string TargetDetail(MethodologyLinkConstraintDef c) =>
		c.TargetKind is null && c.TargetStatuses is not { Count: > 0 }
			? ""
			: $" -> {c.TargetKind ?? "*"}{(c.TargetStatuses is { Count: > 0 } s ? $"[{string.Join("|", s)}]" : "")}";

	// Declared transition effects, one line each — the engine EXECUTES them when a node of
	// this kind enters (default) or leaves (OnLeave, Effect.onLeave) the trigger status
	// (TaskTransitionEffects.RunTransitionEffectsAsync).
	static void AppendEffects(StringBuilder md, string kind, IReadOnlyList<MethodologyTransitionEffectDef> effects, List<MethodologyInvariant> invariants)
	{
		md.AppendLine();
		md.AppendLine("### Transition effects");
		md.AppendLine();
		md.AppendLine("Cross-node automation the SERVER executes when a node of this kind enters or leaves the trigger status — do not apply these by hand:");
		foreach (var e in effects)
		{
			md.AppendLine($"- {EffectSentence(e, markdown: true)}");
			invariants.Add(new(kind, "transition_effect",
				$"{(e.OnLeave ? "leave " : "")}{e.On}: {e.Direction} {e.Link}{(e.OnlyFrom is null ? "" : $" from {e.OnlyFrom}")} -> {e.Set ?? "(closed)"}"));
		}
	}

	// ONE phrasing for a declared transition effect, shared by the guide markdown (link in
	// backticks) and plain-text surfaces (the methodology editor's per-kind effects
	// annotation) — so "On entering Done, incoming issue_task nodes are set to done." reads
	// identically wherever effects surface. `Set: null` (Effect.onLeave's pure edge-consumption
	// shape) reads as "have the link closed" instead of a status.
	public static string EffectSentence(MethodologyTransitionEffectDef e, bool markdown = false)
	{
		var link = markdown ? $"`{e.Link}`" : e.Link;
		var scope = e.OnlyFrom is null ? "" : $" currently in {e.OnlyFrom}";
		var trigger = e.OnLeave ? "leaving" : "entering";
		var action = e.Set is null ? "have the link closed" : $"are set to {e.Set}";
		var note = e.Description is { Length: > 0 } d ? $" ({d})" : "";
		return $"On {trigger} {e.On}, {e.Direction} {link} nodes{scope} {action}.{note}";
	}

	// WiredBoard auto-wire as DATA (primitives-enum-residual) — when exactly one board of
	// each kind is active and WiredBoard is empty, the server wires them.
	static void AppendAutoWire(StringBuilder md, string kind, string fromKind, List<MethodologyInvariant> invariants)
	{
		md.AppendLine();
		md.AppendLine("### Auto-wire");
		md.AppendLine();
		md.AppendLine($"- When exactly one active `{kind}` board and one active `{fromKind}` board exist and WiredBoard is empty, the server auto-wires WiredBoard of the `{kind}` board to the `{fromKind}` board.");
		invariants.Add(new(kind, "auto_wire", fromKind));
	}

	// Delivery type roles as DATA (primitives-enum-residual) — the feature/bug quartet rule
	// is just requiredTypes=feature, defectTypes=bug on the preset.
	static void AppendDelivery(StringBuilder md, string kind, MethodologyDeliveryDef delivery, List<MethodologyInvariant> invariants)
	{
		var required = string.Join("|", delivery.RequiredTypes);
		var defects = string.Join("|", delivery.DefectTypes);
		md.AppendLine();
		md.AppendLine("### Delivery roll-up");
		md.AppendLine();
		md.AppendLine($"- Delivery is COMPUTED from inbound `{delivery.Link}` links (and rolled up the part_of tree):");
		md.AppendLine($"  - required types ({required}): none → not_started; any non-terminal-ok → in_progress; all terminal-ok → done candidate");
		md.AppendLine(defects.Length > 0
			? $"  - defect types ({defects}): any still open while requireds are done → done_with_defects"
			: "  - no defect types declared — done has no defect variant");
		invariants.Add(new(kind, "delivery", $"required:{required}; defects:{defects}"));
	}

	// The preset kinds this methodology does NOT declare, BY NAME ONLY — never their gates,
	// links, effects or delivery, and never an invariant. Names only because MethodologyInvariant
	// is (Kind, Rule, Detail) with no channel to mark a rule "not yours": any undeclared kind
	// whose rules render at all reaches a machine consumer stripped of whatever disclaimer the
	// markdown carried, and reads as binding. The names still earn their place — they are the
	// honest answer to "may I open a board of kind X here" (yes: it resolves from the preset,
	// MethodologyRuntime.EffectiveKinds), which silence would leave the agent guessing.
	static void AppendUndeclaredKinds(StringBuilder md, MethodologyRuntime runtime, IReadOnlyList<MethodologyKindDef> rendered)
	{
		var declared = rendered.Select(k => k.Kind).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var others = runtime.EffectiveKinds().Select(k => k.Kind).Where(k => !declared.Contains(k)).ToList();
		if (others.Count == 0) return;

		md.AppendLine();
		md.AppendLine("## Other kinds this server knows");
		md.AppendLine();
		md.AppendLine($"- {string.Join(", ", others)} — built-in preset kinds this project's methodology does NOT declare. NONE of their rules apply here and this project has no board of these kinds; nothing above and nothing in `invariants` comes from them. Listed by name only because a board of one of these kinds would still resolve (it falls back to the server preset). To read a preset's actual rules, call tasks_methodology_template_get with a builtin key (quartet|classic|simple).");
	}

	// The catalog above (declared kinds, plus whatever "Other kinds this server knows" named)
	// is NOT closed — a project can author its own kind. Deliberately NAMES ONLY THE VERBS,
	// never an authored kind (e.g. this project's own `wiki`, if it has one): that data is
	// owned by whoever declared it and belongs on that kind's own board, not hardcoded into
	// every project's guide.
	static void AppendKindExtensibility(StringBuilder md)
	{
		md.AppendLine();
		md.AppendLine("## Declaring your own kind");
		md.AppendLine();
		md.AppendLine("The kinds above are not the full catalog — a project can author its own: declare one with `tasks_methodology_utility_upsert` (project-homed, survives a methodology switch) or `tasks_methodology_rules_upsert` (instance-homed, goes with this instance).");
		// guide-states-obligation-scope-and-absence (c): the guide is a MIRROR of what a kind
		// declares, never a MENU of what it could declare — an undeclared knob has no line
		// anywhere the agent looks (guide-mirrors-declared-never-lists-available-knobs: an
		// agent added a type by copying the pattern it saw, then missed blocksGate/effects
		// entirely because their existence had no representation to find). Name the knobs once,
		// here, so "nothing renders" reads as "nothing declared", not "nothing available".
		md.AppendLine();
		md.AppendLine("Knobs available on this instance via `tasks_methodology_rules_upsert` (per kind unless noted):");
		md.AppendLine("- `blocksGate` — a status where a node must name a blocker, released to another status when the blocker closes.");
		md.AppendLine("- `effects` — cross-node automation the server runs when a node enters/leaves a status (e.g. auto-close an incoming link).");
		md.AppendLine("- `linkConstraints` — a link a type must carry, at creation or on every write, optionally pinned to a target kind/status.");
		md.AppendLine("- `tagAxes` — enforced tag namespaces for the whole instance (declared once, not per kind); omitted = free-form tags.");
		md.AppendLine("- `singleton` — at most one open board of this kind per instance.");
	}

	// guide-states-obligation-scope-and-absence (b): MethodologyRuntime.EffectiveLinkKinds()
	// unconditionally concatenates the quartet trio + observation-promotion fallback — correct
	// for RESOLUTION (an edge made on a foreign board must still resolve), wrong for the GUIDE,
	// which mirrors this project's OWN rules (see the guide-declared-kinds comment on
	// MethodologyGuide.Render above, same principle applied here to link kinds instead of
	// kinds). A classic-only instance was printing idea_spec/task_spec/issue_task — all three
	// naming ends (ideas/spec/work/intake) it has no board of
	// (guide-leaks-quartet-link-kinds-into-projects-without-them). Filter HERE, never in
	// MethodologyRuntime.
	static void AppendRelationKinds(StringBuilder md, MethodologyRuntime runtime, IReadOnlyList<MethodologyKindDef> rendered)
	{
		md.AppendLine();
		md.AppendLine("## Relation kinds");
		md.AppendLine();
		md.AppendLine($"- Structural (FSM effects and guards key on these, direction-less builtins): {string.Join(", ", MethodologyRuntime.ProcessRelationKinds)}");
		md.AppendLine($"- Neutral (free semantic edges, no process meaning): {string.Join(", ", MethodologyRuntime.NeutralRelationKinds)}");
		// The directed link kinds (the quartet's declared process trio + any project-declared kind),
		// each with its category and stored-edge orientation — addressed via links:{kind:ref}.
		// A kind this project declared ITSELF (runtime.DeclaredLinkKinds) always renders — the
		// project chose it explicitly, the guide does not second-guess that. A BUILTIN fallback
		// entry (not overridden by a declared slug) renders only when its declared ends are
		// kinds this project's guide actually has (LinkKindApplies).
		var ownKinds = rendered.Select(k => k.Kind).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var ownSlugs = runtime.DeclaredLinkKinds.Select(k => k.Slug).ToHashSet(StringComparer.OrdinalIgnoreCase);
		var declared = runtime.EffectiveLinkKinds()
			.Where(k => ownSlugs.Contains(k.Slug) || LinkKindApplies(k, ownKinds))
			.ToList();
		md.AppendLine(declared.Count > 0
			? $"- Declared (address via links:{{kind:ref}}): {string.Join(", ", declared.Select(RenderDeclaredLinkKind))}"
			: "- Declared: none — this instance has no structural link kinds of its own.");
	}

	// A builtin fallback link kind belongs in THIS project's guide only when the board kinds
	// its direction names are kinds this project's guide renders — a direction-less kind (no
	// Direction at all) has no ends to check, so it always passes. observation_obligation's
	// ToKind is stored null not as "any kind" (a true wildcard) but as "work OR ideas"
	// (MethodologyPresets.ObservationLinkKinds's own doc comment) — MethodologyLinkDirectionDef
	// has no room for a set of acceptable kinds, so that one slug is special-cased rather than
	// letting a null end silently mean "always passes" the way it correctly does for every
	// other direction-less or single-ended kind.
	static bool LinkKindApplies(MethodologyLinkKindDef k, HashSet<string> ownKinds)
	{
		if (string.Equals(k.Slug, MethodologyPresets.ObservationObligationLinkKind, StringComparison.OrdinalIgnoreCase))
			return ownKinds.Contains("work") || ownKinds.Contains("ideas");
		var dir = k.Direction;
		if (dir is null) return true;
		return (dir.FromKind is null || ownKinds.Contains(dir.FromKind))
			&& (dir.ToKind is null || ownKinds.Contains(dir.ToKind));
	}

	// One declared relation kind as human-readable text. A direction-less NEUTRAL kind keeps the
	// bare `slug (description)` shape (the free-edge default); a kind that carries a Direction or
	// is Process-categorized adds a bracketed suffix with its category and stored-edge orientation
	// (fromKind → toKind (Label)), a `*` marking an unconstrained end (spec methodology-link-kinds-
	// declared). FromKind/ToKind read as the STORED edge (relations.from → to), Label the semantics.
	static string RenderDeclaredLinkKind(MethodologyLinkKindDef k)
	{
		var head = k.Description is null ? k.Slug : $"{k.Slug} ({k.Description})";
		if (k.Category == LinkCategory.Neutral && k.Direction is null)
			return head;
		var parts = new List<string> { k.Category.ToString().ToLowerInvariant() };
		if (k.Direction is { } dir)
		{
			var from = dir.FromKind ?? "*";
			var to = dir.ToKind ?? "*";
			parts.Add(dir.Label is { Length: > 0 } ? $"{from} → {to} ({dir.Label})" : $"{from} → {to}");
		}
		return $"{head} [{string.Join("; ", parts)}]";
	}

	static void AppendBodyConventions(StringBuilder md)
	{
		md.AppendLine();
		md.AppendLine("## Body conventions");
		md.AppendLine();
		md.AppendLine("Node bodies and comment bodies render as GFM markdown (marked+DOMPurify, gfm:true, breaks:true).");
		md.AppendLine("- Use `## Heading` for top-level headings, NOT `==Heading==` or `--Heading--` — these ASCII decorations don't render as GFM headings.");
		md.AppendLine("- Use `### Sub-heading` for nested sections.");
		md.AppendLine("- Numbered lists as `1. item` (the renderer auto-numbers).");
		md.AppendLine("- Real newlines separate paragraphs; a bare newline becomes a `<br>` — never write `\\n` literals.");
		md.AppendLine("- Code blocks with triple backticks: ` ``` ` (language tag optional).");
		md.AppendLine("- Inline code with single backticks: `` `code` ``.");
	}

	// A block whose transition set is the COMPLETE from≠to pairing over its statuses, with
	// no gates on any edge, models free transitions (MethodologyPresets.AllPairs). The
	// duplicate-edge validator makes the count check exact.
	static bool IsFreeTransitions(MethodologyWorkflowDef block)
	{
		var n = block.Statuses.Count;
		if (n < 2 || block.Transitions.Count != n * (n - 1)) return false;
		if (block.Transitions.Any(t => t.RequiresApproval || t.EffectiveRequiredArtifacts().Count > 0 || t.Checklist is { Count: > 0 })) return false;
		var edges = block.Transitions
			.Select(t => (From: t.From.ToLowerInvariant(), To: t.To.ToLowerInvariant()))
			.ToHashSet();
		return block.Statuses
			.SelectMany(a => block.Statuses
				.Where(b => !string.Equals(a.Slug, b.Slug, StringComparison.OrdinalIgnoreCase))
				.Select(b => (From: a.Slug.ToLowerInvariant(), To: b.Slug.ToLowerInvariant())))
			.All(edges.Contains);
	}
}
