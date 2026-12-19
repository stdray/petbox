// The three catalog directories every atom-layer consumer resolves against.
//
// Extracted from atoms.ts (card: wire-profile-declares-roles) so a module that only needs WHERE
// the catalogs live — `agents-user-layer.ts` does, for its `agents/` source lookup — can import
// this without dragging the whole atom registry in behind it. atoms.ts is a dependency of
// delivery-components.ts (it derives the delivery/protocol/mcp atoms from that registry), so an
// import chain delivery-components → agents-user-layer → atoms → delivery-components would have
// been a cycle for no reason. One definition, re-exported by atoms.ts, so every existing caller
// keeps its import and nothing drifts.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { homedir } from "node:os";
import { join } from "node:path";
import { petboxDir } from "./petbox-dir.ts";

export type AtomLayerDirs = {
  readonly publicDir: string;
  readonly overlayDir: string;
  readonly localDir: string;
};

/**
 * The three catalog directories, env-overridable, defaulting under ~/.petbox. Env names are
 * part of the phase-4 surface (documented in the phase report): PETBOX_CATALOG_DIR (public),
 * PETBOX_OVERLAY_DIR, PETBOX_ATOMS_DIR (local file layer). An env var set to whitespace is
 * treated as unset — an empty opinion, never a relative-path accident.
 */
export function atomLayerDirs(homeDir: string = homedir(), env: NodeJS.ProcessEnv = process.env): AtomLayerDirs {
  const fromEnv = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const base = petboxDir(homeDir);
  return {
    publicDir: fromEnv("PETBOX_CATALOG_DIR") ?? join(base, "catalogs", "public"),
    overlayDir: fromEnv("PETBOX_OVERLAY_DIR") ?? join(base, "overlay"),
    localDir: fromEnv("PETBOX_ATOMS_DIR") ?? join(base, "atoms"),
  };
}

/** The profiles directory — atom-profile manifests live at ~/.petbox/profiles/<name>.json. */
export function atomProfilesDir(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "profiles");
}
