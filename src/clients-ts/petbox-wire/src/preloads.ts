// Opencode preload runtime file (card: opencode-preload-context-hook).
//
// The opencode V2 plugin (`opencode-plugin.ts`) injects preloaded skill BODIES at
// request time through the session "context"/"compaction"/"generate" hooks — there is
// no declarative preload on an opencode agent, and the role file no longer carries
// inlined bodies (the phase-6 apply-time composition this replaces). What the plugin
// needs at runtime is only the id list per role, so apply writes ONE small file per
// project — the exact per-project scheme wire-chains uses (chains.ts):
//
//   ~/.petbox/wire-preloads/<projectKey>.json   project scope (resolved registry key)
//   ~/.petbox/wire-preloads/user.json           user-scope applies (fallback)
//
// Format: { version: 1, agents: { <role slug>: { skills: [<skill id>, ...] } } } —
// only roles with a non-empty preloadSkills list appear. The plugin selects the
// project file when a project is resolved and its file exists, else user.json; unlike
// chains there is NO registered-project gate for preloads (the hooks register whenever
// a non-empty file was selected — filtering is by the emitted agent name instead, see
// opencode-plugin.ts registerOpencodePreloadHooks).
//
// NOT inside the stable kit mirror (~/.petbox/wire) — the mirror is pruned on every
// sync, so a runtime file there would be deleted as a stale orphan (same reason as
// wire-chains).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, AgentRole } from "./agent-definition.ts";
import { isSafeChainRuntimeProjectKey } from "./chains.ts";
import { petboxDir } from "./petbox-dir.ts";
import { preloadSkillIds } from "./preload-skills.ts";
import { kitSkillIsProjectScoped } from "./skill-files.ts";

/** Directory holding the PER-PROJECT opencode preload-runtime files. */
export function preloadRuntimeDir(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "wire-preloads");
}

/** Preload-runtime project key for user-scope applies (no registry project). */
export const USER_PRELOAD_RUNTIME_KEY = "user";

/** Same filename-safety rule as the chain runtime (one rule for every runtime file):
 * a project key becomes a filename stem verbatim or is refused loudly, never
 * sanitized into a collision. */
export function isSafePreloadRuntimeProjectKey(projectKey: string): boolean {
  return isSafeChainRuntimeProjectKey(projectKey);
}

/** The preload-runtime file for ONE project key. Throws on an unsafe key — callers on
 * the apply/plugin paths surface that as a loud refusal (chains.ts parity). */
export function preloadRuntimePath(projectKey: string, homeDir: string = homedir()): string {
  if (!isSafePreloadRuntimeProjectKey(projectKey)) {
    throw new Error(
      `preload runtime project key ${JSON.stringify(projectKey)} cannot name a runtime file in ${preloadRuntimeDir(homeDir)} ` +
        `(empty, "."/"..", containing a path separator or one of \\/:*?"<>| / control characters, or a Windows reserved device name — con, nul, prn, aux, com1-com9, lpt1-lpt9)`,
    );
  }
  return join(preloadRuntimeDir(homeDir), `${projectKey}.json`);
}

export type PreloadRuntimeAgent = {
  readonly skills: readonly string[];
};

/** ~/.petbox/wire-preloads/<projectKey>.json — written by apply (wire.ts) for ONE
 * project (or `user` for user-scope), read once at plugin load by opencode-plugin.ts.
 * Keyed by roles.json role SLUG; the plugin matches only the emitted agent name
 * (`petbox-<slug>`) against it — bare role names never match. */
export type PreloadRuntimeFile = {
  readonly version: 1;
  readonly agents: Readonly<Record<string, PreloadRuntimeAgent>>;
};

/** Which surface the runtime file feeds. "user" (user.json) is read by the plugin
 * against HOME skill surfaces, where only GENERIC skills ever land — project-scoped
 * kit skills (skill-files.ts: needsWorkspace or a {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}}
 * placeholder in the template) are delivered per project only, so a user-scope file
 * naming one would promise a body the plugin can never inject (review P2 D1; exactly
 * the pi `skills:` filter's rationale, apply-artifacts.ts piPreloadSkillIds). */
export type PreloadRuntimeScope = "project" | "user";

/** Preload ids of a role that are project-scoped and therefore dropped on the user
 * scope (kit ids only — catalog ids keep the pi filter's verdict: kept). */
export function projectScopedPreloadIdsOf(role: AgentRole): string[] {
  return preloadSkillIds(role).filter((id) => kitSkillIsProjectScoped(id));
}

/** Role slug → its user-scope-dropped project-scoped preload ids (non-empty only).
 * wire.ts prints these loudly; the runtime file itself just omits them. */
export function droppedProjectScopedPreloadIds(
  definition: AgentDefinition,
): Array<{ readonly slug: string; readonly ids: readonly string[] }> {
  const out: Array<{ slug: string; ids: readonly string[] }> = [];
  for (const role of definition.roles) {
    const ids = projectScopedPreloadIdsOf(role);
    if (ids.length > 0) out.push({ slug: role.slug, ids });
  }
  return out;
}

/** The runtime file for a definition: only roles with a non-empty preloadSkills list,
 * ids in declared (de-duplicated) order. Pure — wire.ts owns the write/delete policy.
 * On the "user" scope, project-scoped ids are filtered out (see PreloadRuntimeScope);
 * a role whose list empties out entirely is omitted, like a role that never preloaded. */
export function buildPreloadRuntime(
  definition: AgentDefinition,
  scope: PreloadRuntimeScope = "project",
): PreloadRuntimeFile {
  const agents: Record<string, PreloadRuntimeAgent> = {};
  for (const role of definition.roles) {
    const all = preloadSkillIds(role);
    const skills = scope === "user" ? all.filter((id) => !kitSkillIsProjectScoped(id)) : all;
    if (skills.length > 0) agents[role.slug] = { skills };
  }
  return { version: 1, agents };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parsePreloadRuntime(raw: unknown): PreloadRuntimeFile | null {
  if (!isPlainObject(raw) || raw["version"] !== 1 || !isPlainObject(raw["agents"])) return null;
  const agents: Record<string, PreloadRuntimeAgent> = {};
  for (const [agent, value] of Object.entries(raw["agents"] as Record<string, unknown>)) {
    if (!isPlainObject(value) || !Array.isArray(value["skills"])) continue;
    const skills = (value["skills"] as unknown[]).filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
    if (skills.length > 0) agents[agent] = { skills };
  }
  return { version: 1, agents };
}

/**
 * Canonical string form of a preload-runtime file, for the doctor's expectation comparison:
 * agent keys sorted, skills kept in declared order (the plugin injects them in that order).
 * Same shape/normalization as parsePreloadRuntime, so a file that round-trips through the
 * tolerant loader compares equal to the expectation built by buildPreloadRuntime.
 */
export function canonicalPreloadRuntime(file: PreloadRuntimeFile): string {
  const agents: Record<string, unknown> = {};
  for (const agent of Object.keys(file.agents).sort()) {
    const a = file.agents[agent]!;
    agents[agent] = { skills: [...a.skills] };
  }
  return JSON.stringify({ version: file.version, agents });
}

/** Tolerant loader for the plugin hot path: absent/broken → null (plugin registers no
 * preload hooks — a broken runtime file must never break a turn; apply rewrites it
 * every run). */
export function tryLoadPreloadRuntime(path: string): PreloadRuntimeFile | null {
  try {
    if (!existsSync(path)) return null;
    return parsePreloadRuntime(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return null;
  }
}

/** Which preload-runtime file (if any) the plugin may load for a session directory —
 * chains.ts selectChainRuntimeFile parity, minus the registered-project gate (that
 * gate lives in the plugin for chains; preloads deliberately do not have it):
 *   projectKey given, its file present → project file (NEVER another project's)
 *   project file absent, user file present → user fallback
 *   otherwise → none
 * A null projectKey (unregistered directory) can only ever select the user fallback. */
export type PreloadRuntimeSelection =
  | { readonly kind: "project"; readonly projectKey: string; readonly path: string }
  | { readonly kind: "user"; readonly path: string }
  | { readonly kind: "unsafe"; readonly projectKey: string; readonly reason: string }
  | { readonly kind: "none"; readonly projectKey: string | null; readonly reason: string };

export function selectPreloadRuntimeFile(
  projectKey: string | null,
  homeDir: string = homedir(),
): PreloadRuntimeSelection {
  if (projectKey !== null) {
    if (!isSafePreloadRuntimeProjectKey(projectKey)) {
      return {
        kind: "unsafe",
        projectKey,
        reason: `project key ${JSON.stringify(projectKey)} cannot name a preload-runtime file`,
      };
    }
    const path = preloadRuntimePath(projectKey, homeDir);
    if (existsSync(path)) return { kind: "project", projectKey, path };
  }
  const userPath = preloadRuntimePath(USER_PRELOAD_RUNTIME_KEY, homeDir);
  if (existsSync(userPath)) return { kind: "user", path: userPath };
  return {
    kind: "none",
    projectKey,
    reason:
      projectKey === null
        ? "no resolved project and no user preload runtime"
        : `no preload runtime for project "${projectKey}" and no user fallback`,
  };
}
