// Role preload skills (work: role-preload-skills, phase 6).
//
// `AgentRole.preloadSkills` names skill ids whose BODIES should be in the role's
// context at start. The two canon harnesses preload by entirely different means, and
// this module exists so that difference has exactly one home:
//
//   claude-code — native: frontmatter `skills: [id, ...]` in the role file; the HARNESS
//     reads each skill's SKILL.md itself at spawn. Wire renders only the id list and
//     never touches a body (apply-artifacts.ts renderAgentMarkdown). Claude Code
//     injects at most the first 32 names — a longer list is a truthfulness violation
//     (truthfulness.ts), never a silent truncation here.
//   opencode — NO frontmatter preload mechanism exists (its skills load lazily through
//     the native `skill` tool — skill-files.ts's header on the salience index), so wire
//     composes the bodies INTO the role file at apply time: one
//     `# Preloaded Skill: <id>` section per id, rendered through the SAME
//     renderSkillTemplate substitution the kit/catalog materialization paths use.
//     Apply-time composition over a runtime plugin hook, deliberately: the role file
//     is then a plain, inspectable artifact (diffable, byte-stable, costable at
//     atoms.ts) instead of a second injection path every reader must reconstruct —
//     and the phase-3 salience-index lesson (skill-files.ts) was precisely that an
//     extra runtime injector is invisible until it breaks. The price is real and
//     stated in atoms.ts's basis: the opencode role file carries the bodies, so its
//     chars (and the prompt cache prefix they sit in) grow by exactly the preloaded
//     text; a skill template edit invalidates the role file like any other edit.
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
// workspace would silently bake in an empty URL, so it refuses (PreloadSkillRenderError)
// and planApply turns that into a loud per-role violation. Claude Code never loads a
// body here, so an unresolved workspace never blocks a cc role.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AtomLayer } from "./atoms.ts";
import { normalizePreloadSkillIds, type AgentRole } from "./agent-definition.ts";
import { catalogSkillMaterializations } from "./catalog-skills.ts";
import {
  ensureManagedMarkerInSkillBody,
  PROJECT_SKILLS,
  renderSkillTemplate,
} from "./skill-files.ts";

export type PreloadRenderContext = {
  /** Kit templates root (holds <skill-id>/SKILL.md). Defaults to this package's templates/. */
  readonly templatesRoot?: string | undefined;
  readonly project?: string | undefined;
  /** Resolved workspace, or undefined when unresolved (offline / probe failed / user scope). */
  readonly workspace?: string | undefined;
  readonly envVar?: string | undefined;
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
};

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
export function deliveredPreloadSkillIds(ctx: PreloadRenderContext = {}): ReadonlySet<string> {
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
 */
export function loadPreloadSkillBody(id: string, ctx: PreloadRenderContext = {}): string {
  const { raw, ensureManagedMarker } = rawPreloadSkillBody(id, ctx);
  if (raw.includes("{{WORKSPACE}}") && ctx.workspace === undefined) {
    throw new PreloadSkillRenderError(
      id,
      `preload skill '${id}' needs {{WORKSPACE}} but no workspace is resolved in this context ` +
        `(offline / probe failed / user scope) — refusing to inline a body with an empty workspace`,
    );
  }
  const rendered = renderSkillTemplate(raw, ctx.project ?? "", ctx.workspace ?? "", ctx.envVar ?? "PETBOX_API_KEY");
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
