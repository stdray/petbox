// Role preload skills (work: role-preload-skills, phase 6).
//
// `AgentRole.preloadSkills` names skill ids whose BODIES should be in the role's
// context at start. The canon harnesses preload by entirely different means (cc frontmatter,
// opencode plugin-injected bodies, pi frontmatter id list on its HOME surface), and
// this module exists so that difference has exactly one home:
//
//   claude-code — native: frontmatter `skills: [id, ...]` in the role file; the HARNESS
//     reads each skill's SKILL.md itself at spawn. Wire renders only the id list and
//     never touches a body (apply-artifacts.ts renderAgentMarkdown). Claude Code
//     injects at most the first 32 names — a longer list is a truthfulness violation
//     (truthfulness.ts), never a silent truncation here.
//   opencode — NO frontmatter preload mechanism exists (its skills load lazily through
//     the native `skill` tool — skill-files.ts's header on the salience index), and the
//     role file carries NO bodies either (card opencode-preload-context-hook): apply
//     writes only the id list to the per-project preload runtime file
//     (~/.petbox/wire-preloads/<projectKey>.json, preloads.ts), and the V2 plugin
//     splices each skill's body (SkillDomain list/get → Skill.Info.content) into the
//     system prompt on the context/compaction/generate hooks. The phase-6 apply-time
//     inline composition was replaced because opencode 2.5.1's plugin API grew exactly
//     the mutable-system hook that composition was written around. The COST is
//     unchanged and stated in atoms.ts's basis: the bodies still ride every request,
//     so pricing counts them from the same templates (preloadInlineChars below) —
//     only the carrier changed, from role-file chars to injected system parts.
//
// Sources of bodies, in precedence order — all through the existing pipelines, no
// second renderer:
//   1. an explicit `bodies` map in the render context (raw source bodies, still run
//      through renderSkillTemplate — used by cost estimation and tests);
//   2. a catalog skill (phase 5): catalog-skills.ts's materialization for its atom
//      layer — same SKILL.md file, same substitution, managed marker guaranteed the
//      same way writeSkillFiles guarantees it;
//   3. a kit skill: PROJECT_SKILLS template under templatesRoot.
//
// `workspace` distinguishes UNRESOLVED (undefined — no probe has run, or it failed)
// from resolved-empty: a body carrying {{WORKSPACE}} rendered against an unresolved
// workspace would silently bake in an empty URL, so the body render refuses
// (PreloadSkillRenderError). Since card opencode-preload-context-hook that render
// exists ONLY in the pricing source (preloadInlineChars below): a refusal there
// excludes the body from the price loudly (atoms/delivery incomplete flag + basis) —
// it no longer blocks any role at apply, on any harness, because no apply path
// renders bodies anymore (delivered SKILL.md bodies are substituted by the skills
// delivery itself, and the opencode plugin injects them as delivered).
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AtomLayer } from "./atoms.ts";
import { normalizePreloadSkillIds, type AgentRole } from "./agent-definition.ts";
import { catalogSkillMaterializations } from "./catalog-skills.ts";
import {
  ensureManagedMarkerInSkillBody,
  projectSkillSurfaceSegments,
  PROJECT_SKILLS,
  renderSkillTemplate,
  userSkillSurfaceRoot,
} from "./skill-files.ts";
import { HARNESS_IDS, type HarnessId } from "./harness-capabilities.ts";

export type PreloadRenderContext = {
  /** Kit templates root (holds <skill-id>/SKILL.md). Defaults to this package's templates/. */
  readonly templatesRoot?: string | undefined;
  readonly project?: string | undefined;
  /** Resolved workspace, or undefined when unresolved (offline / probe failed / user scope). */
  readonly workspace?: string | undefined;
  readonly envVar?: string | undefined;
  /** Resolved PetBox base URL for {{BASE_URL}} (card wire-base-url-param). Absent =
   * DEFAULT_BASE_URL — the byte-identical default the templates carried before the placeholder. */
  readonly baseUrl?: string | undefined;
  /** Atom layers for catalog-skill sources + the delivered set. Absent = kit only. */
  readonly layers?: readonly AtomLayer[] | undefined;
  /** Raw source bodies by skill id (rendered through renderSkillTemplate like any template). */
  readonly bodies?: ReadonlyMap<string, string> | undefined;
  /**
   * The delivered skill set for the truthfulness gate, when the caller computed a
   * profile-filtered one (wire.ts: a profile apply delivers only its selected skills).
   * Absent = derived from `layers` (kit + materializable catalog), kit alone without layers.
   */
  readonly deliveredSkillIds?: ReadonlySet<string> | undefined;
  /**
   * Why THIS run's skills step will not deliver any skill (phase 6 P2): the skills
   * component was not selected, the project is not registered, or the workspace probe
   * failed. When set, the delivered set is EMPTY by definition — the gate models what
   * this run actually delivers, not what it could deliver — and the reason rides into
   * every missing-skill violation's detail. NOTE: `--offline` is deliberately NOT this
   * case — see `offlineSkills` below.
   */
  readonly skillsStepSkippedReason?: string | undefined;
  /**
   * `--offline` apply (card wire-offline-preload-block): the skills step writes nothing,
   * but unlike the other skipped-step cases (`skillsStepSkippedReason`, which empties the
   * delivered set) the SKILL.md bodies a previous apply (or any other tool) materialized
   * on a skill surface THAT THE TARGET HARNESS READS are still there at spawn. The gate
   * therefore counts exactly those bodies, PER HARNESS — `deliveredPreloadSkillIds(ctx,
   * harness)` returns `offlineSkills.availableFor(harness)`, and a missing id carries
   * `offlineSkills.missingDetail`. The caller passes the disk-materialized set for each
   * applied harness (preload-skills.ts `diskMaterializedSkillIdsForHarness`), never the
   * union across surfaces: a body sitting only in project `.pi/skills/…` is not delivered
   * as far as a claude-code role is concerned (review P1: the gate exists precisely so a
   * written preload is a body the harness will find at spawn).
   */
  readonly offlineSkills?: OfflinePreloadAvailability | undefined;
};

/** Delivered-set replacement for an `--offline` run — see PreloadRenderContext.offlineSkills. */
export type OfflinePreloadAvailability = {
  /** Skill ids whose SKILL.md is physically materialized on a surface `harness` reads at spawn. */
  readonly availableFor: (harness: string) => ReadonlySet<string>;
  /** The sentence every missing-skill violation carries when the id is not on that harness's surfaces. */
  readonly missingDetail: string;
};

/** The detail sentence a missing-skill violation carries under `--offline`: the skills step
 * writes nothing, so only bodies already on disk — on a surface THIS harness reads — count. */
export function preloadSkillsOfflineDetail(reason: string): string {
  return (
    `This run is offline: its skills step writes no SKILL.md (${reason}), so the gate counts ` +
    `only preload bodies already materialized on a skill surface THIS harness reads at spawn ` +
    `(its project skill surface — .claude/skills for claude-code/opencode, .pi/skills for pi ` +
    `— or its own HOME skills surface). This skill's body is not on this harness's surfaces, ` +
    `so a preloaded body would not exist at spawn — run an online apply to deliver it first, ` +
    `or drop it from preloadSkills.`
  );
}

/** The detail sentence every missing-skill violation carries when the skills step is skipped. */
export function preloadSkillsStepDetail(reason: string): string {
  return (
    `This run delivers no skills: its skills step does not run (${reason}), so a preloaded ` +
    `body would not exist at spawn — the role is blocked rather than written with a preload ` +
    `promise this run never keeps.`
  );
}

/**
 * Doctor's delivered set (phase 6 P2): the deliverable universe (kit, or a profile's
 * selection) INTERSECTED with what is physically materialized in this project. Doctor
 * diagnoses the state on disk: a skill a previous apply delivered makes preload work
 * at spawn, so it counts; one absent on disk does not, whatever a future apply could
 * deliver. (Apply is stricter — `skillsStepSkippedReason` above: only THIS run's
 * delivery counts there; `--offline` is the one exception and uses the per-harness probe
 * `diskMaterializedSkillIdsForHarness` below — never this cross-harness union used by doctor.)
 */
export function diskMaterializedSkillIds(
  root: string,
  universe: ReadonlySet<string>,
  opts: { readonly homeDir?: string } = {},
): ReadonlySet<string> {
  // Any surface counts: project (.claude/skills, .pi/skills) or a HOME skills surface —
  // doctor diagnoses what is on disk NOW, wherever a previous apply put it (card D).
  const roots = [
    join(root, ...projectSkillSurfaceSegments("claude-code")),
    join(root, ...projectSkillSurfaceSegments("pi")),
    ...HARNESS_IDS.map((h) => userSkillSurfaceRoot(h, opts.homeDir)),
  ];
  return skillIdsMaterializedUnder(roots, universe);
}

/**
 * One harness's materialized set (card wire-offline-preload-block, review P1): the skill
 * ids whose SKILL.md exists on a surface THAT harness reads at spawn — its project skill
 * surface (`projectSkillSurfaceSegments`: `.claude/skills` for claude-code/opencode, which
 * share the Claude-compatible project surface, `.pi/skills` for pi) plus its OWN HOME
 * skills surface (`~/.claude/skills` / `~/.config/opencode/skills` / `~/.pi/agent/skills`).
 * NEVER another harness's surface: under `--offline` a body sitting only in
 * `<project>/.pi/skills/<id>` says nothing about whether claude-code can find it, and
 * counting it would write a role whose preload promise the harness cannot keep.
 */
export function diskMaterializedSkillIdsForHarness(
  harness: HarnessId,
  root: string,
  universe: ReadonlySet<string>,
  opts: { readonly homeDir?: string } = {},
): ReadonlySet<string> {
  const roots = [
    join(root, ...projectSkillSurfaceSegments(harness)),
    userSkillSurfaceRoot(harness, opts.homeDir),
  ];
  return skillIdsMaterializedUnder(roots, universe);
}

function skillIdsMaterializedUnder(
  roots: readonly string[],
  universe: ReadonlySet<string>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const id of universe) {
    if (roots.some((r) => existsSync(join(r, id, "SKILL.md")))) out.add(id);
  }
  return out;
}

export class PreloadSkillRenderError extends Error {
  readonly skillId: string;
  constructor(skillId: string, message: string) {
    super(message);
    this.name = "PreloadSkillRenderError";
    this.skillId = skillId;
  }
}

function defaultTemplatesRoot(): string {
  return join(import.meta.dirname, "templates");
}

/** De-duplicated preload ids of a role, in declared order ([] when absent/empty). */
export function preloadSkillIds(role: AgentRole): string[] {
  return role.preloadSkills === undefined ? [] : normalizePreloadSkillIds(role.preloadSkills);
}

/**
 * Skill ids an apply in this context DELIVERS: an explicit set when the caller gave
 * one, else the kit's PROJECT_SKILLS plus every materializable catalog skill in the
 * layers. No layers → kit alone — which is exactly a no-profile apply's delivered set
 * (catalog skills materialize only under a profile, catalog-skills.ts / wire.ts).
 */
export function deliveredPreloadSkillIds(ctx: PreloadRenderContext = {}, harness?: string): ReadonlySet<string> {
  // Phase 6 P2: a run whose skills step does not execute delivers NOTHING, whatever the
  // universe would have been — the explicit set/profile set only says what COULD be
  // delivered, and the gate must model this run.
  if (ctx.skillsStepSkippedReason !== undefined) return new Set();
  // --offline (card wire-offline-preload-block): what counts is what THIS harness can find
  // at spawn — an unnamed harness gets nothing (fail closed), never the cross-harness union.
  if (ctx.offlineSkills !== undefined) {
    return harness === undefined ? new Set() : ctx.offlineSkills.availableFor(harness);
  }
  if (ctx.deliveredSkillIds !== undefined) return ctx.deliveredSkillIds;
  const ids = new Set(PROJECT_SKILLS.map((s) => s.dir));
  if (ctx.layers !== undefined) {
    for (const mat of catalogSkillMaterializations(ctx.layers)) ids.add(mat.id);
  }
  return ids;
}

type RawPreloadBody = { readonly raw: string; readonly ensureManagedMarker: boolean };

function rawPreloadSkillBody(id: string, ctx: PreloadRenderContext): RawPreloadBody {
  const fromMap = ctx.bodies?.get(id);
  if (fromMap !== undefined) return { raw: fromMap, ensureManagedMarker: false };
  if (ctx.layers !== undefined) {
    const mat = catalogSkillMaterializations(ctx.layers, new Set([id]))[0];
    if (mat !== undefined) {
      try {
        return {
          raw: readFileSync(join(mat.templatesRoot, mat.spec.dir, "SKILL.md"), "utf8"),
          ensureManagedMarker: true,
        };
      } catch (err) {
        throw new PreloadSkillRenderError(
          id,
          `preload skill '${id}': catalog SKILL.md unreadable (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
  }
  if (PROJECT_SKILLS.some((s) => s.dir === id)) {
    try {
      return {
        raw: readFileSync(join(ctx.templatesRoot ?? defaultTemplatesRoot(), id, "SKILL.md"), "utf8"),
        ensureManagedMarker: false,
      };
    } catch (err) {
      throw new PreloadSkillRenderError(
        id,
        `preload skill '${id}': kit template unreadable under ${ctx.templatesRoot ?? defaultTemplatesRoot()} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  throw new PreloadSkillRenderError(
    id,
    `preload skill '${id}' is not among the delivered skills (not a kit template and no materializable catalog skill in these layers)`,
  );
}

/**
 * Whether rendering any of this definition's preloaded bodies needs a resolved
 * workspace — so wire.ts knows whether to probe BEFORE rendering roles (the probe
 * otherwise runs later, in the skills step). A kit spec's declared needsWorkspace,
 * or a raw body actually carrying {{WORKSPACE}} (a catalog skill's spec flag is
 * payload-declared and can lag its body). Unreadable bodies answer conservatively
 * only via their spec flag; the loud failure still happens at render time.
 */
export function preloadNeedsWorkspace(
  role: AgentRole,
  ctx: PreloadRenderContext = {},
): boolean {
  for (const id of preloadSkillIds(role)) {
    if (PROJECT_SKILLS.find((s) => s.dir === id)?.needsWorkspace) return true;
    if (ctx.layers !== undefined) {
      const mat = catalogSkillMaterializations(ctx.layers, new Set([id]))[0];
      if (mat?.spec.needsWorkspace) return true;
    }
    try {
      if (rawPreloadSkillBody(id, ctx).raw.includes("{{WORKSPACE}}")) return true;
    } catch {
      // unreadable here — render time reports it loudly; probing would not fix it
    }
  }
  return false;
}

/**
 * The rendered body of ONE preloaded skill: its source (see the header's precedence)
 * through renderSkillTemplate(project/workspace/envVar) — the identical substitution
 * writeSkillFiles applies to a materialized SKILL.md. Throws PreloadSkillRenderError
 * when the body cannot be rendered HONESTLY in this context (not delivered, unreadable,
 * or {{WORKSPACE}} with no resolved workspace) — never a silently-empty substitution.
 * Pricing-path only since card opencode-preload-context-hook (see the header).
 */
export function loadPreloadSkillBody(id: string, ctx: PreloadRenderContext = {}): string {
  const { raw, ensureManagedMarker } = rawPreloadSkillBody(id, ctx);
  // Phase 6 P2: {{PROJECT}} gets the same honesty rule as {{WORKSPACE}} below — an
  // unresolved project must never silently bake an empty project name into a priced
  // body. (Pricing-path only now — see the header; apply no longer renders bodies.)
  if (raw.includes("{{PROJECT}}") && !(ctx.project !== undefined && ctx.project.trim())) {
    throw new PreloadSkillRenderError(
      id,
      `preload skill '${id}' needs {{PROJECT}} but no project is resolved in this context ` +
        `(unregistered project / user scope) — refusing to inline a body with an empty project`,
    );
  }
  if (raw.includes("{{WORKSPACE}}") && ctx.workspace === undefined) {
    throw new PreloadSkillRenderError(
      id,
      `preload skill '${id}' needs {{WORKSPACE}} but no workspace is resolved in this context ` +
        `(offline / probe failed / user scope) — refusing to inline a body with an empty workspace`,
    );
  }
  const rendered = renderSkillTemplate(raw, ctx.project ?? "", ctx.workspace ?? "", ctx.envVar ?? "PETBOX_API_KEY", ctx.baseUrl);
  return ensureManagedMarker ? ensureManagedMarkerInSkillBody(rendered) : rendered;
}

export type PreloadedSkillSection = { readonly id: string; readonly body: string };

/** Rendered bodies for every preloaded id of a role, in declared (de-duplicated) order. */
export function preloadSkillSections(
  role: AgentRole,
  ctx: PreloadRenderContext = {},
): PreloadedSkillSection[] {
  return preloadSkillIds(role).map((id) => ({ id, body: loadPreloadSkillBody(id, ctx) }));
}

/**
 * Char count of the preloaded bodies AS THE PHASE-6 INLINE RENDER CARRIED THEM — one
 * `# Preloaded Skill: <id>` section per id (`# Preloaded Skill: <id>\n\n<body>\n\n`,
 * body trimEnd-ed) — computed from the same templates via preloadSkillSections.
 * Pricing (atoms.ts, delivery-components.ts) uses this for the opencode side: the
 * bodies are no longer IN the role file, but the plugin injects them into every
 * request's system prompt (injected by plugin context hook, bodies from skill
 * files), so the recurring price is the same text. Throws PreloadSkillRenderError
 * exactly like the old inline render did — pricing catches it and reports the bodies
 * as uncounted, loudly, in the basis.
 */
export function preloadInlineChars(role: AgentRole, ctx: PreloadRenderContext = {}): number {
  let chars = 0;
  for (const section of preloadSkillSections(role, ctx)) {
    chars += `# Preloaded Skill: ${section.id}\n\n${section.body.trimEnd()}\n\n`.length;
  }
  return chars;
}
