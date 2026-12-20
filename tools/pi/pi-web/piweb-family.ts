/**
 * piweb-family — tell pi-web which sessions the third-party subagent engine spawned.
 *
 * Why this exists: pi-web decides "is this session a subagent" from a `pi-web:subagent`
 * custom entry in the CHILD's own file (`lib/session-relation.ts`). The built-in engine
 * writes it (`lib/subagent-runtime.ts`), so its children fold into the parent's family.
 * `@tintinweb/pi-subagents` follows pi's extension API and cannot write another session's
 * file, so its children are invisible to pi-web — forks or orphans to the sidebar, while
 * the run is perfectly real.
 *
 * This extension is the adapter (plan S5): it lives in the PARENT's process, listens to the
 * engine's `subagents:*` lifecycle events, verifies from the child's own header that the
 * child is this session's DIRECT child (the engine's payload carries no parent field, and a
 * grandchild's header points at its own parent, not at us), and appends the marker plus the
 * advisory lifecycle entries through pi's own `SessionManager` — the same shape the built-in
 * engine writes, so pi-web needs no code change to read it.
 *
 * Deliberate limits:
 * - It writes only that marker and those two lifecycle entries. It never states a run's
 *   liveness: only an engine that owns the run can finish it, and pi-web settles a persisted
 *   `running` to `interrupted` on its own.
 * - A child that already carries a marker is left alone: pi-web's own engine, an earlier
 *   process, or the backfill script got there first.
 * - Nothing here may throw into pi: a broken or half-written child file must not break a run.
 *   Every handler is guarded; failures go to stderr and nowhere else (no `ctx.ui` writes,
 *   which would need a theme and a live render).
 */

import { appendFileSync, closeSync, existsSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  SessionManager,
  getAgentDir,
  type ExtensionAPI,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** The marker pi-web reads for a relation (lib/subagents.ts, `SUBAGENT_META_TYPE`). */
const MARKER_TYPE = "pi-web:subagent";
/** Advisory lifecycle entries; `readSubagentRun` reads the last of either kind. */
const STATUS_TYPE = "pi-web:subagent-status";
const RESULT_TYPE = "pi-web:subagent-result";

const TINTINWEB_PACKAGE = "@tintinweb/pi-subagents";
/** pi-web's discovery log (lib/session-discovery.ts): how a child in a layout pi-web's
 *  directory walk cannot see becomes a catalogue row. */
const DISCOVERY_FILE = "pi-web-session-discovery.jsonl";
/** A session header is one short line. */
const HEADER_MAX_BYTES = 64 * 1024;

type LifecycleKind = "created" | "started" | "completed" | "failed";

/** The `subagents:*` payload (the engine's `SubagentInfo`), read defensively: it is another package's shape. */
interface SubagentPayload {
  id?: unknown;
  type?: unknown;
  description?: unknown;
  status?: unknown;
  sessionFile?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  result?: unknown;
  error?: unknown;
  isBackground?: unknown;
}

interface Owner {
  file: string;
  id: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isoOf(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isCustomEntry(entry: SessionEntry, customType: string): boolean {
  return entry.type === "custom" && entry.customType === customType;
}

/** Paths as the filesystem compares them: case- and separator-insensitive on Windows. */
function markerParentId(entry: unknown): string | undefined {
  const data = (entry as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return undefined;
  return asString((data as { parentSessionId?: unknown }).parentSessionId);
}

function samePath(left: string | undefined, right: string): boolean {
  if (!left) return false;
  if (process.platform !== "win32") return left === right;
  return left.toLowerCase().replaceAll("/", "\\") === right.toLowerCase().replaceAll("/", "\\");
}

function readFirstLine(filePath: string): string | undefined {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HEADER_MAX_BYTES);
    const bytesRead = readSync(fd, buffer, 0, HEADER_MAX_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } finally {
    closeSync(fd);
  }
}

/** The child's own header: its id and `parentSession` are what the marker and the log carry. */
function readChildHeader(filePath: string): { id?: string; parentSession?: string } | null {
  try {
    const header = JSON.parse(readFirstLine(filePath)) as { type?: unknown; id?: unknown; parentSession?: unknown };
    if (header.type !== "session") return null;
    return { id: asString(header.id), parentSession: asString(header.parentSession) };
  } catch {
    return null;
  }
}

/**
 * One discovery declaration, appended to `~/.pi/agent/pi-web-session-discovery.jsonl`.
 * A single line-terminated append: the log is append-only, and pi-web only ever reads it.
 */
function declareSession(from: Owner, childFile: string, childId: string): void {
  const declaration = {
    version: 1,
    parentSessionId: from.id,
    parentSessionPath: from.file,
    childSessionId: childId,
    childSessionPath: childFile,
    createdAt: new Date().toISOString(),
  };
  appendFileSync(join(getAgentDir(), DISCOVERY_FILE), `${JSON.stringify(declaration)}\n`);
}

/** Is the engine loaded in this process at all? Both probes are cheap and read-only. */
function tintinwebPresent(pi: ExtensionAPI): boolean {
  try {
    const tools = pi.getAllTools() ?? [];
    const fromEngine = tools.some((tool) => {
      const source = tool.sourceInfo;
      return `${source?.path ?? ""} ${source?.source ?? ""}`.includes(TINTINWEB_PACKAGE);
    });
    if (fromEngine) return true;
  } catch {
    // An older host without getAllTools(): fall through to the package probe.
  }
  try {
    return existsSync(join(homedir(), ".pi", "agent", "npm", "node_modules", "@tintinweb", "pi-subagents", "package.json"));
  } catch {
    return false;
  }
}

/** `readSubagentRun` reads `completed` / `failed` / `aborted`; anything else settles as interrupted. */
function resultStatus(kind: LifecycleKind, status: unknown): "completed" | "failed" | "aborted" {
  if (kind === "completed") return "completed";
  return status === "aborted" || status === "stopped" ? "aborted" : "failed";
}

function report(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  // stderr, never ctx.ui: a handler has no render to write into.
  console.error(`[piweb-family] ${message}`);
}

export default function (pi: ExtensionAPI): void {
  let owner: Owner | undefined;
  // A child keeps saying it is alive for as long as it lives: the last beat is the
  // liveness signal a reader can trust without seeing the process (contract v1.1).
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stopHeartbeat = (): void => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  };
  const unsubscribers: Array<() => void> = [];
  /** Children this session has declared: their later events may write lifecycle entries. */
  const declared = new Set<string>();
  /** Children whose discovery declaration this session appended, tracked apart from the marker. */
  const logged = new Set<string>();
  /** One write at a time per child, so `created` and `started` cannot both mark it. */
  const queues = new Map<string, Promise<void>>();

  const write = (childFile: string, kind: LifecycleKind, payload: SubagentPayload, from: Owner, childId: string | undefined): void => {
    // The log and the marker are independent: either may fail without taking the other
    // down, and a child pi-web's walk cannot see needs the log even when the marker is
    // already there.
    if (childId && !logged.has(childFile)) {
      try {
        declareSession(from, childFile, childId);
        logged.add(childFile);
      } catch (error) {
        report(error);
      }
    }

    const manager = SessionManager.open(childFile);
    const entries = manager.getEntries();
    const marker = entries.find((entry) => isCustomEntry(entry, MARKER_TYPE));
    // A child that declared ITSELF (its own session, see declareSelfAsChild) carries our
    // id inside the marker: its lifecycle entries are still ours to write, and skipping
    // them is what once left finished children stuck on `interrupted`. A marker naming
    // another parent (pi-web's own engine, the backfill) is that parent's to record.
    if (marker && markerParentId(marker) !== from.id) return;

    if (!marker) {
      manager.appendCustomEntry(MARKER_TYPE, {
        version: 1,
        parentSessionId: from.id,
        parentSessionPath: from.file,
        profile: asString(payload.type) ?? "general-purpose",
        description: asString(payload.description) ?? "Subagent",
        // Only `subagents:created` carries this flag, and only for a background spawn.
        runInBackground: payload.isBackground === true,
        createdAt: isoOf(payload.startedAt) ?? new Date().toISOString(),
      });
      declared.add(childFile);
      manager.appendCustomEntry(STATUS_TYPE, { version: 1, status: "running" });
    }

    if (kind === "created" || kind === "started") return;
    // Already settled by an earlier event.
    if (entries.some((entry) => isCustomEntry(entry, RESULT_TYPE))) return;
    const result = asString(payload.result);
    const error = asString(payload.error);
    manager.appendCustomEntry(RESULT_TYPE, {
      status: resultStatus(kind, payload.status),
      completedAt: isoOf(payload.completedAt) ?? new Date().toISOString(),
      ...(result ? { result } : {}),
      ...(error ? { error } : {}),
    });
  };

  const serialise = (childFile: string, task: () => void): void => {
    const previous = queues.get(childFile) ?? Promise.resolve();
    const next = previous.then(() => {
      try {
        task();
      } catch (error) {
        report(error);
      }
    });
    queues.set(childFile, next);
    void next.finally(() => {
      if (queues.get(childFile) === next) queues.delete(childFile);
    });
  };

  const declareSelfAsChild = (file: string, selfHeader: { id?: string; parentSession?: string } | null, parentPath: string, ctx: { sessionManager: { getSessionId: () => string; getSessionName?: () => string | undefined } }): void => {
    try {
      // A parent that is gone or unreadable means no id to claim: declaring
      // nothing keeps pi-web's own orphan rule (an ordinary session) intact.
      if (!existsSync(parentPath)) return;
      const parentId = asString(readChildHeader(parentPath)?.id);
      if (!parentId) return;
      const myId = ctx.sessionManager.getSessionId() || asString(selfHeader?.id) || "";
      if (!myId) return;
      const from: Owner = { file: parentPath, id: parentId };
      if (!logged.has(file)) {
        declareSession(from, file, myId);
        logged.add(file);
      }
      const manager = SessionManager.open(file);
      if (manager.getEntries().some((entry) => isCustomEntry(entry, MARKER_TYPE))) return;
      const name = ctx.sessionManager.getSessionName?.();
      const trimmed = typeof name === "string" ? name.trim() : "";
      const profile = trimmed ? trimmed.split(/[#·\s]/u)[0] : undefined;
      const identity = {
        parentSessionId: parentId,
        parentSessionPath: parentPath,
        ...(profile ? { profile } : {}),
        ...(trimmed ? { description: trimmed } : {}),
      };
      manager.appendCustomEntry(MARKER_TYPE, {
        version: 1,
        ...identity,
        runInBackground: false,
        createdAt: new Date().toISOString(),
      });
      // Every beat repeats the identity, not just "running": a long child pushes the
      // single marker entry out of BOTH bounded scan windows (head and tail), and the
      // tail is the one window a running child can keep current. Without this a busy
      // worker reads as a plain fork (seen live, 823-line child, marker on line 514).
      const beat = (): void => {
        try {
          SessionManager.open(file).appendCustomEntry(STATUS_TYPE, { version: 1, status: "running", ...identity });
        } catch (error) {
          report(error);
        }
      };
      beat();
      stopHeartbeat();
      heartbeat = setInterval(beat, 45_000);
      (heartbeat as { unref?: () => void }).unref?.();
    } catch (error) {
      report(error);
    }
  };

  const onLifecycle = (kind: LifecycleKind) => (data: unknown): void => {
    try {
      const from = owner;
      if (!from) return;
      const payload = (typeof data === "object" && data !== null ? data : {}) as SubagentPayload;
      const childFile = asString(payload.sessionFile);
      // No file, no header, no proof of parenthood: nothing to declare.
      if (!childFile || !existsSync(childFile)) return;
      const header = readChildHeader(childFile);
      // A direct child only: a grandchild's header names its own parent.
      if (!header || !samePath(header.parentSession, from.file)) return;
      serialise(childFile, () => write(childFile, kind, payload, from, header.id));
    } catch (error) {
      report(error);
    }
  };

  const unsubscribeAll = (): void => {
    for (const off of unsubscribers.splice(0)) {
      try {
        off();
      } catch {
        // A host that already tore the bus down: nothing to undo.
      }
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    try {
      unsubscribeAll();
      owner = undefined;
      declared.clear();
      logged.clear();
      const file = ctx.sessionManager.getSessionFile();
      // An in-memory session has no file, so no child can name it as its parent.
      if (!file) return;
      // A session that names a parent IS a child. tintinweb publishes no
      // `created`/`started` event for an Agent-tool spawn (its own comment at
      // src/index.ts:562 says the tool handler refreshes those surfaces itself),
      // so the parent's half can only ever learn about a child at completion.
      // The child, on the other hand, is here at the moment its file exists —
      // the one place in-flight membership can be declared honestly.
      const selfHeader = readChildHeader(file);
      const parentPath = asString(selfHeader?.parentSession);
      // The child's own header is written a moment AFTER its session starts, so a
      // single read here sees nothing. Retry briefly instead of giving up: this is
      // the only place an in-flight child can be declared, because the parent's
      // half never learns about an Agent-tool spawn before completion.
      const tryDeclareSelf = (attempt: number): void => {
        try {
          const header = readChildHeader(file);
          const parent = asString(header?.parentSession);
          if (parent) {
            declareSelfAsChild(file, header, parent, ctx);
            return;
          }
          if (attempt >= 20) return;
          const timer = setTimeout(() => tryDeclareSelf(attempt + 1), 400);
          (timer as { unref?: () => void }).unref?.();
        } catch (error) {
          report(error);
        }
      };
      if (parentPath) declareSelfAsChild(file, selfHeader, parentPath, ctx);
      else tryDeclareSelf(0);
      if (!tintinwebPresent(pi)) return;
      owner = { file, id: ctx.sessionManager.getSessionId() };
      for (const kind of ["created", "started", "completed", "failed"] as const) {
        unsubscribers.push(pi.events.on(`subagents:${kind}`, onLifecycle(kind)));
      }
    } catch (error) {
      report(error);
    }
  });

  pi.on("session_shutdown", async () => {
    try {
      unsubscribeAll();
      stopHeartbeat();
      owner = undefined;
      declared.clear();
      logged.clear();
    } catch (error) {
      report(error);
    }
  });
}
