// Per-harness capability matrix for the agent-artifact compiler.
//
// Spec (definition-truthfulness, per-harness-artifact): a role may only require
// capabilities the target harness declares. This matrix is kit data (versioned with
// the npm package) — capabilities change with harness versions, not with the
// portable agent definition.
//
// EVERY cell is a factual claim about a harness, taken from that harness's docs
// (or a verified live observation). Do not invent; do not copy another harness's row.
//
// Plain TS for native node type-stripping: zero deps.

export type HarnessId = "claude-code" | "opencode" | "pi";

/** Capability ids a role may list in requiredCapabilities. */
export type Capability =
  | "mcp_main_session"
  | "mcp_subagent"
  | "dynamic_model_at_spawn"
  | "role_files"
  | "builtin_explore_inherits_model"
  | "hooks"
  | "spawn_subagents";

export const HARNESS_IDS: readonly HarnessId[] = ["claude-code", "opencode", "pi"] as const;

export const CAPABILITIES: readonly Capability[] = [
  "mcp_main_session",
  "mcp_subagent",
  "dynamic_model_at_spawn",
  "role_files",
  "builtin_explore_inherits_model",
  "hooks",
  "spawn_subagents",
] as const;

/**
 * Capability matrix — sources cited per cell.
 *
 * claude-code (verified live 2026-07-10 + 2026-07-12 + Anthropic Claude Code agent docs):
 *   mcp_main_session — main session has MCP.
 *   mcp_subagent — declared (verified live 2026-07-12: a subagent with an unrestricted
 *     tool set called an MCP tool, mcp__petbox__whoami, successfully). The earlier
 *     "subagents lack MCP" note (2026-07-10) was an artifact of a hand-written
 *     ~/.claude/agents/worker.md `tools:` whitelist that hid MCP — not a harness limit.
 *   dynamic_model_at_spawn — model passed dynamically at Agent/Task spawn.
 *   role_files — project/user agents under .claude/agents/*.md.
 *   builtin_explore_inherits_model — built-in Explore inherits parent model by default.
 *   hooks — SessionStart/Stop/UserPromptSubmit hook surface.
 *   spawn_subagents — main session spawns via Agent/Task tool; subagents do not re-spawn.
 *
 * opencode:
 *   mcp_main_session / mcp_subagent — plugin injects system text with no main/subagent
 *     branching; MCP tools available the same way in both (kit observation).
 *   dynamic_model_at_spawn — NOT declared (opencode PR #18588: model not dynamic at spawn;
 *     roles are files only).
 *   role_files — .opencode/agent/*.md.
 *   builtin_explore_inherits_model — built-in explore inherits parent model.
 *   hooks — not a first-class CC-hook surface; leave undeclared.
 *   spawn_subagents — can spawn subagents (agent types / Task-equivalent). Measured live
 *     on opencode 2.0.12 (work: opencode-v2-background-subagents-remeasure, comment tag
 *     `measurement`; card: opencode-v2-background-subagent-still-opt-in-not-default;
 *     fix card: harness-capabilities-opencode-v2-background-claim-correction) — an
 *     EARLIER reading of the v1→v2 migration guide (opencode.ai/v2/docs/migrate-v1/,
 *     "Commands" section: "delegated commands now run automatically in the background")
 *     claimed this became background BY DEFAULT ("native, not opt-in"). That is wrong:
 *     the live tool is named `subagent` (`subtask` is a deprecated alias per the live
 *     OpenAPI schema) and runs in the FOREGROUND — blocking for the child's full duration
 *     — unless the call passes `background: true`. What IS true: the v1 env flag
 *     `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` is obsolete on v2 — no flag gates the
 *     capability any more (the kit never rendered that flag itself, so there is nothing
 *     here to remove) — but "flag obsolete" and "opt-in by default" are two different
 *     facts; do not re-collapse them. Other v2 deltas from the same measurement: parent
 *     abort no longer cascades to the child (v1 killed it; v2's parent goes idle the
 *     instant `background:true` returns, so there is nothing left to interrupt); delivery
 *     is a first-class `type:"synthetic"` message (`metadata:{source:"subagent",
 *     childID, …}`, tag `<subagent …>`), replacing v1's `synthetic:true` user message
 *     tagged `<task …>`; a background child has no `subagent` tool in its own catalog and
 *     so cannot nest — whether that is `experimental.subagent_depth` enforcement or a bare
 *     mode restriction was NOT isolated, left unchecked rather than guessed. No new
 *     capability id: `spawn_subagents` was already true for opencode and stays true —
 *     backgrounding is a per-call argument under the same capability, not a new one.
 *
 * pi (card wire-minimal-default-pi-target; honest cells per the brief, NOT a copy of
 * another row):
 *   mcp_main_session / mcp_subagent — declared only under the author's tintinweb
 *     pi-subagents setup (its MCP wiring); without that author config pi does not
 *     behave this way, which is why every pi delivery carries the warnings
 *     (apply-artifacts.ts PI_TARGET_WARNINGS) instead of claiming it silently.
 *   dynamic_model_at_spawn — declared (author config resolves model at spawn).
 *   role_files — .pi/agents/*.md (project) / ~/.pi/agent/agents/*.md (user).
 *   hooks — NOT declared: pi has extensions, not CC-style hooks; wire installs no
 *     pi hook surface.
 *   builtin_explore_inherits_model — NOT declared (never claimed for pi).
 *   spawn_subagents — declared (tintinweb subagent tooling).
 */
const MATRIX: Readonly<Record<HarnessId, readonly Capability[]>> = {
  "claude-code": [
    "mcp_main_session", // live: main has MCP
    "mcp_subagent", // live 2026-07-12: unrestricted subagent called mcp__petbox__whoami
    "dynamic_model_at_spawn", // model at Agent/Task spawn
    "role_files", // .claude/agents/*.md
    "builtin_explore_inherits_model", // built-in Explore inherits parent
    "hooks", // SessionStart/Stop/UserPromptSubmit
    "spawn_subagents", // main spawns; subagents do not re-spawn
  ],
  opencode: [
    "mcp_main_session", // same MCP surface main/sub (no branching inject)
    "mcp_subagent", // subagents see MCP like main
    "role_files", // .opencode/agent/*.md
    "builtin_explore_inherits_model", // built-in explore inherits
    "spawn_subagents", // can spawn agent types
    // no dynamic_model_at_spawn — PR #18588
    // no hooks — not CC-hook surface
  ],
  pi: [
    "mcp_main_session", // under the author's tintinweb pi-subagents config (see header)
    "mcp_subagent", // same author-config caveat
    "dynamic_model_at_spawn", // author config resolves model at spawn
    "role_files", // .pi/agents/*.md / ~/.pi/agent/agents/*.md
    "spawn_subagents", // tintinweb subagent tooling
    // no hooks — pi extensions are not CC hooks; wire installs none
    // no builtin_explore_inherits_model — never claimed for pi
  ],
};

/** Known capability set for a harness id. Unknown id → empty set (never invent). */
export function harnessCapabilities(harness: string): ReadonlySet<string> {
  const list = (MATRIX as Record<string, readonly Capability[] | undefined>)[harness];
  return new Set(list ?? []);
}

export function isKnownHarness(id: string): id is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(id);
}

export function hasCapability(harness: string, capability: string): boolean {
  return harnessCapabilities(harness).has(capability);
}
