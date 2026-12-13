// `wire catalog pull <source> [--overlay]` (work: wire-atoms-catalog-repo, phase 5).
//
// Materializes a git catalog into the cache the phase-4 resolver already reads:
//   public  (default)  -> $PETBOX_CATALOG_DIR (default ~/.petbox/catalogs/public)
//   --overlay          -> $PETBOX_OVERLAY_DIR (default ~/.petbox/overlay)
//
// Semantics, deliberately boring:
//   - EMPTY/absent cache: clone into a STAGING sibling directory, validate it with the
//     resolver's own loader (atoms.ts loadCatalogAtoms), and only then rename it into
//     place. A broken catalog therefore never becomes the cache: the staging dir is
//     removed and the target stays absent (no opinion), not present-but-broken.
//   - EXISTING cache (a git working tree): refuse on a DIRTY tree (any `git status
//     --porcelain` line) naming the cache path — never overwrite local edits. Otherwise
//     point origin at <source> and `git pull --ff-only`. The pulled tree is validated
//     the same way; on validation failure the cache is rolled back to the pre-pull HEAD
//     (`git reset --hard <old-head>` — the tree was verified clean before the pull, so
//     the reset discards only what the pull itself brought in) and the pull refuses.
//   - EXISTING cache that is not a git tree: refuse (non-empty) or treat as absent
//     (empty directory). Never delete somebody's files to make room.
//
// Validation is loadCatalogAtoms itself — the same loader the resolver uses — so a
// catalog `doctor --profile` would reject is a catalog `pull` rejects, with the loader's
// own message. source is a git URL or a local path (file:// and plain paths both work as
// git clone sources; the tests use a temp git repo as the remote).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { atomLayerDirs, loadCatalogAtoms, type AtomSourceId } from "./atoms.ts";

export type CatalogPullTarget = "public" | "overlay";

export class CatalogPullError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

export type CatalogPullResult = {
  readonly target: CatalogPullTarget;
  readonly dir: string;
  readonly action: "cloned" | "pulled";
  readonly atomCount: number;
  readonly head?: string;
};

function gitOut(args: readonly string[], cwd?: string): string {
  return execFileSync("git", [...(cwd !== undefined ? ["-C", cwd] : []), ...args], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function gitOutOrNull(args: readonly string[], cwd?: string): string | null {
  try {
    return gitOut(args, cwd);
  } catch {
    return null;
  }
}

function gitErrorText(err: unknown): string {
  const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const text = [e.stderr, e.stdout]
    .map((v) => (typeof v === "string" ? v : v instanceof Buffer ? v.toString("utf8") : ""))
    .join("")
    .trim();
  return text || (err instanceof Error ? err.message : String(err));
}

/** `realpath` when it exists, else the plain absolute path — comparison only, never a write. */
function absPath(p: string): string {
  const abs = resolve(p);
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    real = abs;
  }
  // Windows paths are case-insensitive and git prints `C:/…` where node prints `C:\…`.
  return process.platform === "win32" ? real.toLowerCase().replace(/[\\/]+$/, "") : real.replace(/\/+$/, "");
}

/**
 * The toplevel git considers `dir` to be in, or null when `dir` is not inside any working tree.
 *
 * WHY the toplevel and not `--is-inside-work-tree` (reviewer P2-1): that flag answers "is this
 * path inside SOME repository", which is TRUE for a cache directory that lives inside an
 * unrelated checkout (a dotfiles repo, a project tree, another catalog's worktree). Treating such
 * a directory as OUR cache would let the update path run `remote set-url` + `pull` against
 * somebody else's repository. A cache is only a cache when it is the ROOT of its own working tree.
 */
function gitToplevel(dir: string): string | null {
  const out = gitOutOrNull(["rev-parse", "--show-toplevel"], dir)?.trim();
  return out && out.length > 0 ? out : null;
}

/** Validate a catalog tree with the resolver's own loader; rethrow as CatalogPullError. */
function validateCatalog(dir: string, sourceId: AtomSourceId): number {
  try {
    return loadCatalogAtoms(dir, sourceId).length;
  } catch (err) {
    throw err;
  }
}

export function pullCatalog(opts: {
  readonly source: string;
  readonly overlay?: boolean;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): CatalogPullResult {
  const source = opts.source.trim();
  if (!source) throw new CatalogPullError("", "catalog pull: <source> is required (a git URL or a local path)");
  if (source.startsWith("-")) {
    throw new CatalogPullError(source, `catalog pull: source '${source}' looks like a flag, not a git URL/path — refusing`);
  }
  const target: CatalogPullTarget = opts.overlay ? "overlay" : "public";
  const sourceId: AtomSourceId = target;
  const dirs = atomLayerDirs(opts.homeDir ?? homedir(), opts.env ?? process.env);
  const dir = target === "overlay" ? dirs.overlayDir : dirs.publicDir;

  const exists = existsSync(dir);
  const enclosingRoot = exists ? gitToplevel(dir) : null;
  const ownRoot = enclosingRoot !== null && absPath(enclosingRoot) === absPath(dir);
  if (enclosingRoot !== null && !ownRoot) {
    // The directory exists and git resolves it to a DIFFERENT toplevel: it is inside somebody
    // else's working tree. Never touch that repository — not its remote, not its index.
    throw new CatalogPullError(
      dir,
      `catalog pull: ${dir} is not a git repository root — it sits inside the working tree of ${enclosingRoot}. ` +
        `A catalog cache must be its own checkout: pulling here would run git operations against ` +
        `that other repository. Point PETBOX_${target === "overlay" ? "OVERLAY" : "CATALOG"}_DIR at a ` +
        `directory outside it (or remove ${dir} and let pull create the cache).`,
    );
  }
  const isGitTree = ownRoot;

  if (exists && !isGitTree) {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      entries = ["<unreadable>"];
    }
    if (entries.length > 0) {
      throw new CatalogPullError(
        dir,
        `catalog pull: ${dir} exists and is not a git checkout (contains ${entries.slice(0, 5).join(", ")}${entries.length > 5 ? ", …" : ""}) — refusing to overwrite it; move it aside or point PETBOX_${target === "overlay" ? "OVERLAY" : "CATALOG"}_DIR elsewhere`,
      );
    }
    // Empty directory: no opinion yet — fall through to the staging clone, which replaces it.
  }

  if (!exists || !isGitTree) {
    // ---- fresh: clone to staging, validate, rename into place -------------------------------
    const parent = dirname(dir);
    mkdirSync(parent, { recursive: true });
    const staging = join(parent, `.${basename(dir)}.pull-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      try {
        execFileSync("git", ["clone", "--quiet", "--", source, staging], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      } catch (err) {
        throw new CatalogPullError(dir, `catalog pull: git clone of '${source}' into staging ${staging} failed — ${gitErrorText(err)}`);
      }
      let atomCount: number;
      try {
        atomCount = validateCatalog(staging, sourceId);
      } catch (err) {
        throw new CatalogPullError(
          dir,
          `catalog pull: catalog from '${source}' is INVALID (${err instanceof Error ? err.message : String(err)}) — refusing to activate it at ${dir}; the cache was not created`,
        );
      }
      if (exists) rmSync(dir, { recursive: true, force: true }); // the verified-empty dir above
      renameSync(staging, dir);
      const head = gitOutOrNull(["rev-parse", "--short", "HEAD"], dir)?.trim();
      return { target, dir, action: "cloned", atomCount, ...(head ? { head } : {}) };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  // ---- update: dirty check, origin, pull --ff-only, validate-or-rollback -------------------
  const status = gitOutOrNull(["status", "--porcelain"], dir);
  if (status === null) {
    throw new CatalogPullError(dir, `catalog pull: cannot read git status in ${dir} — refusing to pull into a cache whose state is unknown`);
  }
  if (status.trim() !== "") {
    throw new CatalogPullError(
      dir,
      `catalog pull: catalog cache ${dir} has a dirty working tree — refusing to pull (your local changes are never overwritten):\n${status.trim()}\nCommit, stash, or discard those changes in ${dir} first.`,
    );
  }
  const oldHead = gitOutOrNull(["rev-parse", "HEAD"], dir)?.trim() ?? null;

  const origin = gitOutOrNull(["remote", "get-url", "origin"], dir)?.trim();
  try {
    if (origin === undefined || origin === null || origin === "") {
      gitOut(["remote", "add", "origin", source], dir);
    } else if (origin !== source) {
      gitOut(["remote", "set-url", "origin", source], dir);
    }
  } catch (err) {
    throw new CatalogPullError(dir, `catalog pull: cannot point origin at '${source}' in ${dir} — ${gitErrorText(err)}`);
  }
  try {
    gitOut(["pull", "--ff-only", "--quiet"], dir);
  } catch (err) {
    throw new CatalogPullError(dir, `catalog pull: git pull --ff-only in ${dir} failed — ${gitErrorText(err)}`);
  }

  let atomCount: number;
  try {
    atomCount = validateCatalog(dir, sourceId);
  } catch (err) {
    let rollbackNote = "cache left as pulled";
    if (oldHead) {
      try {
        gitOut(["reset", "--hard", "--quiet", oldHead], dir);
        rollbackNote = `cache rolled back to ${oldHead.slice(0, 12)}`;
      } catch (rollbackErr) {
        rollbackNote = `ROLLBACK FAILED (${gitErrorText(rollbackErr)}) — inspect ${dir} by hand`;
      }
    }
    throw new CatalogPullError(
      dir,
      `catalog pull: catalog from '${source}' is INVALID after pull (${err instanceof Error ? err.message : String(err)}) — refusing to activate it; ${rollbackNote}`,
    );
  }
  const head = gitOutOrNull(["rev-parse", "--short", "HEAD"], dir)?.trim();
  return { target, dir, action: "pulled", atomCount, ...(head ? { head } : {}) };
}

/** Absolute target dir for a pull (exported for the CLI's log line / tests). */
export function catalogPullDir(target: CatalogPullTarget, homeDir: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const dirs = atomLayerDirs(homeDir, env);
  return resolve(target === "overlay" ? dirs.overlayDir : dirs.publicDir);
}
