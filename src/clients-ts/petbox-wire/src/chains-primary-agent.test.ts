// Scenario pin for card wire-chain-runtime-user-scope (§7/§9 of the owner's stand report):
// the PRIMARY agent (opencode's `default_agent`) is a first-class chain target.
//   - `orchestrator@opencode = chain:<id>` in roles.json reaches the chain runtime file
//     under the key `orchestrator` (the plugin strips the emitted `petbox-` prefix, so the
//     rendered `petbox-orchestrator.md` — the name `default_agent` must carry — is what
//     matches at runtime);
//   - the rendered primary-agent file carries the chain's FIRST candidate, like any worker;
//   - an atom profile's `orchestrator@opencode: chain:<id>` binding PREFERENCE is reported
//     with the exact adopt command (`model set orchestrator chain:<id> --agent opencode`) —
//     the profile itself never writes roles.json;
//   - `apply --roles=user` writes the machine-wide user.json even from an UNREGISTERED
//     directory (that is the "chains in any new folder" path), with the primary agent in it.
// Seam: the throwaway-HOME spawn pattern of chains-runtime-per-project.test.ts.
// Run: node --test src/chains-primary-agent.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const ENV_A = "PETBOX_PRIMARY_CHAIN_A_API_KEY";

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

function writeProfile(homeDir: string, name: string, manifest: Record<string, unknown>): void {
  const dir = join(homeDir, ".petbox", "profiles");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.json`),
    JSON.stringify({ name, version: "1", overrides: {}, bindings: {}, ...manifest }, null, 2),
    "utf8",
  );
}

/** A resolvable two-candidate chain: local-layer chain atom + both aliases mapped. */
function writeChainSources(homeDir: string): void {
  const petboxDir = join(homeDir, ".petbox");
  mkdirSync(join(petboxDir, "atoms"), { recursive: true });
  writeFileSync(
    join(petboxDir, "atoms", "atoms.json"),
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
    join(petboxDir, "model-aliases.json"),
    JSON.stringify({ a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" } }),
    "utf8",
  );
}

/** Bind `orchestrator@opencode` to a chain the way `model set orchestrator chain:fast --agent opencode` does. */
function bindOrchestratorToChain(homeDir: string, model: string): void {
  const rolesPath = join(homeDir, ".petbox", "roles.json");
  const doc = JSON.parse(readFileSync(rolesPath, "utf8")) as any;
  const profile = (doc.profiles[doc.activeProfile ?? "default"] ??= { agents: {} });
  const agents = (profile.agents ??= {});
  const opencode = (agents.opencode ??= { roles: {} });
  const roles = (opencode.roles ??= {});
  roles.orchestrator = { ...(roles.orchestrator ?? {}), model };
  writeFileSync(rolesPath, JSON.stringify(doc, null, 2), "utf8");
}

test("primary agent (orchestrator): chain binding reaches the runtime file and the rendered agent file; the profile preference prints the adopt command", async () => {
  const home = freshDir("petbox-primary-chain-home-");
  const projA = makeGitWorkingTree(freshDir("petbox-primary-chain-a-"));
  try {
    const petboxDir = join(home, ".petbox");
    mkdirSync(petboxDir, { recursive: true });
    writeFileSync(
      join(petboxDir, "projects.json"),
      JSON.stringify({ entries: [{ prefix: projA, project: "proj-a", envVar: ENV_A, baseUrl: "http://127.0.0.1:9" }] }, null, 2),
      "utf8",
    );
    writeFileSync(join(petboxDir, "keys.json"), JSON.stringify({ [ENV_A]: "fake-key" }), "utf8");
    writeChainSources(home);

    // Seed roles.json the way a real machine does, then bind the PRIMARY agent to the chain.
    await runWire(["apply", "--harness", "opencode", "--offline", "--roles=project"], home, projA);
    bindOrchestratorToChain(home, "chain:fast");

    const runA = await runWire(["apply", "--harness", "opencode", "--offline", "--roles=project"], home, projA);
    assert.equal(runA.status, WIRE_EXIT.ok, runA.out);
    assert.match(runA.out, /chain:fast for orchestrator@opencode — resolved/, `apply reports the primary-agent binding. Output:\n${runA.out}`);

    // 1) the runtime file carries the orchestrator under the key the plugin looks up
    const runtimeFile = join(petboxDir, "wire-chains", "proj-a.json");
    assert.ok(existsSync(runtimeFile), `project runtime file written. Output:\n${runA.out}`);
    const runtime = JSON.parse(readFileSync(runtimeFile, "utf8"));
    assert.deepEqual(runtime.agents.orchestrator, {
      chainId: "fast",
      triggers: ["user", "retry"],
      candidates: [
        { providerID: "prov", id: "m1", variant: "low" },
        { providerID: "prov", id: "m2" },
      ],
    });

    // 2) the rendered primary-agent file carries the chain's FIRST candidate
    const agentFile = join(projA, ".opencode", "agent", "petbox-orchestrator.md");
    assert.ok(existsSync(agentFile), `petbox-orchestrator.md rendered. Output:\n${runA.out}`);
    assert.match(readFileSync(agentFile, "utf8"), /^model: prov\/m1$/m, "the primary agent renders chain[0]");

    // 3) a profile binding preference for the primary agent is reported with the exact adopt
    //    command (a preference is never written by apply — roles.json stays the machine truth)
    writeProfile(home, "primary-chain", {
      atoms: { roles: ["orchestrator"], protocol: "off", delivery: ["roles"], mcp: [], chains: ["fast"] },
      bindings: { "orchestrator@opencode": "chain:fast" },
    });
    bindOrchestratorToChain(home, "prov/m1"); // roles.json currently disagrees with the preference
    const runP = await runWire(
      ["apply", "--harness", "opencode", "--offline", "--profile", "primary-chain"],
      home,
      projA,
    );
    assert.equal(runP.status, WIRE_EXIT.ok, runP.out);
    assert.match(
      runP.out,
      /binding preference orchestrator@opencode: profile wants 'chain:fast', roles\.json has 'prov\/m1' — NOT written/,
      `the primary-agent chain preference is reported, not written. Output:\n${runP.out}`,
    );
    assert.match(runP.out, /petbox-wire model set orchestrator chain:fast --agent opencode/, `the adopt command is named. Output:\n${runP.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
  }
});

test("user-scope fallback: apply --roles=user writes user.json with the primary agent from an UNREGISTERED directory", async () => {
  const home = freshDir("petbox-primary-userscope-home-");
  const projU = makeGitWorkingTree(freshDir("petbox-primary-userscope-dir-")); // NOT in projects.json
  try {
    const petboxDir = join(home, ".petbox");
    mkdirSync(petboxDir, { recursive: true });
    writeChainSources(home);
    // Seed roles.json from an in-memory machine that has never wired a project.
    await runWire(["apply", "--harness", "opencode", "--offline", "--roles=user"], home, projU);
    bindOrchestratorToChain(home, "chain:fast");

    const run = await runWire(["apply", "--harness", "opencode", "--offline", "--roles=user"], home, projU);
    assert.equal(run.status, WIRE_EXIT.ok, `user-scope apply in an unregistered dir stays ok. Output:\n${run.out}`);
    const userFile = join(petboxDir, "wire-chains", "user.json");
    assert.ok(existsSync(userFile), `user.json written from an unregistered directory. Output:\n${run.out}`);
    const runtime = JSON.parse(readFileSync(userFile, "utf8"));
    assert.deepEqual(
      runtime.agents.orchestrator.candidates,
      [{ providerID: "prov", id: "m1", variant: "low" }, { providerID: "prov", id: "m2" }],
      "the primary agent is in the machine-wide fallback runtime file",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projU, { recursive: true, force: true });
  }
});
