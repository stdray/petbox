// Pure compile helpers for petbox-wire apply (per-harness-artifact).
//
// planApply produces agent role files for any known harness.
// Per-role truthfulness: clean roles are emitted; dirty roles are skipped and
// reported in violations/skippedRoles (never silently drop a required line from
// a role that is emitted — the whole dirty role is blocked). "Dirty" covers a missing
// harness capability, and a local model binding that looks like ANOTHER harness's id shape
// (harness-models.ts's "foreign" tier — writing that in would be either rejected loudly by the
// target harness at runtime or silently satisfy a different harness's config, not this one).
//
// An UNBOUND declared role (reserve-unbound-inherits-session-model, owner decision 2026-07-26,
// narrowed same-card 2026-07-26 once the first cut broke the newcomer-equivalent-experience
// happy path) is gated by whether the HARNESS's model space is closed or open
// (harness-models.ts's allowedModels — non-null means closed):
//   - CLOSED (claude-code today): the kit both knows and can verify what a correct binding looks
//     like, so an absent one is dirty — a hard violation (UnboundViolation in truthfulness.ts),
//     never written. Refusing here costs the user nothing they couldn't fix: `model set` with a
//     known alias.
//   - OPEN (opencode): the kit cannot name a
//     correct binding for THIS machine's local provider config, so refusing would punish the user
//     for the kit's own ignorance, not theirs. NOT dirty: written anyway, with a loud warning
//     (see ApplyPlan.warnings) — exactly the pre-card behavior for these harnesses.
// A model that is merely unrecognized-but-shape-valid (harness-models.ts's "unknown" tier — e.g.
// a real `claude-*` id newer than the kit's small known-alias list) is NOT dirty either: it is
// written, with a warning (see modelShapeWarning in truthfulness.ts).
//
// Paths (documented harness layouts):
//   opencode     → .opencode/agent/<role>.md
//   claude-code  → .claude/agents/<role>.md
//
// model: from local roles.json binding when present. Never invent a concrete model id.
//
// Plain TS for native node type-stripping: zero deps.

import { join } from "node:path";
import { emittedRoleName, type AgentDefinition, type AgentRole } from "./agent-definition.ts";
import { isKnownHarness, type HarnessId } from "./harness-capabilities.ts";
import { allowedModels } from "./harness-models.ts";
import { PETBOX_MARKER_HASH_LINE } from "./origin-marker.ts";
import {
  checkRoleTruthfulness,
  formatViolations,
  modelShapeWarning,
  type PreloadViolation,
  type TruthfulnessViolation,
  type UnboundViolation,
} from "./truthfulness.ts";
import {
  deliveredPreloadSkillIds,
  preloadSkillIds,
  preloadSkillsStepDetail,
  preloadSkillSections,
  PreloadSkillRenderError,
  type PreloadRenderContext,
  type PreloadedSkillSection,
} from "./preload-skills.ts";

export type { PreloadRenderContext } from "./preload-skills.ts";

/**
 * Render options for renderAgentMarkdown (phase 6). `harness` absent = claude-code
 * semantics (the historical default of this function's frontmatter): a preload list
 * renders as frontmatter `skills:`. `harness: "opencode"` renders NO such frontmatter
 * (opencode has no preload mechanism to read it) and instead inlines the rendered
 * skill bodies into the role body — see preload-skills.ts for why composition happens
 * at apply time rather than in a runtime hook.
 */
export type RenderAgentOptions = {
  readonly harness?: string;
  readonly preloadCtx?: PreloadRenderContext | undefined;
  readonly preloadSections?: readonly PreloadedSkillSection[];
};

export type PlannedFile = {
  readonly relativePath: string;
  readonly content: string;
  /**
   * Where this role's file lived BEFORE namespacing (bare `role.slug`, no `petbox-` prefix),
   * relative to the harness root — same convention as relativePath. apply's writer
   * (apply-write.ts's cleanupLegacyArtifact) uses this to find and remove an old file we own;
   * it is a no-op when nothing sits there, and it NEVER touches a path that lacks our origin
   * marker (chore: petbox-namespaced-agent-names). Always distinct from relativePath — every
   * role is namespaced now.
   */
  readonly legacyRelativePath: string;
};

export type ApplyPlan = {
  readonly harness: string;
  readonly files: readonly PlannedFile[];
  /** Truthfulness violations (capability or model) for roles that were NOT written. */
  readonly violations: readonly TruthfulnessViolation[];
  /** Role slugs skipped because of violations. */
  readonly skippedRoles: readonly string[];
  /**
   * Non-blocking notices, two kinds:
   *  - A role bound to a model that classifies "unknown" (harness-models.ts) — shape-valid for
   *    the harness, just not on its small known-alias list — is written as bound, unverified.
   *  - A role with NO local model binding on an OPEN-model-space harness (allowedModels ===
   *    null — opencode) is written inheriting the session
   *    model, same as before this whole card — the kit cannot name a correct binding for it, so
   *    it warns instead of blocking (see the file header).
   * A role bound to a "foreign"-shaped id, or unbound on a CLOSED-model-space harness, is NOT a
   * warning — both are violations (see ModelViolation / UnboundViolation).
   */
  readonly warnings: readonly string[];
};

/** Relative dir (posix) for agent role files per harness. */
export function agentFilesDir(harness: HarnessId): string {
  switch (harness) {
    case "opencode":
      return ".opencode/agent";
    case "claude-code":
      return ".claude/agents";
  }
}

/**
 * The basename this role's artifact is emitted under for `harness`. THE single computation
 * point (bug: artifact-integrity-dangling-and-orphans): planApply's write path and
 * apply-orphans.ts's delete path both call it, so "what apply writes" and "what apply
 * considers legitimately ours" can never drift — a drift here would have the sweep delete a
 * live role's file, or leave a real orphan behind.
 */
export function artifactBasename(harness: HarnessId, roleOrSlug: { readonly slug: string } | string): string {
  void harness; // both supported harnesses emit `<name>.md` (see agentFilesDir)
  const name = emittedRoleName(roleOrSlug);
  return `${name}.md`;
}

/**
 * Every basename `harness`'s agent directory legitimately holds for `definition` — one per
 * DECLARED role, including roles the truthfulness gate will skip. Deliberately built from
 * `definition.roles` and not from an ApplyPlan's files: a role blocked by the gate is still a
 * role of this definition, and its (stale) artifact is a gate problem to fix, never an orphan
 * to delete.
 */
export function expectedArtifactBasenames(
  definition: AgentDefinition,
  harness: HarnessId,
): ReadonlySet<string> {
  return new Set(definition.roles.map((role) => artifactBasename(harness, role)));
}

/** Shared role body (spawn / escalation / caps / notes). No protocol inject here. `preloaded` (opencode only, phase 6) appends one `# Preloaded Skill: <id>` section per skill at the very end of the body. */
export function buildRoleBody(
  role: AgentRole,
  preloaded?: readonly PreloadedSkillSection[],
): string {
  const lines: string[] = [];
  lines.push(`# ${emittedRoleName(role)}`);
  lines.push("");
  lines.push(`Tier: \`${role.tier}\``);
  lines.push("");

  if (role.notes) {
    lines.push(role.notes);
    lines.push("");
  }

  const caps = role.requiredCapabilities;
  lines.push("## Required capabilities");
  if (caps.length === 0) {
    lines.push("- (none declared — role is harness-portable with no capability gate)");
  } else {
    for (const c of caps) lines.push(`- \`${c}\``);
  }
  lines.push("");

  // Both lists below NAME SPAWN/ESCALATION TARGETS — the literal subagent_type / handoff-role
  // string another role would use. They MUST render the same namespaced identity the target
  // role's own file is emitted under (emittedRoleName), never the bare internal role.slug —
  // otherwise a generated file would point at a subagent_type that does not exist on disk
  // (chore: petbox-namespaced-agent-names, "prose naming a spawn type renders the computed
  // name, never a constant/bare slug").
  lines.push("## Spawn");
  if (role.spawn?.allowed) {
    const allowed = role.spawn.allowedRoles?.length
      ? role.spawn.allowedRoles.map((r) => `\`${emittedRoleName(r)}\``).join(", ")
      : "(any)";
    lines.push(`- Allowed. Target roles: ${allowed}.`);
  } else {
    lines.push(
      "- Not allowed. This is a leaf role: you MUST NOT spawn subagents " +
        "(no Agent/Task/spawn tool use of any kind), regardless of what tools the " +
        "harness makes available to this session.",
    );
  }
  lines.push("");

  lines.push("## Escalation");
  if (role.escalation?.available) {
    const targets = role.escalation.targets?.length
      ? role.escalation.targets.map((t) => `\`${emittedRoleName(t)}\``).join(", ")
      : "(unspecified)";
    lines.push(`- Available → ${targets}.`);
  } else {
    lines.push("- Not available.");
  }
  lines.push("");

  if (role.slug === "explore") {
    lines.push("## Model inheritance");
    lines.push(
      "On harnesses that declare `builtin_explore_inherits_model`, inheritance is the harness default. " +
        "Do not treat inheritance as a protocol violation for this role.",
    );
    lines.push("");
  }

  if (preloaded !== undefined && preloaded.length > 0) {
    for (const section of preloaded) {
      lines.push(`# Preloaded Skill: ${section.id}`);
      lines.push("");
      lines.push(section.body.trimEnd());
      lines.push("");
    }
  }

  return lines.join("\n");
}

/**
 * Claude Code / opencode agent markdown (YAML frontmatter + body).
 * name: <emittedRoleName(role)> is the required first key — without it Claude Code will not
 * register the file as an agent at all. Namespaced
 * (`petbox-<slug>`), not the bare role.slug — see agent-definition.ts's emittedRoleName.
 * model only when bound — never invent a model id.
 * No `tools:` key: omitting it means the agent inherits the harness's full tool
 * set, including MCP — that is the intended policy (see harness-capabilities.ts).
 * Every generated file carries PETBOX_MARKER_HASH_LINE in its frontmatter (origin-marker.ts) —
 * the ONLY thing apply's write guard trusts to tell "ours" from a real user file. It is a
 * COMMENT line (`# petbox: managed`), never a frontmatter key: opencode passes unknown
 * frontmatter keys through to the LLM provider, so a bare `petbox:` key leaked into every
 * request body and strict gateways rejected it (work: wire-marker-comment-line-everywhere).
 */
export function renderAgentMarkdown(
  role: AgentRole,
  model?: string,
  opts: RenderAgentOptions = {},
): string {
  const frontLines: string[] = [`name: ${emittedRoleName(role)}`];
  if (model && model.trim()) {
    frontLines.push(`model: ${model.trim()}`);
  }
  frontLines.push(`description: PetBox ${role.tier} role (${emittedRoleName(role)})`);
  const preloadIds = preloadSkillIds(role);
  const isOpencode = opts.harness === "opencode";
  // Claude Code frontmatter preload (phase 6): the id list ONLY — the harness loads
  // each SKILL.md itself at spawn. Emitted only when the list is non-empty, so a role
  // without preloadSkills renders byte-for-byte as before this field existed.
  if (!isOpencode && preloadIds.length > 0) {
    frontLines.push(`skills: [${preloadIds.join(", ")}]`);
  }
  frontLines.push(PETBOX_MARKER_HASH_LINE);

  // opencode (phase 6): no frontmatter mechanism — the bodies are composed into the
  // role body at render (apply) time. Throws PreloadSkillRenderError on a body that
  // cannot be rendered honestly; planApply converts that to a per-role violation.
  const sections =
    isOpencode && preloadIds.length > 0
      ? (opts.preloadSections ?? preloadSkillSections(role, opts.preloadCtx ?? {}))
      : undefined;
  const body = buildRoleBody(role, sections);
  return `---\n${frontLines.join("\n")}\n---\n\n${body.endsWith("\n") ? body : body + "\n"}`;
}

/** @deprecated alias — prefer renderAgentMarkdown with `{ harness: "opencode" }` */
export function renderOpencodeAgentMarkdown(
  role: AgentRole,
  model?: string,
  opts: RenderAgentOptions = {},
): string {
  return renderAgentMarkdown(role, model, { ...opts, harness: "opencode" });
}

function renderForHarness(
  harness: HarnessId,
  role: AgentRole,
  model: string | undefined,
  preloadCtx?: PreloadRenderContext,
): string {
  return renderAgentMarkdown(role, model, { harness, preloadCtx });
}

/**
 * Plan artifact writes for a definition + harness + optional role→model map.
 * Emits clean roles; skips dirty roles with violations reported (not silent).
 * Does not touch the filesystem.
 */
export function planApply(
  definition: AgentDefinition,
  harness: string,
  roleModels: Readonly<Record<string, string>> = {},
  preloadCtx?: PreloadRenderContext,
): ApplyPlan {
  if (!isKnownHarness(harness)) {
    return {
      harness,
      files: [],
      violations: definition.roles.flatMap((role) =>
        role.requiredCapabilities.map((capability) => ({
          role: role.slug,
          capability: String(capability),
          harness,
        })),
      ),
      skippedRoles: definition.roles.map((r) => r.slug),
      warnings: [],
    };
  }

  const dir = agentFilesDir(harness);
  const files: PlannedFile[] = [];
  const violations: TruthfulnessViolation[] = [];
  const skippedRoles: string[] = [];
  const warnings: string[] = [];

  const deliveredSkills = deliveredPreloadSkillIds(preloadCtx ?? {});
  for (const role of definition.roles) {
    const model = roleModels[role.slug];
    // Gate BEFORE render: a role bound to a "foreign"-shaped model id is blocked, exactly like
    // a missing capability — never write an id that belongs to a different harness's config.
    // The phase-6 preload gate rides the same check (missing delivered id / cc >32).
    const roleViolations = checkRoleTruthfulness(
      role,
      harness,
      model,
      deliveredSkills,
      preloadCtx?.skillsStepSkippedReason !== undefined
        ? { preloadMissingDetail: preloadSkillsStepDetail(preloadCtx.skillsStepSkippedReason) }
        : undefined,
    );
    if (roleViolations.length > 0) {
      violations.push(...roleViolations);
      skippedRoles.push(role.slug);
      continue;
    }
    // apply-unbound-role-hard-refusal (reserve-unbound-inherits-session-model, owner decision
    // 2026-07-26, narrowed same-card 2026-07-26): a declared role with no local binding used to
    // be written anyway with only a warning — silently riding the session/parent model, a
    // structural version of the 2026-07-26 fable→opus incident. Blocking unconditionally,
    // though, broke newcomer-equivalent-experience's own happy path: opencode has no
    // knowable default binding, so refusing them punished the user for the KIT's ignorance, not
    // theirs. The gate is by model-space closedness, not harness identity (see file header):
    //   - CLOSED (allowedModels(harness) !== null — claude-code): a correct binding is knowable
    //     and verifiable, so absence is dirty — a hard violation, same as a capability/model one
    //     (checkRoleTruthfulness above never produces this itself — it stays the shared gate
    //     doctor also uses, where an absent binding is still legitimate inherit; this refusal is
    //     apply-only).
    //   - OPEN (allowedModels(harness) === null — opencode):
    //     no correct binding is knowable from the kit — warn loudly and still write, exactly the
    //     pre-card behavior.
    if (!model || !model.trim()) {
      if (allowedModels(harness) !== null) {
        const unbound: UnboundViolation = { role: role.slug, harness };
        violations.push(unbound);
        skippedRoles.push(role.slug);
        continue;
      }
      warnings.push(
        `role '${role.slug}' has no local model binding for harness '${harness}' — it inherits ` +
          `the session model. Bind it: \`petbox-wire model set ${role.slug} <model> --agent ${harness}\`.`,
      );
    } else {
      const shapeWarning = modelShapeWarning(role, harness, model);
      if (shapeWarning) warnings.push(shapeWarning);
    }
    const fileName = artifactBasename(harness, role);
    // Pre-namespacing name — same file this role used to emit before petbox-namespaced-agent-names.
    // The writer uses this to find + remove an owned leftover (never a foreign file at that path).
    const legacyFileName = `${role.slug}.md`;
    let content: string;
    try {
      content = renderForHarness(harness, role, model, preloadCtx);
    } catch (err) {
      if (!(err instanceof PreloadSkillRenderError)) throw err;
      const unrenderable: PreloadViolation = {
        kind: "preload",
        role: role.slug,
        harness,
        reason: "unrenderable",
        skill: err.skillId,
        detail: err.message,
      };
      violations.push(unrenderable);
      skippedRoles.push(role.slug);
      continue;
    }
    files.push({
      relativePath: join(dir, fileName).replace(/\\/g, "/"),
      legacyRelativePath: join(dir, legacyFileName).replace(/\\/g, "/"),
      content,
    });
  }

  return { harness, files, violations, skippedRoles, warnings };
}

/** Thin wrapper: planApply(..., "opencode"). */
export function planOpencodeApply(
  definition: AgentDefinition,
  roleModels: Readonly<Record<string, string>> = {},
  preloadCtx?: PreloadRenderContext,
): ApplyPlan {
  return planApply(definition, "opencode", roleModels, preloadCtx);
}

/** Loud multi-line error for CLI when roles are blocked by the gate. */
export function formatApplyBlocked(
  violations: readonly TruthfulnessViolation[],
  harness: string,
  skippedRoles?: readonly string[],
): string {
  const skip =
    skippedRoles && skippedRoles.length > 0
      ? `\n  skipped roles: ${skippedRoles.join(", ")}`
      : "";
  return (
    `apply: truthfulness gate blocked role(s) on harness '${harness}':\n` +
    formatViolations(violations) +
    skip
  );
}
