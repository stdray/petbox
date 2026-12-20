/**
 * PetBox plugin for opencode (GLOBAL) — the opencode port of the two Claude Code hooks:
 *
 *   1. pull-memory  (SessionStart) → inject the PetBox memory protocol so the agent recalls
 *      relevant memory and captures learnings via the connected `petbox` MCP. Appended to the
 *      system prompt via the v1 `experimental.chat.system.transform` hook / the v2 `session`
 *      `"context"` hook (see the V1/V2 split below).
 *
 *   2. push-session (Stop) → mirror the session conversation into PetBox's Session module so it
 *      auto-populates. Fires on `session.idle` (opencode's "the turn finished") and pushes the
 *      INCREMENT via the server-authoritative append cursor (see append.ts) — the plugin is
 *      long-lived, so it remembers each session's lastOrdinal from the previous response in
 *      process memory (no durable state); a restart self-heals off the structured 409 gap
 *      reject, and old servers without the append route fall back to the full-snapshot push.
 *      ONLY the MAIN session is mirrored: a subagent's own session is never pushed, its role +
 *      model ride the parent's meta as `subagentRuns` (see the SUBAGENT SESSIONS section below).
 *
 * Unlike the per-project copy this is installed once at user scope. The active project + API
 * key + base URL are resolved from the plugin instance's own directory (v1: `PluginInput.
 * directory`; v2: `ctx.location.directory`) via the shared registry. If the cwd is not a
 * registered project (or the key is missing) BOTH hooks are no-ops — but the plugin still loads
 * cleanly in every project.
 *
 * Both hooks are best-effort and must never break a turn (every failure is swallowed).
 *
 * MCP note: opencode exposes MCP tools as `<server>_<tool>`, so the petbox memory verbs are
 * `petbox_memory_search` / `petbox_memory_remember` / `petbox_memory_get` /
 * `petbox_memory_upsert` (the Claude `mcp__petbox__*` names do not apply here). Unchanged by the
 * V1→V2 port — the migration guide's breaking changes are plugin API, server API/clients, and
 * `tui.json`→`cli.json`; MCP tool-name prefixing is not one of them.
 *
 * ============================================================================================
 * V1/V2 DUAL SUPPORT (card opencode-v2-plugin-api-port) — ONE SOURCE, chosen by measurement
 * ============================================================================================
 *
 * OpenCode 2 (`@opencode/cli`) ships a NEW plugin API; a V1 plugin implementation (the shape
 * this file used exclusively before this port: `export default async ({client, directory}) =>
 * ({ /* hooks by string key *\/ })`) does not run in V2 at all — silent no-load, not a crash
 * (https://opencode.ai/v2/docs/migrate-v1/#plugins).
 *
 * The alternative to one dual-shape source was two separate entry points (and a wire-time branch
 * choosing which one to shim, keyed off the installed major). That was NOT needed, by
 * measurement: opencode's own V1→V2 plugin migration guide
 * (https://opencode.ai/v2/docs/build/plugins/migrate-v1#support-v1-and-v2-from-one-package)
 * documents a single default-exported OBJECT that carries BOTH shapes — a V2 `{id, setup}` (what
 * `Plugin.define` returns, verified by reading `@opencode/plugin@2.0.12`'s `dist/promise/
 * plugin.js`: `define` is the identity function, so the object needs no special branding) PLUS a
 * `server` method holding the classic V1 function. The V1 loader recognizes this object
 * entrypoint (type `PluginModule = { id?: string; server: Plugin; tui?: never }`, confirmed
 * present in `@opencode-ai/plugin@1.18.32`'s `dist/index.d.ts` — the doc calls the minimum
 * supporting release "OpenCode 1.18.29 and newer"); the V2 loader reads `id`/`setup` off the same
 * object and ignores `server`. Both `opencode-ai@1.18.32` (latest V1 CLI on npm as of this port)
 * and `@opencode/cli@2.0.12` (latest V2) were installed and inspected to confirm this — see the
 * card's verdict comment for the live V2 load test. This satisfies "keep v1 working" (Do §2)
 * without a second build artifact: `PetboxPlugin` below is untouched (still the exact V1
 * function every existing test drives directly), and `petboxPluginV2Setup` is new, additive code
 * sharing every content-building helper with it.
 *
 * IMPORTANT: `Plugin.define` above is a design REFERENCE, not something this file calls. Since
 * it is identity, the default export below is a plain `{id, setup}` object literal — calling
 * `Plugin.define({...})` would need `@opencode/plugin` as a VALUE import, which is exactly what
 * must never happen here (this file is loaded at runtime from a `node_modules`-less directory;
 * see the type-only import below for the failure mode that would cause on a v1 machine).
 *
 * V1 EXTENSION POINT → V2 API map for the two hooks this plugin actually uses (full table:
 * https://opencode.ai/v2/docs/build/plugins/migrate-v1#register-hooks-in-setup):
 *
 *   event                                    → ctx.event.subscribe(), filtered to
 *                                               "session.execution.succeeded"/"failed"/
 *                                               "interrupted" — NOT "session.idle" (see the
 *                                               pushSession registration below: that event type
 *                                               still exists in v2's schema but was measured live
 *                                               to never fire on turn completion; a finding, not
 *                                               in the migration doc's own table)
 *   experimental.chat.system.transform       → ctx.session.hook("context", ...), edit event.system
 *
 * Every OTHER V1 hook key this plugin never registered (chat.message, chat.params, chat.headers,
 * permission.ask, command.execute.before, tool.execute.before/after, shell.env, tool.definition,
 * the `experimental.*` auth/provider/compaction/text hooks) has a documented V2 destination too
 * (ctx.session.hook("prompt"|"context"|"model.request"|...), ctx.permission.hook("evaluate"),
 * ctx.tool.hook(...), ctx.tool.transform(...), ctx.shell.hook("create.before"), ...) — none of
 * them are a gap for THIS plugin because none of them were ever used. Nothing in the V1 surface
 * this plugin depends on lacks a V2 equivalent.
 */
import type { Hooks, Plugin as PluginV1 } from "@opencode-ai/plugin";
// Type-only — see the default export below for why this must NEVER become a value import. The
// plugin is loaded at runtime from `~/.petbox/wire/opencode-plugin.ts` (the STABLE copy wire.ts's
// global shim re-exports — see wire.ts's "Global opencode plugin" step), a directory that carries
// no `node_modules` of its own. On a v1 machine `@opencode/plugin` (the v2 package) is not
// installed ANYWHERE reachable from there — v1 installs `@opencode-ai/plugin` under opencode's
// OWN `~/.config/opencode/node_modules`, a different package under a different directory — so a
// runtime `import { Plugin } from "@opencode/plugin"` would fail to resolve and take the whole
// plugin down on load, exactly the "keep v1 working" contract this port exists to satisfy.
// `import type` is erased at compile (native TS type-stripping, no bundler in this kit's runtime
// path — see package.json's `engines.node`), so it costs nothing at runtime on EITHER major.
import type { Plugin as PluginV2 } from "@opencode/plugin";
import { DEFAULT_AGENT_DEFINITION, type AgentDefinition } from "./agent-definition.ts";
import { resolveApplyRoot } from "./apply-root.ts";
import { pushTranscript } from "./append.ts";
import { fetchCanonBlock } from "./canon.ts";
import { resolveDefinitionForSession } from "./definition-source.ts";
import { buildProtocol, opencodePetboxTool } from "./protocol.ts";
import { resolveProject, UnresolvedEnvRefError, type ResolvedProject } from "./registry.ts";
import { buildAutoSkillsIndex } from "./skill-files.ts";
import { declaresPetboxMcp } from "./petbox-gate.ts";
import { buildStaleBaseWarning } from "./worktree-base-guard.ts";
import type { Msg, SubagentRun } from "./transcript.ts";
import { homedir } from "node:os";
import {
  decideRoute,
  hasLegacyChainRuntime,
  isRetryableChainError,
  legacyChainRuntimePath,
  listChainRuntimeProjectKeys,
  selectChainRuntimeFile,
  tryLoadChainRuntime,
  type ChainRuntimeAgent,
  type ChainRuntimeCandidate,
  type ChainRuntimeFile,
} from "./chains.ts";
import {
  selectPreloadRuntimeFile,
  tryLoadPreloadRuntime,
  type PreloadRuntimeFile,
} from "./preloads.ts";
import { wireLog } from "./wire-log.ts";

// ---------------------------------------------------------------------------------------------
// SHARED (version-independent) resolution and system-prompt block construction. Both the V1
// `server` function and the V2 `setup` function are given only the instance's own directory —
// exactly the same inputs V1's PluginInput.directory always gave it, and exactly what V2's
// ctx.location.directory gives it too.
//
// TWO RESOLUTIONS, ON PURPOSE (card opencode-banner-once-per-session):
//
//   resolveRegistry(dir)  — the project identity (registry longest-prefix match: project, base
//                           URL, API key) + the unresolved-$VAR note. Local files only. This is
//                           all hook REGISTRATION and the session PUSH need — both are decided
//                           once, when the plugin instance is set up.
//   resolveLoadState(dir) — the above PLUS everything the system-prompt banner carries: the
//                           petbox-declared gate (opencode config), the definition cascade and
//                           the skills index. Resolved LAZILY, PER SESSION, and memoised by
//                           session id (see createSessionBanner) — so editing the opencode
//                           config or the kit's definition layers becomes visible on the NEXT
//                           session without restarting the opencode service.
// ---------------------------------------------------------------------------------------------

type RegistryState = {
  readonly resolved: ResolvedProject | null;
  readonly envRefNote: string;
};

type LoadState = RegistryState & {
  /** PetBox-layer gate (petbox-gate.ts): opencode config declares petbox. Banner-only — push is never gated. */
  readonly petboxDeclared: boolean;
  readonly agentDefinition: AgentDefinition;
  readonly defNote: string;
};

// Distinct unresolved-$VAR messages already reported on stderr in THIS process. The registry
// resolve now runs once per setup AND once per session (lazy banner state) — a wiring defect is
// worth one loud line, not one per session.
const reportedEnvRefNotes = new Set<string>();

function resolveRegistry(directory: string): RegistryState {
  // UnresolvedEnvRefError (registry.ts) is NOT the ordinary "not a registered project" case:
  // the project IS wired and a key SHOULD exist, so leaving `resolved` null the same silent way
  // would be indistinguishable from never having wired it (decision 2, card
  // keys-json-supports-env-var-references — see pull-memory.ts's identical catch for the fuller
  // rationale). registry.ts already traced this to wire.log; this ALSO surfaces it on stderr and,
  // once the system-prompt block below runs, in the system prompt itself — the one channel this
  // plugin has that reaches the owner in-session. Both hooks still no-op exactly as before
  // (`resolved` stays null) — only the silence is replaced with a note.
  let resolved: ResolvedProject | null = null;
  let envRefNote = "";
  try {
    resolved = resolveProject(directory);
  } catch (e) {
    if (e instanceof UnresolvedEnvRefError) {
      if (!reportedEnvRefNotes.has(e.message)) {
        reportedEnvRefNotes.add(e.message);
        console.error(e.message);
      }
      envRefNote = `⚠ ${e.message}`;
    }
  }
  return { resolved, envRefNote };
}

function resolveLoadState(directory: string): LoadState {
  const registry = resolveRegistry(directory);

  // Resolve the banner's orchestrator notes from the FILE cascade base < user < project
  // (definition-source.ts) — the same resolve `apply` compiles from, and no network at all. This
  // used to be an HTTP fetch bounded by an ~8s timeout; the plugin instance is long-lived, so it
  // was a one-time load-time cost, but it was also the reason a cold opencode start depended on
  // PetBox being up (card wire-stops-fetching-definition).
  // PetBox-layer gate (card role-prose-petbox-layer-split): after the registry resolve,
  // the opencode CONFIG must declare petbox (<project>/.opencode/opencode.json mcp.petbox,
  // else ~/.config/opencode/opencode.json) or the banner (protocol + canon) stays off.
  // Computed alongside the definition resolve; push-session ignores it.
  let petboxDeclared = false;
  let agentDefinition: AgentDefinition = DEFAULT_AGENT_DEFINITION;
  // Broken-layer marker (spec broken-layer-fails-loudly) — "" when the cascade resolved cleanly.
  // Otherwise a one-line marker naming the file that broke, pushed ahead of the protocol block in
  // the system prompt, same rationale as pull-memory.ts / droid-pull-memory.ts.
  let defNote = "";
  if (registry.resolved) {
    const root = resolveApplyRoot(directory).root;
    petboxDeclared = declaresPetboxMcp("opencode", { projectDir: root, homeDir: homedir() }).declared;
    const got = resolveDefinitionForSession({
      root,
      logSource: `opencode-plugin[${registry.resolved.project}]`,
    });
    agentDefinition = got.definition;
    defNote = got.note;
  }

  return { ...registry, petboxDeclared, agentDefinition, defNote };
}

// ---------------------------------------------------------------------------------------------
// PER-SESSION MEMO (card opencode-banner-once-per-session)
//
// What used to happen on EVERY request: the v2 `context` hook called buildSystemBlocks, which
// fetched the memory canon over HTTP (bounded by an ~8s timeout), re-resolved the definition
// cascade from disk, re-read the opencode config for the petbox gate, ran a git rev-list for the
// stale-base warning and rebuilt the skills index. opencode fires that hook per model request,
// and a session makes many — plus its own small-model session-title request, which shares the
// session id.
//
// Both hooks now build the blocks ONCE PER SESSION and replay the SAME strings onto every
// request of that session (`SessionContext` extends `SessionRequest`, which carries `sessionID`;
// the v1 `experimental.chat.system.transform` input carries `sessionID` too). Bytes are identical
// request to request — the replay, not a once-per-session SKIP, is what puts the blocks in every
// prompt (opencode rebuilds the system prompt from scratch per request; a gate that returns
// nothing on the second call is the bug opencode-skills-not-autoinjected fixed).
//
// The per-session LoadState is memoised in the same entry, so a NEW session re-reads the config
// and the kit's definition layers from disk: editing `.opencode/opencode.json` or the definitions
// is visible on the next session without `opencode service restart`.
// ---------------------------------------------------------------------------------------------

/** How many sessions' built banner blocks are remembered (least-recently-used eviction). */
export const OPENCODE_SESSION_MEMO_LIMIT = 32;

/** Bounded LRU memo for a per-session async value: the first use of a key computes it, every
 * later use replays the SAME promise (and its value). A key whose compute REJECTED is dropped so
 * a transient failure is retried on the next request instead of pinning that session to a
 * rejected promise. */
export class SessionMemo<T> {
  readonly #limit: number;
  readonly #entries = new Map<string, { promise: Promise<T> }>();

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`SessionMemo limit must be a positive integer, got ${String(limit)}`);
    }
    this.#limit = limit;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** Keys from least- to most-recently-used (the order eviction walks). */
  keys(): string[] {
    return [...this.#entries.keys()];
  }

  getOrCompute(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.#entries.get(key);
    if (hit !== undefined) {
      // Refresh recency: delete + re-set moves this key to the tail of the Map's insertion order.
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit.promise;
    }
    const entry: { promise: Promise<T> } = { promise: compute() };
    entry.promise = entry.promise.catch((err: unknown) => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
      throw err;
    });
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#limit) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return entry.promise;
  }
}

/** Per-session banner cache: ONE build per opencode session, replayed on every request of that
 * session. A request with no session id (never seen on a real opencode wire — both the v1 input
 * and the v2 SessionContext carry one; only a test mock can omit it) builds fresh instead of
 * pinning one shared slot for the whole process. */
function createSessionBanner(directory: string): { blocksFor: (sessionID: unknown) => Promise<string[]> } {
  const memo = new SessionMemo<string[]>(OPENCODE_SESSION_MEMO_LIMIT);
  const build = async (): Promise<string[]> => buildSystemBlocks(resolveLoadState(directory), directory);
  return {
    blocksFor(sessionID: unknown): Promise<string[]> {
      const id = typeof sessionID === "string" ? sessionID : "";
      return id.length === 0 ? build() : memo.getOrCompute(id, build);
    },
  };
}

// Build the system-prompt blocks for ONE session, in order. Called ONCE per session by
// createSessionBanner above and replayed verbatim onto every request of that session — see the
// per-session-memo comment for why the replay (not a skip) is the contract.
async function buildSystemBlocks(state: LoadState, directory: string): Promise<string[]> {
  const blocks: string[] = [];
  if (state.envRefNote) blocks.push(state.envRefNote);
  if (!state.resolved) return blocks;
  // No petbox MCP declared in the opencode config → no BANNER (the protocol + canon pair
  // below). The non-banner blocks still surface: the env-ref note (a wiring defect
  // report), the stale-base warning and the skills index are not PetBox protocol prose.
  // Push paths never consult this gate.

  // Stale-base warning first, so it stays prominent — see worktree-base-guard.ts. This can fire
  // on EVERY turn (opencode is long-lived), so the module throttles its own best-effort git
  // fetch internally; only the instant, network-free rev-list count runs unthrottled here.
  const staleWarn = await buildStaleBaseWarning({ cwd: directory });
  if (staleWarn) blocks.push(staleWarn);
  if (state.defNote) blocks.push(state.defNote);
  if (state.petboxDeclared) {
    blocks.push(
      buildProtocol(state.resolved.project, opencodePetboxTool, {
        harness: "opencode",
        definition: state.agentDefinition,
      }),
    );
    // Append the curated memory canon when available (best-effort; degrades to nothing).
    // Fetched ONCE per session (this build runs once per session — see createSessionBanner),
    // not per request: a cold/blocked PetBox used to cost up to 8s on EVERY hook firing.
    const canon = await fetchCanonBlock(state.resolved);
    if (canon) blocks.push(canon);
  }
  // Inject the petbox-* skills salience index (bug: opencode-skills-not-autoinjected). It must be
  // present in EVERY request of a session: opencode builds the system prompt FRESH for every
  // request, including its own small-model SESSION-TITLE generation call, which shares the
  // session's id with the real chat request that follows it (measured live, opencode 1.18.25:
  // system.length before the hook was 1 on both call 1 and call 2 of the same session). The old
  // once-per-session GATE broke there — it consumed itself on the title request and the agent's
  // actual prompt got nothing. The memo replays instead of skipping: the index is computed once
  // per session and pushed onto every request of it. Consequence, stated: a skill added or
  // re-digested mid-session shows up on the NEXT session, not mid-conversation.
  const skillsIndex = buildAutoSkillsIndex(directory);
  if (skillsIndex) blocks.push(skillsIndex);
  return blocks;
}

// ---------------------------------------------------------------------------------------------
// SUBAGENT SESSIONS — Claude Code parity for BOTH plugin generations (card
// wire-opencode-subagent-sessions).
//
// The Claude Code path mirrors ONE transcript per conversation: the main session's (push-session.ts
// → buildMessages over the main JSONL). A subagent's own dialogue never reaches PetBox as a
// session; only the FACT of it — role + model — rides the parent's X-PetBox-Session-Meta as
// `subagentRuns` (transcript.ts's SubagentRun, assembled by collectSubagentRuns).
//
// Both opencode generations instead pushed EVERY session a turn finished in, with no
// parent/child filter. In opencode v2 a subagent is a session of its OWN (`SessionInfo.parentID`
// set — @opencode/client 2.0.12's promise/generated/types.d.ts:2759-2785; measured in a real
// local opencode 2.5.1 DB on 2026-12-19: 146 of 1316 `session_v2` rows carry `parent_id`, every
// sampled one titled `… (@<agent> subagent)`), so each subagent dialogue landed in PetBox as a
// standalone `agent=opencode` session (the card's prod proof: ses_f36a09748ffeSAmQGjmCrmVR4l) —
// noise in the session list and one digest candidate per child for SessionDigestJob.
//
// The rule implemented here, for both generations:
//   1. a session whose row carries `parentID` is a SUBAGENT's own session → never pushed;
//   2. its role + model are collected into `subagentRuns` on the PARENT's push instead, in the
//      same shape the Claude Code path sends.
//
// A USER FORK is not a subagent: in v2 a fork also carries `parentID` (the `session.forked`
// event's data.parentID) but is the user's own conversation, and SessionInfo marks it with
// `fork: {sessionID, boundary}` — it keeps being mirrored like any main session.
// ---------------------------------------------------------------------------------------------

// True when `parentID` is a non-empty string — the harness's own marker that this session is a
// subagent's child session (v2: SessionInfo.parentID; v1: Session.parentID).
function hasParentSession(info: { readonly parentID?: unknown } | null | undefined): boolean {
  return typeof info?.parentID === "string" && info.parentID.trim().length > 0;
}

// Is this session row a SUBAGENT's own session (never mirrored)? Parented AND not a user fork —
// `fork` is v2's marker of a forked conversation; v1 rows simply have no such field.
function isSubagentSessionInfo(
  info: { readonly parentID?: unknown; readonly fork?: unknown } | null | undefined,
): boolean {
  return hasParentSession(info) && (info?.fork === undefined || info?.fork === null);
}

// Non-empty trimmed string, or undefined — the one narrowing helper both generations use so an
// absent/blank/foreign-typed field is OMITTED from provenance rather than invented.
function trimmedString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

// ---------------------------------------------------------------------------------------------
// V1 — unchanged shape. Every existing test drives this function directly
// (`PetboxPlugin({client, directory})`), so it is untouched by the port: it now delegates its
// content-building to the shared helpers above, but its hook keys, its output shape, and its
// `pushSession` extraction logic over `client.session.messages()` are exactly what they were.
// The system-prompt blocks are built once per SESSION (keyed by the hook input's `sessionID`,
// see createSessionBanner) and replayed on every request of that session.
// ---------------------------------------------------------------------------------------------

export const PetboxPlugin: PluginV1 = async ({ client, directory }) => {
  const dir = directory ?? "";
  // Registration-time resolution, kept for the PUSH path only: whether this plugin pushes at
  // all, and to which project/key. The system-prompt banner resolves its own state per session.
  const boot = resolveRegistry(dir);
  const banner = createSessionBanner(dir);

  // Avoid re-POSTing the same state when session.idle fires repeatedly.
  const lastPushed = new Map<string, string>();
  // Per-session server cursor (lastOrdinal from the previous response). Process memory only —
  // a plugin restart just means the first push self-heals via the structured gap reject.
  const cursors = new Map<string, number>();
  // Per-child provenance cache (child session id → its SubagentRun, or null when it could not be
  // resolved) so a long-lived plugin does not re-read every child's messages on every turn.
  const childRuns = new Map<string, SubagentRun | null>();

  // A subagent child on v1: `client.session.get` returns the Session row, whose `parentID` is set
  // for a child session (v1 sdk: Session.parentID). Any failure — an old server without the
  // route, a transport hiccup, a partial client mock — reads as "unknown" and the push PROCEEDS:
  // a lookup failure must never silently drop a real conversation.
  async function isSubagentSessionV1(sessionID: string): Promise<boolean> {
    try {
      const res = await client.session.get({ path: { id: sessionID } });
      const row: { parentID?: unknown } | undefined = res.data;
      return isSubagentSessionInfo(row);
    } catch {
      return false;
    }
  }

  // One child session's provenance, read out of opencode v1's OWN message records: the model the
  // first assistant turn actually ran on (`info.modelID`) and the agent the child was opened
  // with (`info.agent` on its first user message — v1's assistant info carries no `agent`).
  // Nothing is guessed: a child with no readable agent → null (omitted from the meta).
  async function resolveV1ChildRun(childID: string): Promise<SubagentRun | null> {
    try {
      const res = await client.session.messages({ path: { id: childID } });
      const list: unknown = res.data;
      if (!Array.isArray(list)) return null;
      let role: string | undefined;
      let actualModel: string | undefined;
      for (const item of list) {
        const info = (item as { info?: { role?: unknown; agent?: unknown; modelID?: unknown } } | null)?.info;
        if (!info) continue;
        if (role === undefined && info.role === "user") role = trimmedString(info.agent);
        if (actualModel === undefined && info.role === "assistant") actualModel = trimmedString(info.modelID);
      }
      if (role === undefined) return null;
      const run: { role: string; modelSource: "roster"; actualModel?: string } = { role, modelSource: "roster" };
      if (actualModel !== undefined) run.actualModel = actualModel;
      return run;
    } catch {
      return null;
    }
  }

  // This session's subagent runs, from `client.session.children` (v1's "get a session's children"
  // route). Best-effort: no route / a transport failure yields [] and the push still proceeds.
  async function collectV1SubagentRuns(sessionID: string): Promise<SubagentRun[]> {
    try {
      const res = await client.session.children({ path: { id: sessionID } });
      const children: unknown = res.data;
      if (!Array.isArray(children) || children.length === 0) return [];
      const runs: SubagentRun[] = [];
      for (const child of children) {
        const row = child as { id?: unknown; parentID?: unknown } | null;
        const childID = trimmedString(row?.id);
        if (childID === undefined || !hasParentSession(row)) continue;
        let run = childRuns.get(childID);
        if (run === undefined) {
          run = await resolveV1ChildRun(childID);
          childRuns.set(childID, run);
        }
        if (run !== null) runs.push(run);
      }
      return runs;
    } catch {
      return [];
    }
  }

  async function pushSession(sessionID: string): Promise<void> {
    if (!boot.resolved || !sessionID) return;
    // CC parity: a subagent's own session is never mirrored as a standalone PetBox session.
    if (await isSubagentSessionV1(sessionID)) return;

    const res = await client.session.messages({ path: { id: sessionID } });
    const messages = res.data;
    if (!Array.isArray(messages) || messages.length === 0) return;

    // The whole conversation (user + assistant text turns), ordered — pushTranscript sends
    // only the tail past the remembered server cursor (the increment), not the full history.
    const msgs = messages
      .map((m: any) => {
        const text = m.parts
          .filter((p: any) => p.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("\n")
          .trim();
        return text ? { role: m.info.role, content: text } : null;
      })
      .filter(Boolean) as Msg[];
    if (msgs.length === 0) return;
    const lastID = messages[messages.length - 1]?.info?.id ?? "";
    if (lastPushed.get(sessionID) === lastID) return;

    // Provenance of this turn's subagents (spec: subagent-run-provenance; CC parity — role +
    // model only, never the child's dialogue). Best-effort: a failure to collect it must never
    // block the transcript push, exactly like push-session.ts's collectSubagentRuns call.
    let subagentRuns: SubagentRun[] = [];
    try {
      subagentRuns = await collectV1SubagentRuns(sessionID);
    } catch {
      subagentRuns = [];
    }
    // No children this turn → omit the key entirely (never an empty array on the wire).
    const extraMeta = subagentRuns.length > 0 ? { subagentRuns } : undefined;
    const lastOrdinal = await pushTranscript(
      {
        baseUrl: boot.resolved.baseUrl,
        project: boot.resolved.project,
        sessionId: sessionID,
        apiKey: boot.resolved.apiKey,
        agent: "opencode",
        timeoutMs: 8000,
      },
      msgs,
      cursors.get(sessionID) ?? null,
      extraMeta,
    );
    if (lastOrdinal !== null) {
      cursors.set(sessionID, lastOrdinal);
      lastPushed.set(sessionID, lastID);
    }
  }

  // No per-prompt context injection is wired here. (The kit's prompt-RAG experiment — exact-match
  // per-prompt pointer injection on Claude Code's UserPromptSubmit — has been removed entirely, and
  // opencode never had a clean equivalent of that hook to port it to.)
  const hooks: Hooks = {
    // Port of pull-memory — make the memory protocol part of the system prompt. The blocks
    // (protocol + canon + skills index + notes) are built ONCE per session and replayed onto
    // every request of that session — opencode rebuilds `output.system` per request, so the
    // replay is what makes them reach the model every time.
    "experimental.chat.system.transform": async (input, output) => {
      const blocks = await banner.blocksFor(input.sessionID);
      output.system.push(...blocks);
    },

    // Port of push-session — mirror the finished turn into PetBox's Session module.
    event: async ({ event }) => {
      if (event.type !== "session.idle") return;
      const sessionID = (event as any).properties?.sessionID;
      try {
        await pushSession(sessionID);
      } catch {
        /* best-effort: never break the turn */
      }
    },
  };
  return hooks;
};

// ---------------------------------------------------------------------------------------------
// V2 — same two hooks, registered through ctx.session.hook / ctx.event.subscribe per the
// migration table above. `petboxPluginV2Setup` is the `setup(ctx)` V2 plugins register through
// `Plugin.define`; exported standalone (rather than only inline in the default export) so a test
// can call it directly with a minimal mock context, the same way the V1 tests call `PetboxPlugin`
// directly with a minimal mock `PluginInput`.
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// CHAIN RUNTIME (work virtual-chains-opencode, phase 7) — V2 only.
//
// API facts this is built on (opencode 2.5.1 installed; @opencode/plugin 2.0.12 types in the
// kit's devDeps, docs at opencode.ai/v2/docs/build/plugins/server):
//   - `ctx.session.hook("retry", …)` gives {sessionID, agent, model, error, attempt, decision}
//     and the hook may REPLACE the decision ({retry:true, delay}) — including making a terminal
//     failure retryable. It does NOT expose a model switch by itself.
//   - `ctx.session.hook("context", …)` gives SessionContext (SessionRequest + agent + tools):
//     {sessionID, agent, model:{providerID, id, variant?}, system, messages, …} right before
//     every model request. This is the ONLY reliable source of the session's agent/model on a
//     live opencode v2.5.1: a plain `opencode run` session reports `agent: null, model: null`
//     in Session.Info (before and after a successful turn) and the prompt event carries no
//     agent/model at all. Hence the context observer below (card
//     wire-chain-agent-model-from-context).
//   - `ctx.session.switchModel({sessionID, model:{providerID, id, variant}})` changes the model
//     "used by subsequent requests" with NO same-provider restriction in type or docs — this is
//     the cross-provider advance the chain needs.
//   - `ctx.session.hook("experimental.model.resolve", …)` exists in the v2 docs (a router there
//     picks "another model FROM THE SAME PROVIDER"; a model from another provider "fails as
//     unavailable") but is absent from the 2.0.12 SessionHooks type union. Same-provider-only
//     routing cannot express cross-provider chains, so it was considered and REJECTED as the
//     mechanism (switchModel has no such restriction); the resolve hook would only ever re-pick
//     within one provider, which switchModel already covers.
//   - A virtual `router` provider (ctx.provider.transform editor.add) + ctx.aisdk language-hook
//     delegation was also considered: registering models is supported, but obtaining a real
//     candidate's LanguageModelV3 on demand is not — the aisdk hooks only observe models
//     opencode itself materializes, so a first-use candidate could not be delegated to.
//
// Mechanism (pi decideRoute parity, chains.ts): apply renders a chain-bound role's FIRST
// resolved candidate and writes ~/.petbox/wire-chains/<projectKey>.json (or user.json — the
// machine-wide fallback the setup below also registers in UNREGISTERED directories, card
// wire-chain-runtime-user-scope); here the "prompt" hook resets a
// chain-bound session to chain[0] on a new user turn (decideRoute "user"), and the "retry" hook
// on a candidate-local failure (isRetryableChainError) switchModels to the NEXT candidate and
// forces {retry:true, delay:0} (decideRoute "retry"). Manual override (card
// wire-chains-manual-override): the chain controls the session model ONLY while the current
// model is one of its candidates (providerID+id match, like the retry findIndex below; variant
// still decides the already-at-chain[0] check in the prompt hook). A model outside the chain
// means the user switched by hand — prompt reset and retry advance both no-op and leave
// opencode's/user's decision alone until the user returns to a candidate, AND the hook says so
// at INFO level (owner decision, card wire-chain-runtime-user-scope §8: no PETBOX_CHAIN_DEBUG
// needed to learn that a session left its chain). Continuation steps keep the switched
// model — the session's selected model already changed, which is pi's continuation arm.
// The built-in maximum attempt count remains a hard limit (docs), so a chain longer than
// opencode's attempt budget advances only that far per request; the NEXT user turn restarts
// at chain[0] via the prompt hook. Every failure path swallows: a broken chain runtime must
// never break a turn (same best-effort contract as the hooks above). V1 has no retry hook or
// switchModel in its plugin surface, so v1 renders the first candidate only — stated, not
// imitated (the V1 function below is untouched).
// ---------------------------------------------------------------------------------------------

export type ChainHookContext = {
  readonly session: {
    hook: (name: string, callback: (event: any) => Promise<void> | void) => Promise<unknown>;
    switchModel: (input: {
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }) => Promise<unknown>;
    get?: (input: { sessionID: string }) => Promise<any>;
  };
  readonly model?: {
    list: (providerID?: string) => Promise<any>;
  };
};

function chainRefOf(c: ChainRuntimeCandidate): { providerID: string; id: string; variant?: string } {
  return { providerID: c.providerID, id: c.id, ...(c.variant !== undefined ? { variant: c.variant } : {}) };
}

/**
 * A model reference READ OFF an opencode report ({providerID, id}), or null when the report
 * carried none. Both Session.Info.model and the retry event's model are OPTIONAL in opencode's
 * own schema, so `null` here means "the harness told us nothing" — never "the user switched
 * models". Every diagnostic that says "manual override" must be gated on a non-null result:
 * claiming an override from a missing field is a false alarm, and it fires on every prompt.
 */
function chainModelRefOf(value: unknown): { providerID: string; id: string } | null {
  if (value === null || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const providerID = o["providerID"];
  const id = o["id"];
  if (typeof providerID !== "string" || typeof id !== "string" || providerID === "" || id === "") return null;
  return { providerID, id };
}

/** Register the prompt-reset + retry-advance hooks for a loaded chain runtime. Exported for
 * tests (a mock ctx drives it directly, like PetboxPlugin/PetboxPluginV2Setup below). */
export async function registerOpencodeChainHooks(
  ctx: ChainHookContext,
  runtime: ChainRuntimeFile,
): Promise<void> {
  // Variant honesty: a candidate's thinking becomes an opencode model VARIANT, but only
  // variants the model actually declares may be sent (pi's guardrail: "never assign a level
  // the model does not offer"). When the model list is readable, an undeclared variant is
  // dropped from the candidate (the model default then applies); when it is not readable,
  // the candidate passes through unchanged (switchModel to an unknown variant is opencode's
  // to judge, and the failure stays loud at dispatch).
  let variantsByModel: ReadonlyMap<string, ReadonlySet<string>> | null = null;
  if (typeof ctx.model?.list === "function") {
    try {
      // opencode v2.5+ returns an OBJECT ({location, data: Model.Info[]}) from
      // ctx.model.list(); earlier builds returned the bare array. Accept both, and ONLY
      // both: anything else (null, {}, {data: "nope"}) stays loud "unreadable" rather
      // than silently skipping variant validation. Same normalization as skill.list()
      // below (out / out.data).
      const raw: unknown = await ctx.model.list();
      const models: any[] | null = Array.isArray(raw)
        ? (raw as any[])
        : raw !== null && typeof raw === "object" && Array.isArray((raw as any).data)
          ? ((raw as any).data as any[])
          : null;
      if (models !== null) {
        const map = new Map<string, ReadonlySet<string>>();
        for (const m of models) {
          if (typeof m?.providerID !== "string" || typeof m?.id !== "string") continue;
          const vars = Array.isArray(m.variants)
            ? m.variants
                .map((v: any) => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : undefined))
                .filter((v: unknown): v is string => typeof v === "string")
            : [];
          map.set(`${m.providerID}/${m.id}`, new Set(vars));
        }
        variantsByModel = map;
      } else {
        console.error(
          `[petbox-chains] model list UNREADABLE — ctx.model.list() returned ${raw === null ? "null" : typeof raw} instead of an array (or an object carrying one in .data); candidate variants pass through unvalidated.`,
        );
      }
    } catch (err) {
      variantsByModel = null;
      console.error(
        `[petbox-chains] model list UNREADABLE — ctx.model.list() threw (${err instanceof Error ? err.message : String(err)}); candidate variants pass through unvalidated.`,
      );
    }
  } else {
    console.error(
      "[petbox-chains] model list UNREADABLE — ctx.model.list() is not available on this plugin API; candidate variants pass through unvalidated.",
    );
  }
  const effective = new Map<string, ChainRuntimeAgent>();
  for (const [agentId, entry] of Object.entries(runtime.agents)) {
    const candidates = entry.candidates.map((c) => {
      if (c.variant === undefined || variantsByModel === null) return c;
      const declared = variantsByModel.get(`${c.providerID}/${c.id}`);
      if (declared === undefined || declared.has(c.variant)) return c;
      // A silently dropped thinking level is a hidden degradation of the role's
      // definition — say it out loud, once per dropped candidate, at registration.
      console.error(
        `[petbox-chains] variant DROPPED agent=petbox-${agentId} chain=${entry.chainId} candidate=${c.providerID}/${c.id} variant=${c.variant} — that model declares no such thinking level (declared: ${declared.size > 0 ? [...declared].join(",") : "none"}); the candidate is sent without a variant (model default applies).`,
      );
      return { providerID: c.providerID, id: c.id };
    });
    effective.set(agentId, { ...entry, candidates });
  }
  // Runtime keys are roles.json role slugs; opencode agent ids are the emitted names
  // (`petbox-<slug>`, agent-definition.ts emittedRoleName) — only emitted petbox-<slug>
  // names match, like the preload hook.
  const lookup = (agent: unknown): ChainRuntimeAgent | undefined => {
    if (typeof agent !== "string" || !agent.startsWith("petbox-")) return undefined;
    return effective.get(agent.slice("petbox-".length));
  };
  const triggersOf = (entry: ChainRuntimeAgent): readonly string[] => entry.triggers ?? ["user", "retry"];
  const itemsOf = (entry: ChainRuntimeAgent) =>
    entry.candidates.map((c) => ({ model: `${c.providerID}/${c.id}`, ...(c.variant !== undefined ? { thinkingLevel: c.variant } : {}) }));
  // WHERE agent/model COME FROM (card wire-chain-agent-model-from-context, measured live on
  // opencode v2.5.1): the prompt hook's Session.Info report does NOT reliably carry them — a
  // session created by a plain `opencode run` (no --agent/--model) reports `agent: null,
  // model: null` before AND after a successful turn, and the prompt event itself is exactly
  // ["sessionID","messageID","prompt","metadata","delivery"]. They ARE on the "context"
  // hook event (SessionContext extends SessionRequest: sessionID + agent + model), which
  // fires immediately before EVERY model request. So the hooks remember the last pair observed
  // in "context" per session and use it ONLY as a fallback for what ctx.session.get() (prompt)
  // or the retry event does not report — a session that explicitly names its agent/model
  // (`--agent petbox-worker --model …`) keeps taking the direct reading. A session whose agent
  // is still unknown is untouched, exactly as before (lookup only matches petbox-<slug>).
  // ONE ADMISSION PER OBSERVATION (review P2 of this card): a context observation describes the
  // model of the LAST request, and a manual /model switch between two turns is invisible to the
  // plugin until that turn's first model request reaches the context hook (prompt admission
  // runs earlier). Deciding a second admission from the SAME observation would silently reset
  // the user's fresh manual switch back to chain[0] — the exact clobber the manual-override
  // promise forbids. So a record is CONSUMED by the prompt admission that decided on it
  // (`consumed: true`) and only a NEW context observation makes the session's fallback usable
  // again. With no fresh observation the prompt hook does not act and claims nothing (debug
  // says why). The retry hook reads the record WITHOUT consuming it — there it is the model of
  // the very request that just failed, which is exactly the evidence the retry decision needs.
  type ObservedChainSession = {
    agent?: string;
    model?: { providerID: string; id: string; variant?: string };
    consumed?: boolean;
  };
  const observedBySession = new Map<string, ObservedChainSession>();
  const OBSERVED_SESSIONS_MAX = 512; // one opencode process sees many sessions; keep the map bounded
  const observeSession = (sessionID: unknown, agent: unknown, model: unknown): void => {
    if (typeof sessionID !== "string" || sessionID === "") return;
    const next: ObservedChainSession = { ...(observedBySession.get(sessionID) ?? {}) };
    let sawAnything = false;
    if (typeof agent === "string" && agent !== "") {
      next.agent = agent;
      sawAnything = true;
    }
    const ref = chainModelRefOf(model);
    if (ref !== null) {
      const variant = (model as Record<string, unknown>)["variant"];
      next.model = { ...ref, ...(typeof variant === "string" ? { variant } : {}) };
      sawAnything = true;
    }
    if (!sawAnything) return;
    next.consumed = false; // a new model request is fresh evidence again
    // Re-insert to refresh insertion order, then evict the oldest entry past the cap.
    observedBySession.delete(sessionID);
    observedBySession.set(sessionID, next);
    while (observedBySession.size > OBSERVED_SESSIONS_MAX) {
      const oldest = observedBySession.keys().next().value;
      if (oldest === undefined) break;
      observedBySession.delete(oldest);
    }
  };
  // The context hook is an OBSERVER only: it never mutates the request, so it is safe on every
  // model request (primary, and the compaction/generate hooks are separate names and not read).
  await ctx.session.hook("context", (event: any) => {
    try {
      observeSession(event?.sessionID, event?.agent, event?.model);
    } catch {
      /* best-effort: never break a model request */
    }
  });
  // POSITIVE evidence of "the session's current model" — the ONLY thing that may license the
  // word "override". BOTH Session.Info.agent AND Session.Info.model are OPTIONAL in opencode's
  // own schema (@opencode/schema Session.Info: `agent?`, `model?`), so an absent/empty model is
  // evidence of NOTHING: it is not a user switch, and calling it one printed a false
  // "manual override respected … OUT of chain" alarm on every prompt of an opencode build that
  // leaves the field unset (review P2 of card wire-chain-runtime-user-scope). With no model
  // reference — neither in the report NOR observed in the context hook — the chain still
  // cannot be applied, exactly as before, but the hook makes no claim about WHY (one debug
  // line, nothing at INFO).

  // New user turn → decideRoute "user" → chain[0] (+ its variant). switchModel runs only when
  // the session's current model differs, so a plain chain[0] session costs one session.get on
  // prompt admission and no switch. Prompt admission is the only "user" signal opencode gives
  // a plugin; continuation steps never re-enter here, so a mid-turn fallback is not reset.
  // Manual override: reset only while the current model is a chain candidate (providerID+id;
  // variant keeps the existing exact-match role in the already-at-chain[0] check below). A
  // current model outside the chain is a manual user switch — no-op, never clobber — and it is
  // SAID OUT LOUD (card wire-chain-runtime-user-scope, §8 of the owner's stand report): the
  // "manual override respected" line is INFO (always on stderr), not a PETBOX_CHAIN_DEBUG line.
  // A session that quietly stopped being governed by its chain was exactly the state nobody
  // could explain from the logs: the model stays where the user put it, the chain neither
  // resets this session to chain[0] nor advances it on a retryable failure. That INFO line is
  // printed ONLY on positive evidence (chainModelRefOf: the session report actually carried a
  // model and it is not a candidate) — an absent Session.Info.model is NOT an override, and
  // asserting one fired the line on every prompt of an opencode build that omits the field
  // (review P2). With no model the chain is simply not applied, as it never was.
  // Synthetic prompts are NOT distinguishable from a user turn here: the hook only sees prompt
  // admission (measured against the opencode v2.5.1 sources the "prompt" hook fires only in
  // session.prompt, real input from TUI / SDK / automation, while a synthetic prompt such as a
  // subagent result enters through SessionInbox.admit with NO hook — so on 2.5.1 it never
  // reaches this callback). A harness/version that routes a synthetic prompt through
  // session.prompt IS indistinguishable from a user turn and WILL be reset to chain[0]; this is
  // a documented limitation (doc/agent-wiring.md, chain runtime section), not a guess wire acts
  // on. The in-chain rule above still guards a manual override (outside the chain nothing is
  // touched, real turn or not).
  await ctx.session.hook("prompt", async (event: any) => {
    try {
      if (typeof ctx.session.get !== "function" || typeof event?.sessionID !== "string") return;
      const session = await ctx.session.get({ sessionID: event.sessionID });
      // Fallback to what the context hook observed for this session — ONLY while that
      // observation is FRESH (not yet consumed by an earlier admission): deciding twice from one
      // observation would clobber a manual /model switch made between the turns (see the
      // ONE ADMISSION PER OBSERVATION note above).
      const recorded = observedBySession.get(event.sessionID);
      const fresh = recorded !== undefined && recorded.consumed !== true ? recorded : undefined;
      const reportedAgent = session?.agent ?? session?.agentID;
      const agent = reportedAgent ?? fresh?.agent;
      const entry = lookup(agent);
      if (!entry || entry.candidates.length === 0 || !triggersOf(entry).includes("user")) return;
      // This admission is about to decide for this chain-bound session: whatever the context
      // hook observed is now spent for prompt purposes until the next model request.
      if (fresh !== undefined) fresh.consumed = true;
      const reportedModel = session?.model;
      const current = chainModelRefOf(reportedModel) !== null ? reportedModel : fresh?.model;
      const currentRef = chainModelRefOf(current);
      if (currentRef === null) {
        // Neither the report nor a FRESH context observation carried a model: the chain cannot
        // be applied and this is NOT an override (nothing is claimed at INFO).
        if (process.env["PETBOX_CHAIN_DEBUG"]) {
          console.error(
            `[petbox-chains] prompt chain NOT applied session=${event.sessionID} agent=${String(agent)} ` +
              `chain=${entry.chainId} — ${
                recorded?.consumed === true && recorded.model !== undefined
                  ? "the last context observation was consumed by an earlier admission and no fresh one has arrived since (a manual model switch between turns is invisible until the next model request): no fresh observation — chain not applied this turn"
                  : "the session report carried no model (Session.Info.model is optional in opencode's schema) and the context hook has not observed one yet"
              }, ` +
              `so the chain cannot tell a chain candidate from a manual switch; no claim made, no switch`,
          );
        }
        return;
      }
      const inChain = entry.candidates.some(
        (c) => c.providerID === currentRef.providerID && c.id === currentRef.id,
      );
      if (!inChain) {
        // Positive evidence: the session DOES report a model, and it is not one of this
        // chain's candidates → this really is a manual override, said at INFO (always on).
        console.error(
          `[petbox-chains] prompt manual override respected session=${event.sessionID} agent=${String(agent)} ` +
            `model=${currentRef.providerID}/${currentRef.id} chain=${entry.chainId} — the session is OUT of ` +
            `chain:${entry.chainId} (its current model is not one of that chain's candidates): it is left as the user set ` +
            `it, the chain does not reset it to the first candidate and does not advance it on retry; put the session back ` +
            `on a chain candidate to resume the chain`,
        );
        return;
      }
      const items = itemsOf(entry);
      const pick = decideRoute(items, { reason: "user" });
      const idx = items.indexOf(pick as any);
      const candidate = entry.candidates[idx] ?? entry.candidates[0]!;
      const currentVariant = (current as Record<string, unknown>)["variant"];
      const same =
        currentRef.providerID === candidate.providerID &&
        currentRef.id === candidate.id &&
        (typeof currentVariant === "string" ? currentVariant : undefined) === (candidate.variant ?? undefined);
      if (!same) {
        if (process.env["PETBOX_CHAIN_DEBUG"]) {
          console.error(
            `[petbox-chains] prompt reset session=${event.sessionID} agent=${String(agent)} ` +
              `to ${candidate.providerID}/${candidate.id}${candidate.variant !== undefined ? ` variant=${candidate.variant}` : ""}`,
          );
        }
        await ctx.session.switchModel({ sessionID: event.sessionID, model: chainRefOf(candidate) });
      }
    } catch {
      /* best-effort: never break the turn */
    }
  });

  // Candidate-local failure → decideRoute "retry" → switchModel(next) + force the retry.
  // event.model is the current model of the failed attempt: advancing requires it to be a
  // chain candidate (providerID+id findIndex below). Outside the chain (manual override) the
  // hook returns without touching event.decision — opencode's own retry decision stands.
  // At the last candidate the hook leaves opencode's own decision untouched (pi clamps at
  // the last too — there is nowhere further to advance, and vetoing opencode's same-model
  // retries would change behavior the chain never promised to change).
  await ctx.session.hook("retry", async (event: any) => {
    try {
      // Same context-observed fallback as the prompt hook, but NOT consumed: here the observed
      // record IS the model of the request that just failed, which is the evidence this
      // decision needs.
      const recorded = observedBySession.get(event?.sessionID);
      const agent = event?.agent ?? recorded?.agent;
      const failedModel = event?.model ?? recorded?.model;
      if (process.env["PETBOX_CHAIN_DEBUG"]) {
        console.error(
          `[petbox-chains] retry agent=${String(agent)} model=${failedModel?.providerID ?? "-"}/${failedModel?.id ?? "-"} error=${JSON.stringify(event?.error)} attempt=${String(event?.attempt)} known=${lookup(agent)?.chainId ?? "-"}`,
        );
      }
      const entry = lookup(agent);
      if (!entry || entry.candidates.length === 0 || !triggersOf(entry).includes("retry")) return;
      if (!isRetryableChainError(event.error ?? {})) return;
      // Same positive-evidence rule as the prompt hook above: an absent model (in the event AND
      // in any context observation) is NOT an override — the chain simply cannot advance (it
      // never could), and nothing is claimed.
      const failedRef = chainModelRefOf(failedModel);
      if (failedRef === null) return;
      const failedIdx = entry.candidates.findIndex(
        (c) => c.providerID === failedRef.providerID && c.id === failedRef.id,
      );
      if (failedIdx < 0) {
        // Positive evidence: the failing attempt reported a model and it is not a candidate of
        // this session's chain → the session is out of the chain, said at INFO, and the chain
        // does not advance it — opencode's own retry decision stands untouched.
        console.error(
          `[petbox-chains] retry manual override respected session=${String(event?.sessionID)} agent=${String(agent)} ` +
            `model=${failedRef.providerID}/${failedRef.id} chain=${entry.chainId} — the session is OUT of ` +
            `chain:${entry.chainId} (the failing model is not one of that chain's candidates): the chain does not advance it; ` +
            `opencode's own retry decision stands`,
        );
        return;
      }
      const items = itemsOf(entry);
      const pick = decideRoute(items, {
        reason: "retry",
        failed: { model: `${failedRef.providerID}/${failedRef.id}` },
      });
      const pickIdx = items.indexOf(pick as any);
      if (pickIdx <= failedIdx) return;
      const candidate = entry.candidates[pickIdx]!;
      await ctx.session.switchModel({ sessionID: event.sessionID, model: chainRefOf(candidate) });
      event.decision = { retry: true, delay: 0 };
    } catch {
      /* best-effort: never break the turn */
    }
  });
}

// ---------------------------------------------------------------------------------------------
// PRELOAD RUNTIME (card opencode-preload-context-hook) — V2 only.
//
// Opencode agents have no declarative preload, so apply writes only the id lists
// (~/.petbox/wire-preloads/<projectKey>.json, preloads.ts) and this plugin injects
// the BODIES at request time: on each of the "context" / "compaction" / "generate"
// hooks (the dispatch model-request.ts uses for primary/compaction/generate — the
// "title" hook is a separate name and is deliberately NOT registered, exactly like
// the built-in identity plugin) a matching agent gets one system part per preloaded
// skill, spliced in at the END of event.system. Append (not splice(1,0,...)) is the
// identity-safe position: identity.ts inserts its part at index 1 whenever ITS hook
// runs, so an appended part lands after the identity part regardless of hook order,
// while splice(1,0,...) would race it. SystemPart is {type:"text", text} (verified
// against @opencode/ai's messages schema in opencode v2.5.1) — the same literal the
// "context" hook above already pushes.
//
// Bodies come from the SkillDomain: ctx.skill.get(id) when the installed plugin API
// exposes it, else ctx.skill.list() (SkillListOutput.data: Skill.Info[] — content is
// the SKILL.md body with frontmatter stripped by opencode's loader), matched by id
// then by name. A skill that resolves to nothing (or empty content) is skipped with
// ONE loud log per plugin load — the request never fails because of a preload.
//
// Matching is by EMITTED agent name only: event.agent must be `petbox-<slug>` for a
// runtime entry keyed `<slug>`. Bare role names (`worker`) never match. There is NO
// registered-project gate here (unlike chains): the hooks register whenever a
// preload runtime file was selected and is non-empty; the emitted-name filter is
// what keeps a foreign session from receiving bodies.
// ---------------------------------------------------------------------------------------------

export type PreloadHookContext = {
  readonly session: {
    hook: (name: string, callback: (event: any) => Promise<void> | void) => Promise<unknown>;
  };
  readonly skill?: {
    get?: (id: string) => Promise<any> | any;
    list?: (input?: any) => Promise<any> | any;
  };
};

type SkillBodySource = { readonly id: string; readonly text: string };

/** Register the context/compaction/generate preload-injection hooks for a loaded
 * preload runtime. Exported for tests (a mock ctx drives it directly). */
export async function registerOpencodePreloadHooks(
  ctx: PreloadHookContext,
  runtime: PreloadRuntimeFile,
): Promise<void> {
  const debug = () => Boolean(process.env["PETBOX_PRELOAD_DEBUG"]);
  // Body cache, loaded lazily on first matching request and kept for the plugin
  // instance's life (skills are static per opencode process). `byName` covers skill
  // infos whose runtime id differs from the kit id the runtime file carries.
  //
  // Failure is NOT cached forever: if every consulted SkillDomain call threw, the read is
  // retried on the next matching request, up to LOAD_RETRY_BUDGET times; once the budget is
  // spent the empty result IS cached for good, so a permanently broken domain costs one loud
  // line and one read per session instead of a read per request. A SUCCESSFUL list that
  // honestly returns nothing is cached immediately — an empty map from a working domain is an
  // answer, not a failure.
  const LOAD_RETRY_BUDGET = 3;
  type Bodies = { readonly map: ReadonlyMap<string, string>; readonly failed: boolean };
  let bodiesPromise: Promise<Bodies> | null = null;
  let permanentBodies: Bodies | null = null;
  let loadFailures = 0;
  const missingReported = new Set<string>();
  let domainFailureReported = false;

  const contentOf = (info: any): string | undefined => {
    const candidate = info && typeof info === "object" && "data" in info ? info.data : info;
    return typeof candidate?.content === "string" && candidate.content.trim() ? candidate.content : undefined;
  };

  async function readBodies(): Promise<Bodies> {
    const map = new Map<string, string>();
    const skill: any = (ctx as any).skill;
    const hasGet = typeof skill?.get === "function";
    const hasList = typeof skill?.list === "function";
    // Runtime ids first: a direct get(id) wins when the API exposes it.
    const wanted = new Set<string>();
    for (const entry of Object.values(runtime.agents)) for (const id of entry.skills) wanted.add(id);
    let getAttempts = 0;
    let getFailures = 0;
    if (hasGet) {
      for (const id of wanted) {
        getAttempts += 1;
        try {
          const text = contentOf(await skill.get(id));
          if (text !== undefined) map.set(id, text);
        } catch {
          getFailures += 1;
          /* fall through to list() below */
        }
      }
    }
    let listFailed = false;
    let listError = "";
    if (hasList) {
      try {
        const out: any = await skill.list();
        const infos: any[] = Array.isArray(out) ? out : Array.isArray(out?.data) ? out.data : Array.isArray(out?.skills) ? out.skills : [];
        for (const info of infos) {
          const text = contentOf(info);
          if (text === undefined) continue;
          if (typeof info?.id === "string" && info.id) map.set(info.id, text);
          if (typeof info?.name === "string" && info.name && !map.has(info.name)) map.set(info.name, text);
        }
      } catch (err) {
        listFailed = true;
        listError = err instanceof Error ? err.message : String(err);
      }
    } else if (!hasGet && !domainFailureReported) {
      domainFailureReported = true;
      console.error(
        "[petbox-preload] no SkillDomain (ctx.skill.get/list) on this opencode plugin API — preloaded bodies will be skipped this session; requests continue without them.",
      );
    }
    // The domain answered only if at least one consulted call resolved; an absent API is a
    // permanent absence (cached, not retried), not a transient failure.
    const domainFailed =
      (hasGet || hasList) &&
      (hasGet ? getFailures === getAttempts && getFailures > 0 : true) &&
      (hasList ? listFailed : true);
    if (domainFailed && !domainFailureReported) {
      domainFailureReported = true;
      console.error(
        `[petbox-preload] SkillDomain read FAILED (${hasList && listFailed ? `skill list: ${listError}` : `skill get failed for ${getFailures}/${getAttempts} id(s)`}) — preloaded bodies are unavailable for now (retried on the next matching request, up to ${LOAD_RETRY_BUDGET} more times); requests continue without them.`,
      );
    }
    return { map, failed: domainFailed };
  }

  async function loadBodies(): Promise<Bodies> {
    if (permanentBodies !== null) return permanentBodies;
    if (bodiesPromise === null) {
      bodiesPromise = (async (): Promise<Bodies> => {
        const bodies = await readBodies();
        if (!bodies.failed) {
          permanentBodies = bodies;
          return bodies;
        }
        loadFailures += 1;
        if (loadFailures > LOAD_RETRY_BUDGET) {
          // Budget spent: stop retrying and cache the empty result for the rest of the session.
          permanentBodies = bodies;
          return bodies;
        }
        // A failed read is not cached — the next matching request tries the domain again.
        bodiesPromise = null;
        return bodies;
      })();
    }
    return bodiesPromise;
  }

  const inject = async (hookName: string, event: any): Promise<void> => {
    try {
      const agent = typeof event?.agent === "string" ? event.agent : "";
      if (!agent.startsWith("petbox-")) return;
      const entry = runtime.agents[agent.slice("petbox-".length)];
      if (!entry || entry.skills.length === 0) return;
      if (!Array.isArray(event?.system)) return;
      const bodies = await loadBodies();
      const parts: SkillBodySource[] = [];
      for (const id of entry.skills) {
        const text = bodies.map.get(id);
        if (text !== undefined) {
          parts.push({ id, text });
        } else if (!bodies.failed && !missingReported.has(id)) {
          // Only an honest "domain answered, skill absent" is reported as missing; a failed
          // read is already covered by the SkillDomain FAILED line above.
          missingReported.add(id);
          console.error(
            `[petbox-preload] skill '${id}' (preloaded for agent '${agent}') not found via SkillDomain — skipping its body this session; the request continues without it. ` +
              `Check the skill is delivered (apply skills step) and named by its delivered id.`,
          );
        }
      }
      if (parts.length > 0) {
        event.system.splice(
          event.system.length,
          0,
          ...parts.map((p) => ({ type: "text", text: `# Preloaded Skill: ${p.id}\n\n${p.text.trim()}` })),
        );
      }
      if (debug()) {
        console.error(
          `[petbox-preload] hook=${hookName} agent=${agent} injected=${parts.length}/${entry.skills.length}`,
        );
      }
    } catch {
      /* best-effort: a broken preload must never break the turn */
    }
  };

  for (const hookName of ["context", "compaction", "generate"] as const) {
    await ctx.session.hook(hookName, async (event: any) => inject(hookName, event));
  }
}

export const petboxPluginV2Setup: PluginV2.Plugin["setup"] = async (ctx) => {
  const directory = ctx.location.directory;
  // Registration-time resolution, kept for what the hook REGISTRATION itself decides: chains
  // and preloads pick their runtime file by project key, and push-session gates on a registered
  // project. Everything the SYSTEM PROMPT BANNER carries (registry, petbox-declared gate,
  // definition cascade, skills index) is resolved lazily per session — see createSessionBanner.
  const boot = resolveRegistry(directory);
  const banner = createSessionBanner(directory);

  const lastPushed = new Map<string, string>();
  const cursors = new Map<string, number>();

  // --- subagent sessions (card wire-opencode-subagent-sessions; see the shared comment above) ---

  // `ctx.session.get` → SessionInfo (…/@opencode/client types.d.ts: parentID / fork / agent /
  // model). SessionDomain has `get` but NOT `list` (…/@opencode/plugin session.d.ts), so a main
  // session's children cannot be enumerated from the ctx — they are learnt from the event stream
  // instead (rememberChildSession below) and re-read through `get` when the parent pushes.
  type V2SessionInfo = Awaited<ReturnType<typeof ctx.session.get>>;

  async function v2SessionInfo(sessionID: string): Promise<V2SessionInfo | undefined> {
    try {
      const info = await ctx.session.get({ sessionID });
      return info && typeof info === "object" ? info : undefined;
    } catch {
      return undefined; // old host / transport hiccup → "unknown" → the caller fails OPEN
    }
  }

  // A subagent's own session on v2: the SessionInfo row carries `parentID` (and no `fork`).
  // Unknown (no `get`, or it threw) reads as "not a subagent" — a lookup failure must never
  // silently drop a real conversation.
  async function isSubagentSessionV2(sessionID: string): Promise<boolean> {
    return isSubagentSessionInfo(await v2SessionInfo(sessionID));
  }

  // Children seen on the event stream: parent session id → child session ids, in creation order.
  // Bounded so a long-lived serve process cannot grow it without limit (oldest parent dropped).
  const childSessions = new Map<string, Set<string>>();
  const MAX_TRACKED_PARENT_SESSIONS = 500;
  function rememberChildSession(parentID: string, childID: string): void {
    if (!parentID || !childID || parentID === childID) return;
    let kids = childSessions.get(parentID);
    if (!kids) {
      kids = new Set<string>();
      childSessions.set(parentID, kids);
    }
    kids.add(childID);
    while (childSessions.size > MAX_TRACKED_PARENT_SESSIONS) {
      const oldest = childSessions.keys().next().value;
      if (oldest === undefined || oldest === parentID) break;
      childSessions.delete(oldest);
    }
  }

  // Provenance of this session's subagents, in the Claude Code shape (transcript.ts's
  // SubagentRun): role = the child session's `agent` (SessionInfo.agent), actualModel = the model
  // recorded on the child session itself (SessionInfo.model.id — the same field measured live in
  // a real opencode 2.5.1 DB, e.g. {"id":"glm-5.3-flash","providerID":"opencode-go"}).
  //
  // `modelSource` is always "roster" on this harness, and that is a FACT, not a default: there
  // is no spawn-time model override channel to observe here — across the real spawn calls in a
  // local opencode 2.5.1 DB (2026-12-19) the `task` tool's input carried only
  // {description, prompt, subagent_type} (97 calls) and the `subagent` tool's only
  // {agent, background, description, prompt} (81 calls); no model field in either. So a
  // subagent's model comes from the role's configured binding (opencode agent config).
  // `spawnModel` is therefore never emitted, and `actualModel` still shows any deviation from
  // the binding.
  //
  // Child ids come from TWO sources, because neither alone is enough:
  //   1. the event stream's `session.created` (data.parentID — the only child link the ctx's
  //      event subscription exposes; SessionDomain has no `list`), covering children spawned
  //      while this plugin process is alive;
  //   2. the parent's OWN transcript: a COMPLETED spawn tool result carries the child's session id
  //      in its text — in a local opencode 2.5.1 DB (2026-12-19) the `task` tool's results read
  //      `<task id="ses_…">` or `task_id: ses_…`, and the `subagent` tool's read
  //      `(sessionID: ses_…)`; the exact shapes/counts vary between tool versions, which is fine
  //      because the id is only ever a candidate (see the validation below). This is the
  //      event-independent half, and the same thing the Claude Code path does when it scans the
  //      main transcript for spawn tool_use blocks.
  // Every candidate from either source is VALIDATED against the session row before it becomes a
  // subagentRuns entry: the row's `parentID` must be THIS session (so a stray `ses_…` in a
  // tool's output — a log line, a session search result — can never be recorded as a child), it
  // must not be a user fork, and it must name an agent. A validated row is cached per child id
  // (`childRunCache`, like the v1 path's `childRuns`) so a long-lived plugin does not re-read
  // every candidate through `ctx.session.get` on every push; the parentID check stays per
  // session, so a cached child can never be credited to another parent.
  //
  // Known limitation, stated: a child that BOTH appeared before this plugin process started
  // AND whose spawn result is no longer in the parent's context (compacted away) is unknown — no
  // `list` exists on SessionDomain to enumerate children by parentID — so its run is omitted,
  // never guessed (the same opportunistic contract as CC's collectSubagentRuns for a subagent
  // file that is already gone). The child-session PUSH BLOCK does not depend on either source:
  // it reads the row's own parentID (isSubagentSessionV2), so a child is never mirrored even
  // when provenance cannot be recovered.
  // Shape of an opencode session id in a tool result (`ses_` + an alphanumeric/underscore body).
  // Deliberately loose: the id is only a CANDIDATE here — the session row's own parentID decides.
  const SESSION_ID_IN_TEXT = /\bses_[A-Za-z0-9_]{8,}\b/g;

  function childSessionIdsFromEntries(entries: readonly unknown[]): string[] {
    const ids: string[] = [];
    for (const entry of entries) {
      const e = entry as { type?: unknown; content?: unknown } | null;
      if (e?.type !== "assistant" || !Array.isArray(e.content)) continue;
      for (const part of e.content) {
        const p = part as { type?: unknown; state?: { status?: unknown; content?: unknown } } | null;
        const state = p?.state;
        // Only a FINISHED tool call has a result worth reading (running/streaming/error states
        // carry no trustworthy child id).
        if (p?.type !== "tool" || state?.status !== "completed" || !Array.isArray(state.content)) continue;
        for (const c of state.content) {
          const t = c as { type?: unknown; text?: unknown } | null;
          if (t?.type !== "text" || typeof t.text !== "string") continue;
          for (const match of t.text.matchAll(SESSION_ID_IN_TEXT)) ids.push(match[0]);
        }
      }
    }
    return ids;
  }

  // Validated child rows, keyed by child session id: `{ parentID, run }`, or null when the row
  // is not a usable subagent child at all (missing, a user fork, no agent). An ABSENT key means
  // "not looked up yet"; a null value means "looked up and unusable".
  const childRunCache = new Map<string, { parentID: string; run: SubagentRun } | null>();

  async function resolveV2ChildRun(childID: string): Promise<{ parentID: string; run: SubagentRun } | null> {
    const info = await v2SessionInfo(childID);
    if (!info || !isSubagentSessionInfo(info)) return null; // gone / user fork / not parented
    const parentID = trimmedString(info.parentID);
    const role = trimmedString(info.agent);
    if (parentID === undefined || role === undefined) return null; // nothing to claim
    const run: { role: string; modelSource: "roster"; actualModel?: string } = { role, modelSource: "roster" };
    const actualModel = trimmedString(info.model?.id);
    if (actualModel !== undefined) run.actualModel = actualModel;
    return { parentID, run };
  }

  async function collectV2SubagentRuns(sessionID: string, entries: readonly unknown[]): Promise<SubagentRun[]> {
    // Event-learnt children first (creation order), then any id the parent's own transcript names.
    // A Set both dedupes and keeps first-seen order.
    const candidates = new Set<string>();
    for (const id of childSessions.get(sessionID) ?? []) candidates.add(id);
    for (const id of childSessionIdsFromEntries(entries)) {
      if (id !== sessionID) candidates.add(id);
    }
    if (candidates.size === 0) return [];
    const runs: SubagentRun[] = [];
    for (const childID of candidates) {
      let resolved = childRunCache.get(childID);
      if (resolved === undefined) {
        resolved = await resolveV2ChildRun(childID);
        childRunCache.set(childID, resolved);
      }
      // Unusable, or a child of a DIFFERENT session (a stray id) → not this session's run.
      if (resolved === null || resolved.parentID !== sessionID) continue;
      runs.push(resolved.run);
    }
    return runs;
  }

  async function pushSession(sessionID: string): Promise<void> {
    if (!boot.resolved || !sessionID) return;
    // CC parity: only the MAIN session's transcript is mirrored. A subagent's own session
    // (parentID set) is never pushed as a standalone PetBox session — its role/model ride the
    // parent's X-PetBox-Session-Meta as subagentRuns instead (collectV2SubagentRuns below).
    if (await isSubagentSessionV2(sessionID)) return;

    const entries = await ctx.session.context({ sessionID });
    if (!Array.isArray(entries) || entries.length === 0) return;

    // v2's SessionMessageInfo is a discriminated union (user/assistant/system/skill/shell/
    // synthetic/compaction/idle/agent-selected/model-selected/location-switched) — only "user"
    // and "assistant" carry conversation text; the rest are session-lifecycle bookkeeping v1's
    // `m.parts` shape never surfaced as separate message rows in the first place, so skipping
    // them here is not a narrowing of what v1 pushed, it is the same filter expressed against a
    // richer message set.
    const msgs = entries
      .map((m): Msg | null => {
        if (m.type === "user") {
          const text = m.text.trim();
          return text ? { role: "user", content: text } : null;
        }
        if (m.type === "assistant") {
          const text = m.content
            .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
            .map((p) => p.text)
            .join("\n")
            .trim();
          return text ? { role: "assistant", content: text } : null;
        }
        return null;
      })
      .filter((m): m is Msg => m !== null);
    if (msgs.length === 0) return;
    const lastID = entries[entries.length - 1]?.id ?? "";
    if (lastPushed.get(sessionID) === lastID) return;

    // Provenance of this turn's subagents (CC parity: role + model only, never the dialogue).
    // Best-effort — a failure to collect it must never block the transcript push, exactly like
    // push-session.ts's collectSubagentRuns call.
    let subagentRuns: SubagentRun[] = [];
    try {
      subagentRuns = await collectV2SubagentRuns(sessionID, entries);
    } catch {
      subagentRuns = [];
    }
    // No children this turn → omit the key entirely (never an empty array on the wire).
    const extraMeta = subagentRuns.length > 0 ? { subagentRuns } : undefined;
    const lastOrdinal = await pushTranscript(
      {
        baseUrl: boot.resolved.baseUrl,
        project: boot.resolved.project,
        sessionId: sessionID,
        apiKey: boot.resolved.apiKey,
        agent: "opencode",
        timeoutMs: 8000,
      },
      msgs,
      cursors.get(sessionID) ?? null,
      extraMeta,
    );
    if (lastOrdinal !== null) {
      cursors.set(sessionID, lastOrdinal);
      lastPushed.set(sessionID, lastID);
    }
  }

  // Port of pull-memory: "context" fires immediately before an agent's own model request — kind
  // "primary" only (compaction/title/generate are SEPARATE hook names in v2: "compaction",
  // "title", "generate"), so registering only on "context" naturally excludes the small-model
  // title-generation call that caused the v1 once-per-session-gate bug in the first place. That
  // bug's actual fix was to have the blocks in EVERY request; here that is done by building them
  // ONCE PER SESSION and replaying the same strings onto each of that session's requests
  // (createSessionBanner, keyed on event.sessionID — SessionContext extends SessionRequest, so
  // every request carries the session's id), never by skipping the second call.
  await ctx.session.hook("context", async (event) => {
    const blocks = await banner.blocksFor(event.sessionID);
    for (const text of blocks) event.system.push({ type: "text", text });
  });

  // Chain runtime (phase 7, per-project since card wire-chains-runtime-per-project):
  // registered ONLY when apply wrote a non-empty runtime file for THIS project
  // (~/.petbox/wire-chains/<projectKey>.json; user.json is the fallback when the project
  // has no file of its own or there IS no project) — a machine/project without chain
  // bindings sees zero new hooks.
  //
  // THE GATE (card wire-chain-runtime-user-scope, §9 of the owner's stand report): a PROJECT
  // file registers only for the project it belongs to (boot.resolved — an unregistered
  // directory must never borrow another project's chains: that is the "cannot choose a
  // project file" refusal below, loud, never a guess). The USER-scope fallback (user.json) is
  // the opposite on purpose: it is machine-wide, written by the owner with ONE command
  // (`petbox-wire apply --harness opencode --roles=user`), and the owner expects it to work
  // "in any new folder" — INCLUDING an unregistered one. So `selection.kind === "user"`
  // registers the hooks without boot.resolved. A foreign session is still untouchable: the
  // lookup inside the hooks matches only an EMITTED `petbox-<slug>` agent name, so a session
  // running some other agent in an unwired directory never gets switchModel calls — the exact
  // reasoning the preload runtime below states for its own no-gate rule.
  //
  // The legacy GLOBAL file (~/.petbox/wire-chains.json) is logged + IGNORED — never read,
  // never silently migrated; a fresh apply writes the project's own file or user.json. And
  // when project files exist but neither a resolved project nor a user fallback can be picked,
  // that refusal is LOGGED loudly (with the remedy) instead of quietly choosing one.
  // Load/registration failures are swallowed (best-effort, never break plugin load) —
  // the refusals above are the loud part, before any swallow.
  try {
    const home = homedir();
    if (hasLegacyChainRuntime(home)) {
      console.error(
        `[petbox-chains] legacy chain runtime ${legacyChainRuntimePath(home)} is IGNORED — chain files are per-project now (~/.petbox/wire-chains/<projectKey>.json; user scope: user.json). It is not read and not migrated; run apply in the project to write its file, then delete the legacy file.`,
      );
    }
    const selection = selectChainRuntimeFile(boot.resolved?.project ?? null, home);
    const chainPath =
      selection.kind === "project" || selection.kind === "user" ? selection.path : "";
    const chainRuntime = chainPath ? tryLoadChainRuntime(chainPath) : null;
    if (process.env["PETBOX_CHAIN_DEBUG"]) {
      console.error(
        `[petbox-chains] setup selection=${selection.kind} chainPath=${chainPath || "-"} registered=${boot.resolved !== null} runtime=${chainRuntime ? Object.keys(chainRuntime.agents).join(",") || "(empty)" : "null"}`,
      );
    }
    if (selection.kind === "unsafe") {
      console.error(
        `[petbox-chains] chain runtime REFUSED — ${selection.reason}; no chain hooks registered. Rename that registry project key (it must be usable as a single filename).`,
      );
    } else if (!boot.resolved && selection.kind === "none") {
      const projectKeys = listChainRuntimeProjectKeys(home);
      if (projectKeys.length > 0) {
        console.error(
          `[petbox-chains] chain runtime IGNORED — cannot choose a project file for unregistered directory ${directory}: no resolved project and no user fallback, but project chain file(s) exist: ${projectKeys.join(", ")}. No hooks registered. ` +
            `For chains in EVERY directory, write the machine-wide fallback: \`petbox-wire apply --harness opencode --roles=user\` ` +
            `(~/.petbox/wire-chains/user.json); to register this directory as a project: \`petbox-wire <dir> <projectKey> --harness opencode --env <VAR>\`.`,
        );
      }
    }
    // boot.resolved for a project file; ALWAYS for the user-scope fallback (see the gate
    // comment above — user.json is the machine-wide fallback and works in any folder).
    const userScopeFallback = selection.kind === "user";
    if ((boot.resolved || userScopeFallback) && chainRuntime && Object.keys(chainRuntime.agents).length > 0) {
      await registerOpencodeChainHooks(ctx as unknown as ChainHookContext, chainRuntime);
      if (process.env["PETBOX_CHAIN_DEBUG"]) {
        console.error(`[petbox-chains] hooks registered (scope=${userScopeFallback ? "user" : "project"})`);
      }
    }
  } catch (err) {
    // The plugin still loads (best-effort contract), but chains are inert for the whole
    // session — Class-Б hidden breakage: loud on stderr AND traced in wire.log.
    const message = err instanceof Error ? err.message : String(err);
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[petbox-chains] hook registration FAILED — chains inactive this session: ${message}`);
    wireLog("opencode-plugin", `[petbox-chains] hook registration FAILED — chains inactive this session: ${detail}`);
  }

  // Preload runtime (card opencode-preload-context-hook): registered whenever a
  // per-project (or user fallback) preload file was selected and is non-empty —
  // intentionally NO registered-project gate and NO boot.resolved condition (the
  // chain gate above exists because switchModel must never fire in a foreign
  // directory — its user.json fallback registers everywhere for the same reason this does;
  // injection is filtered by the emitted agent name inside the
  // hook instead, so an unregistered directory can only ever receive the user-scope
  // file's bodies for a `petbox-<slug>` agent, never another project's). An unsafe
  // project key is refused loudly; load/registration failures are swallowed.
  try {
    const home = homedir();
    const selection = selectPreloadRuntimeFile(boot.resolved?.project ?? null, home);
    const preloadPath =
      selection.kind === "project" || selection.kind === "user" ? selection.path : "";
    const preloadRuntime = preloadPath ? tryLoadPreloadRuntime(preloadPath) : null;
    if (process.env["PETBOX_PRELOAD_DEBUG"]) {
      console.error(
        `[petbox-preload] setup selection=${selection.kind} preloadPath=${preloadPath || "-"} registered=${boot.resolved !== null} runtime=${preloadRuntime ? Object.keys(preloadRuntime.agents).join(",") || "(empty)" : "null"}`,
      );
    }
    if (selection.kind === "unsafe") {
      console.error(
        `[petbox-preload] preload runtime REFUSED — ${selection.reason}; no preload hooks registered. Rename that registry project key (it must be usable as a single filename).`,
      );
    }
    if (preloadRuntime && Object.keys(preloadRuntime.agents).length > 0) {
      await registerOpencodePreloadHooks(ctx as unknown as PreloadHookContext, preloadRuntime);
      if (process.env["PETBOX_PRELOAD_DEBUG"]) console.error("[petbox-preload] hooks registered (context/compaction/generate)");
    }
  } catch (err) {
    // Same contract as the chain block above: the plugin still loads, the failure is loud.
    const message = err instanceof Error ? err.message : String(err);
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[petbox-preload] hook registration FAILED — preloads inactive this session: ${message}`);
    wireLog("opencode-plugin", `[petbox-preload] hook registration FAILED — preloads inactive this session: ${detail}`);
  }

  // Port of push-session: v1's `event` hook becomes a subscription to the public event stream
  // (https://opencode.ai/v2/docs/build/plugins/migrate-v1#migrate-events-and-cleanup). Cleanup
  // (the returned function) aborts it — mirrors v1's implicit "hooks live as long as the plugin
  // instance", made explicit here because v2 requires an explicit unsubscribe.
  //
  // NOT "session.idle" — that event TYPE still exists in v2's schema (SessionIdle in
  // @opencode/client's event union) and the migration guide's own hook table lists plain
  // "event → ctx.event.subscribe()" with no further detail, but it does not fire on turn
  // completion in v2. Measured live (opencode 2.0.12, `opencode serve` + a real deepseek-v4-flash
  // turn, instrumented plugin logging every event.type received): the full per-turn sequence ran
  // session.created → session.execution.started → session.step.* / session.text.* /
  // session.reasoning.* (streaming) → session.execution.succeeded, with "session.idle" NEVER
  // observed across multiple complete turns. "session.execution.succeeded" (and its siblings
  // "session.execution.failed" / "session.execution.interrupted", same {data:{sessionID}} shape)
  // is v2's actual "the turn finished" signal — this plugin pushes on all three (not just
  // success) to match v1's behavior of pushing on session.idle regardless of how the turn ended,
  // so a failed/interrupted turn's partial transcript is not silently dropped.
  const controller = new AbortController();
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      // A subagent's session is CREATED as a child of the session that spawned it: `session.created`
      // is the one event carrying data.parentID (SessionCreated in @opencode/client's event union)
      // and the only child link the ctx exposes — SessionDomain has no `list`. Remember it so the
      // PARENT's next push can stamp the subagent's role/model into subagentRuns (the child's own
      // session is never pushed: pushSession's isSubagentSessionV2 check).
      if (event.type === "session.created") {
        const parentID = trimmedString(event.data.parentID);
        if (parentID !== undefined) rememberChildSession(parentID, event.data.sessionID);
        continue;
      }
      if (
        event.type !== "session.execution.succeeded" &&
        event.type !== "session.execution.failed" &&
        event.type !== "session.execution.interrupted"
      ) {
        continue;
      }
      try {
        await pushSession(event.data.sessionID);
      } catch {
        /* best-effort: never break the turn */
      }
    }
  })();
  return () => controller.abort();
};

// A plain object literal, NOT `PluginV2.define({...})` — `define` is a real exported VALUE
// (`@opencode/plugin`'s `dist/promise/plugin.js`: `export function define(plugin) { return
// plugin; }`, confirmed identity), and calling it would need a runtime import of `@opencode/
// plugin`, exactly what the type-only import above exists to avoid. `PluginV2.Plugin` above the
// `:` is a TYPE position — legal against a type-only import — and costs nothing at runtime either.
const petboxPluginV2: PluginV2.Plugin = {
  id: "petbox",
  setup: petboxPluginV2Setup,
};

// Default export: the dual-shape object opencode's V1 and V2 loaders each recognize on their own
// terms (see the module comment above). Both `{id, setup}` (what `Plugin.define` would have
// returned, since it is identity) and `server` are plain data/function properties — nothing here
// touches either opencode plugin package's VALUE exports at runtime, on either major.
export default {
  ...petboxPluginV2,
  server: PetboxPlugin,
};
