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
  // Same emission, but handing back what the handlers returned (before_agent_start's
  // `{ message }` answer is a return value, not a side effect).
  emitResults: (name: string, event: any, ctx: any) => Promise<unknown[]>;
};

function fakePi(opts?: { activeTools?: string[] }): FakePi {
  const handlers = new Map<string, Handler[]>();
  const emitResults = async (name: string, event: any, ctx: any): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const h of handlers.get(name) ?? []) results.push(await h(event, ctx));
    return results;
  };
  return {
    api: {
      on: (name, handler) => {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
        return () => {};
      },
      getActiveTools: () => opts?.activeTools ?? [],
      getMcpServers: () => [],
    },
    emit: async (name, event, ctx) => {
      await emitResults(name, event, ctx);
    },
    emitResults,
  };
}

type Entry = { type: "message"; message: { role: string; content: Array<{ type: "text"; text: string }> } };

function message(role: string, text: string): Entry {
  return { type: "message", message: { role, content: [{ type: "text", text }] } };
}

function fakeCtx(opts: { sessionId: string; cwd: string; parentSession?: string; branch: readonly unknown[] }): any {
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
    // → session_start reason "startup", IN THIS SAME PROCESS while the parent session is live
    // (the parent's session_start above fired with getSessionFile() = "C:/pi/sessions/parent-1.jsonl",
    // which is exactly the parentSession named here).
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

// Shared env for the tests below: an isolated HOME whose registry entry points the temp project
// at the fake server.
function withIsolatedProject(baseUrl: string, tag: string): { projectDir: string; restore: () => void } {
  const home = mkdtempSync(join(tmpdir(), `petbox-pi-${tag}-home-`));
  const projectDir = mkdtempSync(join(tmpdir(), `petbox-pi-${tag}-proj-`));
  const envVar = `FAKE_PI_${tag.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY`;
  mkdirSync(join(home, ".petbox"), { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: `pi-${tag}`, envVar, baseUrl }] }),
    "utf8",
  );
  const env = process.env as Record<string, string | undefined>;
  const prev = { HOME: env["HOME"], USERPROFILE: env["USERPROFILE"], key: env[envVar] };
  env["HOME"] = home;
  env["USERPROFILE"] = home;
  env[envVar] = "test-key";
  return {
    projectDir,
    restore: () => {
      if (prev.HOME === undefined) delete env["HOME"];
      else env["HOME"] = prev.HOME;
      if (prev.USERPROFILE === undefined) delete env["USERPROFILE"];
      else env["USERPROFILE"] = prev.USERPROFILE;
      if (prev.key === undefined) delete env[envVar];
      else env[envVar] = prev.key;
    },
  };
}

// The transcript entry pi stores for the petbox banner section (wrapped in its own tag — see
// unwrapStoredSection in petbox-pi.ts). A branch that carries one is a RESUMED conversation, which
// is what arms the one-shot recall nudge.
function frozenPetboxBannerEntry(text: string): unknown {
  return { type: "message", message: { role: "system", sections: { petbox: `<petbox>\n${text}\n</petbox>` } } };
}

test("pi: /resume of an existing session file that was once a subagent child IS mirrored (reason resume — not a spawn)", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { projectDir, restore } = withIsolatedProject(baseUrl, "resume-child");
  try {
    const extension = await loadExtension();
    const pi = fakePi();
    extension(pi.api);
    const branch = [message("user", "continue where it left off"), message("assistant", "resumed answer")];
    const ctx = fakeCtx({
      sessionId: "child-resumed",
      cwd: projectDir,
      parentSession: "C:/pi/sessions/parent.jsonl",
      branch,
    });
    // `/resume` (agent-session-runtime.js) fires reason "resume" — the skip rule is scoped to
    // `startup` (how pi-subagents spawns a child), so this conversation is mirrored.
    await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
    await pi.emit("turn_end", { type: "turn_end" }, ctx);
    assert.ok(
      pushes.some((p) => p.sessionId === "child-resumed"),
      "a user-driven /resume of a parented session file is the user's own conversation and must be mirrored",
    );
  } finally {
    await close();
    restore();
  }
});

test("pi: opening a former child's file from a SHELL (pi <file>.jsonl → reason startup, parent not live in this process) IS mirrored", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { projectDir, restore } = withIsolatedProject(baseUrl, "cli-open");
  try {
    // A fresh extension instance = a fresh process: only the session being opened lives here.
    // The parent's file is named by the header but is NOT live, which is what distinguishes this
    // from a pi-subagents spawn (in-process, parent alive) even though both report "startup"
    // (main.js's createAgentSessionRuntime passes no sessionStartEvent either).
    const extension = await loadExtension();
    const pi = fakePi();
    extension(pi.api);
    const branch = [message("user", "opened from the shell"), message("assistant", "sure")];
    const ctx = fakeCtx({
      sessionId: "child-cli-opened",
      cwd: projectDir,
      parentSession: "C:/pi/sessions/parent-not-in-this-process.jsonl",
      branch,
    });
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await pi.emit("turn_end", { type: "turn_end" }, ctx);
    assert.ok(
      pushes.some((p) => p.sessionId === "child-cli-opened"),
      "a parented file opened from a shell has no live parent in this process — it is the user's own conversation and is mirrored",
    );
  } finally {
    await close();
    restore();
  }
});

test("pi: a child's whole lifecycle does not clobber the main session's banner/nudge slot (per-session state)", async () => {
  const { baseUrl, close } = await startFakeServer();
  const { projectDir, restore } = withIsolatedProject(baseUrl, "per-session");
  try {
    const extension = await loadExtension();
    // A declared petbox MCP tool — the banner is allowed for this session.
    const pi = fakePi({ activeTools: ["petbox_memory_search"] });
    extension(pi.api);

    const parentBranch: unknown[] = [
      frozenPetboxBannerEntry("MAIN-BANNER-TEXT"),
      message("user", "hi"),
      message("assistant", "hello"),
    ];
    const parentCtx = fakeCtx({ sessionId: "parent-banner", cwd: projectDir, branch: parentBranch });
    await pi.emit("session_start", { type: "session_start", reason: "resume" }, parentCtx);

    const firstEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    const first = await pi.emitResults("before_agent_start", firstEvent, parentCtx);
    assert.equal(
      firstEvent.systemPromptOptions.sections["petbox"],
      "MAIN-BANNER-TEXT",
      "the main session's frozen banner section must be injected",
    );
    assert.ok(
      first.some((r: any) => r?.message?.customType === "petbox-recall-nudge"),
      "a resumed main session gets its one-shot recall nudge",
    );

    // A subagent child runs its whole lifecycle in the SAME process (pi-subagents' in-process
    // children) — session_start with a parentSession header and reason "startup".
    const childBranch: Entry[] = [message("user", "child task"), message("assistant", "child done")];
    const childCtx = fakeCtx({
      sessionId: "child-lifecycle",
      cwd: projectDir,
      parentSession: "C:/pi/sessions/parent-banner.jsonl",
      branch: childBranch,
    });
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, childCtx);
    await pi.emit("turn_end", { type: "turn_end" }, childCtx);
    await pi.emit("session_shutdown", { type: "session_shutdown" }, childCtx);

    const secondEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    const second = await pi.emitResults("before_agent_start", secondEvent, parentCtx);
    assert.equal(
      secondEvent.systemPromptOptions.sections["petbox"],
      "MAIN-BANNER-TEXT",
      "the child's lifecycle must not clear or replace the main session's banner slot",
    );
    assert.ok(
      !second.some((r: any) => r?.message?.customType === "petbox-recall-nudge"),
      "the nudge is once per session: the child's session_start must not reset the main session's nudged flag",
    );
  } finally {
    await close();
    restore();
  }
});
