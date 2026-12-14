// Card opencode-preload-context-hook: the opencode V2 plugin injects preloaded skill
// bodies at request time (context/compaction/generate hooks) from the per-project
// preload runtime file (~/.petbox/wire-preloads/<projectKey>.json), filtered by the
// EMITTED agent name (`petbox-<slug>`) — this file pins that contract with mock ctxs,
// plus the runtime-file selection (project wins, user.json fallback, unsafe refused)
// mirroring wire-chains. The render side (no bodies in the opencode role file, ids in
// the runtime file) is pinned in preload-skills.test.ts.
//
// Run: node --test src/opencode-preload-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { petboxPluginV2Setup, registerOpencodePreloadHooks, type PreloadHookContext } from "./opencode-plugin.ts";
import {
  buildPreloadRuntime,
  parsePreloadRuntime,
  preloadRuntimePath,
  selectPreloadRuntimeFile,
  USER_PRELOAD_RUNTIME_KEY,
} from "./preloads.ts";
import type { AgentDefinition } from "./agent-definition.ts";

const RUNTIME = {
  version: 1,
  agents: {
    worker: { skills: ["marker-skill", "ghost-skill"] },
    scout: { skills: ["marker-skill"] },
  },
} as const;

function mockPreloadCtx(skill?: PreloadHookContext["skill"]): {
  ctx: PreloadHookContext;
  hooks: Map<string, Array<(event: any) => Promise<void>>>;
} {
  const hooks = new Map<string, Array<(event: any) => Promise<void>>>();
  const ctx: PreloadHookContext = {
    session: {
      hook: async (name: string, cb: any) => {
        const list = hooks.get(name) ?? [];
        list.push(cb);
        hooks.set(name, list);
        return {};
      },
    },
    ...(skill !== undefined ? { skill } : {}),
  };
  return { ctx, hooks };
}

function skillsViaList(infos: Array<{ id: string; name: string; content: string }>): PreloadHookContext["skill"] {
  return { list: async () => ({ location: {}, data: infos }) };
}

async function fire(
  hooks: Map<string, Array<(event: any) => Promise<void>>>,
  hookName: string,
  event: { agent: string; system: Array<{ type: string; text: string }> },
): Promise<void> {
  for (const cb of hooks.get(hookName) ?? []) await cb(event);
}

test("plugin: context/compaction/generate splice the skill body for petbox-<slug> only", async () => {
  const { ctx, hooks } = mockPreloadCtx(
    skillsViaList([{ id: "marker-skill", name: "marker-skill", content: "MARKER-BODY-text" }]),
  );
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  assert.deepEqual([...hooks.keys()].sort(), ["compaction", "context", "generate"]);

  for (const hookName of ["context", "compaction", "generate"]) {
    const event = {
      agent: "petbox-worker",
      system: [{ type: "text", text: "<<BASE>>" }, { type: "text", text: "<<IDENTITY>>" }],
    };
    await fire(hooks, hookName, event);
    const texts = event.system.map((p) => p.text);
    assert.equal(texts[0], "<<BASE>>");
    assert.equal(texts[1], "<<IDENTITY>>", "identity part stays at index 1");
    assert.ok(
      texts.some((t) => t.includes("# Preloaded Skill: marker-skill") && t.includes("MARKER-BODY-text")),
      `${hookName}: body spliced in, got: ${texts.join(" | ")}`,
    );
    // ghost-skill is absent from the SkillDomain: skipped, never a crash.
    assert.ok(!texts.some((t) => t.includes("ghost-skill\n\n")), `${hookName}: missing skill injects nothing`);
  }
});

test("plugin: a bare role name and a foreign agent are never touched", async () => {
  const { ctx, hooks } = mockPreloadCtx(
    skillsViaList([{ id: "marker-skill", name: "marker-skill", content: "MARKER-BODY-text" }]),
  );
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  for (const agent of ["worker", "scout", "petbox-other", "build", ""]) {
    const event = { agent, system: [{ type: "text", text: "<<BASE>>" }] };
    await fire(hooks, "context", event);
    assert.deepEqual(event.system, [{ type: "text", text: "<<BASE>>" }], `agent '${agent}' must not match`);
  }
});

test("plugin: missing skill logs ONCE per load, system stays clean, request continues", async () => {
  const { ctx, hooks } = mockPreloadCtx(skillsViaList([]));
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    for (let i = 0; i < 3; i++) {
      const event = { agent: "petbox-worker", system: [{ type: "text", text: "<<BASE>>" }] };
      await fire(hooks, "context", event); // must not throw
      assert.deepEqual(event.system, [{ type: "text", text: "<<BASE>>" }]);
    }
  } finally {
    console.error = orig;
  }
  const ghostLogs = errors.filter((e) => e.includes("[petbox-preload]") && e.includes("ghost-skill"));
  assert.equal(ghostLogs.length, 1, `exactly one loud log for the missing skill, got: ${errors.join(" | ")}`);
  assert.match(ghostLogs[0]!, /not found via SkillDomain — skipping/);
});

test("plugin: bodies resolve via skill.get(id) when the API exposes it; matched by name via list() fallback", async () => {
  const viaGet = mockPreloadCtx({
    get: async (id: string) => (id === "marker-skill" ? { id, name: id, content: "GET-BODY" } : undefined),
    list: async () => ({ data: [] }),
  });
  await registerOpencodePreloadHooks(viaGet.ctx, RUNTIME);
  const e1 = { agent: "petbox-scout", system: [{ type: "text", text: "<<BASE>>" }] };
  await fire(viaGet.hooks, "generate", e1);
  assert.ok(e1.system.some((p) => p.text.includes("GET-BODY")));

  const viaName = mockPreloadCtx(
    skillsViaList([{ id: "runtime-id-42", name: "marker-skill", content: "NAME-BODY" }]),
  );
  await registerOpencodePreloadHooks(viaName.ctx, RUNTIME);
  const e2 = { agent: "petbox-scout", system: [{ type: "text", text: "<<BASE>>" }] };
  await fire(viaName.hooks, "compaction", e2);
  assert.ok(e2.system.some((p) => p.text.includes("NAME-BODY")), "kit id matched against Skill.Info.name");
});

test("plugin: absent SkillDomain logs once (no per-request spam) and requests continue", async () => {
  const { ctx, hooks } = mockPreloadCtx(undefined);
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    const event = { agent: "petbox-scout", system: [{ type: "text", text: "<<BASE>>" }] };
    await fire(hooks, "context", event);
    assert.deepEqual(event.system, [{ type: "text", text: "<<BASE>>" }]);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.filter((e) => e.includes("no SkillDomain")).length, 1);
});

// ── runtime file schema + selection ───────────────────────────────────────────

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "petbox-preload-rt-"));
}

test("runtime: buildPreloadRuntime carries ids ONLY for roles with non-empty preloadSkills", () => {
  const definition = {
    name: "fixture",
    roles: [
      { slug: "worker", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false }, preloadSkills: ["a-skill", "a-skill", "b-skill"] },
      { slug: "scout", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false } },
      { slug: "reviewer", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false }, preloadSkills: [] },
    ],
  } as unknown as AgentDefinition;
  assert.deepEqual(buildPreloadRuntime(definition), {
    version: 1,
    agents: { worker: { skills: ["a-skill", "b-skill"] } },
  });
});

test("runtime: parse tolerates junk entries, drops empty skill lists", () => {
  const parsed = parsePreloadRuntime({
    version: 1,
    agents: {
      worker: { skills: ["ok", 7, "", null] },
      scout: { skills: [] },
      broken: "nope",
    },
  });
  assert.deepEqual(parsed, { version: 1, agents: { worker: { skills: ["ok"] } } });
  assert.equal(parsePreloadRuntime({ version: 2, agents: {} }), null);
  assert.equal(parsePreloadRuntime("junk"), null);
});

test("runtime selection: project file wins, user.json is the fallback, unsafe key refused", () => {
  const home = tempHome();
  try {
    assert.equal(selectPreloadRuntimeFile("proj-a", home).kind, "none");
    assert.equal(selectPreloadRuntimeFile(null, home).kind, "none");

    const userPath = preloadRuntimePath(USER_PRELOAD_RUNTIME_KEY, home);
    mkdirSync(join(home, ".petbox", "wire-preloads"), { recursive: true });
    writeFileSync(userPath, JSON.stringify(RUNTIME), "utf8");
    assert.deepEqual(selectPreloadRuntimeFile("proj-a", home), { kind: "user", path: userPath });
    // No registered project still selects ONLY the user fallback (never guesses):
    assert.equal(selectPreloadRuntimeFile(null, home).kind, "user");

    const projPath = preloadRuntimePath("proj-a", home);
    writeFileSync(projPath, JSON.stringify(RUNTIME), "utf8");
    assert.deepEqual(selectPreloadRuntimeFile("proj-a", home), { kind: "project", projectKey: "proj-a", path: projPath });

    assert.equal(selectPreloadRuntimeFile("../evil", home).kind, "unsafe");
    assert.equal(selectPreloadRuntimeFile("CON", home).kind, "unsafe");
    assert.throws(() => preloadRuntimePath("../evil", home), /cannot name a runtime file/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── V2 setup: no registered gate for preloads; user fallback in an unregistered dir ──

test("v2 setup: user.json fallback registers context/compaction/generate preload hooks even unregistered", async () => {
  const home = tempHome();
  const projectDir = tempHome(); // deliberately NOT in projects.json
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  try {
    mkdirSync(join(home, ".petbox", "wire-preloads"), { recursive: true });
    writeFileSync(
      preloadRuntimePath(USER_PRELOAD_RUNTIME_KEY, home),
      JSON.stringify({ version: 1, agents: { worker: { skills: ["marker-skill"] } } }),
      "utf8",
    );
    const hookNames: string[] = [];
    const ctx: any = {
      location: { directory: projectDir },
      session: {
        hook: async (name: string) => {
          hookNames.push(name);
          return {};
        },
        context: async () => [],
      },
      skill: { list: async () => ({ data: [{ id: "marker-skill", name: "marker-skill", content: "MARKER-BODY-text" }] }) },
      event: { subscribe: async function* () {} },
    };
    await petboxPluginV2Setup(ctx);
    assert.ok(hookNames.includes("compaction") && hookNames.includes("generate"), `preload hooks registered, saw: ${hookNames.join(",")}`);
    assert.ok(hookNames.includes("context"), "the pull-memory context hook is still registered alongside");
  } finally {
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
