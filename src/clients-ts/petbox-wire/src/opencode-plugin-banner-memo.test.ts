// Per-session banner memo + lazy per-session load state (card opencode-banner-once-per-session).
//
// THE BUG: the v2 `context` hook (and the v1 `experimental.chat.system.transform` hook) called
// buildSystemBlocks on EVERY request of a session — so a long session paid for a canon HTTP
// fetch (bounded by an ~8s timeout), a definition-cascade resolve, a petbox-gate config read, a
// git rev-list and a skills-index rebuild on every single turn, plus opencode's own small-model
// title request. And LoadState was resolved ONCE at plugin load, so editing the opencode config
// or the kit's definition layers was invisible until `opencode service restart`.
//
// THE FIX these tests pin:
//   1. blocks are built ONCE PER SESSION and REPLAYED verbatim onto every request of that
//      session (a replay, never a skip — opencode rebuilds the system prompt per request);
//   2. the per-session LoadState is resolved lazily on the session's first request, so a config
//      edit lands on the NEXT session in the same long-lived plugin instance;
//   3. the memo is bounded (LRU) so a long-lived daemon cannot grow it without bound.
//
// Run: node --test src/opencode-plugin-banner-memo.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPENCODE_SESSION_MEMO_LIMIT,
  PetboxPlugin,
  SessionMemo,
  petboxPluginV2Setup,
} from "./opencode-plugin.ts";

function startCanonServer(body: string): Promise<{ baseUrl: string; canonFetches: () => number; close: () => Promise<void> }> {
  let fetches = 0;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes("/api/memory/") && req.url.includes("/canon")) {
        fetches++;
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            project: { body, updatedAt: "2026-01-01T00:00:00Z", version: 1 },
            workspace: null,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        canonFetches: () => fetches,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function setupProject(baseUrl: string, opts?: { declarePetbox?: boolean }): { home: string; projectDir: string; envVar: string } {
  const home = mkdtempSync(join(tmpdir(), "petbox-oc-memo-home-"));
  const projectDir = mkdtempSync(join(tmpdir(), "petbox-oc-memo-proj-"));
  const envVar = "PETBOX_OC_MEMO_TEST_KEY";
  mkdirSync(join(home, ".petbox"), { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({
      entries: [{ prefix: projectDir, project: "banner-memo-test", envVar, baseUrl }],
    }),
    "utf8",
  );
  const skillDir = join(projectDir, ".claude", "skills", "petbox-demo");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    ["---", "name: petbox-demo", "description: A demo skill. Use when demonstrating the index.", "petbox-digest: auto", "---", "", "BODY", ""].join(
      "\n",
    ),
    "utf8",
  );
  if (opts?.declarePetbox !== false) {
    mkdirSync(join(projectDir, ".opencode"), { recursive: true });
    writeFileSync(
      join(projectDir, ".opencode", "opencode.json"),
      JSON.stringify({ mcp: { petbox: { type: "remote", url: "http://x/mcp", enabled: true } } }),
      "utf8",
    );
  }
  return { home, projectDir, envVar };
}

type SystemPart = { type: "text"; text: string };
type ContextHook = (event: { sessionID?: string; system: SystemPart[] }) => Promise<void> | void;

function mockContext(directory: string): { ctx: any; contextHooks: ContextHook[] } {
  const contextHooks: ContextHook[] = [];
  const ctx = {
    location: { directory },
    session: {
      hook: async (name: string, cb: ContextHook) => {
        if (name === "context") contextHooks.push(cb);
        return { dispose: async () => {} };
      },
      context: async () => [],
    },
    event: { subscribe: async function* () {} },
  };
  return { ctx, contextHooks };
}

// One model request, driven exactly as the real opencode agent loop does: a FRESH system array
// (the base prompt) per request, the plugin's hook appends its parts.
async function requestTexts(hooks: ContextHook[], sessionID: string): Promise<string[]> {
  const event: { sessionID?: string; system: SystemPart[] } = {
    sessionID,
    system: [{ type: "text", text: "<<BASE PROMPT>>" }],
  };
  for (const hook of hooks) await hook(event);
  return event.system.map((p) => p.text);
}

function withEnv(home: string, envVar: string, fn: () => Promise<void>): Promise<void> {
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  return fn().finally(() => {
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  });
}

// ── 1. the memo primitive itself: bounded, LRU, failure-tolerant ─────────────────────────────

test("SessionMemo: bounded LRU — the least-recently-used key is evicted first and recomputes", async () => {
  const memo = new SessionMemo<number>(3);
  const computes: string[] = [];
  const computeFor = (key: string, value: number) => () => {
    computes.push(key);
    return Promise.resolve(value);
  };

  assert.equal(await memo.getOrCompute("a", computeFor("a", 1)), 1);
  assert.equal(await memo.getOrCompute("b", computeFor("b", 2)), 2);
  assert.equal(await memo.getOrCompute("c", computeFor("c", 3)), 3);
  assert.deepEqual(memo.keys(), ["a", "b", "c"]);

  // A hit refreshes recency and does NOT recompute.
  assert.equal(await memo.getOrCompute("a", computeFor("a", 100)), 1);
  assert.deepEqual(memo.keys(), ["b", "c", "a"]);
  assert.deepEqual(computes, ["a", "b", "c"], "a hit must replay the memoised compute, not re-run it");

  // A fourth key evicts the least-recently-used one ("b"), not the refreshed "a".
  assert.equal(await memo.getOrCompute("d", computeFor("d", 4)), 4);
  assert.equal(memo.size, 3, "the memo must stay within its limit");
  assert.deepEqual(memo.keys(), ["c", "a", "d"]);
  assert.ok(!memo.has("b"), "b was the least recently used and must be gone");

  // The evicted key recomputes; the warm ones replay.
  assert.equal(await memo.getOrCompute("b", computeFor("b", 22)), 22);
  assert.equal(await memo.getOrCompute("d", computeFor("d", 999)), 4);
  assert.deepEqual(computes, ["a", "b", "c", "d", "b"], "only the evicted key recomputed");
});

test("SessionMemo: a rejected compute is NOT cached — the next call retries instead of replaying the failure", async () => {
  const memo = new SessionMemo<string>(4);
  let attempts = 0;
  const flaky = (): Promise<string> => {
    attempts++;
    return attempts === 1 ? Promise.reject(new Error("transient")) : Promise.resolve("ok");
  };

  await assert.rejects(() => memo.getOrCompute("s", flaky), /transient/);
  assert.equal(memo.has("s"), false, "a rejected build must not stay pinned to the session");
  assert.equal(await memo.getOrCompute("s", flaky), "ok");
  assert.equal(await memo.getOrCompute("s", flaky), "ok");
  assert.equal(attempts, 2, "the retry computed once; the third call replayed it");
});

// ── 2. v2: one canon fetch per session, replayed to every request ───────────────────────────

test("opencode v2 context hook: one canon fetch per session — the second request replays the SAME blocks", async () => {
  const { baseUrl, canonFetches, close } = await startCanonServer("CANON-BODY-SENTINEL");
  const { home, projectDir, envVar } = setupProject(baseUrl);
  try {
    await withEnv(home, envVar, async () => {
      const { ctx, contextHooks } = mockContext(projectDir);
      await petboxPluginV2Setup(ctx);

      const first = await requestTexts(contextHooks, "ses_memo_one");
      const second = await requestTexts(contextHooks, "ses_memo_one");

      assert.equal(canonFetches(), 1, "the canon must be fetched ONCE for the session, not once per request");
      assert.deepEqual(second, first, "the second request must receive the byte-identical blocks of the first");
      const joined = first.join("\n");
      assert.ok(joined.includes("## PetBox memory canon"), "the canon block reached the request");
      assert.ok(joined.includes("CANON-BODY-SENTINEL"), "the canon body reached the request");
      assert.ok(joined.includes("## PetBox skills"), "the skills index reached the request");
      assert.ok(joined.includes("`petbox-demo`"), "the index names the skill to call");
    });
  } finally {
    await close();
  }
});

test("opencode v2 context hook: a DIFFERENT session id builds fresh (its own canon fetch)", async () => {
  const { baseUrl, canonFetches, close } = await startCanonServer("CANON-BODY-SENTINEL");
  const { home, projectDir, envVar } = setupProject(baseUrl);
  try {
    await withEnv(home, envVar, async () => {
      const { ctx, contextHooks } = mockContext(projectDir);
      await petboxPluginV2Setup(ctx);

      const s1 = await requestTexts(contextHooks, "ses_memo_a");
      assert.equal(canonFetches(), 1);
      const s2 = await requestTexts(contextHooks, "ses_memo_b");
      assert.equal(canonFetches(), 2, "a new session must resolve/build its own blocks");
      assert.deepEqual(s2, s1, "same project/config → same bytes, just built again");
      // ...and the first session is still memoised: replaying it costs nothing.
      await requestTexts(contextHooks, "ses_memo_a");
      assert.equal(canonFetches(), 2, "returning to a still-memoised session must not refetch");
    });
  } finally {
    await close();
  }
});

// ── 3. lazy per-session state: a config edit is visible on the NEXT session ──────────────────

test("opencode v2 context hook: LoadState is per-session — declaring petbox in the config lands on the next session WITHOUT a new plugin instance", async () => {
  const { baseUrl, canonFetches, close } = await startCanonServer("CANON-BODY-SENTINEL");
  // Start with NO petbox declared in the opencode config: the banner (protocol + canon) is off.
  const { home, projectDir, envVar } = setupProject(baseUrl, { declarePetbox: false });
  try {
    await withEnv(home, envVar, async () => {
      const { ctx, contextHooks } = mockContext(projectDir);
      await petboxPluginV2Setup(ctx); // ONE plugin instance for the whole test — the daemon's life

      const before = await requestTexts(contextHooks, "ses_lazy_before");
      const beforeJoined = before.join("\n");
      assert.ok(!beforeJoined.includes("## PetBox memory"), `undeclared petbox → no protocol banner. Got:\n${beforeJoined.slice(0, 400)}`);
      assert.ok(beforeJoined.includes("## PetBox skills"), "the skills index is not gated by the petbox declaration");
      assert.equal(canonFetches(), 0, "no declaration → no canon fetch");

      // The edit a restart used to be needed for: the user wires petbox into the opencode config.
      mkdirSync(join(projectDir, ".opencode"), { recursive: true });
      writeFileSync(
        join(projectDir, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { petbox: { type: "remote", url: "http://x/mcp", enabled: true } } }),
        "utf8",
      );

      // The ALREADY-OPENED session keeps its memoised blocks (no mid-conversation banner swap)...
      const beforeAgain = (await requestTexts(contextHooks, "ses_lazy_before")).join("\n");
      assert.ok(!beforeAgain.includes("## PetBox memory"), "an in-flight session keeps the blocks it was built with");
      assert.equal(canonFetches(), 0);

      // ...and the NEXT session — same process, same plugin instance — sees the new config.
      const after = (await requestTexts(contextHooks, "ses_lazy_after")).join("\n");
      assert.ok(after.includes("## PetBox memory"), `declared petbox → protocol banner expected on the next session. Got:\n${after.slice(0, 400)}`);
      assert.ok(after.includes("CANON-BODY-SENTINEL"), "the canon block follows the gate");
      assert.equal(canonFetches(), 1, "exactly one canon fetch, for the new session");
    });
  } finally {
    await close();
  }
});

// ── 4. v1: the same memo behind experimental.chat.system.transform ──────────────────────────

test("opencode v1 system.transform: two requests with the same sessionID share ONE canon fetch and identical strings; a new session refetches", async () => {
  const { baseUrl, canonFetches, close } = await startCanonServer("CANON-BODY-SENTINEL");
  const { home, projectDir, envVar } = setupProject(baseUrl);
  try {
    await withEnv(home, envVar, async () => {
      const hooks: any = await PetboxPlugin({ client: {} as any, directory: projectDir } as any);
      const drive = async (sessionID: string): Promise<string[]> => {
        const output = { system: ["<<BASE PROMPT>>"] };
        await hooks["experimental.chat.system.transform"]({ sessionID, model: {} }, output);
        return output.system;
      };

      const first = await drive("ses_v1_memo");
      const second = await drive("ses_v1_memo");
      assert.equal(canonFetches(), 1, "the v1 hook must share the per-session memo: one canon fetch for the session");
      assert.deepEqual(second, first, "both requests of the session get byte-identical strings");
      assert.ok(first.join("\n").includes("## PetBox skills"), "the skills index reaches the model");

      const other = await drive("ses_v1_other");
      assert.equal(canonFetches(), 2, "a different sessionID builds fresh");
      assert.deepEqual(other, first, "same project/config → same bytes, built again");
    });
  } finally {
    await close();
  }
});

// ── 5. the bound: LRU eviction must never break a session ───────────────────────────────────

test("opencode v2 context hook: the memo is bounded — after LIMIT+1 sessions the oldest is rebuilt cleanly, recent ones still replay", async () => {
  const { baseUrl, canonFetches, close } = await startCanonServer("CANON-BODY-SENTINEL");
  const { home, projectDir, envVar } = setupProject(baseUrl);
  try {
    await withEnv(home, envVar, async () => {
      const { ctx, contextHooks } = mockContext(projectDir);
      await petboxPluginV2Setup(ctx);

      const sessionID = (i: number): string => `ses_lru_${String(i)}`;
      let firstSessionTexts: string[] = [];
      for (let i = 0; i <= OPENCODE_SESSION_MEMO_LIMIT; i++) {
        const texts = await requestTexts(contextHooks, sessionID(i));
        if (i === 0) firstSessionTexts = texts;
      }
      // LIMIT+1 distinct sessions, each built once.
      assert.equal(canonFetches(), OPENCODE_SESSION_MEMO_LIMIT + 1, "each distinct session built its own blocks once");

      // The most recent session is still warm — no rebuild, same bytes.
      const warm = await requestTexts(contextHooks, sessionID(OPENCODE_SESSION_MEMO_LIMIT));
      assert.equal(canonFetches(), OPENCODE_SESSION_MEMO_LIMIT + 1, "a warm session must not rebuild");
      assert.deepEqual(warm, firstSessionTexts, "replayed blocks stay byte-identical");

      // Session 0 fell out of the LRU window: it rebuilds (one more fetch) and still produces the
      // same, complete prompt — eviction is a cost, never a defect.
      const evicted = await requestTexts(contextHooks, sessionID(0));
      assert.equal(canonFetches(), OPENCODE_SESSION_MEMO_LIMIT + 2, "the evicted session rebuilds exactly once");
      assert.deepEqual(evicted, firstSessionTexts, "a rebuilt session produces the same complete blocks");
      const evictedAgain = await requestTexts(contextHooks, sessionID(0));
      assert.equal(canonFetches(), OPENCODE_SESSION_MEMO_LIMIT + 2, "and it is memoised again for its own later requests");
      assert.deepEqual(evictedAgain, firstSessionTexts);
      assert.ok(evicted.join("\n").includes("## PetBox memory canon"), "the rebuilt prompt carries the canon");
    });
  } finally {
    await close();
  }
});
