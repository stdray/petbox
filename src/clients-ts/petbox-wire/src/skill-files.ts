// Skill-template rendering + writing — split out of wire.ts (which runs main() at module top
// level and must never be imported by a test — see posix-env.ts's comment on the identical
// problem) so the per-skill substitution and multi-surface fanout stay testable.
//
// `petbox-methodology` is deliberately a THIN, project-agnostic pointer, unlike `petbox` and
// `petbox-agent-factory`: it must never bake in this repo's own methodology rules (preset
// `quartet`, the `spec_plan` gate, `ideaRef`/`specRef`, …), because a wired project may run a
// different preset, a hand-tuned custom instance, or no methodology at all. The live rules for
// THAT project are always fetched at runtime via `tasks_methodology_guide` — never hardcoded at
// wire time (see the template itself for the reasoning).
//
// Origin marker (bug: skill-files-clobber-and-apply-skips): this module used to `writeFileSync`
// unconditionally — no existence check, no marker, no refusal — the exact class `apply-write.ts`
// already closed for `.claude/agents/*.md`. A user's own hand-edited `SKILL.md` was silently
// destroyed on the next `wire`. All templates now carry `# petbox: managed` — a COMMENT line in
// their frontmatter, never a bare key (work: wire-marker-comment-line-everywhere) — and every
// write goes through `writeArtifact` (apply-write.ts): new path → write; marked existing path →
// overwrite ("own"); unmarked existing path → refused
// ("blocked"), UNLESS it is byte-for-byte identical to what the PRE-marker template would have
// rendered, in which case it is a leftover from before this fix and gets promoted ("migrated") —
// without that carve-out, the very first `wire`/`apply` after this fix would block on every
// skill file the owner already has on disk.
//
// Rename cleanup (bug: wire-skill-cleanup-on-replace): the write loop below also SWEEPS the
// paths a previous delivery used, per `SkillTemplateSpec.legacyDirs`. `cleanupLegacyArtifact`
// existed for exactly this and had one caller — the agent-role rename in wire.ts — while the
// skill pipeline had none, so renaming a delivered skill's directory left its old SKILL.md on
// disk forever: a standing instruction to use a skill that no longer exists, which no later
// `wire`, `apply`, `doctor` or `status` would ever mention again (they all iterate the CURRENT
// PROJECT_SKILLS and never look at a name that left it). Deletion keeps that function's
// contract untouched — a `petbox: managed` file and nothing else — so a foreign file, or one
// the project declared `petbox: manual`, survives the sweep at an old name just as it survives
// a write at the current one.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupLegacyArtifact, writeArtifact, type LegacyCleanupOutcome } from "./apply-write.ts";
import {
  hasPetboxMarker,
  isDeclaredManual,
  isModelInvocationDisabled,
  PETBOX_DIGEST_KEY,
  PETBOX_MARKER_HASH_LINE,
  readArtifactState,
  readArtifactStateFromComment,
  readDigestMode,
  readPetboxProvenanceFromComment,
  type ArtifactState,
  type SkillDigestMode,
  type SkillInvocationMode,
} from "./origin-marker.ts";

// Skill surfaces wire.ts writes rendered skill bodies into. opencode is intentionally absent: it
// discovers skills through its Claude-compatible path (`.claude/skills/…`), and a second
// same-name copy under `.opencode/skills/` would be a duplicate whose resolution opencode does
// not document. Droid reads its own `.factory/skills/` root (its compat path is
// `.agent/skills/`, NOT `.claude/skills/`), so it needs a dedicated copy.
// qwen is absent for a THIRD reason, distinct from opencode's and droid's: it reads foreign skill
// roots through its own `skills.directories` setting, so it is wired by a POINTER at the
// `.claude` surface below (qwen-project-settings.ts) rather than by a third copy of every skill
// body on disk. `claudeSkillsDir` is that pointer's single source of truth — same segments, one
// definition, so the two can never drift into naming different directories.
const CLAUDE_SKILLS_SURFACE = [".claude", "skills"] as const;

export const SKILL_SURFACES: string[][] = [
  [...CLAUDE_SKILLS_SURFACE], // Claude Code (native) + opencode (Claude-compatible discovery)
  [".factory", "skills"], // Factory Droid (native)
];

/** The `.claude/skills` root inside `projectDir`. Absolute iff `projectDir` is — and every caller
 * passes an absolute project root, because qwen resolves a relative `skills.directories` entry
 * against the runtime's cwd (see qwen-project-settings.ts's header). */
export function claudeSkillsDir(projectDir: string): string {
  return join(projectDir, ...CLAUDE_SKILLS_SURFACE);
}

export type SkillTemplateSpec = {
  // Directory name — used BOTH as the template's subdir under templatesRoot AND as the target
  // skill folder name under every SKILL_SURFACES root (e.g. "petbox-methodology" reads
  // <templatesRoot>/petbox-methodology/SKILL.md and writes .claude/skills/petbox-methodology/SKILL.md).
  dir: string;
  // Whether the template uses the {{WORKSPACE}} placeholder (only `petbox` does, for its UI URL).
  needsWorkspace: boolean;
  // Digest mode (spec: wire-skill-invocation-mode). "auto" = the agent is told about this skill
  // unprompted, through the salience digest (buildAutoSkillsIndex below); "manual" = it is left
  // out of that digest. The registry value here is the DECLARED intent; the template's own
  // frontmatter carries `petbox-digest: <mode>` and is what the digest actually reads on disk —
  // the two are pinned together by a parity test (skill-files.test.ts), the same discipline
  // PROJECT_SKILLS<->templates/ already has.
  //
  // This is DELIBERATELY a separate axis from `invocation` below (task:
  // card-check-must-stay-agent-invocable, which split the two after they were conflated by
  // commit 0daca301): a skill can be out of the salience digest yet still callable by the agent
  // on its own initiative once it decides the task fits — `petbox-second-reading` is exactly
  // that case, `digestMode: "manual"` + `invocation: "agent"`.
  digestMode: SkillDigestMode;
  // Who is allowed to invoke this skill at all (spec: card-check-must-stay-agent-invocable).
  // "agent" = the model may call it itself (via the Skill tool / `skill(name)`), same as any
  // other skill. "user" = the OWNER decided this skill only ever runs from an explicit human
  // slash-command; the template's frontmatter carries `disable-model-invocation: true`, which is
  // the actual Claude-Code/Droid lever that refuses a model-initiated call
  // (`isModelInvocationDisabled` in origin-marker.ts) — pinned together by a parity test
  // (skill-files.test.ts). Independent of `digestMode`: an "agent" skill can still be
  // `digestMode: "manual"` (not surfaced unprompted, but callable once the agent decides it
  // applies) — `petbox-second-reading` is that combination.
  invocation: SkillInvocationMode;
  // Directory names this skill was delivered under BEFORE (bug: wire-skill-cleanup-on-replace).
  // After the current path is successfully written, each of these is swept: the kit was the only
  // source of truth for what it put there, so leaving it behind is a standing instruction to
  // read a skill that no longer exists. Removal still requires the `petbox: managed` marker —
  // a foreign or declared-manual file at an old name is reported and kept, never deleted.
  // Empty/absent for a skill that has never moved.
  legacyDirs?: readonly string[];
  // Additional files rendered and written NEXT TO SKILL.md, under the same skill directory, on
  // every surface (spec: bash-quoting-collapses-backslashes-not-just-echo). Filenames only —
  // resolved against `<templatesRoot>/<dir>/<filename>` for the source and
  // `<surface>/<dir>/<filename>` for every target. Rendered through the same
  // {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}} substitution as SKILL.md (a no-op for a template with none
  // placeholder). Unlike SKILL.md these are typically NOT markdown (e.g. `validate-body.mjs`) so
  // they cannot carry YAML frontmatter; provenance is a leading `// petbox: managed` comment line
  // instead (origin-marker.ts's *FromComment functions) — same three-state clobber contract
  // (managed/manual/foreign), no frontmatter-migration carve-out (there is no pre-marker history
  // for a file that never existed before this mechanism). Empty/absent for a skill with no
  // sibling assets.
  extraFiles?: readonly string[];
};

// Every skill wire.ts renders into a freshly-wired project (see writeSkillFiles / wire.ts step 7).
export const PROJECT_SKILLS: SkillTemplateSpec[] = [
  { dir: "petbox", needsWorkspace: true, digestMode: "auto", invocation: "agent" },
  { dir: "petbox-agent-factory", needsWorkspace: false, digestMode: "manual", invocation: "user" },
  { dir: "petbox-methodology", needsWorkspace: false, digestMode: "auto", invocation: "agent" },
  { dir: "petbox-write-economy", needsWorkspace: false, digestMode: "auto", invocation: "agent" },
  {
    dir: "petbox-node-authoring",
    needsWorkspace: false,
    digestMode: "auto",
    invocation: "agent",
    // The zero-dependency validator and the standalone-page renderer ship as REAL FILES, not
    // fenced code blocks SKILL.md asks the reader to retype (spec:
    // bash-quoting-collapses-backslashes-not-just-echo) — a retyped copy is exactly what a
    // backslash-collapsing write pipeline corrupts.
    extraFiles: ["validate-body.mjs", "page-render.mjs"],
  },
  {
    dir: "petbox-analysis-workspace",
    needsWorkspace: false,
    digestMode: "manual",
    invocation: "user",
    legacyDirs: ["analysis-workspace"],
  },
  {
    dir: "petbox-factory-run",
    needsWorkspace: false,
    digestMode: "manual",
    invocation: "user",
    legacyDirs: ["factory-run"],
  },
  // digestMode "manual" (not surfaced unprompted) but invocation "agent" — the whole point of
  // this task: the agent must be able to call this check on its own initiative before spawning a
  // worker on an ask that admits more than one reading, even though it never shows up in the
  // salience digest. `legacyDirs`: replaces `petbox-card-check` (task:
  // replace-card-check-with-second-reading-skill) — the old skill scored a result against the
  // executor's own plan instead of the ask, which certified a narrowed scope as complete; this
  // one checks the ask itself, blind, before any plan or diff exists.
  {
    dir: "petbox-second-reading",
    needsWorkspace: false,
    digestMode: "manual",
    invocation: "agent",
    legacyDirs: ["petbox-card-check"],
  },
];

// Substitute {{PROJECT}}, {{WORKSPACE}} and {{ENV_VAR}}. Safe to call uniformly even for a
// template that has none of these placeholders — replace() on a pattern with zero matches is a
// no-op.
//
// {{ENV_VAR}} (bug: write-economy-skill-hardcodes-system-key-env) is the name of the env var THIS
// wire actually persisted for THIS project (wire.ts step 1's `envVar`, threaded down from
// RegistryEntry.envVar / ResolvedProject.envVar — never recomputed from `project` here, because an
// already-wired directory may have a CUSTOMIZED name, e.g. via `--env`, that no longer matches
// wire-identity.ts's deriveEnvVar default). A template that hardcodes a literal var name instead
// (e.g. `$PETBOX_API_KEY`) is silently wrong for every project except the one whose default
// happens to render that exact name — verified live: `$PETBOX_API_KEY` against a non-`$system`
// project's /api/blobs endpoint is a 403, the project's own `PETBOX_<SLUG>_API_KEY` is a 200.
export function renderSkillTemplate(tpl: string, project: string, workspace: string, envVar: string): string {
  return tpl
    .replace(/\{\{PROJECT\}\}/g, project)
    .replace(/\{\{WORKSPACE\}\}/g, workspace)
    .replace(/\{\{ENV_VAR\}\}/g, envVar);
}

// What the PRE-declaration template used to render, byte-for-byte, for the migration carve-out
// below. The two declaration lines (`# petbox: managed` from the clobber fix, `petbox-digest: …`
// from the invocation-mode contract) are the ONLY things those two changes added to the
// templates, so stripping both back out of a freshly rendered body reconstructs the legacy
// output — no separate "old template" copy to keep in sync. Both must be stripped: a file
// materialized by a pre-fix wire carries NEITHER, so leaving the digest line in would make the
// comparison miss and a legitimate migration candidate would be refused instead.
const MARKER_LINE_WITH_EOL = new RegExp(`^${PETBOX_MARKER_HASH_LINE}\\r?\\n`, "m");
const DIGEST_LINE_WITH_EOL = new RegExp(`^${PETBOX_DIGEST_KEY}:[ \\t]*\\S+[ \\t]*\\r?\\n`, "m");
function stripMarkerLine(rendered: string): string {
  return rendered.replace(MARKER_LINE_WITH_EOL, "").replace(DIGEST_LINE_WITH_EOL, "");
}

export type SkillWriteOutcome =
  | {
      readonly kind: "written";
      readonly path: string;
      readonly reason: "new" | "own" | "unchanged" | "migrated" | "adopted";
    }
  // The project declared this path its own (`petbox: manual`). Left untouched — and this is a
  // LEGAL outcome, not a conflict: it must never reach an exit code (spec:
  // wire-skill-manual-declared-not-error). Distinct from "blocked", which is the undeclared
  // foreign file the operator still has to sort out by hand.
  | { readonly kind: "declared-manual"; readonly path: string }
  | { readonly kind: "blocked"; readonly path: string };

// Write one rendered skill body to `absPath`, same clobber contract as apply-write.ts's
// writeArtifact PLUS the one-time migration carve-out: an existing file with no origin marker
// that is byte-for-byte equal to `legacyRendered` (what the pre-marker template produced) is a
// leftover from before this fix, not a foreign file — it is promoted in place (reason
// "migrated"). Anything else unmarked is a real user file and is refused, untouched, same as
// writeArtifact.
function writeSkillArtifact(
  absPath: string,
  rendered: string,
  legacyRendered: string,
  opts: { readonly dryRun?: boolean; readonly adopt?: boolean } = {},
): SkillWriteOutcome {
  if (existsSync(absPath)) {
    let existing: string | undefined;
    try {
      existing = readFileSync(absPath, "utf8");
    } catch {
      existing = undefined; // unreadable — let writeArtifact's own guard classify it (blocked)
    }
    // Declared manual — the project owns this path. Checked BEFORE the migration carve-out and
    // before writeArtifact, because both of those would otherwise write: nothing here may touch
    // the file, and the caller must not treat the skip as a failure.
    if (existing !== undefined && isDeclaredManual(existing)) {
      return { kind: "declared-manual", path: absPath };
    }
    if (existing !== undefined && !hasPetboxMarker(existing) && existing === legacyRendered) {
      if (!opts.dryRun) {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, rendered, "utf8");
      }
      return { kind: "written", path: absPath, reason: "migrated" };
    }
  }
  const outcome = writeArtifact(absPath, rendered, opts);
  return outcome.kind === "blocked"
    ? { kind: "blocked", path: absPath }
    : { kind: "written", path: absPath, reason: outcome.reason };
}

/**
 * Write one rendered skill ASSET (a `spec.extraFiles` sibling, e.g. `validate-body.mjs`) to
 * `absPath`. Same three-outcome clobber contract as writeSkillArtifact/writeArtifact — new path
 * writes, an existing `// petbox: managed` file is refreshed (byte-identical is "unchanged"), an
 * existing `// petbox: manual` file is left alone and reported as such, anything else undeclared
 * is refused — but keyed off the leading-COMMENT marker (origin-marker.ts's *FromComment), not
 * YAML frontmatter: an asset is typically source code (e.g. `.mjs`) that cannot open with a bare
 * `---` line. No migration carve-out: unlike SKILL.md, there is no pre-marker history for a file
 * this mechanism is the first thing to ever write.
 */
function writeSkillAssetFile(
  absPath: string,
  rendered: string,
  opts: { readonly dryRun?: boolean } = {},
): SkillWriteOutcome {
  if (existsSync(absPath)) {
    let existing: string | undefined;
    try {
      existing = readFileSync(absPath, "utf8");
    } catch {
      existing = undefined; // unreadable — treat as foreign, never overwrite what we can't inspect
    }
    if (existing === undefined) return { kind: "blocked", path: absPath };
    const provenance = readPetboxProvenanceFromComment(existing);
    if (provenance === "manual") return { kind: "declared-manual", path: absPath };
    if (provenance !== "managed") return { kind: "blocked", path: absPath };
    if (existing === rendered) return { kind: "written", path: absPath, reason: "unchanged" };
    if (!opts.dryRun) writeFileSync(absPath, rendered, "utf8");
    return { kind: "written", path: absPath, reason: "own" };
  }
  if (!opts.dryRun) {
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, rendered, "utf8");
  }
  return { kind: "written", path: absPath, reason: "new" };
}

/** One swept pre-rename path. `outcome` is cleanupLegacyArtifact's own verdict, unchanged. */
export type SkillCleanupOutcome = {
  readonly path: string;
  readonly outcome: LegacyCleanupOutcome;
  /** True when the emptied skill directory was removed too (no orphan folder left behind). */
  readonly removedDir: boolean;
};

export type SkillWriteResult = {
  /** One per (skill × surface), in write order. */
  readonly writes: SkillWriteOutcome[];
  /** One per swept pre-rename path — only for specs that declare `legacyDirs`. */
  readonly cleanups: SkillCleanupOutcome[];
};

/**
 * Remove the SKILL.md a previous delivery left at `legacyDir`, and the directory with it once it
 * is empty (bug: wire-skill-cleanup-on-replace — a leftover folder is an orphan even when the
 * only file in it is gone). Deletion goes through cleanupLegacyArtifact, so its contract holds
 * unchanged: ONLY a `petbox: managed` file is ever unlinked. A foreign file, a file the project
 * declared `petbox: manual`, or one we could not even read is reported and left exactly where it
 * is. The directory is removed only when it is empty, which means a legacy skill folder holding
 * anything else the kit did not write (a `references/`, the project's own notes) survives whole.
 */
function cleanupLegacySkillDir(
  dir: string,
  surface: string[],
  legacyDir: string,
  opts: { readonly dryRun?: boolean } = {},
): SkillCleanupOutcome {
  const legacySkillDir = join(dir, ...surface, legacyDir);
  const legacyPath = join(legacySkillDir, "SKILL.md");
  const outcome = cleanupLegacyArtifact(legacyPath, opts);
  let removedDir = false;
  if (outcome === "removed" && !opts.dryRun) {
    try {
      rmdirSync(legacySkillDir); // throws ENOTEMPTY when anything else lives there — then keep it
      removedDir = true;
    } catch {
      // not empty, or already gone — either way there is nothing of ours left to remove
    }
  }
  return { path: legacyPath, outcome, removedDir };
}

// Render every `specs` entry from templatesRoot and write it into every SKILL_SURFACES root
// under dir. Returns one write outcome per (skill × surface) for SKILL.md, PLUS one more per
// (skill × surface × extraFiles entry) for any sibling assets that spec declares, in write
// order, for the caller's log lines — a "blocked" outcome means a real, non-PetBox file already
// sat at that path and was left byte-for-byte untouched, and "declared-manual" means the project
// owns that path (see writeSkillArtifact/writeSkillAssetFile above) — plus one cleanup outcome
// per swept pre-rename path.
//
// `specs` defaults to PROJECT_SKILLS and exists so the rename/cleanup behaviour can be exercised
// against a fixture registry: the delivered set has no legacy names of its own yet (the renames
// land in petbox-skill-naming), and a mechanism that DELETES FILES must not go untested until
// the day its first real caller appears.
export function writeSkillFiles(
  dir: string,
  templatesRoot: string,
  project: string,
  workspace: string,
  envVar: string,
  specs: readonly SkillTemplateSpec[] = PROJECT_SKILLS,
  opts: {
    readonly dryRun?: boolean;
    /** `--adopt` membership test for ONE path (card: normalize-all-environments-to-default item
     * 2). A predicate rather than a set so this module never has to know how paths are
     * normalized across platforms — that belongs to adopt-paths.ts, which owns the comparison. */
    readonly adopt?: (absPath: string) => boolean;
  } = {},
): SkillWriteResult {
  const writes: SkillWriteOutcome[] = [];
  const cleanups: SkillCleanupOutcome[] = [];
  for (const spec of specs) {
    const tpl = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
    const rendered = renderSkillTemplate(tpl, project, workspace, envVar);
    const legacyRendered = stripMarkerLine(rendered);
    for (const surface of SKILL_SURFACES) {
      const skillPath = join(dir, ...surface, spec.dir, "SKILL.md");
      const outcome = writeSkillArtifact(skillPath, rendered, legacyRendered, {
        ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
        ...(opts.adopt !== undefined ? { adopt: opts.adopt(skillPath) } : {}),
      });
      writes.push(outcome);
      // Sibling assets (spec.extraFiles, e.g. petbox-node-authoring's validate-body.mjs) land in
      // the SAME skill directory as SKILL.md on this surface, independent of whether SKILL.md
      // itself changed — a stale asset next to a freshly-migrated SKILL.md would be exactly the
      // kind of half-applied state this mechanism exists to prevent. Rendered through the same
      // {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}} substitution as SKILL.md (a no-op for a template with none).
      for (const assetName of spec.extraFiles ?? []) {
        const assetTpl = readFileSync(join(templatesRoot, spec.dir, assetName), "utf8");
        const assetRendered = renderSkillTemplate(assetTpl, project, workspace, envVar);
        const assetPath = join(dir, ...surface, spec.dir, assetName);
        writes.push(
          writeSkillAssetFile(assetPath, assetRendered, {
            ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
          }),
        );
      }
      // Sweep the pre-rename copies ONLY after the replacement actually landed — never orphan a
      // skill by deleting the old file when the new one could not be written (identical rule to
      // the agent-role rename cleanup in wire.ts, which this pipeline had no equivalent of).
      // "blocked" and "declared-manual" are both non-writes, so neither triggers a sweep. In a
      // dry run the "write" was only simulated, but the SAME would-sweep preview still applies —
      // opts.dryRun flows into cleanupLegacySkillDir below, same as the write above.
      if (outcome.kind !== "written") continue;
      for (const legacyDir of spec.legacyDirs ?? []) {
        if (legacyDir === spec.dir) continue;
        // Explicitly narrowed to { dryRun } — `--adopt` is a WRITE-side lever only. A sweep
        // deletes, and deletion stays marker-gated with no override anywhere in this package.
        cleanups.push(
          cleanupLegacySkillDir(dir, surface, legacyDir, {
            ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
          }),
        );
      }
    }
  }
  return { writes, cleanups };
}

// ---- template-drift comparison (bugs: skill-files-clobber-and-apply-skips [item 3],
// builtin-definition-drifts-no-catchup [item 3]) -----------------------------------------------
//
// Both bugs' bodies named the SAME remaining gap: `status` grew the "is this skill file
// materialized, and does it still match the current template" comparison, but `doctor` never
// looked at skills at all. This is the ONE place that comparison lives — `status.ts` and
// `wire.ts`'s `runDoctor` both call `checkSkillFile`/`formatSkillFile`/`buildSkillReports`
// instead of each re-deriving it. `ArtifactState`/`readArtifactState` live in origin-marker.ts
// (not skill-specific — status.ts's per-role lines use the same classifier).

export type SkillFileReport = {
  readonly path: string;
  readonly state: ArtifactState;
  /** "unknown" when the expected render could not be computed (workspace unresolved, offline). */
  readonly matchesTemplate: boolean | "unknown";
};

// Shared compare step behind checkSkillFile/checkSkillAssetFile: given a path and an ALREADY
// CLASSIFIED state (frontmatter-derived for SKILL.md, comment-derived for an extraFiles asset —
// the two classifiers differ, this comparison never needs to know which one ran), decide the
// match verdict. One implementation so the absent/manual/unknown/foreign/compare branching can
// never drift between the two marker shapes.
function compareArtifactToRendered(absPath: string, state: ArtifactState, rendered: string | undefined): SkillFileReport {
  if (state === "absent") return { path: absPath, state, matchesTemplate: false };
  // Declared manual: the kit does not render this path, so "does it match the template" is not a
  // question that has an answer — never a drift report, never a foreign report.
  if (state === "manual") return { path: absPath, state, matchesTemplate: "unknown" };
  if (rendered === undefined) return { path: absPath, state, matchesTemplate: "unknown" };
  if (state === "foreign") return { path: absPath, state, matchesTemplate: false };
  let content: string;
  try {
    content = readFileSync(absPath, "utf8");
  } catch {
    return { path: absPath, state, matchesTemplate: "unknown" };
  }
  return { path: absPath, state, matchesTemplate: content === rendered };
}

/** Compare one materialized SKILL.md against `rendered` (undefined when the expected render is
 * unavailable — offline, or a workspace-needing template with no probed workspace). Provenance
 * read from YAML frontmatter (origin-marker.ts's readArtifactState) — for an extraFiles sibling
 * asset (no frontmatter possible) use checkSkillAssetFile instead. */
export function checkSkillFile(absPath: string, rendered: string | undefined): SkillFileReport {
  return compareArtifactToRendered(absPath, readArtifactState(absPath), rendered);
}

/** Compare one materialized `extraFiles` sibling asset (e.g. `validate-body.mjs`) against
 * `rendered` — same three-outcome drift contract as checkSkillFile (untouched / matches;
 * user-modified or replaced / foreign or drifted; declared manual / left alone), but provenance
 * is read from the asset's leading `// petbox: managed|manual` COMMENT line
 * (origin-marker.ts's readArtifactStateFromComment), never the frontmatter parser — an asset is
 * typically source code that cannot open with a bare `---` line. */
export function checkSkillAssetFile(absPath: string, rendered: string | undefined): SkillFileReport {
  return compareArtifactToRendered(absPath, readArtifactStateFromComment(absPath), rendered);
}

/** Human-readable line for one report — distinguishes a foreign (BLOCKED) file, whose remedy is
 * "sort it out yourself" (never touched, never diffed), from an owned file that has DRIFTED from
 * the current template, whose remedy is "re-run apply/wire". These are different defects and
 * every caller (status, doctor) must say so distinctly, not fold them into one "mismatch". */
export function formatSkillFile(report: SkillFileReport): string {
  const base =
    report.state === "absent"
      ? "not materialized"
      : report.state === "foreign"
        ? "BLOCKED — a foreign (non-PetBox) file sits here"
        : report.state === "manual"
          ? "declared manual (`# petbox: manual`) — the project owns this path"
          : "materialized (ours)";
  const match =
    report.state === "manual"
      ? " — left alone on purpose, not compared"
      : report.matchesTemplate === "unknown"
        ? " — template match unknown (workspace not resolved; run online to verify)"
        : report.matchesTemplate
        ? " — matches the current template"
        : report.state === "ours"
          ? " — DRIFTED from the current template (re-run apply/wire to refresh)"
          : "";
  return `${report.path}: ${base}${match}`;
}

// One report per (PROJECT_SKILLS spec x SKILL_SURFACES surface) under `root`, comparing each
// materialized file against what the CURRENT template renders for `project`/`workspace`.
// `workspace` undefined means unresolved (offline, unregistered project, or a failed probe) — a
// spec needing {{WORKSPACE}} (only `petbox`) then gets `matchesTemplate: "unknown"` rather than a
// false mismatch; a spec that doesn't need it still renders and compares normally, same as
// status.ts always did. Shared by `status` (pillar 4) and `doctor` (skill-drift check).
export function buildSkillReports(
  root: string,
  templatesRoot: string,
  project: string,
  workspace: string | undefined,
  envVar: string,
): SkillFileReport[] {
  const reports: SkillFileReport[] = [];
  for (const spec of PROJECT_SKILLS) {
    const canRender = workspace !== undefined || !spec.needsWorkspace;
    let rendered: string | undefined;
    if (canRender) {
      try {
        const tpl = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
        rendered = renderSkillTemplate(tpl, project, workspace ?? "", envVar);
      } catch {
        rendered = undefined;
      }
    }
    for (const surface of SKILL_SURFACES) {
      const absPath = join(root, ...surface, spec.dir, "SKILL.md");
      reports.push(checkSkillFile(absPath, rendered));

      // Sibling assets (spec.extraFiles) get the SAME drift comparison as SKILL.md, just through
      // the comment-marker classifier (checkSkillAssetFile) — this is the parity fix this
      // function exists for (bug: skill-extra-files-drift-not-checked): before it, a hand-edited
      // or replaced validate-body.mjs was invisible to both `doctor` and `status` even though
      // SKILL.md right next to it was fully checked.
      for (const assetName of spec.extraFiles ?? []) {
        let assetRendered: string | undefined;
        if (canRender) {
          try {
            const assetTpl = readFileSync(join(templatesRoot, spec.dir, assetName), "utf8");
            assetRendered = renderSkillTemplate(assetTpl, project, workspace ?? "", envVar);
          } catch {
            assetRendered = undefined;
          }
        }
        const assetPath = join(root, ...surface, spec.dir, assetName);
        reports.push(checkSkillAssetFile(assetPath, assetRendered));
      }
    }
  }
  return reports;
}

// ---- workspace probe (dedup: status.ts and wire.ts each carried their own ~12-line copy of the
// SAME GET /api/auth/validate probe for the `petbox` skill template's {{WORKSPACE}} placeholder —
// the registry never stores workspace, so every caller that renders or compares that template
// needs to ask the server) --------------------------------------------------------------------

export type WorkspaceProbeResult =
  | { readonly ok: true; readonly workspace: string }
  | { readonly ok: false; readonly reason: "network" }
  | { readonly ok: false; readonly reason: "forbidden" }
  // The server DID answer — a live fact, never "unreachable" (bug:
  // probe-collapses-http-errors-into-network). `status` is always carried so a caller can name
  // the code; `retryAfterSeconds` is populated best-effort when the error body carries one (this
  // is exactly PetBox's own 503 deploy_in_progress shape — see the module doc comment below —
  // but the field is read generically, not gated on status === 503, in case another endpoint ever
  // reuses the same convention).
  | { readonly ok: false; readonly reason: "http-error"; readonly status: number; readonly retryAfterSeconds?: number }
  | { readonly ok: false; readonly reason: "parse-error" }
  | { readonly ok: false; readonly reason: "no-workspace-field" };

/**
 * Resolve the live workspace for a project. Distinguishes WHY it failed
 * (wire-silent-failures-invisible / probe-collapses-http-errors-into-network) instead of folding
 * every non-2xx response into "network": that used to claim the server was unreachable even when
 * it had just answered with e.g. a 500 or a 503 — a direct lie the caller then repeated verbatim
 * ("could not reach ... (network/timeout)"). The taxonomy now separates:
 *   - "network"  — fetch itself threw (offline/timeout/abort) — the only case "could not reach"
 *                  is honest;
 *   - "forbidden" — 401/403, a scope problem, not connectivity;
 *   - "http-error" — any OTHER non-2xx status; the server responded, full stop. Carries `status`
 *                  so the caller can name it, and best-effort `retryAfterSeconds` for a body like
 *                  PetBox's own 503 deploy-in-progress shape
 *                  (`{"error":"service_unavailable","reason":"deploy_in_progress","retryAfterSeconds":60}`,
 *                  with a matching `Retry-After` header) — that state is self-recovering during a
 *                  redeploy, not a defect to chase, and callers should say so rather than send the
 *                  operator off to debug their network;
 *   - "parse-error" — 2xx but the body did not parse as JSON;
 *   - "no-workspace-field" — 2xx, parsed, but no usable `workspace`/`Workspace` string (older
 *                  server).
 * A caller that only needs a yes/no can still check `.ok`.
 */
export async function probeWorkspace(baseUrl: string, apiKey: string, timeoutMs = 8000): Promise<WorkspaceProbeResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let resp: Response;
    try {
      resp = await fetch(`${baseUrl}/api/auth/validate`, {
        method: "GET",
        // Connection: close so this socket doesn't linger keep-alive after the response — apply
        // /doctor/status are all short-lived CLI processes, and a kept-alive socket is a libuv
        // handle that either stalls natural process exit or races a forced process.exit() against
        // the handle's own close teardown (same crash class canon.ts's fetchCanon documents; the
        // original two copies of this probe used the bare AbortSignal.timeout() shorthand
        // instead, which leaves the exact same handle behind — reproduced empirically as a
        // `UV_HANDLE_CLOSING` assertion crash on Windows the first time a test exercised doctor's
        // new skill-drift check against a real server).
        headers: { "X-Api-Key": apiKey, Connection: "close" },
        signal: ctrl.signal,
      });
    } catch {
      return { ok: false, reason: "network" };
    }
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, reason: "forbidden" };
    }
    if (!resp.ok) {
      // The server answered with an error status — never "network". Best-effort peek at the body
      // for a retryAfterSeconds field (PetBox's 503 deploy_in_progress shape); an unparseable or
      // absent body still carries a meaningful status code, so this never turns into a "network"
      // classification either.
      let retryAfterSeconds: number | undefined;
      try {
        const errBody: any = await resp.json();
        if (typeof errBody?.retryAfterSeconds === "number") retryAfterSeconds = errBody.retryAfterSeconds;
      } catch {
        // best effort only
      }
      return {
        ok: false,
        reason: "http-error",
        status: resp.status,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    }
    let body: any;
    try {
      body = await resp.json();
    } catch {
      return { ok: false, reason: "parse-error" };
    }
    const ws = body?.workspace ?? body?.Workspace;
    if (typeof ws === "string" && ws.trim().length > 0) return { ok: true, workspace: ws.trim() };
    return { ok: false, reason: "no-workspace-field" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared human text for a failed probe — every caller (doctor's skill-drift check, apply's skill
 * refresh) renders this SAME wording so the reason taxonomy above and its prose never drift apart
 * (previously wire.ts carried two near-identical ternary chains). An HTTP error is never described
 * as unreachable; 503 gets its own retry-after phrasing since PetBox's own redeploy window answers
 * 503 by design (self-recovering, not a defect to chase — see probeWorkspace's doc comment).
 */
export function describeWorkspaceProbeFailure(probe: Extract<WorkspaceProbeResult, { readonly ok: false }>): string {
  switch (probe.reason) {
    case "forbidden":
      return "the API key was rejected (401/403 — check its scopes), not merely offline";
    case "no-workspace-field":
      return "the server responded but did not report a workspace (older server?)";
    case "parse-error":
      return "the server responded 200 but the body did not parse as JSON";
    case "network":
      return "could not reach /api/auth/validate (network/timeout)";
    case "http-error":
      if (probe.status === 503) {
        const retry = probe.retryAfterSeconds !== undefined ? ` — retry in ~${probe.retryAfterSeconds}s` : "";
        return `the server is deploying (HTTP 503, service_unavailable) — this is self-recovering, not a network problem${retry}`;
      }
      return `the server responded with HTTP ${probe.status} (reachable — not a transport/connectivity failure)`;
  }
}

// ---- opencode salience index (bug: opencode-skills-not-autoinjected) --------------------------
//
// opencode ALREADY resolves a skill's body lazily, on demand, via its native `skill` tool — the
// exact same progressive-disclosure shape Claude Code and Droid use (confirmed against
// https://opencode.ai/docs/skills/ and https://docs.factory.ai/harness/skills: cheap name+
// description always listed, full body fetched only on an explicit call). That mechanism is not
// missing and must not be duplicated (project rule m-9a5acb03389d4337bef2407131e59e19: "don't
// duplicate a cheap surface into an expensive one" — an earlier version of this fix injected full
// bodies, ~47.5KB across the six petbox-* skills in this repo, into EVERY session's system
// prompt; reserve returned it for exactly this reason). What was actually missing was salience:
// the agent has to notice a skill exists, pick the right one, and decide to call it, with nothing
// forcing that noticing to happen. So this module builds a SALIENCE INDEX, not a body copy: one
// short line per petbox-* skill naming WHEN to call it, derived from that skill's own
// `description:` frontmatter (the "Use ..." sentence — the house convention every current
// petbox-* skill already follows) so it can never drift into a second copy of the skill's
// content. The actual body still arrives lazily, through the untouched native `skill` tool.
//
// Scoped by DECLARATION, not by directory name: a skill enters the digest iff its materialized
// frontmatter says `petbox-digest: auto` (spec: wire-skill-invocation-mode). The earlier rule
// — "directory name starts with petbox" — is gone, and it had to go: every delivered skill is
// heading for a `petbox-*` name (work: petbox-skill-naming), after which the prefix separates
// nothing. It was already wrong in principle: nothing stops a project from giving a repo-native,
// kit-undelivered skill a `petbox-` prefixed name (this repo's own `petbox-methodology-system`
// was exactly that case, before it was folded into the kit template and removed), yet the
// directory-name rule would still put it in every opencode session's system prompt; a skill that
// exists to be called deliberately (`petbox-second-reading`, `petbox-factory-run`) is
// `petbox-`/deliberate and would have joined it too. Reads the
// MATERIALIZED file (post `{{PROJECT}}`/`{{WORKSPACE}}` substitution, post any user edits),
// never re-renders a template — so a project can take a delivered skill out of its own digest
// by editing one frontmatter line, without the kit knowing anything about it.

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

/**
 * Extract the frontmatter `description:` value from a raw SKILL.md — either a single-line
 * scalar (`description: text`) or a folded block scalar (`description: >-\n  line one\n  line
 * two`), the two forms every current petbox-* skill uses. `null` when there is no frontmatter or
 * no description field (caller degrades to "no trigger for this skill" rather than guessing).
 */
export function extractSkillDescription(raw: string): string | null {
  const fm = raw.match(FRONTMATTER_RE);
  if (!fm) return null;
  const yaml = fm[0];
  const block = yaml.match(/^description:\s*[|>][-+]?[ \t]*\r?\n((?:[ \t]+\S.*\r?\n?)+)/m);
  const blockText = block?.[1];
  if (blockText !== undefined) {
    return blockText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
  }
  const single = yaml.match(/^description:[ \t]*(.+?)\r?$/m);
  const singleText = single?.[1];
  return singleText !== undefined ? singleText.trim() : null;
}

/**
 * The one sentence a description names as WHEN to reach for the skill — every current petbox-*
 * skill's description states this as a sentence starting "Use ..." (see the petbox-* SKILL.md
 * files under .claude/skills). Falls back to the description's first sentence when no such
 * sentence is found, so a future skill that doesn't follow the convention still gets some
 * one-line trigger, not none.
 */
export function extractSkillTrigger(description: string): string {
  const sentences = description
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=\.)\s+/);
  const useSentence = sentences.find((s) => /^Use\b/.test(s.trim()));
  return (useSentence ?? sentences[0] ?? "").trim();
}

export type PetboxSkillTrigger = { readonly name: string; readonly trigger: string };

/**
 * Shared walk of `<root>/.claude/skills/*​/SKILL.md`, keeping only the ones `include` accepts —
 * the ONE directory scan both trigger readers below build on, so they can never diverge on how a
 * missing directory, an unreadable file, or a description-less skill degrades. `[]` when the
 * skills directory is absent (wire apply not run yet) or empty — never throws (best-effort, same
 * contract as every other opencode-plugin.ts injector).
 */
function scanMaterializedSkillTriggers(root: string, include: (raw: string) => boolean): PetboxSkillTrigger[] {
  const dir = join(root, ".claude", "skills");
  let dirNames: string[];
  try {
    dirNames = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  const out: PetboxSkillTrigger[] = [];
  for (const name of dirNames) {
    try {
      const raw = readFileSync(join(dir, name, "SKILL.md"), "utf8");
      if (!include(raw)) continue;
      const description = extractSkillDescription(raw);
      if (!description) continue;
      out.push({ name, trigger: extractSkillTrigger(description) });
    } catch {
      // missing/unreadable SKILL.md under a skill dir — skip it, best-effort
    }
  }
  return out;
}

/**
 * One trigger line per skill materialized under `<root>/.claude/skills/` whose frontmatter
 * DECLARES `petbox-digest: auto`, sorted by directory name for a stable order. Every other
 * skill on disk — declared `manual`, or carrying no declaration at all (a project's own skill,
 * whatever it is named) — is out. A skill whose description can't be parsed is skipped too
 * (never injects a blank line).
 */
export function readAutoDigestSkillTriggers(root: string): PetboxSkillTrigger[] {
  return scanMaterializedSkillTriggers(root, (raw) => readDigestMode(raw) === "auto"); // declaration, never the directory name
}

/**
 * One trigger line per skill materialized under `<root>/.claude/skills/` whose frontmatter
 * carries `disable-model-invocation: true` (spec: user-invocable-skills-invisible-to-model) — the
 * three skills the OWNER invokes by name (`petbox-agent-factory`, `petbox-analysis-workspace`,
 * `petbox-factory-run` today, never hardcoded here: this reads the live declaration off disk, so
 * the set can never drift from what is actually flagged). Independent axis from digest mode —
 * see origin-marker.ts's `SkillInvocationMode` comment.
 */
export function readOwnerOnlySkillTriggers(root: string): PetboxSkillTrigger[] {
  return scanMaterializedSkillTriggers(root, (raw) => isModelInvocationDisabled(raw));
}

/**
 * Render the salience index for opencode's system prompt, or `null` when there is nothing to
 * index (mirrors fetchCanonBlock's "best-effort, degrades to nothing" shape so the caller can
 * `if (block) output.system.push(block)` uniformly). Each line names the trigger condition and
 * the exact skill name to call — the body itself is never inlined; `skill(name)` still fetches
 * it, lazily, same as always.
 */
export function buildAutoSkillsIndex(root: string): string | null {
  const triggers = readAutoDigestSkillTriggers(root);
  if (triggers.length === 0) return null;
  const lines = triggers.map((t) => `- ${t.trigger} → \`${t.name}\``);
  return ["## PetBox skills — call `skill(name)` on match, don't browse first", "", ...lines].join("\n");
}

// ---- owner-only skills block (work: user-invocable-skills-invisible-to-model) -----------------
//
// `disable-model-invocation: true` removes a skill from the model's own listing ENTIRELY on
// Claude Code and Droid — not just from auto-invocation (origin-marker.ts's
// DISABLE_MODEL_INVOCATION_KEY comment) — because letting the model start an unattended
// agent-factory run on its own is a real risk. Found live 2026-09-07: the owner typed
// `/petbox-factory-run`, the agent had no such name in ITS OWN listing, and had to `find` the
// file on disk instead — the exact move its own "don't guess" instruction forbids.
//
// This text used to live in THIS repo's AGENTS.md — wrong place: AGENTS.md never ships with the
// kit, so the fix covered $system and nothing else, which is not what the card is for. It belongs
// where the kit already puts harness-facing text that reaches every wired project — same
// precedent as buildAutoSkillsIndex above.
//
// HARNESS-SPECIFIC on purpose (R1: name both axes, or ship a fact false for one harness — the
// mistake the first draft of this fix made). opencode does NOT recognize
// `disable-model-invocation` at all (its skill-loader schema has no such field): these three ARE
// in opencode's own listing there and callable the native way, `skill(name)` / `/name`. Telling
// opencode it can't see something it can see would ship a false fact into every opencode project
// the kit wires — worse than the silence it would replace.

/**
 * Render the owner-only-skills block for one harness, or `null` when the project has no such
 * skill materialized (same degrade-to-nothing shape as buildAutoSkillsIndex). `harness` selects
 * the wording: only Claude Code and Droid actually hide these skills from their own listing;
 * opencode does not, and is told so instead of the Claude-Code fact.
 */
export function buildOwnerOnlySkillsBlock(root: string, harness: string | undefined): string | null {
  const triggers = readOwnerOnlySkillTriggers(root);
  if (triggers.length === 0) return null;
  const lines = triggers.map((t) => `- \`${t.name}\` — ${t.trigger}`);

  if (harness === "opencode") {
    return [
      "## Skills you already list but rarely call unprompted",
      "",
      "`disable-model-invocation: true` on these means nothing here — your skill loader does " +
        "not recognize the key. They ARE in your own listing and callable the native way: " +
        "`skill(name)` or `/name`. No file-open workaround needed.",
      "",
      ...lines,
    ].join("\n");
  }

  // Claude Code and Droid: the flag removes these from the model's own listing entirely. The
  // owner can still type the name — quote the Skill tool's own exception rather than reinterpret
  // it, and name the non-trigger too (a name in neither listing stays "don't guess", unsoftened).
  return [
    "## Skills hidden from your own listing — owner-invocable only",
    "",
    "`disable-model-invocation: true` removes these from your own listing entirely, not just " +
      "auto-invocation. Quote, don't reinterpret: \"Only names from the listing (or that the " +
      "user typed explicitly) are valid... Users may also ask for one by name (`/<name>`); " +
      "that's a request to invoke it.\" Treat an owner-typed name below as valid, open " +
      "`.claude/skills/<name>/SKILL.md` and follow it — do not search the disk for it, and do " +
      "not tell the owner no such skill exists. A name that is neither in your own listing nor " +
      "below is a DIFFERENT case: \"don't guess\" still applies there, unsoftened.",
    "",
    ...lines,
  ].join("\n");
}

// NOTE: a `shouldInjectOnce` per-session gate used to live here, used by opencode-plugin.ts to
// push the salience index only on a session's first turn. It was removed, not fixed: the
// assumption under it — that a block pushed into one request "stays in the model's context" —
// is false for opencode, which rebuilds the system prompt from scratch for every request (and
// whose FIRST request per session is the small-model title generation, sharing the session id).
// The gate therefore delivered the index to the title request and to nothing else. See the
// injection site in opencode-plugin.ts for the live measurement, and
// opencode-plugin-system-transform.test.ts for the regression that pins it.
