// End-to-end tests for apply delivery-component selection (work: wire-apply-granularity):
//   - PARITY: a flag-less apply and an explicit `--only roles,skills,gitignore` apply produce
//     byte-identical project trees (the no-flags contract — protocol/mcp stay out by default).
//   - SELECTION: --only roles writes no skills/MCP/gitignore; --only skills writes no roles;
//     --only mcp / --only protocol deliver their wire steps and nothing else.
//   - DRY-RUN: writes nothing anywhere (project tree, global hooks/shim, stable kit copy)
//     and prints the per-component preview with prices.
//   - REFUSAL: unknown component and empty selection exit 2 naming the valid set.
//   - DOCTOR prints the component registry with prices.
//
// Seam: the same throwaway-HOME spawn pattern as apply-skills-skip.test.ts. Online cases use
// an async spawn so this process can answer the fake /api/auth/validate probe (spawnSync
// would deadlock it). --offline wherever the workspace probe is not the point.
//
// Run: node --test src/apply-components.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const ENV_VAR = "PETBOX_APPLY_COMPONENTS_TEST_API_KEY";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function runWire(args: string[], homeDir: string, cwd: string): Promise<{ out: string; status: number | null }> {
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

function writeRegistry(homeDir: string, projectDir: string, baseUrl: string): void {
  const petboxDir = join(homeDir, ".petbox");
  mkdirSync(petboxDir, { recursive: true });
  writeFileSync(
    join(petboxDir, "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: "components-proj", envVar: ENV_VAR, baseUrl }] }, null, 2),
    "utf8",
  );
  writeFileSync(join(petboxDir, "keys.json"), JSON.stringify({ [ENV_VAR]: "fake-key-value" }, null, 2), "utf8");
}

/** Fake PetBox answering only the workspace probe behind the skills refresh. */
async function startFakeServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if ((req.url ?? "").includes("/api/auth/validate")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ workspace: "ws-components" }));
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

/** Project-relative file tree (posix keys), .git excluded — the parity comparison surface. */
function projectTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      if (rel === "" && name === ".git") continue;
      const abs = join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      if (statSync(abs).isDirectory()) walk(abs, childRel);
      else out.set(childRel, readFileSync(abs, "utf8"));
    }
  };
  walk(root, "");
  return out;
}

const BERTH: Array<{ homeDir: string; projectDir: string }> = [];
function berth(prefix: string): { homeDir: string; projectDir: string } {
  const b = { homeDir: freshDir(`petbox-comp-home-${prefix}-`), projectDir: makeGitWorkingTree(freshDir(`petbox-comp-proj-${prefix}-`)) };
  BERTH.push(b);
  return b;
}

test("PARITY: apply without --only (explicit --harness; a bare apply is now exit 2) == explicit --only roles,skills,gitignore (byte-identical trees, no MCP/protocol)", async () => {
  const fake = await startFakeServer();
  const a = berth("parity-a");
  const b = berth("parity-b");
  try {
    writeRegistry(a.homeDir, a.projectDir, fake.baseUrl);
    writeRegistry(b.homeDir, b.projectDir, fake.baseUrl);

    const plain = await runWire(["apply", "--harness", "claude-code,opencode", "--roles=project"], a.homeDir, a.projectDir);
    assert.equal(plain.status, WIRE_EXIT.ok, `no---only apply must succeed:\n${plain.out}`);
    const explicit = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--roles=project", "--only", "roles,skills,gitignore"],
      b.homeDir,
      b.projectDir,
    );
    assert.equal(explicit.status, WIRE_EXIT.ok, `explicit-defaults apply must succeed:\n${explicit.out}`);

    const treeA = projectTree(a.projectDir);
    const treeB = projectTree(b.projectDir);
    assert.deepEqual(
      [...treeA.keys()].sort(),
      [...treeB.keys()].sort(),
      "no---only and explicit-default applies must write the same file set",
    );
    for (const [rel, content] of treeA) {
      assert.equal(treeB.get(rel), content, `file ${rel} must be byte-identical between the two runs`);
    }
    // The shared tree is the real deliverable, on both harness surfaces — and nothing more.
    assert.ok(treeA.has(".claude/agents/petbox-worker.md"), "claude-code role artifact");
    assert.ok(treeA.has(".opencode/agent/petbox-worker.md"), "opencode role artifact");
    assert.ok(treeA.has(".claude/skills/petbox-methodology/SKILL.md"), "skill file");
    assert.ok(treeA.has(".gitignore"), "managed gitignore block");
    assert.ok(!treeA.has(".mcp.json"), "plain apply never registers MCP");
    assert.ok(!treeA.has(".opencode/opencode.json"), "plain apply never registers MCP (opencode)");
  } finally {
    await fake.close();
    for (const x of BERTH.splice(0)) {
      rmSync(x.homeDir, { recursive: true, force: true });
      rmSync(x.projectDir, { recursive: true, force: true });
    }
  }
});

test("SELECTION: --only roles writes role artifacts on both surfaces and no skills/MCP/gitignore", async () => {
  const { homeDir, projectDir } = berth("only-roles");
  try {
    const { out, status } = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--only", "roles"], homeDir, projectDir);
    assert.equal(status, WIRE_EXIT.ok, out);
    const tree = projectTree(projectDir);
    assert.ok(tree.has(".claude/agents/petbox-worker.md"));
    assert.ok(tree.has(".opencode/agent/petbox-worker.md"));
    assert.ok(![...tree.keys()].some((p) => p.includes(".claude/skills/")), `no skill files:\n${[...tree.keys()].join("\n")}`);
    assert.ok(!tree.has(".mcp.json") && !tree.has(".opencode/opencode.json"), "no MCP registration");
    assert.ok(!tree.has(".gitignore"), "gitignore is its own component — not selected, not written");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("SELECTION: --only skills writes skills and no roles/MCP/gitignore", async () => {
  const fake = await startFakeServer();
  const { homeDir, projectDir } = berth("only-skills");
  try {
    writeRegistry(homeDir, projectDir, fake.baseUrl);
    const { out, status } = await runWire(["apply", "--harness", "claude-code,opencode", "--roles=project", "--only", "skills"], homeDir, projectDir);
    assert.equal(status, WIRE_EXIT.ok, out);
    const tree = projectTree(projectDir);
    assert.ok(tree.has(".claude/skills/petbox-methodology/SKILL.md"), "skill written");
    assert.ok(![...tree.keys()].some((p) => p.includes("/agents/") || p.includes("/agent/")), `no role artifacts:\n${[...tree.keys()].join("\n")}`);
    assert.ok(!tree.has(".mcp.json") && !tree.has(".opencode/opencode.json"), "no MCP registration");
    assert.ok(!tree.has(".gitignore"));
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("SELECTION: --only mcp registers petbox MCP for both harnesses and nothing else", async () => {
  const fake = await startFakeServer();
  const { homeDir, projectDir } = berth("only-mcp");
  try {
    writeRegistry(homeDir, projectDir, fake.baseUrl);
    const { out, status } = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--only", "mcp"], homeDir, projectDir);
    assert.equal(status, WIRE_EXIT.ok, out);
    const tree = projectTree(projectDir);
    const cc = tree.get(".mcp.json") ?? "";
    const oc = tree.get(".opencode/opencode.json") ?? "";
    assert.match(cc, /"petbox"/);
    assert.ok(cc.includes(ENV_VAR), "cc entry references the project's env var by name, never a key");
    assert.match(oc, /"petbox"/);
    assert.ok(oc.includes(ENV_VAR));
    assert.ok(!tree.has(".claude/agents/petbox-worker.md"), "no roles");
    assert.ok(!tree.has(".claude/skills/petbox-methodology/SKILL.md"), "no skills");
    assert.ok(!tree.has(".gitignore"), "no gitignore");
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("SELECTION: --only protocol installs the global injection path and touches no project file", async () => {
  const { homeDir, projectDir } = berth("only-protocol");
  try {
    const { out, status } = await runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--only", "protocol"], homeDir, projectDir);
    assert.equal(status, WIRE_EXIT.ok, out);
    assert.ok(existsSync(join(homeDir, ".config", "opencode", "plugins", "petbox.ts")), "opencode plugin shim written");
    assert.ok(existsSync(join(homeDir, ".petbox", "wire", "opencode-plugin.ts")), "stable kit copy refreshed first");
    const settings = readFileSync(join(homeDir, ".claude", "settings.json"), "utf8");
    assert.ok(settings.includes("pull-memory.ts"), "SessionStart hook merged into cc settings");
    assert.equal(projectTree(projectDir).size, 0, "protocol is machine-global — the project stays untouched");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("SELECTION: --except roles (defaults minus roles) writes skills+gitignore, no roles", async () => {
  const fake = await startFakeServer();
  const { homeDir, projectDir } = berth("except-roles");
  try {
    writeRegistry(homeDir, projectDir, fake.baseUrl);
    const { out, status } = await runWire(["apply", "--harness", "claude-code,opencode", "--roles=project", "--except", "roles"], homeDir, projectDir);
    assert.equal(status, WIRE_EXIT.ok, out);
    const tree = projectTree(projectDir);
    assert.ok(tree.has(".claude/skills/petbox-methodology/SKILL.md"));
    assert.ok(tree.has(".gitignore"));
    assert.ok(!tree.has(".claude/agents/petbox-worker.md") && !tree.has(".opencode/agent/petbox-worker.md"));
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("DRY-RUN: --only roles,skills,mcp,protocol --dry-run writes nothing and prints the component preview", async () => {
  const fake = await startFakeServer();
  const { homeDir, projectDir } = berth("dry-run");
  try {
    writeRegistry(homeDir, projectDir, fake.baseUrl);
    const { out, status } = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--roles=project", "--only", "roles,skills,mcp,protocol", "--dry-run"],
      homeDir,
      projectDir,
    );
    assert.equal(status, WIRE_EXIT.ok, out);
    // The proof: the project tree is empty and no global artifact appeared in the fake home.
    // (The pre-existing default-binding SEED may write ~/.petbox/roles.json — that roster
    // bootstrap predates component selection and is not a delivery artifact; see wire.ts.)
    assert.equal(projectTree(projectDir).size, 0, `dry-run must not write project files:\n${[...projectTree(projectDir).keys()].join("\n")}`);
    assert.ok(!existsSync(join(homeDir, ".config", "opencode", "plugins", "petbox.ts")), "no plugin shim");
    assert.ok(!existsSync(join(homeDir, ".claude", "settings.json")), "no hooks merged");
    assert.ok(!existsSync(join(homeDir, ".petbox", "wire")), "no stable kit copy");
    // The preview: per component, with harness split and prices.
    assert.match(out, /component preview \(dry run — nothing written\)/);
    assert.match(out, /roles: \d+ file outcome\(s\) \(claude-code=\d+/);
    assert.match(out, /skills: \d+ file outcome\(s\)/);
    assert.match(out, /mcp: \d+ config file\(s\)/);
    assert.match(out, /protocol: machine-global/);
    assert.match(out, /total one-time delivery ~\d+ tok \(roles\+skills\+mcp written once/);
    assert.match(out, /gitignore excluded — runtime price 0/);
    assert.match(out, /protocol excluded — recurring/);
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("REFUSAL: unknown component and empty selection exit 2 naming the valid components", async () => {
  const { homeDir, projectDir } = berth("refusals");
  try {
    const unknown = await runWire(["apply", "--harness", "claude-code,opencode", "--only", "roles,bogus"], homeDir, projectDir);
    assert.equal(unknown.status, WIRE_EXIT.usage, unknown.out);
    assert.match(unknown.out, /bogus/);
    for (const id of ["roles", "skills", "protocol", "mcp", "gitignore"]) {
      assert.ok(unknown.out.includes(id), `refusal must list '${id}':\n${unknown.out.slice(0, 800)}`);
    }
    assert.equal(projectTree(projectDir).size, 0, "a refused selection writes nothing");

    const empty = await runWire(["apply", "--harness", "claude-code,opencode", "--only", "roles", "--except", "roles"], homeDir, projectDir);
    assert.equal(empty.status, WIRE_EXIT.usage, empty.out);
    assert.match(empty.out, /selection is empty/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// Reviewer P3b (1): --only mcp on an UNREGISTERED project cannot deliver (the env-var
// name comes from the registry) — that must be a loud INCOMPLETE (exit 4), never a silent
// skip that exits 0 looking like success.
test("SELECTION: --only mcp on an unregistered project exits INCOMPLETE (4), writes no MCP config", async () => {
  const { homeDir, projectDir } = berth("only-mcp-unregistered");
  try {
    // Deliberately NO registry entry for this project (no writeRegistry call).
    const { out, status } = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", "--only", "mcp"],
      homeDir,
      projectDir,
    );
    assert.equal(status, WIRE_EXIT.incomplete, `explicitly-requested mcp that cannot run must be exit 4:\n${out}`);
    assert.match(out, /INCOMPLETE/);
    assert.match(out, /mcp registration did not run/);
    assert.match(out, /"mcpSkipped":\{"reason":|"mcpSkipped":"/);
    const tree = projectTree(projectDir);
    assert.ok(!tree.has(".mcp.json") && !tree.has(".opencode/opencode.json"), "no MCP config written");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// Reviewer P3b (2): protocol is machine-global — under `apply --all` over several
// registered projects it must run ONCE, not once per project. Observable: the step-8
// shim-write log line appears exactly once in the whole run's output.
test("SELECTION: --only protocol under apply --all runs exactly once across projects", async () => {
  const homeDir = freshDir("petbox-comp-home-all-protocol-");
  const projA = makeGitWorkingTree(freshDir("petbox-comp-proj-allproto-a-"));
  const projB = makeGitWorkingTree(freshDir("petbox-comp-proj-allproto-b-"));
  try {
    mkdirSync(join(homeDir, ".petbox"), { recursive: true });
    writeFileSync(
      join(homeDir, ".petbox", "projects.json"),
      JSON.stringify({
        entries: [
          { prefix: projA, project: "allproto-a", envVar: ENV_VAR, baseUrl: "http://127.0.0.1:1" },
          { prefix: projB, project: "allproto-b", envVar: ENV_VAR, baseUrl: "http://127.0.0.1:1" },
        ],
      }, null, 2),
      "utf8",
    );
    const { out, status } = await runWire(
      ["apply", "--harness", "claude-code,opencode", "--all", "--offline", "--roles=project", "--only", "protocol"],
      homeDir,
      projA,
    );
    assert.equal(status, WIRE_EXIT.ok, out);
    const shimWrites = out.split("wrote global opencode plugin shim").length - 1;
    assert.equal(shimWrites, 1, `protocol step must run exactly once for the whole sweep:\n${out}`);
    const protocolRuns = out.split("apply [protocol]: global hooks").length - 1;
    assert.equal(protocolRuns, 1, `the [protocol] pass must log exactly once:\n${out}`);
    assert.ok(existsSync(join(homeDir, ".config", "opencode", "plugins", "petbox.ts")), "shim installed");
    assert.equal(projectTree(projA).size, 0, "no per-project files from a protocol-only sweep");
    assert.equal(projectTree(projB).size, 0, "no per-project files from a protocol-only sweep");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
  }
});

test("DOCTOR: prints every delivery component with its price, offline", async () => {
  const { homeDir, projectDir } = berth("doctor");
  try {
    const { out } = await runWire(["doctor", "--offline"], homeDir, projectDir);
    for (const id of ["roles", "skills", "protocol", "mcp", "gitignore"]) {
      assert.ok(out.includes(`component ${id}`), `doctor must list component '${id}':\n${out.slice(0, 1200)}`);
    }
    assert.match(out, /component protocol — .*~\d+ tok/);
    assert.match(out, /component skills — .*~\d+ tok/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
