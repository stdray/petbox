// Scenario pin for card wire-chains-runtime-per-project: the opencode chain runtime is
// PER-PROJECT (~/.petbox/wire-chains/<projectKey>.json, `user` for user-scope applies).
//   apply(B) without chains must NEVER delete/silently overwrite project A's runtime
//   file (the old global ~/.petbox/wire-chains.json had exactly that bug — last writer
//   won, and an empty apply in B deleted A's fallback with no word);
//   the plugin for A's directory still sees its chain hooks afterwards;
//   an apply with no resolved registry project refuses LOUDLY and touches nothing;
//   a user-scope apply writes ONLY user.json.
// Seam: the throwaway-HOME spawn pattern of apply-profile.test.ts (node wire.ts apply
// --offline) + the in-process petboxPluginV2Setup gate pattern of
// opencode-plugin-chains.test.ts. Run: node --test src/chains-runtime-per-project.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { petboxPluginV2Setup } from "./opencode-plugin.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const ENV_A = "PETBOX_CHAINS_SCENARIO_A_API_KEY";
const ENV_B = "PETBOX_CHAINS_SCENARIO_B_API_KEY";
const ENV_C = "PETBOX_CHAINS_SCENARIO_C_API_KEY";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function runWire(
  args: string[],
  homeDir: string,
  cwd: string,
): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WIRE_TS, ...args], {
      cwd,
      env: { ...process.env, USERPROFILE: homeDir, HOME: homeDir, HOMEDRIVE: undefined, HOMEPATH: undefined },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ out, status }));
  });
}

function writeRegistry(homeDir: string, entries: Array<{ prefix: string; project: string; envVar: string }>): void {
  const petboxDir = join(homeDir, ".petbox");
  mkdirSync(petboxDir, { recursive: true });
  writeFileSync(
    join(petboxDir, "projects.json"),
    JSON.stringify({ entries: entries.map((e) => ({ ...e, baseUrl: "http://127.0.0.1:9" })) }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(petboxDir, "keys.json"),
    JSON.stringify(Object.fromEntries(entries.map((e) => [e.envVar, "fake-key"]))),
    "utf8",
  );
}

function setWorkerOpencodeModel(homeDir: string, model: string): void {
  const rolesPath = join(homeDir, ".petbox", "roles.json");
  const doc = JSON.parse(readFileSync(rolesPath, "utf8")) as any;
  const profile = (doc.profiles[doc.activeProfile ?? "default"] ??= { agents: {} });
  const agents = (profile.agents ??= {});
  const opencode = (agents.opencode ??= { roles: {} });
  const roles = (opencode.roles ??= {});
  roles.worker = { ...(roles.worker ?? {}), model };
  writeFileSync(rolesPath, JSON.stringify(doc, null, 2), "utf8");
}

async function pluginHookNames(homeDir: string, directory: string): Promise<string[]> {
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = homeDir;
  process.env["USERPROFILE"] = homeDir;
  try {
    const hookNames: string[] = [];
    const ctx: any = {
      location: { directory },
      session: {
        hook: async (name: string) => {
          hookNames.push(name);
          return { dispose: async () => {} };
        },
        context: async () => [],
        get: async () => ({ agent: "worker", model: { providerID: "prov", id: "m2" } }),
        switchModel: async () => {},
      },
      model: { list: async () => [] },
      event: { subscribe: async function* () {} },
    };
    await petboxPluginV2Setup(ctx);
    return hookNames;
  } finally {
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
  }
}

test("per-project runtime: apply(B) without chains leaves A's file intact and A's plugin hooked; unregistered apply refuses loudly; user apply writes only user.json", async () => {
  const home = freshDir("petbox-chains-perproj-home-");
  const projA = makeGitWorkingTree(freshDir("petbox-chains-perproj-a-"));
  const projB = makeGitWorkingTree(freshDir("petbox-chains-perproj-b-"));
  const projC = makeGitWorkingTree(freshDir("petbox-chains-perproj-c-")); // never registered
  const runtimeDir = join(home, ".petbox", "wire-chains");
  const fileA = join(runtimeDir, "proj-a.json");
  const fileB = join(runtimeDir, "proj-b.json");
  const fileUser = join(runtimeDir, "user.json");
  const legacy = join(home, ".petbox", "wire-chains.json");
  try {
    writeRegistry(home, [
      { prefix: projA, project: "proj-a", envVar: ENV_A },
      { prefix: projB, project: "proj-b", envVar: ENV_B },
    ]);
    // A resolvable chain: local-layer chain atom (candidates via aliases) + roles binding.
    mkdirSync(join(home, ".petbox", "atoms"), { recursive: true });
    writeFileSync(
      join(home, ".petbox", "atoms", "atoms.json"),
      JSON.stringify({
        atoms: [
          {
            id: "fast",
            kind: "chain",
            version: "1",
            cost: 0,
            payload: { candidates: [{ alias: "a", thinking: "low" }, { alias: "b" }] },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(home, ".petbox", "model-aliases.json"),
      JSON.stringify({ a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" } }),
      "utf8",
    );

    // Seed roles.json the way a real machine would (apply's own seeder on a fresh HOME),
    // then bind worker@opencode to the chain, preserving the seeded roster.
    await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projA);
    const rolesPath = join(home, ".petbox", "roles.json");
    if (!existsSync(rolesPath)) {
      writeFileSync(
        rolesPath,
        JSON.stringify({
          formatVersion: 2,
          activeProfile: "default",
          profiles: { default: { agents: { opencode: { roles: { worker: { model: "prov/m1" } } } } } },
        }),
        "utf8",
      );
    }
    setWorkerOpencodeModel(home, "chain:fast");

    // 1) Apply A with the chain → A's OWN file, candidates resolved; no global legacy file.
    const runA = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projA);
    assert.ok(existsSync(fileA), `A's per-project runtime file written. Output:\n${runA.out}`);
    assert.ok(runA.out.includes(join("wire-chains", "proj-a.json")), `apply A reports its own file path. Output:\n${runA.out}`);
    const runtimeA = JSON.parse(readFileSync(fileA, "utf8"));
    assert.deepEqual(runtimeA.agents.worker.candidates, [
      { providerID: "prov", id: "m1", variant: "low" },
      { providerID: "prov", id: "m2" },
    ]);
    assert.equal(existsSync(legacy), false, "the legacy global wire-chains.json is never written");
    const bytesA = readFileSync(fileA, "utf8");

    // 2) Unbind the chain, apply B (registered, no chains) → B writes/deletes ONLY its
    // own (absent) file; A's file is byte-identical. Impossible-by-construction made visible.
    setWorkerOpencodeModel(home, "prov/m1");
    const runB = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projB);
    assert.equal(readFileSync(fileA, "utf8"), bytesA, `apply(B) must not touch A's runtime file. Output:\n${runB.out}`);
    assert.equal(existsSync(fileB), false, "B has no chains: no proj-b.json (and nothing else deleted)");
    assert.equal(existsSync(legacy), false, "still no legacy global file");

    // 3) Apply in an UNREGISTERED git dir (project scope): loud refusal, touches nothing.
    const runC = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projC);
    assert.match(runC.out, /chain runtime NOT written — no resolved registry project/);
    assert.equal(runC.status, WIRE_EXIT.ok, `null-key (unregistered) refusal stays an intentional skip, exit 0. Output:\n${runC.out}`);
    assert.deepEqual(readdirSync(runtimeDir), ["proj-a.json"], "unregistered apply wrote/removed no runtime file");
    assert.equal(readFileSync(fileA, "utf8"), bytesA);

    // 4) The plugin for A's directory still registers chain hooks; B's does not.
    const hooksA = await pluginHookNames(home, projA);
    assert.ok(hooksA.includes("prompt") && hooksA.includes("retry"), `plugin A sees its chains, hooks: ${hooksA.join(",")}`);
    const hooksB = await pluginHookNames(home, projB);
    assert.ok(!hooksB.includes("prompt") && !hooksB.includes("retry"), `plugin B has no chains, hooks: ${hooksB.join(",")}`);

    // 5) User-scope apply (chain re-bound): writes ONLY user.json; A's file still intact.
    setWorkerOpencodeModel(home, "chain:fast");
    const runU = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=user"], home, projA);
    assert.ok(existsSync(fileUser), `user-scope runtime file written. Output:\n${runU.out}`);
    assert.deepEqual(JSON.parse(readFileSync(fileUser, "utf8")).agents.worker.candidates, [
      { providerID: "prov", id: "m1", variant: "low" },
      { providerID: "prov", id: "m2" },
    ]);
    assert.equal(readFileSync(fileA, "utf8"), bytesA, "user-scope apply must not touch A's file either");
    assert.deepEqual(readdirSync(runtimeDir).sort(), ["proj-a.json", "user.json"]);
    const bytesUser = readFileSync(fileUser, "utf8");

    // 6) P2-3: a REGISTERED project literally keyed `user` — refused loudly on the project
    // path (it would alias the user-scope file), folds into unintendedIncomplete (exit 4),
    // and user.json stays byte-identical.
    writeRegistry(home, [
      { prefix: projA, project: "proj-a", envVar: ENV_A },
      { prefix: projB, project: "proj-b", envVar: ENV_B },
      { prefix: projC, project: "user", envVar: ENV_C },
    ]);
    const runUserKey = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projC);
    assert.equal(runUserKey.status, WIRE_EXIT.incomplete, `project key "user" refusal must exit INCOMPLETE (4). Output:\n${runUserKey.out}`);
    assert.match(runUserKey.out, /project key "user" is REFUSED/);
    assert.match(runUserKey.out, /done, but INCOMPLETE/);
    assert.equal(readFileSync(fileUser, "utf8"), bytesUser, "project-path `user` refusal must not touch user.json");
    assert.deepEqual(readdirSync(runtimeDir).sort(), ["proj-a.json", "user.json"]);

    // 7) P2-2: a REGISTERED project with an UNSAFE key (`../evil`) — same incomplete path:
    // exit 4, and nothing touched (the naive traversal target keeps its sentinel bytes).
    const traversalTarget = join(home, ".petbox", "evil.json");
    writeFileSync(traversalTarget, "SENTINEL\n", "utf8");
    writeRegistry(home, [
      { prefix: projA, project: "proj-a", envVar: ENV_A },
      { prefix: projB, project: "proj-b", envVar: ENV_B },
      { prefix: projC, project: "../evil", envVar: ENV_C },
    ]);
    const runUnsafe = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, projC);
    assert.equal(runUnsafe.status, WIRE_EXIT.incomplete, `unsafe-key refusal must exit INCOMPLETE (4). Output:\n${runUnsafe.out}`);
    assert.match(runUnsafe.out, /chain runtime NOT written/);
    assert.match(runUnsafe.out, /done, but INCOMPLETE/);
    assert.equal(readFileSync(traversalTarget, "utf8"), "SENTINEL\n", "unsafe key must not traverse to or overwrite the target");
    assert.equal(readFileSync(fileUser, "utf8"), bytesUser);
    assert.equal(readFileSync(fileA, "utf8"), bytesA);
    assert.deepEqual(readdirSync(runtimeDir).sort(), ["proj-a.json", "user.json"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
    rmSync(projC, { recursive: true, force: true });
  }
});
