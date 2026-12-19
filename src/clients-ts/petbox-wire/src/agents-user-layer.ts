// The `agents-user` delivery component (card: wire-profile-declares-roles §23).
//
// THE GAP IT CLOSES. The definition cascade is base < user < project (definition-source.ts): a
// machine can override a role's prose (and patch its fields) by dropping `layer.json` +
// `petbox-<slug>.{json,md,append.md}` into `~/.petbox/agents`. That user layer had NO delivery
// path: the kit renders role artifacts from whatever the cascade resolves, but nothing ever
// brought the layer's own FILES to a machine. So an owner who keeps their role prose in the
// profile catalog had to maintain a hand-written mirror onto every box — and a mirror is exactly
// what drifts. This module materializes the layer from the catalog, the same way `roles`/`skills`
// materialize their slices from the kit: the catalog is the source, the machine is a copy of it.
//
// WHERE IT COMES FROM. The same three catalog directories the atom layers use
// (atoms.ts's `atomLayerDirs`), each looked at through its `agents/` subdirectory, in the atom
// precedence order local > overlay > public — the FIRST directory that DECLARES a layer
// (`layer-cascade.ts`'s `isLayerDirectory`: a `layer.json` or at least one `petbox-*` document)
// wins. An absent directory simply has no opinion and is skipped silently; the machine that has
// no such source anywhere gets a plain "nothing was materialized" line naming every path it
// looked at (see wire.ts's `runApplyAgentsUserComponent`), never a silent no-op.
//
// WHAT IT COPIES. `layer-cascade.ts`'s `layerDocumentFiles` — `layer.json` plus every
// `petbox-<slug>.{json,md,append.md}` — and NOTHING else: a `.DS_Store`, a `Thumbs.db` or a
// `README.md` beside them is not a layer document and never travels. Files are copied VERBATIM
// (a `# petbox: managed` marker line would become part of the role's prose — the cascade reads
// the whole file as notes), so the destination is byte-for-byte the catalog's bytes.
//
// WHAT IT REFUSES. A source that is present but BROKEN (unparseable JSON, a missing/invalid
// `layer.json`, an E4/E5 diagnostic) is refused BEFORE the first write: materializing a broken
// layer would brick the definition resolve for every project on the machine, which is the exact
// opposite of what this component is for. The gate is `layer-cascade.ts`'s own reader
// (`readDefinitionLayer`) — no second validator, so a source the cascade would reject can never
// reach the disk through here.
//
// WHAT IT LEAVES ALONE. Destination documents the source does not carry are REPORTED as "kept",
// never deleted: the user layer is the owner's own surface and may hold work that predates the
// profile catalog. A `layer.json` the source does have is overwritten by the source's (that file
// IS the layer's identity — the catalog's `mode`/`name` is the one being delivered).
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomLayerDirs } from "./atom-layer-dirs.ts";
import { baseLayer, userLayerDir } from "./definition-source.ts";
import {
  LayerSourceError,
  cascadeErrors,
  isLayerDirectory,
  layerDocumentFiles,
  resolveDefinitionLayers,
} from "./layer-cascade.ts";

/** The three catalog layers `agents-user` reads from — the same set, and the same precedence,
 * the atom registry uses (local > overlay > public). Spelled out here rather than borrowed from
 * atoms.ts's AtomSourceId so this module never imports the atom registry (which depends on
 * delivery-components.ts, which depends on this one — see atom-layer-dirs.ts). */
export type AgentsUserSourceId = "local" | "overlay" | "public";

export type AgentsUserSource = {
  /** The layer directory itself (`<catalog layer dir>/agents`) — holds `layer.json` + `petbox-*`. */
  readonly dir: string;
  readonly source: AgentsUserSourceId;
  /** The catalog directory it was found in, and the path that had no opinion — for the
   * "looked at" line a missing source prints. */
  readonly lookedAt: readonly string[];
};

/** The subdirectory of a catalog layer that carries the user definition layer. */
export const AGENTS_USER_SOURCE_SUBDIR = "agents";

/**
 * Every place a user-layer source could live, in precedence order (local, overlay, public).
 * Exported so a caller that finds NOTHING can name every path it checked instead of saying only
 * "not found".
 */
export function agentsUserSourceCandidates(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyArray<{ readonly source: AgentsUserSourceId; readonly dir: string }> {
  const dirs = atomLayerDirs(homeDir, env);
  const order: ReadonlyArray<{ readonly source: AgentsUserSourceId; readonly dir: string }> = [
    { source: "local", dir: join(dirs.localDir, AGENTS_USER_SOURCE_SUBDIR) },
    { source: "overlay", dir: join(dirs.overlayDir, AGENTS_USER_SOURCE_SUBDIR) },
    { source: "public", dir: join(dirs.publicDir, AGENTS_USER_SOURCE_SUBDIR) },
  ];
  return order;
}

/**
 * The user-layer source to materialize, or undefined when no catalog carries one. A directory
 * that exists but DECLARES nothing (`layer-cascade.ts`'s `isLayerDirectory`) is no opinion and is
 * skipped, exactly like an absent one — an empty `agents/` folder someone made by hand must not
 * turn into a delivery that copies nothing.
 */
export function findAgentsUserLayerSource(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentsUserSource | undefined {
  const candidates = agentsUserSourceCandidates(homeDir, env);
  const lookedAt = candidates.map((c) => c.dir);
  const hit = candidates.find((c) => isLayerDirectory(c.dir));
  return hit === undefined ? undefined : { dir: hit.dir, source: hit.source, lookedAt };
}

export type AgentsUserFileOutcome = {
  readonly file: string;
  /** `new` — created; `updated` — existed with different bytes, overwritten by the source (the
   * operator asked for exactly this: the catalog IS the delivered layer); `unchanged` — already
   * byte-identical, nothing written at all (so a second run is a true no-op). */
  readonly outcome: "new" | "updated" | "unchanged";
};

export type AgentsUserMaterializeResult = {
  readonly files: readonly AgentsUserFileOutcome[];
  /** Destination documents the source does not carry — left in place, named, never deleted. */
  readonly kept: readonly string[];
};

/**
 * Validate the source layer with the cascade's OWN reader, then copy its documents to `destDir`.
 *
 * Throws `LayerSourceError` (or a plain Error carrying the cascade's error diagnostics) when the
 * source is present but broken — nothing is written in that case. `dryRun` computes the exact
 * same outcomes and touches nothing.
 */
export function materializeAgentsUserLayer(opts: {
  readonly sourceDir: string;
  readonly destDir: string;
  readonly dryRun?: boolean;
}): AgentsUserMaterializeResult {
  // Broken-source gate FIRST: the cascade resolves base + this layer and any error means the
  // materialized copy would fail the very resolve it exists to feed. `resolveDefinitionLayers`
  // throws LayerSourceError for the unreadable cases itself (absent dir, missing/invalid
  // `layer.json`, unparseable role JSON); the resolved check below catches the content ones
  // (E4/E5). No second validator — the cascade's own reader is the only judge.
  const resolution = resolveDefinitionLayers([opts.sourceDir], { base: baseLayer() });
  const errors = cascadeErrors(resolution);
  if (errors.length > 0) {
    throw new LayerSourceError(
      opts.sourceDir,
      `user-layer source ${opts.sourceDir} does not resolve cleanly (${errors.length} error(s)) — ` +
        errors.map((e) => `${e.code}: ${e.message}`).join("; ") +
        ` — nothing was materialized`,
    );
  }
  const dest = opts.destDir;
  const sourceFiles = layerDocumentFiles(opts.sourceDir);
  const files: AgentsUserFileOutcome[] = [];
  if (!opts.dryRun) mkdirSync(dest, { recursive: true });
  for (const file of sourceFiles) {
    const content = readFileSync(join(opts.sourceDir, file), "utf8");
    const abs = join(dest, file);
    const existed = existsSync(abs);
    let existing: string | undefined;
    if (existed) {
      try {
        existing = readFileSync(abs, "utf8");
      } catch {
        existing = undefined;
      }
    }
    if (existed && existing === content) {
      files.push({ file, outcome: "unchanged" });
      continue;
    }
    if (!opts.dryRun) writeFileSync(abs, content, "utf8");
    files.push({ file, outcome: existed ? "updated" : "new" });
  }
  const delivered = new Set(sourceFiles);
  const kept = layerDocumentFiles(dest).filter((f) => !delivered.has(f));
  return { files, kept };
}

/**
 * Estimated tokens (chars/4, delivery-components.ts's ruler) of the layer documents that would be
 * materialized. Undefined source → 0 with the reason on the basis line, never a guess.
 */
export function agentsUserLayerChars(sourceDir: string | undefined): number {
  if (sourceDir === undefined) return 0;
  let chars = 0;
  for (const file of layerDocumentFiles(sourceDir)) {
    try {
      chars += readFileSync(join(sourceDir, file), "utf8").length;
    } catch {
      // unreadable file — not counted; the delivery itself reports it loudly
    }
  }
  return chars;
}

/** Absolute destination — the user definition layer `~/.petbox/agents` (definition-source.ts). */
export function agentsUserDestDir(homeDir?: string): string {
  return userLayerDir(homeDir);
}
