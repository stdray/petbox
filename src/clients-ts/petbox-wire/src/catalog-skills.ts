// Catalog skill materialization (work: wire-atoms-catalog-repo, phase 5).
//
// Phase 4 made catalog atoms DATA: a profile-selected skill that existed only in a catalog
// was downgraded to missing-required because delivery could only render the kit's own
// templates. Phase 5 closes exactly that gap for SKILLS (roles stay data-only — see below):
// a catalog skill atom whose payload points at a real SKILL.md inside its catalog directory
// is materializable — rendered and written through the SAME writeSkillFiles pipeline the kit
// skills use (same {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}} substitution, same clobber contract),
// with the managed marker GUARANTEED in the delivered copy (SkillTemplateSpec.ensureManagedMarker)
// because third-party catalog content cannot be trusted to carry it.
//
// Payload convention (the atoms.json entry a catalog ships, produced by the public catalog's
// gen-index and honored here):
//
//   { "id": "my-skill", "kind": "skill", "version": "1",
//     "payload": {
//       "path": "skills/my-skill/SKILL.md",          // optional; default skills/<id>/SKILL.md
//       "digestMode": "auto" | "manual",              // optional; default "manual"
//       "needsWorkspace": false,                      // optional; default false
//       "extraFiles": ["validate-body.mjs"]           // optional sibling asset FILENAMES
//     } }
//
// `path` must resolve INSIDE the catalog dir and its parent directory's basename must be the
// atom id (the delivered folder is .claude/skills/<id>/, so a payload living under a differently
// named folder could never land at its own id — such an atom is simply not materializable and
// the phase-4 downgrade applies, loud in the resolution report).
//
// ROLES: deliberately untouched. A catalog role atom still resolves as data, still shows
// `substituted` at the registry level, and is still downgraded to missing-required by
// resolveAtomProfile because phase-5 delivery renders roles only from the kit definition
// cascade. Rendering catalog role payloads is a later phase's problem, not this one's.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Atom, AtomLayer } from "./atoms.ts";
import {
  checkSkillAssetFile,
  checkSkillFile,
  ensureManagedMarkerInSkillAsset,
  ensureManagedMarkerInSkillBody,
  PROJECT_SKILLS,
  renderSkillTemplate,
  skillTargetsFor,
  type SkillFileReport,
  type SkillTemplateSpec,
  type SkillsScope,
} from "./skill-files.ts";
import type { HarnessId } from "./harness-capabilities.ts";
import type { SkillDigestMode } from "./origin-marker.ts";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The catalog directory an atom was loaded from, derived from its provenance
 * (`<source>:<dir>/atoms.json`, stamped by atoms.ts's loader — the file's own claims are
 * ignored there, so this derivation cannot be spoofed by catalog content). null for kit /
 * roles.json atoms, whose provenance names no catalog directory.
 */
export function catalogDirForAtom(atom: Atom): string | null {
  if (atom.source === "kit" || atom.source === "roles.json") return null;
  const prefix = `${atom.source}:`;
  if (!atom.provenance.startsWith(prefix)) return null;
  const path = atom.provenance.slice(prefix.length);
  if (!path.endsWith("atoms.json")) return null;
  return dirname(path);
}

export type CatalogSkillMaterialization = {
  readonly id: string;
  /** Directory holding `<id>/` — i.e. the `templatesRoot` writeSkillFiles expects. */
  readonly templatesRoot: string;
  readonly spec: SkillTemplateSpec;
};

/**
 * Turn one winning catalog skill atom into a writeSkillFiles spec + its templates root, or
 * null when the atom is not materializable (no catalog dir, unsafe id, payload path escaping
 * the catalog, folder basename != id, missing SKILL.md, malformed extraFiles). Null is not an
 * error: the caller leaves the atom out of the renderable set and phase 4's loud downgrade
 * reports it.
 */
export function catalogSkillMaterialization(atom: Atom): CatalogSkillMaterialization | null {
  if (atom.kind !== "skill") return null;
  const catalogDir = catalogDirForAtom(atom);
  if (catalogDir === null) return null;
  if (!SAFE_ID_RE.test(atom.id) || atom.id.includes("..")) return null;

  const payload: Record<string, unknown> = isPlainObject(atom.payload) ? atom.payload : {};
  const relPath = typeof payload["path"] === "string" && payload["path"].trim()
    ? payload["path"].trim()
    : join("skills", atom.id, "SKILL.md");
  // Containment: the payload path is catalog-authored input — it must stay inside the catalog.
  const skillMd = resolve(catalogDir, relPath);
  const catalogRoot = resolve(catalogDir);
  if (skillMd !== join(catalogRoot, basename(skillMd)) && !skillMd.startsWith(catalogRoot + "/") && !skillMd.startsWith(catalogRoot + "\\")) {
    return null;
  }
  const skillDir = dirname(skillMd);
  if (basename(skillDir) !== atom.id) return null;
  if (!existsSync(skillMd)) return null;

  const extraFiles: string[] = [];
  const extraRaw = payload["extraFiles"];
  if (extraRaw !== undefined) {
    if (!Array.isArray(extraRaw) || extraRaw.some((f) => typeof f !== "string" || !f.trim())) return null;
    for (const f of extraRaw as string[]) {
      const name = f.trim();
      // Filenames only (same rule as SkillTemplateSpec.extraFiles): no separators, no traversal.
      if (name.includes("/") || name.includes("\\") || name.includes("..")) return null;
      if (!existsSync(join(skillDir, name))) return null;
      extraFiles.push(name);
    }
  }

  const digestMode: SkillDigestMode = payload["digestMode"] === "auto" ? "auto" : "manual";
  const spec: SkillTemplateSpec = {
    dir: atom.id,
    needsWorkspace: payload["needsWorkspace"] === true,
    digestMode,
    ensureManagedMarker: true,
    ...(extraFiles.length > 0 ? { extraFiles } : {}),
  };
  return { id: atom.id, templatesRoot: dirname(skillDir), spec };
}

/**
 * Drift reports for the CATALOG skills materialized under `root` (reviewer P2-2).
 *
 * `doctor`'s skill-drift check iterates PROJECT_SKILLS (the kit's own templates), so a catalog
 * skill never entered its universe: doctor said "every materialized copy matches" while a
 * catalog skill sat there stale — exactly the silent-downgrade the drift check exists to prevent.
 * This is the catalog counterpart of skill-files.ts's buildSkillReports and is deliberately built
 * on the SAME primitives (checkSkillFile/checkSkillAssetFile), so the two can only differ in
 * WHICH source they compare against, never in how a match is decided.
 *
 * The expected body is what `apply --profile` would write for that atom today: the catalog's
 * committed SKILL.md, rendered through the same {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}}
 * substitution, with the managed marker guaranteed (SkillTemplateSpec.ensureManagedMarker). A
 * catalog that moved on (or a hand-edited materialized copy) therefore shows up as DRIFTED.
 * `workspace` undefined (offline) keeps a {{WORKSPACE}}-bearing skill at "unknown", same contract
 * as the kit path. Returns [] when the layers hold no materializable catalog skill.
 */
export function buildCatalogSkillReports(
  root: string,
  layers: readonly AtomLayer[],
  project: string,
  workspace: string | undefined,
  envVar: string,
  opts: {
    readonly skillsScope?: SkillsScope;
    readonly harnesses?: readonly HarnessId[];
    readonly homeDir?: string;
    /** Resolved PetBox base URL for {{BASE_URL}} (card wire-base-url-param) — same value the
     * writer used, so a catalog skill carrying the placeholder compares honestly. */
    readonly baseUrl?: string;
  } = {},
): SkillFileReport[] {
  const reports: SkillFileReport[] = [];
  for (const mat of catalogSkillMaterializations(layers)) {
    const canRender = workspace !== undefined || !mat.spec.needsWorkspace;
    let rendered: string | undefined;
    if (canRender) {
      try {
        const tpl = readFileSync(join(mat.templatesRoot, mat.spec.dir, "SKILL.md"), "utf8");
        rendered = ensureManagedMarkerInSkillBody(renderSkillTemplate(tpl, project, workspace ?? "", envVar, opts.baseUrl));
      } catch {
        rendered = undefined; // unreadable catalog payload — reported as "unknown", never as a match
      }
    }
    const targets = skillTargetsFor(mat.spec, root, {
      templatesRoot: mat.templatesRoot,
      ...(opts.skillsScope !== undefined ? { scope: opts.skillsScope } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    });
    for (const target of targets) {
      reports.push(checkSkillFile(join(target.absRoot, mat.spec.dir, "SKILL.md"), rendered));
      for (const assetName of mat.spec.extraFiles ?? []) {
        let assetRendered: string | undefined;
        if (canRender) {
          try {
            const assetTpl = readFileSync(join(mat.templatesRoot, mat.spec.dir, assetName), "utf8");
            assetRendered = ensureManagedMarkerInSkillAsset(
              renderSkillTemplate(assetTpl, project, workspace ?? "", envVar, opts.baseUrl),
            );
          } catch {
            assetRendered = undefined;
          }
        }
        reports.push(checkSkillAssetFile(join(target.absRoot, mat.spec.dir, assetName), assetRendered));
      }
    }
  }
  return reports;
}

/**
 * The winning catalog skill atoms of `layers` (precedence order — first hit per id wins,
 * mirroring atoms.ts's resolver), restricted to ids the caller cares about when given.
 * Kit skill ids are EXCLUDED: a catalog atom for a kit skill substitutes at the registry
 * level as data (phase 4 semantics unchanged), but delivery of that id stays the kit
 * template's — materializing the catalog copy over it would silently replace kit content
 * the operator never asked to swap at the file level.
 */
export function catalogSkillMaterializations(
  layers: readonly AtomLayer[],
  wantedIds?: ReadonlySet<string>,
): CatalogSkillMaterialization[] {
  const kitSkillIds = new Set(PROJECT_SKILLS.map((s) => s.dir));
  const seen = new Set<string>();
  const out: CatalogSkillMaterialization[] = [];
  for (const layer of layers) {
    for (const atom of layer.atoms) {
      if (atom.kind !== "skill") continue;
      if (seen.has(atom.id)) continue;
      seen.add(atom.id);
      if (kitSkillIds.has(atom.id)) continue;
      if (wantedIds !== undefined && !wantedIds.has(atom.id)) continue;
      const mat = catalogSkillMaterialization(atom);
      if (mat !== null) out.push(mat);
    }
  }
  return out;
}

/**
 * Skill ids phase-5 delivery can render: the kit's PROJECT_SKILLS plus every materializable
 * catalog skill. This is the `renderable.skills` set resolveAtomProfile expects — feeding it
 * lifts the phase-4 downgrade for catalog skills (they report `substituted`, honestly, from
 * their catalog layer) while catalog-only roles keep theirs.
 */
export function renderableSkillIds(layers: readonly AtomLayer[]): Set<string> {
  const ids = new Set(PROJECT_SKILLS.map((s) => s.dir));
  for (const mat of catalogSkillMaterializations(layers)) ids.add(mat.id);
  return ids;
}
