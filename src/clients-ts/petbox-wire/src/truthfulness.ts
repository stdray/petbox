// Definition truthfulness gate (definition-truthfulness).
//
// Two claims are gated, with the SAME contract (list violations → callers fail loud,
// never silently emit a role that carries one):
//
//   1. capability — a role may only require capabilities the target harness declares
//      (harness-capabilities.ts).
//   2. model — a role's LOCAL model binding (~/.petbox/roles.json, passed in per role) is
//      three-tier classified against the target harness (harness-models.ts): known/unknown
//      never block, only a recognizably FOREIGN-harness id shape does (revised 2026-07-13,
//      task `model-gate-revision-premise-falsified`, after a live measurement disproved the
//      original premise — Claude Code does NOT silently inherit on an unresolvable frontmatter
//      model, it fails LOUD at runtime with an API error; the gate now exists to catch a
//      cross-harness id BEFORE that loud failure, not to prevent a silent one). Intake
//      `wire-apply-writes-unresolvable-model-id`, 2026-07-12: a droid id landed in the
//      claude-code block of roles.json.
//      An ABSENT binding is not a violation — that is the harness's documented inherit
//      behaviour and is surfaced as a warning by the caller, not a block. Neither is an
//      "unknown" model (shape-valid, just not on the small known-alias list) — that is also
//      surfaced as a warning, never a block (see modelShapeWarning below).
//
// NEVER silently drop a violation — callers must fail loud when the list is non-empty
// (doctor / apply / tests).
//
// Plain TS for native node type-stripping: zero deps.

import { normalizePreloadSkillIds, type AgentDefinition, type AgentRole } from "./agent-definition.ts";
import { harnessCapabilities } from "./harness-capabilities.ts";
import { allowedModels, classifyModel } from "./harness-models.ts";
import { PROJECT_SKILLS } from "./skill-files.ts";

/** Claude Code preloads at most the first 32 `skills:` names (role-preload-skills). */
export const CC_PRELOAD_SKILL_LIMIT = 32;

export type CapabilityViolation = {
  readonly role: string;
  readonly capability: string;
  readonly harness: string;
};

export type ModelViolation = {
  readonly role: string;
  readonly harness: string;
  /** The unresolvable id the local binding asked us to write. */
  readonly model: string;
  /** Ids this harness can resolve (never empty — a model violation implies a closed policy). */
  readonly allowedModels: readonly string[];
};

/**
 * A role the definition actually declares has NO local model binding for a CLOSED-model-space
 * harness (harness-models.ts's allowedModels non-null — claude-code today). Produced ONLY by
 * apply's planApply (apply-artifacts.ts), and only for that closed subset of harnesses — NOT by
 * checkRoleTruthfulness / checkTruthfulness below, which stay exactly as documented: an absent
 * binding is the harness's legitimate inherit behaviour, not a violation (doctor still reports
 * it that way). apply is stricter here on purpose (reserve-unbound-inherits-session-model, owner
 * decision 2026-07-26): a role with no `model:` line silently rides the session/parent model,
 * which is exactly the 2026-07-26 fable→opus incident's shape made structural and permanent —
 * it would hit every fresh machine, on whichever role happens to be unbound, forever. apply now
 * refuses to write such a role at all instead of writing it with a warning — but ONLY where a
 * correct binding is actually knowable and verifiable (a closed alias/id space); an OPEN-space
 * harness (opencode, and droid absent its `inherit` seed) still gets the old warn-and-write
 * behavior, because the kit cannot name what "correct" would even look like there, and refusing
 * would punish the user for the kit's own ignorance (see apply-artifacts.ts's file header).
 */
export type UnboundViolation = {
  readonly role: string;
  readonly harness: string;
};

/**
 * A role's `preloadSkills` (phase 6, preload-skills.ts) cannot be honoured on this harness:
 *   - `missing-skill` — the id is not among the skills THIS apply delivers (kit set by default;
 *     a profile apply's selected kit+catalog set when the caller passes one). Writing the role
 *     would promise a body at spawn that will not be there — cc would look for a SKILL.md the
 *     apply never delivered, the opencode plugin would inject nothing for it. The whole role is blocked.
 *   - `claude-code-limit` — more than 32 ids on claude-code: the harness injects only the first
 *     32 names, so the rest would be a silent truncation dressed as a preload list. Loud, never
 *     trimmed. (opencode's plugin injects every listed body, so no such limit applies there.)
 *
 * There is deliberately NO third reason for an unrenderable body (review P2 D2):
 * since card opencode-preload-context-hook no apply path renders a preload body —
 * cc/pi carry ids, opencode's plugin injects the delivered SKILL.md body at request
 * time — so a template that cannot render honestly in some context can no longer
 * block (or silently empty) a role at apply. Body rendering survives only in the
 * pricing source (preload-skills.ts preloadInlineChars), where a failure excludes
 * the body from the price LOUDLY (basis + incomplete flag in atoms/delivery), never
 * as a violation.
 */
export type PreloadViolation = {
  readonly kind: "preload";
  readonly role: string;
  readonly harness: string;
  readonly reason: "missing-skill" | "claude-code-limit";
  readonly skill?: string;
  readonly preloadCount?: number;
  readonly detail?: string;
};

export type TruthfulnessViolation =
  | CapabilityViolation
  | ModelViolation
  | UnboundViolation
  | PreloadViolation;

export function isPreloadViolation(v: TruthfulnessViolation): v is PreloadViolation {
  return "kind" in v && v.kind === "preload";
}

export function isModelViolation(v: TruthfulnessViolation): v is ModelViolation {
  return "model" in v;
}

export function isUnboundViolation(v: TruthfulnessViolation): v is UnboundViolation {
  return !("model" in v) && !("capability" in v) && !isPreloadViolation(v);
}

/** The no-profile delivered skill set: the kit's own skills (phase 6 gate default). */
export function kitDeliveredSkillIds(): ReadonlySet<string> {
  return new Set(PROJECT_SKILLS.map((s) => s.dir));
}

/**
 * Pure preload gate for one role + harness against a delivered-id set (default: kit).
 * A role with no preloadSkills (or an empty list) has no preload violations — the
 * byte-parity case every existing definition lives in.
 */
/**
 * Phase 6 P2 gate options. `preloadMissingDetail` — a full sentence appended to every
 * missing-skill violation — is how the caller says WHY the delivered set is what it is
 * in this run / this project (apply: the skills step does not run; doctor: not
 * materialized on disk). The violation kind stays `missing-skill` either way.
 */
export type PreloadGateOptions = {
  readonly preloadMissingDetail?: string | undefined;
};

export function checkPreloadViolations(
  role: AgentRole,
  harness: string,
  deliveredSkillIds: ReadonlySet<string> = kitDeliveredSkillIds(),
  gateOpts?: PreloadGateOptions,
): readonly PreloadViolation[] {
  const ids = role.preloadSkills === undefined ? [] : normalizePreloadSkillIds(role.preloadSkills);
  if (ids.length === 0) return [];
  const out: PreloadViolation[] = [];
  if (harness === "claude-code" && ids.length > CC_PRELOAD_SKILL_LIMIT) {
    out.push({
      kind: "preload",
      role: role.slug,
      harness,
      reason: "claude-code-limit",
      preloadCount: ids.length,
    });
  }
  for (const skill of ids) {
    if (!deliveredSkillIds.has(skill)) {
      out.push({
        kind: "preload",
        role: role.slug,
        harness,
        reason: "missing-skill",
        skill,
        ...(gateOpts?.preloadMissingDetail !== undefined
          ? { detail: gateOpts.preloadMissingDetail }
          : {}),
      });
    }
  }
  return out;
}

/**
 * Effective required capabilities for a role.
 * spawn.allowed === true implicitly requires spawn_subagents so spawn prose cannot
 * bypass the capability gate by omitting it from requiredCapabilities.
 */
export function effectiveRequiredCapabilities(role: AgentRole): readonly string[] {
  const caps = [...role.requiredCapabilities];
  if (role.spawn?.allowed === true && !caps.includes("spawn_subagents")) {
    caps.push("spawn_subagents");
  }
  return caps;
}

/**
 * Pure model gate for one role + harness + its local binding.
 * Unbound (undefined / blank) → no violation (inherit is legitimate; caller warns).
 * Harness with an open model-id space → no violation (we make no claim).
 * Only the "foreign" tier (harness-models.ts) blocks — a recognizably different harness's id
 * shape (`custom:*`, `provider/model`) landing in this binding. The "unknown" tier (shape-valid
 * for this harness, just not on its small known-alias list) is NOT a violation — see
 * modelShapeWarning for its non-blocking notice.
 */
export function checkRoleModelTruthfulness(
  role: AgentRole,
  harness: string,
  model: string | undefined,
): readonly ModelViolation[] {
  const m = (model ?? "").trim();
  if (!m) return [];
  if (classifyModel(harness, m) !== "foreign") return [];
  return [
    {
      role: role.slug,
      harness,
      model: m,
      allowedModels: allowedModels(harness) ?? [],
    },
  ];
}

/**
 * Non-blocking notice for a role bound to a model that classifies "unknown": shape-valid for the
 * target harness (e.g. `claude-*`) but not on its small known-alias list — plausibly a real,
 * newer id this kit's list has not caught up with. Null when there is nothing to warn about
 * (unbound, "known", "foreign" — foreign is a violation, not a warning — or an open-policy
 * harness). Callers (apply-artifacts.ts) fold this into the same non-blocking warnings list used
 * for an unbound model.
 */
export function modelShapeWarning(
  role: AgentRole,
  harness: string,
  model: string | undefined,
): string | null {
  const m = (model ?? "").trim();
  if (!m) return null;
  if (classifyModel(harness, m) !== "unknown") return null;
  return (
    `role '${role.slug}' is bound to model '${m}' on harness '${harness}', which is not on the ` +
    `harness's known-alias list but matches its id shape — writing it unverified. If '${harness}' ` +
    `cannot actually resolve it, that fails LOUD at runtime (an API error), not silently.`
  );
}

/**
 * Pure gate for one role + harness (+ optional bound model) → violations (or empty).
 * Unknown harness ids declare zero capabilities → every required cap is a violation.
 * Return type deliberately excludes UnboundViolation: this is the SHARED gate doctor also uses,
 * and an absent binding stays legitimate inherit here (see UnboundViolation's doc comment) — it
 * never produces one. Widening this to TruthfulnessViolation would falsely suggest otherwise to
 * callers narrowing the result (e.g. `!isModelViolation(v) ⇒ CapabilityViolation`).
 */
export function checkRoleTruthfulness(
  role: AgentRole,
  harness: string,
  model?: string,
  deliveredSkillIds?: ReadonlySet<string>,
  gateOpts?: PreloadGateOptions,
): readonly (CapabilityViolation | ModelViolation | PreloadViolation)[] {
  const caps = harnessCapabilities(harness);
  const out: (CapabilityViolation | ModelViolation | PreloadViolation)[] = [];
  for (const capability of effectiveRequiredCapabilities(role)) {
    if (!caps.has(capability)) {
      out.push({ role: role.slug, capability, harness });
    }
  }
  out.push(...checkRoleModelTruthfulness(role, harness, model));
  out.push(...checkPreloadViolations(role, harness, deliveredSkillIds, gateOpts));
  return out;
}

/**
 * Pure gate: definition + harness (+ role→model binding map) → all role violations (or empty).
 * Same UnboundViolation exclusion as checkRoleTruthfulness above — see its doc comment.
 */
export function checkTruthfulness(
  definition: AgentDefinition,
  harness: string,
  roleModels: Readonly<Record<string, string>> = {},
  deliveredSkillIds?: ReadonlySet<string>,
  gateOpts?: PreloadGateOptions,
): readonly (CapabilityViolation | ModelViolation | PreloadViolation)[] {
  const out: (CapabilityViolation | ModelViolation | PreloadViolation)[] = [];
  for (const role of definition.roles) {
    out.push(...checkRoleTruthfulness(role, harness, roleModels[role.slug], deliveredSkillIds, gateOpts));
  }
  return out;
}

/** Human-readable multi-line report (empty string when no violations). */
export function formatViolations(violations: readonly TruthfulnessViolation[]): string {
  if (violations.length === 0) return "";
  return violations
    .map((v) => {
      if (isPreloadViolation(v)) {
        if (v.reason === "claude-code-limit") {
          return (
            `  role '${v.role}' preloads ${v.preloadCount} skill(s) on harness '${v.harness}', but ` +
            `claude-code injects at most the first ${CC_PRELOAD_SKILL_LIMIT} skills: names — the rest would be ` +
            `silently dropped by the harness, so the role is not written. Trim preloadSkills to ` +
            `${CC_PRELOAD_SKILL_LIMIT} or fewer (or split the role).`
          );
        }
        return (
          `  role '${v.role}' preloads skill '${v.skill}' on harness '${v.harness}', but that skill is not among ` +
          `the skills this apply delivers (kit skills, plus catalog skills materialized for this profile) — ` +
          `the role is not written, because at spawn its preloaded body would not exist. Deliver the skill ` +
          `(select it in the atom profile / add it to a catalog layer), or drop it from preloadSkills.` +
          (v.detail !== undefined ? ` ${v.detail}` : "")
        );
      }
      if (isModelViolation(v)) {
        return (
          `  role '${v.role}' is bound to model '${v.model}', which looks like ANOTHER harness's ` +
          `model id, not one harness '${v.harness}' would own — writing it would be either ` +
          `rejected loudly at runtime or silently satisfy a different harness's config, not ` +
          `this one. Known ${v.harness} aliases: ${v.allowedModels.join(", ")}. Fix the binding ` +
          `in ~/.petbox/roles.json (profile → agents.${v.harness}.roles.${v.role}.model).`
        );
      }
      // Checked by an inline `"capability" in v` rather than a second `isXViolation` guard: a
      // CapabilityViolation is structurally assignable to UnboundViolation's narrower shape
      // (both are just { role, harness } once you ignore extra fields), so two independent
      // user-defined type guards checked in sequence would let TS's negative narrowing collapse
      // the remaining branch to `never`. The `in` check on a specific literal key narrows
      // correctly instead.
      if ("capability" in v) {
        const base = `  role '${v.role}' requires capability '${v.capability}' which harness '${v.harness}' does not declare`;
        return base;
      }
      return (
        `  role '${v.role}' has NO local model binding for harness '${v.harness}' — apply ` +
        `refuses to write it without one, so it can never silently ride the session/parent ` +
        `model. Bind it: \`petbox-wire model set ${v.role} <tier> --agent ${v.harness}\` ` +
        `(or edit ~/.petbox/roles.json directly: profile → agents.${v.harness}.roles.${v.role}.model).`
      );
    })
    .join("\n");
}

/**
 * One-line WHY for a single violation — the terse form `apply`'s `result ...` line carries
 * (card wire-offline-preload-block): the multi-line `formatViolations` report still goes to
 * stderr above it, but the SINGLE line an operator or a script greps first used to name only
 * the blocked harnesses (`blocked=[opencode]`). A missing-preload violation always names the
 * skill id, so the result line can never hide WHICH skill left the role unwritten.
 */
export function briefViolationReason(v: TruthfulnessViolation): string {
  if (isPreloadViolation(v)) {
    if (v.reason === "claude-code-limit") {
      return (
        `role '${v.role}' preloads ${v.preloadCount} skill(s) — claude-code injects only the ` +
        `first ${CC_PRELOAD_SKILL_LIMIT}`
      );
    }
    return `role '${v.role}' preload skill '${v.skill}' missing`;
  }
  if (isModelViolation(v)) {
    return `role '${v.role}' bound to foreign-harness model '${v.model}'`;
  }
  if ("capability" in v) {
    return `role '${v.role}' requires capability '${v.capability}' harness '${v.harness}' does not declare`;
  }
  return `role '${v.role}' has no local model binding for harness '${v.harness}'`;
}
