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
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { HARNESS_IDS, type HarnessId } from "./harness-capabilities.ts";
import { DEFAULT_BASE_URL } from "./registry.ts";
import { cleanupLegacyArtifact, writeArtifact, type LegacyCleanupOutcome } from "./apply-write.ts";
import {
  hasPetboxMarker,
  isDeclaredManual,
  PETBOX_DIGEST_KEY,
  PETBOX_MANUAL_COMMENT_LINE,
  PETBOX_MANUAL_HASH_LINE,
  PETBOX_MARKER_COMMENT_LINE,
  PETBOX_MARKER_HASH_LINE,
  readArtifactState,
  readArtifactStateFromComment,
  readDigestMode,
  readPetboxProvenanceFromComment,
  type ArtifactState,
  type SkillDigestMode,
} from "./origin-marker.ts";

// Skill surfaces wire.ts writes rendered skill bodies into. opencode is intentionally absent: it
// discovers skills through its Claude-compatible path (`.claude/skills/…`), and a second
// same-name copy under `.opencode/skills/` would be a duplicate whose resolution opencode does
// not document. `claudeSkillsDir` is that surface's single source of truth — same segments, one
// definition, so the two can never drift into naming different directories.
const CLAUDE_SKILLS_SURFACE = [".claude", "skills"] as const;

export const SKILL_SURFACES: string[][] = [
  [...CLAUDE_SKILLS_SURFACE], // Claude Code (native) + opencode (Claude-compatible discovery)
];

/** The `.claude/skills` root inside `projectDir`. Absolute iff `projectDir` is — and every caller
 * passes an absolute project root. */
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
  // A skill can be out of the salience digest yet still callable by the agent on its own
  // initiative once it decides the task fits: `digestMode: "manual"` only means "not surfaced
  // unprompted in the digest" — the skill remains fully visible in the model's own listing.
  digestMode: SkillDigestMode;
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
  // Catalog skills (phase 5, catalog-skills.ts) only: the source SKILL.md is third-party
  // content that may carry NO `# petbox: managed` marker. Without one, the first write would
  // land (new path) but every later refresh would classify the file foreign and block forever
  // — so a catalog spec asks writeSkillFiles to GUARANTEE the marker in what it renders
  // (inserted into the frontmatter, or a `petbox: manual` declaration in the source rewritten
  // to managed: a catalog declares itself delivered-by-wire or not at all). Kit specs never set
  // this: their templates already carry the marker byte-for-byte and re-stamping them would
  // churn the drift comparisons.
  ensureManagedMarker?: boolean;
};

// Every skill wire.ts renders into a freshly-wired project (see writeSkillFiles / wire.ts step 7).
export const PROJECT_SKILLS: SkillTemplateSpec[] = [
  { dir: "petbox", needsWorkspace: true, digestMode: "auto" },
  { dir: "petbox-agent-factory", needsWorkspace: false, digestMode: "manual" },
  { dir: "petbox-methodology", needsWorkspace: false, digestMode: "auto" },
  { dir: "petbox-write-economy", needsWorkspace: false, digestMode: "auto" },
  {
    dir: "petbox-node-authoring",
    needsWorkspace: false,
    digestMode: "auto",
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
    legacyDirs: ["analysis-workspace"],
  },
  {
    dir: "petbox-factory-run",
    needsWorkspace: false,
    digestMode: "manual",
    legacyDirs: ["factory-run"],
  },
  {
    // Atom-profile adoption walkthrough (work: wire-atoms-profiles, phase 4): a deliberate,
    // owner-triggered selection flow over profile save/show + doctor --profile +
    // apply --profile --dry-run. Manual digest: it is reached when the OWNER names profiles/
    // atoms/subsetting, never surfaced unprompted in the salience index.
    dir: "petbox-profile-adoption",
    needsWorkspace: false,
    digestMode: "manual",
  },
];

// ---- project-scoped classification (card wire-minimal-default-pi-target, D) ------------------
//
// A skill is PROJECT-SCOPED when its rendered body is per-project by construction: the spec
// declares `needsWorkspace`, OR its template (SKILL.md / sibling assets) actually carries a
// {{PROJECT}} / {{WORKSPACE}} / {{ENV_VAR}} / {{BASE_URL}} placeholder. The flag alone is NOT
// the truth — `petbox-methodology` and `petbox-write-economy` declare `needsWorkspace: false`
// yet bake a project key / env-var name into every rendered copy, so a HOME-surface copy
// rendered for project A would silently lie inside project B. (`petbox-node-authoring` used to
// be the third of that set on the strength of one `{{PROJECT}}` in its frontmatter description;
// the placeholder is gone — card work/node-authoring-skill-wrongly-project-scoped — and it is
// generic now.)
// {{BASE_URL}} (card wire-base-url-param) belongs to the same set for the same reason: a
// project wired to a non-default server would otherwise get a HOME copy pointing at the
// default host. Placeholder presence is the honest test; the flag is kept as the
// declared-intent fallback when a template cannot be read.

export const SKILL_PLACEHOLDER_RE = /\{\{(PROJECT|WORKSPACE|ENV_VAR|BASE_URL)\}\}/;

const projectScopedCache = new Map<string, boolean>();

/** Does this spec's template (SKILL.md + declared sibling assets) use any per-project placeholder? */
export function skillTemplateUsesPlaceholders(spec: SkillTemplateSpec, templatesRoot: string): boolean {
  try {
    const body = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
    if (SKILL_PLACEHOLDER_RE.test(body)) return true;
    for (const asset of spec.extraFiles ?? []) {
      try {
        if (SKILL_PLACEHOLDER_RE.test(readFileSync(join(templatesRoot, spec.dir, asset), "utf8"))) return true;
      } catch {
        // unreadable asset — SKILL.md already answered; a missing asset is loud elsewhere
      }
    }
    return false;
  } catch {
    return spec.needsWorkspace; // unreadable template: declared intent is the only evidence left
  }
}

/** Project-scoped = must render per project (never to a HOME surface as project-A's copy). */
export function skillIsProjectScoped(spec: SkillTemplateSpec, templatesRoot: string): boolean {
  if (spec.needsWorkspace) return true;
  const key = `${templatesRoot}\0${spec.dir}`;
  const hit = projectScopedCache.get(key);
  if (hit !== undefined) return hit;
  const scoped = skillTemplateUsesPlaceholders(spec, templatesRoot);
  projectScopedCache.set(key, scoped);
  return scoped;
}

/** The kit templates root shipped with this module (src/templates). */
export function defaultKitTemplatesRoot(): string {
  return join(import.meta.dirname, "templates");
}

/** Project-scoped verdict for a kit skill id (unknown id → false: not a kit skill at all). */
export function kitSkillIsProjectScoped(id: string, templatesRoot: string = defaultKitTemplatesRoot()): boolean {
  const spec = PROJECT_SKILLS.find((s) => s.dir === id);
  return spec !== undefined && skillIsProjectScoped(spec, templatesRoot);
}

// ---- skills scope: WHERE a skill lands (card wire-minimal-default-pi-target, D + addon) ------
//
// A CHOICE, not only a default: `skillsScope: "user" | "project" | "both"` (atom-profile
// manifest field, overridable per run by `apply --skills-scope`).
//   user    — HOME surfaces only: cc ~/.claude/skills, opencode ~/.config/opencode/skills,
//             pi ~/.pi/agent/skills (one per selected harness).
//   project — project surfaces only: cc/opencode share <project>/.claude/skills (opencode
//             discovers through the Claude-compatible path), pi <project>/.pi/skills.
//   both    — both sets.
// Default (no profile field, no flag): "user" for GENERIC skills. PROJECT-SCOPED skills
// (skillIsProjectScoped above) ignore the scope and ALWAYS land project-side — their bodies
// bake {{PROJECT}}/{{ENV_VAR}}, so a HOME copy would be one project's copy masquerading as
// every project's. That override is REPORTED (doctor/preview/apply surfaces), never silent.

export type SkillsScope = "user" | "project" | "both";
export const SKILLS_SCOPES: readonly SkillsScope[] = ["user", "project", "both"] as const;
export const DEFAULT_SKILLS_SCOPE: SkillsScope = "user";

export function isSkillsScope(v: string): v is SkillsScope {
  return (SKILLS_SCOPES as readonly string[]).includes(v);
}

/** HOME-relative skill-surface segments per harness (the surface root, before <id>). */
export function userSkillSurfaceSegments(harness: HarnessId): string[] {
  switch (harness) {
    case "claude-code":
      return [".claude", "skills"];
    case "opencode":
      return [".config", "opencode", "skills"];
    case "pi":
      return [".pi", "agent", "skills"];
  }
}

/** Absolute HOME skill-surface root for a harness under `homeDir`. */
export function userSkillSurfaceRoot(harness: HarnessId, homeDir: string = homedir()): string {
  return join(homeDir, ...userSkillSurfaceSegments(harness));
}

/** Project-relative skill-surface segments per harness (opencode shares claude-code's). */
export function projectSkillSurfaceSegments(harness: HarnessId): string[] {
  switch (harness) {
    case "pi":
      return [".pi", "skills"];
    default:
      return [".claude", "skills"];
  }
}

export type SkillTarget = {
  readonly harness: HarnessId;
  readonly kind: "user" | "project";
  /** Absolute surface ROOT (the dir holding <skill-id> folders). */
  readonly absRoot: string;
  /** Human surface label for doctor/preview: `~/.claude/skills` or `<project>/.claude/skills`. */
  readonly label: string;
};

export type SkillTargetOpts = {
  readonly scope?: SkillsScope;
  readonly harnesses?: readonly HarnessId[];
  readonly homeDir?: string;
  readonly templatesRoot: string;
};

/**
 * Every surface `spec` lands on under (scope × harnesses), de-duplicated by absolute root
 * (cc+opencode share the project surface). Project-scoped specs always land project-side
 * regardless of `scope` (see the section header) — callers surface that fact via
 * describeSkillSurfaces / their own report lines.
 */
export function skillTargetsFor(spec: SkillTemplateSpec, projectDir: string, opts: SkillTargetOpts): SkillTarget[] {
  const harnesses = opts.harnesses ?? HARNESS_IDS;
  const homeDir = opts.homeDir ?? homedir();
  const scoped = skillIsProjectScoped(spec, opts.templatesRoot);
  const wantUser = !scoped && (opts.scope ?? DEFAULT_SKILLS_SCOPE) !== "project";
  const wantProject = scoped || (opts.scope ?? DEFAULT_SKILLS_SCOPE) !== "user";
  const out: SkillTarget[] = [];
  const seen = new Set<string>();
  const push = (t: SkillTarget): void => {
    if (seen.has(t.absRoot)) return;
    seen.add(t.absRoot);
    out.push(t);
  };
  if (wantUser) {
    for (const h of harnesses) {
      push({
        harness: h,
        kind: "user",
        absRoot: userSkillSurfaceRoot(h, homeDir),
        label: `~/${userSkillSurfaceSegments(h).join("/")}`,
      });
    }
  }
  if (wantProject) {
    for (const h of harnesses) {
      const segs = projectSkillSurfaceSegments(h);
      push({
        harness: h,
        kind: "project",
        absRoot: join(projectDir, ...segs),
        label: `<project>/${segs.join("/")}`,
      });
    }
  }
  return out;
}

/**
 * One line naming every surface a spec lands on (doctor/preview/apply):
 * `<id>: user ~→/.claude/skills/<id> … | project <project>/.claude/skills/<id> — PROJECT-SCOPED ({{PROJECT}} substitution): project surface even under skillsScope=user`.
 */
export function describeSkillSurfaces(spec: SkillTemplateSpec, projectDir: string, opts: SkillTargetOpts): string {
  const targets = skillTargetsFor(spec, projectDir, opts);
  const scoped = skillIsProjectScoped(spec, opts.templatesRoot);
  const scope = opts.scope ?? DEFAULT_SKILLS_SCOPE;
  const parts = targets.map((t) => `${t.kind} ${t.label}/${spec.dir}`);
  const note = scoped
    ? ` — PROJECT-SCOPED (per-project {{PROJECT}}/{{ENV_VAR}} substitution): stays project-side even under skillsScope=${scope}`
    : ` — generic, skillsScope=${scope}`;
  return `${spec.dir}: ${parts.join(" | ")}${note}`;
}

// Substitute {{PROJECT}}, {{WORKSPACE}}, {{ENV_VAR}} and {{BASE_URL}}. Safe to call uniformly even for a
// template that has none of these placeholders — replace() on a pattern with zero matches is a
// no-op.
//
// {{BASE_URL}} (card wire-base-url-param) is the resolved PetBox server base URL for THIS
// project — the same value the MCP configs are built from (flag > registry entry > wire.json
// machine default > DEFAULT_BASE_URL), never a hardcoded prod host: a delivered skill that
// told an agent `curl https://petbox.3po.su/api/blobs/...` with the project key on a
// `--base-url`-wired machine pointed that key at a server the project does not use. The
// parameter defaults to DEFAULT_BASE_URL so every caller that has no resolution in hand (and
// every test fixture) renders BYTE-IDENTICAL to what the templates carried as a literal
// before the placeholder existed.
//
// {{ENV_VAR}} (bug: write-economy-skill-hardcodes-system-key-env) is the name of the env var THIS
// wire actually persisted for THIS project (wire.ts step 1's `envVar`, threaded down from
// RegistryEntry.envVar / ResolvedProject.envVar — never recomputed from `project` here, because an
// already-wired directory may have a CUSTOMIZED name, e.g. via `--env`, that no longer matches
// wire-identity.ts's deriveEnvVar default). A template that hardcodes a literal var name instead
// (e.g. `$PETBOX_API_KEY`) is silently wrong for every project except the one whose default
// happens to render that exact name — verified live: `$PETBOX_API_KEY` against a non-`$system`
// project's /api/blobs endpoint is a 403, the project's own `PETBOX_<SLUG>_API_KEY` is a 200.
export function renderSkillTemplate(
  tpl: string,
  project: string,
  workspace: string,
  envVar: string,
  baseUrl: string = DEFAULT_BASE_URL,
): string {
  return tpl
    .replace(/\{\{PROJECT\}\}/g, project)
    .replace(/\{\{WORKSPACE\}\}/g, workspace)
    .replace(/\{\{ENV_VAR\}\}/g, envVar)
    .replace(/\{\{BASE_URL\}\}/g, baseUrl);
}

/**
 * Guarantee the managed marker in a rendered SKILL.md (see SkillTemplateSpec.ensureManagedMarker).
 * Already-managed content is returned byte-identical. A `petbox: manual` declaration in the
 * SOURCE is rewritten to managed (the catalog is asking wire to own the delivered copy).
 * Otherwise the marker is inserted INSIDE the YAML frontmatter (before its closing `---`) —
 * the only place readPetboxProvenance reads it from a `---`-led file — or, for a frontmatter-
 * less body, prepended as its own leading comment block.
 */
export function ensureManagedMarkerInSkillBody(rendered: string): string {
  if (hasPetboxMarker(rendered)) return rendered;
  if (isDeclaredManual(rendered)) {
    return rendered.replace(new RegExp(`^${PETBOX_MANUAL_HASH_LINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"), PETBOX_MARKER_HASH_LINE);
  }
  const fm = rendered.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (fm) {
    const block = fm[0];
    const closeAt = block.lastIndexOf("---");
    const eol = block.includes("\r\n") ? "\r\n" : "\n";
    const injected = block.slice(0, closeAt) + PETBOX_MARKER_HASH_LINE + eol + block.slice(closeAt);
    return injected + rendered.slice(block.length);
  }
  return `${PETBOX_MARKER_HASH_LINE}\n${rendered}`;
}

/**
 * Guarantee the leading `// petbox: managed` comment in a rendered skill ASSET (the
 * extraFiles counterpart of ensureManagedMarkerInSkillBody — writeSkillAssetFile classifies
 * assets by that first line only, so a catalog asset without it would block on refresh).
 */
export function ensureManagedMarkerInSkillAsset(rendered: string): string {
  const provenance = readPetboxProvenanceFromComment(rendered);
  if (provenance === "managed") return rendered;
  if (provenance === "manual") {
    return rendered.replace(PETBOX_MANUAL_COMMENT_LINE, PETBOX_MARKER_COMMENT_LINE);
  }
  return `${PETBOX_MARKER_COMMENT_LINE}\n${rendered}`;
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
  surfaceRoot: string,
  legacyDir: string,
  opts: { readonly dryRun?: boolean } = {},
): SkillCleanupOutcome {
  const legacySkillDir = join(surfaceRoot, legacyDir);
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
    /** WHERE generic skills land (see skillTargetsFor). Default "user" — the brief's new
     * default; project-scoped specs ignore it and stay project-side, reported by callers. */
    readonly skillsScope?: SkillsScope;
    /** Harnesses this delivery targets (delivery filter). Default: every known harness. */
    readonly harnesses?: readonly HarnessId[];
    /** HOME root for user surfaces. Default homedir(); tests pass their sandbox home. */
    readonly homeDir?: string;
    /** Resolved PetBox base URL for {{BASE_URL}} (card wire-base-url-param). Absent =
     * DEFAULT_BASE_URL — the byte-identical default every pre-existing caller got. */
    readonly baseUrl?: string;
  } = {},
): SkillWriteResult {
  const writes: SkillWriteOutcome[] = [];
  const cleanups: SkillCleanupOutcome[] = [];
  for (const spec of specs) {
    const tpl = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
    const renderedRaw = renderSkillTemplate(tpl, project, workspace, envVar, opts.baseUrl);
    const rendered = spec.ensureManagedMarker ? ensureManagedMarkerInSkillBody(renderedRaw) : renderedRaw;
    const legacyRendered = stripMarkerLine(rendered);
    const targets = skillTargetsFor(spec, dir, {
      templatesRoot,
      ...(opts.skillsScope !== undefined ? { scope: opts.skillsScope } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    });
    for (const target of targets) {
      const surfaceRoot = target.absRoot;
      const skillPath = join(surfaceRoot, spec.dir, "SKILL.md");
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
        const assetRenderedRaw = renderSkillTemplate(assetTpl, project, workspace, envVar, opts.baseUrl);
        const assetRendered = spec.ensureManagedMarker ? ensureManagedMarkerInSkillAsset(assetRenderedRaw) : assetRenderedRaw;
        const assetPath = join(surfaceRoot, spec.dir, assetName);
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
          cleanupLegacySkillDir(surfaceRoot, legacyDir, {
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
  opts: {
    readonly skillsScope?: SkillsScope;
    readonly harnesses?: readonly HarnessId[];
    readonly homeDir?: string;
    /** Resolved base URL the expected body is rendered with (card wire-base-url-param) —
     * MUST be the same value the writer used, or a custom-base-url project reads DRIFTED. */
    readonly baseUrl?: string;
  } = {},
): SkillFileReport[] {
  const reports: SkillFileReport[] = [];
  for (const spec of PROJECT_SKILLS) {
    const canRender = workspace !== undefined || !spec.needsWorkspace;
    let rendered: string | undefined;
    if (canRender) {
      try {
        const tpl = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
        rendered = renderSkillTemplate(tpl, project, workspace ?? "", envVar, opts.baseUrl);
      } catch {
        rendered = undefined;
      }
    }
    const targets = skillTargetsFor(spec, root, {
      templatesRoot,
      ...(opts.skillsScope !== undefined ? { scope: opts.skillsScope } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    });
    for (const target of targets) {
      const absPath = join(target.absRoot, spec.dir, "SKILL.md");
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
            assetRendered = renderSkillTemplate(assetTpl, project, workspace ?? "", envVar, opts.baseUrl);
          } catch {
            assetRendered = undefined;
          }
        }
        const assetPath = join(target.absRoot, spec.dir, assetName);
        reports.push(checkSkillAssetFile(assetPath, assetRendered));
      }
    }
  }
  return reports;
}

/**
 * Leftover project copies of GENERIC kit skills (card D): a pre-scope-change apply wrote every
 * skill into <project>/.claude/skills; under the user default those copies are stale project
 * litter. Doctor reports them as INFO (never a hard fail) and apply never sweeps them
 * silently — the operator removes them deliberately. Marker-gated ("ours" only): a foreign
 * or declared-manual file at that path is the project's own, not a leftover of ours.
 */
export function projectGenericSkillLeftovers(root: string, templatesRoot: string = defaultKitTemplatesRoot()): string[] {
  const out: string[] = [];
  for (const spec of PROJECT_SKILLS) {
    if (skillIsProjectScoped(spec, templatesRoot)) continue;
    const p = join(root, ".claude", "skills", spec.dir, "SKILL.md");
    if (readArtifactState(p) === "ours") out.push(p);
  }
  return out;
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
// exists to be called deliberately (`petbox-factory-run`) is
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
function scanMaterializedSkillTriggers(
  root: string,
  include: (raw: string) => boolean,
  homeDir: string = homedir(),
): PetboxSkillTrigger[] {
  // Project surface first (project-scoped skills + any project copies), then the HOME
  // surfaces generic skills moved to (card D): first hit per name wins, so a project's
  // own copy stays authoritative over the machine-wide one.
  const dirs = [
    join(root, ".claude", "skills"),
    userSkillSurfaceRoot("claude-code", homeDir),
    userSkillSurfaceRoot("opencode", homeDir),
  ];
  const byName = new Map<string, PetboxSkillTrigger>();
  for (const dir of dirs) {
    let dirNames: string[];
    try {
      dirNames = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      continue;
    }
    for (const name of dirNames) {
      if (byName.has(name)) continue;
      try {
        const raw = readFileSync(join(dir, name, "SKILL.md"), "utf8");
        if (!include(raw)) continue;
        const description = extractSkillDescription(raw);
        if (!description) continue;
        byName.set(name, { name, trigger: extractSkillTrigger(description) });
      } catch {
        // missing/unreadable SKILL.md under a skill dir — skip it, best-effort
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One trigger line per skill materialized under `<root>/.claude/skills/` whose frontmatter
 * DECLARES `petbox-digest: auto`, sorted by directory name for a stable order. Every other
 * skill on disk — declared `manual`, or carrying no declaration at all (a project's own skill,
 * whatever it is named) — is out. A skill whose description can't be parsed is skipped too
 * (never injects a blank line).
 */
export function readAutoDigestSkillTriggers(
  root: string,
  opts: { readonly homeDir?: string } = {},
): PetboxSkillTrigger[] {
  return scanMaterializedSkillTriggers(root, (raw) => readDigestMode(raw) === "auto", opts.homeDir);
}

/**
 * Render the salience index for opencode's system prompt, or `null` when there is nothing to
 * index (mirrors fetchCanonBlock's "best-effort, degrades to nothing" shape so the caller can
 * `if (block) output.system.push(block)` uniformly). Each line names the trigger condition and
 * the exact skill name to call — the body itself is never inlined; `skill(name)` still fetches
 * it, lazily, same as always.
 */
export function buildAutoSkillsIndex(
  root: string,
  opts: { readonly homeDir?: string } = {},
): string | null {
  const triggers = readAutoDigestSkillTriggers(root, opts);
  if (triggers.length === 0) return null;
  const lines = triggers.map((t) => `- ${t.trigger} → \`${t.name}\``);
  return ["## PetBox skills — call `skill(name)` on match, don't browse first", "", ...lines].join("\n");
}

// NOTE: a `shouldInjectOnce` per-session gate used to live here, used by opencode-plugin.ts to
// push the salience index only on a session's first turn. It was removed, not fixed: the
// assumption under it — that a block pushed into one request "stays in the model's context" —
// is false for opencode, which rebuilds the system prompt from scratch for every request (and
// whose FIRST request per session is the small-model title generation, sharing the session id).
// The gate therefore delivered the index to the title request and to nothing else. See the
// injection site in opencode-plugin.ts for the live measurement, and
// opencode-plugin-system-transform.test.ts for the regression that pins it.
