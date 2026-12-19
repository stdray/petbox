// End-to-end atom-profile apply tests (work: wire-atoms-profiles, phase 4):
//   - `apply --profile` delivers ONLY the selected roles/skills (filtering inside the
//     phase-3 components), protocol/mcp gated by the manifest;
//   - a missing REQUIRED atom refuses the pass (exit 1, nothing written);
//   - a missing OPTIONAL atom (transitive depends_on) warns and the apply continues;
//   - binding preferences are REPORTED against roles.json, never written (roles.json bytes
//     are the assertion surface);
//   - profile save/export/show/list CLI round-trip; doctor --profile gates exit 1.
//
// Seam: the same throwaway-HOME spawn pattern as apply-components.test.ts (async spawn +
// fake /api/auth/validate). Run: node --test src/apply-profile.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const ENV_VAR = "PETBOX_APPLY_PROFILE_TEST_API_KEY";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function runWire(
  args: string[],
  homeDir: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WIRE_TS, ...args], {
      cwd,
      env: {
        ...process.env,
        USERPROFILE: homeDir,
        HOME: homeDir,
        HOMEDRIVE: undefined,
        HOMEPATH: undefined,
        ...extraEnv,
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ out, status }));
  });
}

function writeRegistry(homeDir: string, projectDir: string, baseUrl: string): void {
  const petboxDir = join(homeDir, ".petbox");
  mkdirSync(petboxDir, { recursive: true });
  writeFileSync(
    join(petboxDir, "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: "profile-proj", envVar: ENV_VAR, baseUrl }] }, null, 2),
    "utf8",
  );
  writeFileSync(join(petboxDir, "keys.json"), JSON.stringify({ [ENV_VAR]: "fake-key-value" }), "utf8");
}

function writeProfile(homeDir: string, name: string, manifest: Record<string, unknown>): string {
  const dir = join(homeDir, ".petbox", "profiles");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify({ name, version: "1", overrides: {}, bindings: {}, ...manifest }, null, 2), "utf8");
  return path;
}

/** Fake PetBox answering only the workspace probe behind the skills refresh. */
async function startFakeServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if ((req.url ?? "").includes("/api/auth/validate")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ workspace: "ws-profile" }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function setupProject(home: string, project: string, baseUrl: string): void {
  writeRegistry(home, project, baseUrl);
}

test("apply --profile filters roles and skills inside their components", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  const server = await startFakeServer();
  try {
    setupProject(home, project, server.baseUrl);
    writeProfile(home, "filt", {
      atoms: {
        roles: ["worker"],
        skills: ["petbox-methodology"],
        chains: [],
        protocol: "off",
        delivery: ["roles", "skills", "gitignore"],
        mcp: [],
      },
    });
    // --roles=project: the machine default scope may be "user" (roles then render into the
    // harness user profiles under HOME) — these assertions are about the PROJECT tree.
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--roles=project", "--profile", "filt"], home, project);
    assert.equal(run.status, WIRE_EXIT.ok, run.out);
    assert.match(run.out, /atom role:worker — resolved/);

    // Only the selected role landed, on either surface.
    assert.ok(existsSync(join(project, ".claude", "agents", "petbox-worker.md")), run.out);
    assert.ok(!existsSync(join(project, ".claude", "agents", "petbox-orchestrator.md")));
    assert.ok(!existsSync(join(project, ".opencode", "agent", "petbox-orchestrator.md")));

    // Only the selected skill landed.
    assert.ok(existsSync(join(project, ".claude", "skills", "petbox-methodology", "SKILL.md")));
    assert.ok(!existsSync(join(project, ".claude", "skills", "petbox-write-economy", "SKILL.md")));
    assert.ok(!existsSync(join(project, ".claude", "skills", "petbox-profile-adoption", "SKILL.md")));
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("apply --profile with a missing REQUIRED atom refuses (exit 1) and writes nothing", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "ghosty", {
      atoms: { roles: ["ghost-role"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--profile", "ghosty"], home, project);
    assert.equal(run.status, WIRE_EXIT.hard, run.out);
    assert.match(run.out, /required atom\(s\) missing/);
    assert.match(run.out, /role:ghost-role/);
    assert.ok(!existsSync(join(project, ".claude", "agents", "petbox-worker.md")));
    assert.ok(!existsSync(join(project, ".claude", "agents")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("apply --profile with a missing OPTIONAL dependency warns and continues (exit 0)", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  const overlay = freshDir("petbox-wire-profile-overlay-");
  try {
    writeFileSync(
      join(overlay, "atoms.json"),
      JSON.stringify({
        // Phase 7: chain atoms must carry a valid payload; the missing-optional
        // behavior under test is its role:ghost-dep dependency, not the chain itself.
        atoms: [
          {
            id: "fast",
            kind: "chain",
            version: "1",
            cost: 0,
            payload: { candidates: [{ alias: "a" }] },
            depends_on: ["role:ghost-dep"],
          },
        ],
      }),
      "utf8",
    );
    writeProfile(home, "withchain", {
      atoms: { roles: ["worker"], chains: ["fast"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--profile", "withchain"], home, project, {
      PETBOX_OVERLAY_DIR: overlay,
    });
    assert.equal(run.status, WIRE_EXIT.ok, run.out);
    assert.match(run.out, /chain:fast — substituted/);
    assert.match(run.out, /missing-optional/);
    assert.match(run.out, /warn — optional atom role:ghost-dep is missing/);
    assert.ok(existsSync(join(project, ".claude", "agents", "petbox-worker.md")));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  }
});

test("profile refusal with --only protocol,roles delivers NOTHING machine-global (exit 1, no hooks, no shim)", async () => {
  // Reviewer P2-1: the protocol component is machine-global (global hooks + the opencode plugin
  // shim). With an atom profile it must not be delivered by a pass that hard-fails — otherwise a
  // refused apply would still have changed the machine. Fresh HOME, so absence is the assertion.
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "ghost-protocol", {
      atoms: { roles: ["worker", "ghost-role"], protocol: "full", delivery: ["roles", "protocol"], mcp: [] },
    });
    const run = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--only", "protocol,roles", "--profile", "ghost-protocol"],
      home,
      project,
    );
    assert.equal(run.status, WIRE_EXIT.hard, run.out);
    assert.match(run.out, /required atom\(s\) missing/);
    assert.match(run.out, /role:ghost-role/);
    assert.match(run.out, /protocol component skipped — the atom-profile pass hard-failed/);

    assert.ok(!existsSync(join(home, ".claude", "settings.json")), "no global hooks merged");
    assert.ok(
      !existsSync(join(home, ".config", "opencode", "plugins", "petbox.ts")),
      "no opencode plugin shim written",
    );
    assert.ok(!existsSync(join(project, ".claude", "agents", "petbox-worker.md")), "no role file either");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("a PRESENT-but-broken catalog layer fails apply --profile loudly (exit 1)", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  const overlay = freshDir("petbox-wire-profile-overlay-");
  try {
    writeFileSync(join(overlay, "atoms.json"), "{definitely not json", "utf8");
    writeProfile(home, "workeronly", {
      atoms: { roles: ["worker"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--profile", "workeronly"], home, project, {
      PETBOX_OVERLAY_DIR: overlay,
    });
    assert.equal(run.status, WIRE_EXIT.hard, run.out);
    assert.match(run.out, /is not valid JSON/);
    assert.ok(!existsSync(join(project, ".claude", "agents", "petbox-worker.md")));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  }
});

test("binding preferences are reported, never written: roles.json bytes are invariant across apply --profile", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    // Seed roles.json the way a real machine would (apply's own seeder: worker@claude-code=sonnet).
    const seed = await runWire(["apply", "--harness", "claude-code,opencode", "--offline"], home, project);
    assert.equal(seed.status, WIRE_EXIT.ok, seed.out);
    const rolesPath = join(home, ".petbox", "roles.json");
    const before = readFileSync(rolesPath, "utf8");
    assert.match(before, /"worker": \{[^}]*"model": "sonnet"/s);

    writeProfile(home, "pref", {
      atoms: { roles: ["worker"], protocol: "off", delivery: ["roles"], mcp: [] },
      bindings: { "worker@claude-code": "opus", "worker@opencode": "vendor/preferred-1" },
    });
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--profile", "pref"], home, project);
    assert.equal(run.status, WIRE_EXIT.ok, run.out);
    assert.match(run.out, /binding preference worker@claude-code: profile wants 'opus', roles\.json has 'sonnet' — NOT written/);
    assert.match(run.out, /petbox-wire model set worker opus --agent claude-code/);
    assert.match(run.out, /binding preference worker@opencode: profile wants 'vendor\/preferred-1', roles\.json has \(unbound\) — NOT written/);
    // The cc/opencode bindings survived untouched — byte for byte.
    assert.equal(readFileSync(rolesPath, "utf8"), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("deselected skills are reported as LEFT IN PLACE, never swept by a profile apply", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    // A leftover from an earlier, unfiltered apply: files on disk the new profile does not
    // select. Written by hand so the test does not depend on a server probe to seed them.
    const leftoverDir = join(project, ".claude", "skills", "petbox-write-economy");
    mkdirSync(leftoverDir, { recursive: true });
    const leftoverPath = join(leftoverDir, "SKILL.md");
    writeFileSync(leftoverPath, "# leftover from an earlier apply\n", "utf8");
    const keptPath = readFileSync(leftoverPath, "utf8");

    writeProfile(home, "oneskill", {
      atoms: { roles: ["worker"], skills: ["petbox-methodology"], protocol: "off", delivery: ["skills"], mcp: [] },
    });
    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--profile", "oneskill"], home, project);
    assert.equal(run.status, WIRE_EXIT.ok, run.out);
    assert.match(run.out, /does not select \d+ still-present skill director/);
    assert.match(run.out, /LEFT IN PLACE \(a profile apply never sweeps\)/);
    assert.match(run.out, /petbox-write-economy/);
    // Not swept: the file is still there, byte-identical.
    assert.equal(readFileSync(leftoverPath, "utf8"), keptPath);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("profile save/export/show/list round-trip through the CLI", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    const seed = await runWire(["apply", "--harness", "claude-code,opencode", "--offline"], home, project);
    assert.equal(seed.status, WIRE_EXIT.ok, seed.out);

    const save = await runWire(
      ["profile", "save", "demo", "--roles", "worker,orchestrator", "--skills", "petbox-methodology,petbox"],
      home,
      project,
    );
    assert.equal(save.status, 0, save.out);
    const savedPath = join(home, ".petbox", "profiles", "demo.json");
    assert.ok(existsSync(savedPath));
    const saved = JSON.parse(readFileSync(savedPath, "utf8")) as {
      name: string;
      atoms: { roles: string[]; skills: string[]; protocol: string };
      bindings: Record<string, string>;
    };
    assert.deepEqual(saved.atoms.roles, ["worker", "orchestrator"]);
    assert.deepEqual(saved.atoms.skills, ["petbox-methodology", "petbox"]);
    // Bindings snapshot: the seeded cc bindings were photographed as preferences.
    assert.equal(saved.bindings["worker@claude-code"], "sonnet");
    assert.equal(saved.bindings["orchestrator@claude-code"], "opus");

    const exported = await runWire(["profile", "export", "demo"], home, project);
    assert.equal(exported.status, 0, exported.out);
    assert.deepEqual(JSON.parse(exported.out), saved, "export prints exactly the saved manifest");

    const shown = await runWire(["profile", "show", "demo"], home, project);
    assert.equal(shown.status, 0, shown.out);
    assert.match(shown.out, /atom role:worker — resolved/);
    assert.match(shown.out, /atom skill:petbox-methodology — resolved/);

    const listed = await runWire(["profile", "list"], home, project);
    assert.equal(listed.status, 0, listed.out);
    assert.match(listed.out, /demo — atom profile \(local,/);
    assert.match(listed.out, /roles\.json binding profiles/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("doctor --profile with a missing required atom exits 1; a resolvable profile exits 0", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "ghosty", {
      atoms: { roles: ["ghost-role"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    writeProfile(home, "okprof", {
      atoms: { roles: ["worker"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const bad = await runWire(["doctor", "--offline", "--profile", "ghosty"], home, project);
    assert.equal(bad.status, WIRE_EXIT.hard, bad.out);
    assert.match(bad.out, /atom role:ghost-role — missing-required/);

    const good = await runWire(["doctor", "--offline", "--profile", "okprof"], home, project);
    assert.equal(good.status, WIRE_EXIT.ok, good.out);
    assert.match(good.out, /atom role:worker — resolved/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// card wire-profile-declares-roles §11/§12: a profile's `atoms.roles` is the COMPLETE role list.
//
// Before this, `apply --profile` filtered the RENDERED artifacts but the default-binding seed
// (`seedMissingRoleBindings`, roles.ts) still filled a brand-new roles.json with all five kit
// defaults — so a profile declaring [orchestrator, worker] also received bindings for `reserve`,
// `explore` and `worker-highstakes`, and the owner had to retire them by hand.
// ---------------------------------------------------------------------------------------------

test("a profile declaring its role list receives ONLY those roles: no extra artifacts, no extra role bindings", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "twoonly", {
      atoms: { roles: ["orchestrator", "worker"], protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const run = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--profile", "twoonly"],
      home,
      project,
    );
    assert.equal(run.status, WIRE_EXIT.ok, run.out);

    // Artifacts: exactly the two declared roles, on every rendered harness.
    assert.ok(existsSync(join(project, ".claude", "agents", "petbox-orchestrator.md")), run.out);
    assert.ok(existsSync(join(project, ".claude", "agents", "petbox-worker.md")), run.out);
    for (const extra of ["explore", "reserve", "worker-highstakes"]) {
      assert.ok(
        !existsSync(join(project, ".claude", "agents", `petbox-${extra}.md`)),
        `claude-code artifact for an undeclared role '${extra}' must not be created`,
      );
      assert.ok(
        !existsSync(join(project, ".opencode", "agent", `petbox-${extra}.md`)),
        `opencode artifact for an undeclared role '${extra}' must not be created`,
      );
    }

    // Name-collision guard (card §12): kit roles are emitted in the `petbox-` namespace, so no
    // artifact ever lands on a harness's OWN agent name (Claude Code ships a built-in
    // `Explore`/`explore`; a bare `explore.md` would shadow it). The guard is the namespace
    // itself (`emittedRoleName`, agent-definition.ts) — pinned here on the delivered tree.
    for (const role of ["orchestrator", "worker", "explore", "reserve", "worker-highstakes"]) {
      assert.ok(
        !existsSync(join(project, ".claude", "agents", `${role}.md`)),
        `a bare '${role}.md' must never be emitted — only the petbox- namespaced file`,
      );
    }

    // roles.json: the seed filled in ONLY the declared roles for the absent harness.
    const rolesFilePath = join(home, ".petbox", "roles.json");
    const rolesJson = JSON.parse(readFileSync(rolesFilePath, "utf8")) as {
      profiles: Record<string, { agents: Record<string, { roles: Record<string, unknown> }> }>;
    };
    const ccRoles = Object.keys(rolesJson.profiles["default"]?.agents["claude-code"]?.roles ?? {}).sort();
    assert.deepEqual(ccRoles, ["orchestrator", "worker"]);

    // And the skip is LOUD, never silent: the run names every kit default it did not seed.
    assert.match(run.out, /only those roles may be seeded/);
    assert.match(
      run.out,
      /skipped kit default\(s\) the profile does not declare: worker-highstakes, explore, reserve/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("a profile with NO atoms.roles leaves the kit's full default role seed untouched (behaviour unchanged)", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "nofilter", {
      atoms: { protocol: "off", delivery: ["roles"], mcp: [] },
    });
    const run = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--profile", "nofilter"],
      home,
      project,
    );
    assert.equal(run.status, WIRE_EXIT.ok, run.out);

    const rolesFilePath = join(home, ".petbox", "roles.json");
    const rolesJson = JSON.parse(readFileSync(rolesFilePath, "utf8")) as {
      profiles: Record<string, { agents: Record<string, { roles: Record<string, unknown> }> }>;
    };
    const ccRoles = Object.keys(rolesJson.profiles["default"]?.agents["claude-code"]?.roles ?? {}).sort();
    assert.deepEqual(ccRoles, ["explore", "orchestrator", "reserve", "worker", "worker-highstakes"]);
    assert.ok(!/only those roles may be seeded/.test(run.out), "no restriction is claimed when none applies");
    // Every kit role still lands as an artifact.
    for (const role of ["orchestrator", "worker", "worker-highstakes", "reserve", "explore"]) {
      assert.ok(existsSync(join(project, ".claude", "agents", `petbox-${role}.md`)), `artifact for ${role}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("profile hard-fail with --only agents-user: the skip line names agents-user (never a component nobody selected) and the summary says skipped", async () => {
  const home = freshDir("petbox-wire-profile-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-profile-proj-"));
  try {
    writeProfile(home, "ghost-layer", {
      atoms: { roles: ["ghost-role"], protocol: "off", delivery: ["agents-user"], mcp: [] },
    });
    const run = await runWire(
      ["apply", "--harness", "claude-code", "--offline", "--only", "agents-user", "--profile", "ghost-layer"],
      home,
      project,
    );
    assert.equal(run.status, WIRE_EXIT.hard, run.out);
    assert.match(run.out, /required atom\(s\) missing/);
    // The component that WAS selected is reported as skipped — named, not silent.
    assert.match(run.out, /apply: agents-user component skipped — the atom-profile pass hard-failed/);
    // …and the one nobody selected is not mentioned at all (review P2: the old line always said
    // "protocol component skipped", even for a run whose selection never contained protocol).
    assert.ok(
      !/protocol component skipped/.test(run.out),
      `no skip line for a component that was never selected:\n${run.out}`,
    );
    // The summary carries the agents-user status instead of claiming a delivery: skipped.
    assert.match(run.out, /agents-user=skipped/);
    assert.ok(!/agents-user=delivered/.test(run.out), run.out);
    // The skipped component never ran: the failure is the profile gate's, not a missing source.
    assert.ok(!/no user-layer source found/.test(run.out), run.out);
    assert.equal(existsSync(join(home, ".petbox", "agents")), false, "nothing was materialized");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
