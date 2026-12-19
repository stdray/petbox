/**
 * pi session mirror: a SUBAGENT CHILD session is never pushed as a standalone PetBox session
 * (card wire-opencode-subagent-sessions — the same rule Claude Code and opencode follow: only
 * the MAIN session's transcript is mirrored).
 *
 * Before this, petbox-pi.ts mirrored whatever session fired turn_end — and pi-subagents runs
 * every child IN THIS SAME PROCESS on a real session of its own, so each child's dialogue went
 * to PetBox as a standalone `agent=pi` session (measured: 198 of the 517 session files under
 * ~/.pi/agent/sessions/--D--my-prj-petbox-- are children, and child ids such as
 * 01a28fd9-782b-76ef-81b3-5fe626b4ffd7 are in PetBox as finished sessions).
 *
 * The tracked extension is not loadable as-is (`@PETBOX_WIRE_ROOT@` is substituted by deploy.sh),
 * so this test materialises an importable copy of the SAME bytes with the placeholder pointed at
 * the repo's kit sources — exactly what deploy.sh does for a real install, minus the install.
 *
 * Run: bun test tools/pi/tests/pi-subagent-session-mirror.test.ts
 */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const EXT_SOURCE = join(import.meta.dir, "../extensions/petbox-pi.ts");
const KIT_SRC = join(import.meta.dir, "../../../src/clients-ts/petbox-wire/src");

type Handler = (event: any, ctx: any) => unknown;

type FakePi = {
  api: { on: (name: string, handler: Handler) => () => void; getActiveTools: () => string[]; getMcpServers: () => never[] };
  emit: (name: string, event: any, ctx: any) => Promise<void>;
};

function fakePi(): FakePi {
  const handlers = new Map<string, Handler[]>();
  return {
    api: {
      on: (name, handler) => {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
        return () => {};
      },
      getActiveTools: () => [],
      getMcpServers: () => [],
    },
    emit: async (name, event, ctx) => {
      for (const h of handlers.get(name) ?? []) await h(event, ctx);
    },
  };
}

type Entry = { type: "message"; message: { role: string; content: Array<{ type: "text"; text: string }> } };

function message(role: string, text: string): Entry {
  return { type: "message", message: { role, content: [{ type: "text", text }] } };
}

function fakeCtx(opts: { sessionId: string; cwd: string; parentSession?: string; branch: Entry[] }): any {
  return {
    cwd: opts.cwd,
    sessionManager: {
      getSessionId: () => opts.sessionId,
      getSessionFile: () => `C:/pi/sessions/${opts.sessionId}.jsonl`,
      getHeader: () => ({
        type: "session",
        id: opts.sessionId,
        cwd: opts.cwd,
        ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
      }),
      getBranch: () => opts.branch,
    },
  };
}

async function loadExtension(): Promise<(pi: any) => void> {
  const dir = mkdtempSync(join(tmpdir(), "petbox-pi-ext-"));
  const target = join(dir, "petbox-pi.ts");
  const src = readFileSync(EXT_SOURCE, "utf8").split("@PETBOX_WIRE_ROOT@").join(KIT_SRC.split("\\").join("/"));
  writeFileSync(target, src, "utf8");
  const mod = await import(pathToFileURL(target).href);
  return mod.default as (pi: any) => void;
}

type RecordedPush = { sessionId: string; body: string };

function startFakeServer(): Promise<{ baseUrl: string; pushes: RecordedPush[]; close: () => Promise<void> }> {
  const pushes: RecordedPush[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        // Only the session mirror routes count as pushes: the canon fetch (GET
        // /api/memory/<project>/canon) that session_start kicks off is a different route.
        const match = /^\/api\/sessions\/[^/]+\/([^/?]+)/.exec(url);
        if (req.method !== "POST" || !match) {
          res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
          return;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        const sessionId = decodeURIComponent(match[1] ?? "");
        pushes.push({ sessionId, body });
        const lines = body.split("\n").filter((l) => l.length > 0).length;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ lastOrdinal: lines, appended: lines }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ baseUrl: `http://127.0.0.1:${port}`, pushes, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test("pi: a subagent child session is not mirrored, and it neither kills nor hijacks the parent's mirror", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const home = mkdtempSync(join(tmpdir(), "petbox-pi-sub-home-"));
  const projectDir = mkdtempSync(join(tmpdir(), "petbox-pi-sub-proj-"));
  const envVar = "FAKE_PI_SUBAGENT_TEST_KEY";
  mkdirSync(join(home, ".petbox"), { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: "pi-subagent-test", envVar, baseUrl }] }),
    "utf8",
  );
  const env = process.env as Record<string, string | undefined>;
  const prev = { HOME: env["HOME"], USERPROFILE: env["USERPROFILE"], key: env[envVar] };
  env["HOME"] = home;
  env["USERPROFILE"] = home;
  env[envVar] = "test-key";
  try {
    const extension = await loadExtension();
    const pi = fakePi();
    extension(pi.api);

    const parentBranch = [message("user", "hi there"), message("assistant", "hello back")];
    const parentCtx = fakeCtx({ sessionId: "parent-1", cwd: projectDir, branch: parentBranch });
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, parentCtx);
    await pi.emit("turn_end", { type: "turn_end" }, parentCtx);

    assert.deepEqual(
      pushes.map((p) => p.sessionId),
      ["parent-1"],
      "the main session must be mirrored",
    );

    // A pi-subagents child: created with `{ parentSession }` (its header) and no sessionStartEvent
    // → session_start reason "startup".
    const childBranch = [message("user", "do the delegated task"), message("assistant", "done")];
    const childCtx = fakeCtx({
      sessionId: "child-1",
      cwd: projectDir,
      parentSession: "C:/pi/sessions/parent-1.jsonl",
      branch: childBranch,
    });
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, childCtx);
    await pi.emit("turn_end", { type: "turn_end" }, childCtx);
    await pi.emit("session_shutdown", { type: "session_shutdown" }, childCtx);

    assert.equal(
      pushes.filter((p) => p.sessionId === "child-1").length,
      0,
      "a subagent child's dialogue must NEVER reach PetBox as a standalone session",
    );

    // The parent's slot must have survived the child's whole lifecycle (the in-process child used
    // to clobber the single process-wide mirror): a new parent turn still mirrors.
    parentBranch.push(message("assistant", "second turn"));
    await pi.emit("turn_end", { type: "turn_end" }, parentCtx);
    assert.ok(
      pushes.some((p) => p.sessionId === "parent-1" && p.body.includes("second turn")),
      `the parent must keep mirroring after a subagent child ran. Got: ${JSON.stringify(pushes.map((p) => p.sessionId))}`,
    );

    // A user FORK is parented too but is the user's OWN conversation: it keeps being mirrored.
    const forkBranch = [message("user", "forked question"), message("assistant", "forked answer")];
    const forkCtx = fakeCtx({
      sessionId: "fork-1",
      cwd: projectDir,
      parentSession: "C:/pi/sessions/parent-1.jsonl",
      branch: forkBranch,
    });
    await pi.emit("session_start", { type: "session_start", reason: "fork" }, forkCtx);
    await pi.emit("turn_end", { type: "turn_end" }, forkCtx);
    assert.ok(
      pushes.some((p) => p.sessionId === "fork-1"),
      "a user fork (session_start reason \"fork\") is the user's own conversation and is mirrored",
    );
  } finally {
    await close();
    if (prev.HOME === undefined) delete env["HOME"];
    else env["HOME"] = prev.HOME;
    if (prev.USERPROFILE === undefined) delete env["USERPROFILE"];
    else env["USERPROFILE"] = prev.USERPROFILE;
    if (prev.key === undefined) delete env[envVar];
    else env[envVar] = prev.key;
  }
});
