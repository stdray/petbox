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
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGitWorkingTree } from "./test-git-tree.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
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

test("plugin: a failed skill list is retried on the next matching request, not cached forever", async () => {
  let calls = 0;
  const { ctx, hooks } = mockPreloadCtx({
    list: async () => {
      calls += 1;
      if (calls === 1) throw new Error("SkillDomain not ready");
      return { location: {}, data: [{ id: "marker-skill", name: "marker-skill", content: "MARKER-BODY-text" }] };
    },
  });
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    const first = { agent: "petbox-worker", system: [{ type: "text", text: "<<BASE>>" }] };
    await fire(hooks, "context", first);
    assert.deepEqual(first.system, [{ type: "text", text: "<<BASE>>" }], "a failed read injects nothing");
    assert.equal(calls, 1);
    const preloadErrors = errors.filter((e) => e.includes("[petbox-preload]"));
    assert.equal(preloadErrors.length, 1, `exactly one loud line for the failed read, got: ${errors.join(" | ")}`);
    assert.ok(
      preloadErrors[0]!.includes("SkillDomain read FAILED") && preloadErrors[0]!.includes("SkillDomain not ready"),
      `names the failure: ${preloadErrors[0]}`,
    );

    const second = { agent: "petbox-worker", system: [{ type: "text", text: "<<BASE>>" }] };
    await fire(hooks, "context", second);
    assert.equal(calls, 2, "the failed read was not cached — the next matching request retried it");
    assert.ok(
      second.system.some(
        (p) => p.text.includes("# Preloaded Skill: marker-skill") && p.text.includes("MARKER-BODY-text"),
      ),
      `body injected on the retry, got: ${second.system.map((p) => p.text).join(" | ")}`,
    );

    // A successful read IS cached: a third request does not re-read the domain.
    const third = { agent: "petbox-worker", system: [{ type: "text", text: "<<BASE>>" }] };
    await fire(hooks, "context", third);
    assert.equal(calls, 2, "a successful read is cached for the plugin instance's life");
    assert.ok(third.system.some((p) => p.text.includes("MARKER-BODY-text")));
  } finally {
    console.error = orig;
  }
});

test("plugin: a permanently failing skill list is retried a bounded number of times, then cached empty", async () => {
  let calls = 0;
  const { ctx, hooks } = mockPreloadCtx({
    list: async () => {
      calls += 1;
      throw new Error("SkillDomain down");
    },
  });
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    for (let i = 0; i < 10; i++) {
      const event = { agent: "petbox-worker", system: [{ type: "text", text: "<<BASE>>" }] };
      await fire(hooks, "context", event);
      assert.deepEqual(event.system, [{ type: "text", text: "<<BASE>>" }]);
    }
  } finally {
    console.error = orig;
  }
  // LOAD_RETRY_BUDGET = 3 retries after the first attempt → 4 list calls over 10 requests,
  // then the empty result is cached for good so a broken domain costs no further reads.
  assert.equal(calls, 4, `list called budget+1 (4) times over 10 requests, got ${calls}`);
  assert.equal(
    errors.filter((e) => e.includes("SkillDomain read FAILED")).length,
    1,
    `exactly one loud line for the permanently broken domain, got: ${errors.join(" | ")}`,
  );
  assert.equal(
    errors.filter((e) => e.includes("not found via SkillDomain")).length,
    0,
    "a failed read is never reported as a missing skill",
  );
});

test("plugin: an honest empty skill list is cached — a missing skill is not re-read every request", async () => {
  let calls = 0;
  const { ctx, hooks } = mockPreloadCtx({
    list: async () => {
      calls += 1;
      return { location: {}, data: [] };
    },
  });
  await registerOpencodePreloadHooks(ctx, RUNTIME);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    for (let i = 0; i < 5; i++) {
      const event = { agent: "petbox-scout", system: [{ type: "text", text: "<<BASE>>" }] };
      await fire(hooks, "context", event);
      assert.deepEqual(event.system, [{ type: "text", text: "<<BASE>>" }]);
    }
  } finally {
    console.error = orig;
  }
  assert.equal(calls, 1, "an empty map from a working domain is an answer — cached, never retried");
  assert.equal(
    errors.filter((e) => e.includes("not found via SkillDomain")).length,
    1,
    `missing skill reported once, got: ${errors.join(" | ")}`,
  );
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

test("runtime D1: user scope filters project-scoped ids (petbox-methodology), project scope keeps them", () => {
  const definition = {
    name: "fixture",
    roles: [
      { slug: "worker", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false }, preloadSkills: ["petbox-methodology", "petbox-profile-adoption"] },
      { slug: "scout", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false }, preloadSkills: ["petbox-methodology"] },
    ],
  } as unknown as AgentDefinition;
  assert.deepEqual(buildPreloadRuntime(definition), {
    version: 1,
    agents: {
      worker: { skills: ["petbox-methodology", "petbox-profile-adoption"] },
      scout: { skills: ["petbox-methodology"] },
    },
  }, "project scope (default) keeps scoped ids — their bodies ARE delivered per project");
  assert.deepEqual(buildPreloadRuntime(definition, "user"), {
    version: 1,
    agents: { worker: { skills: ["petbox-profile-adoption"] } },
  }, "user scope drops scoped ids; a role left with none is omitted entirely");
});

test("runtime D1 CLI: user apply warns loudly + omits scoped id from user.json; project apply keeps it and does not warn", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-d1-home-")));
  const proj = makeGitWorkingTree(realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-d1-proj-"))));
  try {
    // Registry (project apply must resolve) + a project layer preloading one scoped + one generic kit skill.
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(join(home, ".petbox", "projects.json"), JSON.stringify({
      entries: [{ prefix: proj, project: "preload-d1-proj", envVar: "PETBOX_PRELOAD_D1_KEY", baseUrl: "http://127.0.0.1:9" }],
    }), "utf8");
    writeFileSync(join(home, ".petbox", "keys.json"), JSON.stringify({ PETBOX_PRELOAD_D1_KEY: "fake-key" }), "utf8");
    // The preload layer must exist on BOTH cascades: project pass = base<user<project,
    // user pass = base<user only (a project layer never reaches the user definition).
    for (const layerDir of [join(proj, ".petbox", "agents"), join(home, ".petbox", "agents")]) {
      mkdirSync(layerDir, { recursive: true });
      writeFileSync(join(layerDir, "layer.json"), JSON.stringify({ name: "project", mode: "overlay" }), "utf8");
      writeFileSync(join(layerDir, "petbox-worker.json"), JSON.stringify({
        slug: "worker", preloadSkills: ["petbox-methodology", "petbox-profile-adoption"],
      }), "utf8");
    }

    const run = (args: string[]) => {
      const res = spawnSync(process.execPath, [WIRE_TS, ...args], {
        cwd: proj, encoding: "utf8",
        env: { ...process.env, USERPROFILE: home, HOME: home, HOMEDRIVE: undefined, HOMEPATH: undefined },
      });
      return { out: (res.stdout ?? "") + (res.stderr ?? ""), status: res.status };
    };

    // Project apply first: scoped id STAYS in the per-project file, no user-scope warning.
    const projRun = run(["apply", "--harness", "opencode", "--offline", "--roles=project"]);
    const projRuntimePath = join(home, ".petbox", "wire-preloads", "preload-d1-proj.json");
    assert.ok(existsSync(projRuntimePath), `project runtime file written:\n${projRun.out}`);
    assert.deepEqual(JSON.parse(readFileSync(projRuntimePath, "utf8")).agents.worker.skills, ["petbox-methodology", "petbox-profile-adoption"]);
    assert.ok(!projRun.out.includes("preload runtime (user scope)"), "project apply must not emit the user-scope drop warning");

    // User apply: methodology filtered OUT of user.json, warning names role + id + reason; generic stays.
    const userRun = run(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=user"]);
    const userRuntimePath = join(home, ".petbox", "wire-preloads", "user.json");
    assert.ok(existsSync(userRuntimePath), `user runtime file written:\n${userRun.out}`);
    assert.deepEqual(JSON.parse(readFileSync(userRuntimePath, "utf8")).agents.worker.skills, ["petbox-profile-adoption"], "scoped id must not reach user.json (never injectable from a HOME surface)");
    assert.match(userRun.out, /preload runtime \(user scope\) — role 'worker': project-scoped preloaded skill\(s\) \[petbox-methodology\] are NOT written/);
    assert.match(userRun.out, /never land on a HOME surface/);
    // …and the user apply did not touch the project file.
    assert.deepEqual(JSON.parse(readFileSync(projRuntimePath, "utf8")).agents.worker.skills, ["petbox-methodology", "petbox-profile-adoption"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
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
