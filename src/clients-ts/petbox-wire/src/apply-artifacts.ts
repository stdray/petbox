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
//   pi           → .pi/agents/<role>.md (project) / ~/.pi/agent/agents/<role>.md (user),
//                  rendered in the author's tintinweb format (renderPiAgentMarkdown) —
//                  pi is a wire target WITH CAVEATS, never a silent peer (PI_TARGET_WARNINGS).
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
  type TruthfulnessViolation,
  type UnboundViolation,
} from "./truthfulness.ts";
import {
  deliveredPreloadSkillIds,
  preloadSkillIds,
  preloadSkillsStepDetail,
  type PreloadRenderContext,
  type PreloadedSkillSection,
} from "./preload-skills.ts";
import { isChainRef } from "./chains.ts";
import { kitSkillIsProjectScoped, defaultKitTemplatesRoot } from "./skill-files.ts";
import { assemblePetboxProse, blocksForDefinition } from "./petbox-prose.ts";

export type { PreloadRenderContext } from "./preload-skills.ts";

/**
 * Render options for renderAgentMarkdown (phase 6). `harness` absent = claude-code
 * semantics (the historical default of this function's frontmatter): a preload list
 * renders as frontmatter `skills:`. `harness: "opencode"` renders NO such frontmatter
 * (opencode has no preload mechanism to read it) and NO inlined bodies either (card
 * opencode-preload-context-hook): the ids ride the per-project preload runtime file
 * (preloads.ts) and the V2 plugin injects the bodies at request time — see
 * preload-skills.ts. `preloadSections` is retained in the options type for call-site
 * compatibility but no longer feeds any render.
 */
export type RenderAgentOptions = {
  readonly harness?: string;
  readonly preloadCtx?: PreloadRenderContext | undefined;
  readonly preloadSections?: readonly PreloadedSkillSection[];
  /**
   * PetBox prose layer (petbox-prose.ts): whether `{{petbox:…}}` markers in notes expand
   * (true) or drop whole (false). Omitted = true — parity for the role-only render call
   * sites (pricing, tests) that render the shipped roster; `planApply` receives the real
   * gate from wire.ts (petbox-gate.ts: harness config declares petbox) and passes it here.
   */
  readonly petboxGate?: boolean;
  /** Blocks to assemble against; omitted = the DEFAULT roster's blocks (petbox-prose.ts). */
  readonly petboxBlocks?: Readonly<Record<string, string>> | undefined;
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
    case "pi":
      return ".pi/agents";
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

/** Shared role body (spawn / escalation / caps / notes). No protocol inject here. The `preloaded` parameter is the retired phase-6 inline carrier — no render passes it anymore (opencode bodies are plugin-injected from the preload runtime file); kept so the old composition stays expressible for pricing parity checks. */
export function buildRoleBody(
  role: AgentRole,
  preloaded?: readonly PreloadedSkillSection[],
  petboxOpts?: { readonly petboxGate?: boolean; readonly petboxBlocks?: Readonly<Record<string, string>> | undefined },
): string {
  const lines: string[] = [];
  lines.push(`# ${emittedRoleName(role)}`);
  lines.push("");
  lines.push(`Tier: \`${role.tier}\``);
  lines.push("");

  if (role.notes) {
    // THE notes assembly point (card role-prose-petbox-layer-split): petbox markers expand
    // or drop here and nowhere else in the artifact path — every harness renders this one
    // body, so the gate is the only divergence. Blocks default to the shipped DEFAULT's
    // (petbox-prose.ts blocksForDefinition rationale); planApply passes the resolved
    // definition's own blocks + the real config gate.
    lines.push(
      assemblePetboxProse(
        role.notes,
        petboxOpts?.petboxBlocks ?? blocksForDefinition(),
        petboxOpts?.petboxGate ?? true,
      ),
    );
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
// ---- pi target (card wire-minimal-default-pi-target, C) --------------------------------------
//
// pi is delivered in the AUTHOR's tintinweb format, measured from the live
// ~/.pi/agent/agents/{worker,scout}.md on the owner machine: frontmatter keys
// name/description/tools/model/thinking/skills/prompt_mode, `tools:` and `skills:` as
// comma-separated plain lists (NOT YAML arrays), `prompt_mode: replace`. This is the
// author's profile, hard-coded as a tier table below — it is NOT a claim about pi in
// general, and it is exactly why pi delivery can never be silent: without the author's
// tintinweb pi-subagents + agent-rules + petbox-pi config these files do nothing useful.

/**
 * The caveats every pi delivery must surface (doctor + apply report + generated-file header):
 * visible BEFORE a spawn, never discovered after one fails mysteriously.
 */
export const PI_TARGET_WARNINGS: readonly string[] = [
  "pi target requires the author's tintinweb pi-subagents extension (agent files alone spawn nothing)",
  "pi target requires agent-rules — am-* prose is NOT replicated by wire; delivered role bodies are wire-rendered notes, not the author's rule prose",
  "pi target requires petbox-pi for the session banner/canon (wire installs no pi protocol injection — pi has extensions, not hooks)",
  "skills.mjs deltas (e.g. the node-authoring validator path) are NOT applied by wire for pi — kit templates render without pi-specific deltas",
  "model/thinking written into installed pi files belong to the Roles panel merge — wire renders them from roles.json bindings, it does not own the panel's edits",
  "virtual router/* models are pi-local — wire does not deliver them, and chain runtime delivery is opencode-only (a chain: binding renders NO model into a pi file)",
] as const;

/** The comment header stamped at the top of every generated pi role file (after frontmatter). */
export function piTargetHeaderComment(): string {
  const lines = ["<!-- petbox-wire pi target — generated file. Author-config caveats (also printed by doctor/apply):"];
  for (const w of PI_TARGET_WARNINGS) lines.push(`  - ${w}`);
  lines.push("-->");
  return lines.join("\n");
}

/**
 * Author tier profile (tintinweb samples): tier → tools/thinking. Leaf tiers get no
 * spawn-capable tool surface beyond codemode reads; the writer tier gets edit/write.
 * `allowed_subagents` is derived from the role's OWN spawn declaration (rendered below),
 * never from this table.
 */
export const PI_TIER_PROFILE: Readonly<Record<string, { readonly tools: readonly string[]; readonly thinking: string }>> = {
  utility: {
    tools: ["read", "grep", "find", "ls", "bash", "powershell", "codemode"],
    thinking: "low",
  },
  worker: {
    tools: ["read", "grep", "find", "ls", "bash", "powershell", "edit", "write", "codemode", "block_end", "block_read"],
    thinking: "high",
  },
  reserve: {
    tools: ["read", "grep", "find", "ls", "bash", "powershell", "codemode"],
    thinking: "xhigh",
  },
  orchestrator: {
    tools: ["read", "grep", "find", "ls", "bash", "powershell", "edit", "write", "codemode", "block_end", "block_read"],
    thinking: "xhigh",
  },
};

const PI_DEFAULT_TIER_PROFILE = PI_TIER_PROFILE["worker"]!;

/**
 * Preload ids a pi file may honestly name: only skills pi actually receives on its HOME
 * surface — generic (placeholder-free) kit skills. A project-scoped skill rendered for
 * ONE project must never be preloaded from the machine-wide pi surface. Catalog ids are
 * kept (their project-scoped verdict needs their layer; the skills step delivers them
 * per the same generic/project routing and doctor names the surfaces).
 */
export function piPreloadSkillIds(role: AgentRole, opts: RenderAgentOptions = {}): string[] {
  const templatesRoot = opts.preloadCtx?.templatesRoot ?? defaultKitTemplatesRoot();
  return preloadSkillIds(role).filter((id) => !kitSkillIsProjectScoped(id, templatesRoot));
}

function quotePiDescription(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * pi (tintinweb author format) agent markdown. `model:` only when a non-chain binding
 * exists (from roles.json agents.pi) — otherwise the field is omitted and pi inherits.
 * A `chain:` binding renders NO model (chain runtime is opencode-only; planApply warns).
 * `skills:` is the author's comma list of pi-deliverable preload ids (native pi preload).
 */
export function renderPiAgentMarkdown(
  role: AgentRole,
  model?: string,
  opts: RenderAgentOptions = {},
): string {
  const profile = PI_TIER_PROFILE[role.tier] ?? PI_DEFAULT_TIER_PROFILE;
  const name = emittedRoleName(role);
  const frontLines: string[] = [
    `name: ${name}`,
    `description: ${quotePiDescription(`PetBox ${role.tier} role (${name})`)}`,
    `tools: ${profile.tools.join(", ")}`,
  ];
  const trimmed = (model ?? "").trim();
  if (trimmed && !isChainRef(trimmed)) {
    frontLines.push(`model: ${trimmed}`);
  }
  frontLines.push(`thinking: ${profile.thinking}`);
  if (role.spawn?.allowed && role.spawn.allowedRoles && role.spawn.allowedRoles.length > 0) {
    frontLines.push(
      `allowed_subagents: ${role.spawn.allowedRoles.map((r) => emittedRoleName(r)).join(", ")}`,
    );
  }
  const piSkills = piPreloadSkillIds(role, opts);
  if (piSkills.length > 0) {
    frontLines.push(`skills: ${piSkills.join(", ")}`);
  }
  frontLines.push("prompt_mode: replace");
  frontLines.push(PETBOX_MARKER_HASH_LINE);
  const body = buildRoleBody(role, undefined, opts);
  return `---\n${frontLines.join("\n")}\n---\n\n${piTargetHeaderComment()}\n\n${body.endsWith("\n") ? body : body + "\n"}`;
}

export function renderAgentMarkdown(
  role: AgentRole,
  model?: string,
  opts: RenderAgentOptions = {},
): string {
  if (opts.harness === "pi") return renderPiAgentMarkdown(role, model, opts);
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

  // opencode (card opencode-preload-context-hook): no frontmatter mechanism and NO
  // inlined bodies — the role body is the plain shared body for every harness; the
  // preload ids go to the runtime file (preloads.ts, written by wire.ts's
  // writePreloadRuntimeFile) and the V2 plugin splices the bodies in per request.
  const body = buildRoleBody(role, undefined, opts);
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
  petboxOpts?: { readonly petboxGate?: boolean; readonly petboxBlocks?: Readonly<Record<string, string>> | undefined },
): string {
  return renderAgentMarkdown(role, model, { harness, preloadCtx, ...petboxOpts });
}

/**
 * Plan artifact writes for a definition + harness + optional role→model map.
 * Emits clean roles; skips dirty roles with violations reported (not silent).
 * Does not touch the filesystem.
 *
 * `opts.petboxGate` is the petbox-prose gate (petbox-gate.ts): wire.ts computes it from
 * the harness CONFIG declaring petbox and passes it per harness/scope. Omitted = ON
 * (parity for status/pricing/test callers that plan the shipped roster).
 */
export function planApply(
  definition: AgentDefinition,
  harness: string,
  roleModels: Readonly<Record<string, string>> = {},
  preloadCtx?: PreloadRenderContext,
  opts?: { readonly petboxGate?: boolean },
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

  // Per-harness delivered set: under --offline it is that harness's own on-disk surfaces
  // (review P1: never a union across other harnesses' surfaces).
  const deliveredSkills = deliveredPreloadSkillIds(preloadCtx ?? {}, harness);
  // Why a missing preload id is missing: the skipped-step sentence ("this run delivers no
  // skills") or the offline one ("the body is not on disk") — whichever context applies.
  const preloadMissingDetail =
    preloadCtx?.skillsStepSkippedReason !== undefined
      ? preloadSkillsStepDetail(preloadCtx.skillsStepSkippedReason)
      : preloadCtx?.offlineSkills?.missingDetail;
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
      preloadMissingDetail !== undefined ? { preloadMissingDetail } : undefined,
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
    if (harness === "pi") {
      // pi caveats must be visible per render, not only in doctor: a chain: binding
      // renders NO model (chain runtime is opencode-only — renderPiAgentMarkdown omits
      // it), and a project-scoped preload id is dropped from the pi `skills:` list
      // (pi receives only generic skills on its HOME surface). Both are loud warnings,
      // never silent edits to the role.
      if (model && isChainRef(model)) {
        warnings.push(
          `role '${role.slug}' is bound to '${model.trim()}' for harness 'pi' — chain runtime delivery is opencode-only, so NO model is written into its pi file (it inherits). Virtual router/* models are pi-local; bind a concrete pi model via roles.json agents.pi if one is wanted.`,
        );
      }
      const droppedPreload = preloadSkillIds(role).filter((id) => !piPreloadSkillIds(role, { preloadCtx }).includes(id));
      if (droppedPreload.length > 0) {
        warnings.push(
          `role '${role.slug}': project-scoped preload skill(s) [${droppedPreload.join(", ")}] are NOT in its pi file's skills: list — pi preloads only from its HOME surface, where generic skills land; project-scoped skills stay per-project.`,
        );
      }
    }
    const fileName = artifactBasename(harness, role);
    // Pre-namespacing name — same file this role used to emit before petbox-namespaced-agent-names.
    // The writer uses this to find + remove an owned leftover (never a foreign file at that path).
    const legacyFileName = `${role.slug}.md`;
    // No body rendering on this path anymore (card opencode-preload-context-hook,
    // review P2 D2): every harness renders ids/frontmatter only, so a render here
    // cannot fail on a preload body — the former PreloadSkillRenderError catch that
    // turned it into an "unrenderable" violation was dead code once the opencode
    // inline composition went away. Bodies still render in exactly one place: the
    // pricing source (preloadInlineChars), where a failure is reported as an
    // uncounted body (basis + flag), never as a blocked role.
    const content = renderForHarness(harness, role, model, preloadCtx, {
      petboxGate: opts?.petboxGate ?? true,
      petboxBlocks: blocksForDefinition(definition),
    });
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
  opts?: { readonly petboxGate?: boolean },
): ApplyPlan {
  return planApply(definition, "opencode", roleModels, preloadCtx, opts);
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
