// Cards wire-minimal-default-pi-target + wire-harness-required-pi-force (+ skillsScope
// addon): --harness is REQUIRED on wire/apply (bare wire is now an exit-2 usage error, not
// the old minimal default), the selected harnesses scope MCP + delivery, pi delivery is
// gated on --force (MCP-only registration is not), and the skills-scope matrix
// (user/project/both × generic/project-scoped).
//
// Run: node --test src/wire-minimal-pi.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { WIRE_EXIT } from "./wire-exit.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import {
  agentFilesDir,
  PI_TARGET_WARNINGS,
  piPreloadSkillIds,
  planApply,
  renderPiAgentMarkdown,
} from "./apply-artifacts.ts";
import { userAgentFilesDir } from "./role-scope.ts";
import { harnessCapabilities } from "./harness-capabilities.ts";
import {
  kitSkillIsProjectScoped,
  PROJECT_SKILLS,
  skillIsProjectScoped,
  writeSkillFiles,
} from "./skill-files.ts";
import { validateAtomProfile, defaultAtomProfile } from "./atom-profile.ts";
import type { AgentDefinition } from "./agent-definition.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const TEMPLATES_ROOT = join(dirname(fileURLToPath(import.meta.url)), "templates");
const PROJECT = "wire-minimal-proj";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function sandboxEnv(homeDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    USERPROFILE: homeDir,
    HOME: homeDir,
    HOMEDRIVE: "",
    HOMEPATH: "",
    ...extra,
  };
}

// ---- fake server (same seam as wire-full-exit-step11.test.ts) --------------------------------

type Fake = { baseUrl: string; close: () => Promise<void> };

function startFakeServer(): Promise<Fake> {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? "";
    if (url.includes("/api/auth/validate")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ project: PROJECT, workspace: "minimal-ws" }));
      return;
    }
    if (url.includes("wire-smoke")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sessionId: "s1", version: 1, messageCount: 1 }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  };
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

type Run = { stdout: string; stderr: string; status: number | null; out: string };

async function runWire(fake: Fake, homeDir: string, projectDir: string, extraArgs: string[]): Promise<Run> {
  const run = await new Promise<Run>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [WIRE_TS, projectDir, PROJECT, "--key", "fake-key-value", ...extraArgs],
      {
        cwd: projectDir,
        env: sandboxEnv(homeDir, { PETBOX_WIRE_TEST_LOOPBACK_BASE_URL: fake.baseUrl }),
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ stdout, stderr, status, out: stdout + stderr }));
  });
  return run;
}

function pinProjectScope(homeDir: string): void {
  mkdirSync(join(homeDir, ".petbox"), { recursive: true });
  writeFileSync(
    join(homeDir, ".petbox", "wire.json"),
    JSON.stringify({ roleScope: "project" }, null, 2) + "\n",
    "utf8",
  );
}

async function scenario(
  extraArgs: string[],
  prepare: (dirs: { homeDir: string; projectDir: string }) => void = () => {},
): Promise<{ run: Run; homeDir: string; projectDir: string; cleanup: () => void }> {
  const fake = await startFakeServer();
  const homeDir = freshDir("petbox-minimal-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-minimal-proj-"));
  try {
    prepare({ homeDir, projectDir });
    const run = await runWire(fake, homeDir, projectDir, extraArgs);
    return {
      run,
      homeDir,
      projectDir,
      cleanup: () => {
        void fake.close();
        rmSync(homeDir, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await fake.close();
    throw e;
  }
}

// ---- A: bare wire is a usage ERROR (card wire-harness-required-pi-force) -------------------
// The old minimal default is GONE: a bare wire (and a --profile-only wire — a profile is
// not a harness choice) exits 2 in arg parsing, before any network step or write. The
// message names the valid harnesses, the --harness format and a copy-pasteable example —
// and carries NO `next:` hint (a refusal is one short error line; owner addition).

test("bare wire (no --harness): exit 2 naming the valid harnesses, NOTHING written; --profile alone does not satisfy it either", async () => {
  for (const extraArgs of [[], ["--profile", "whatever"]]) {
    const w = await scenario(extraArgs);
    try {
      assert.equal(w.run.status, WIRE_EXIT.usage, `bare wire must exit 2. Full output:\n${w.run.out}`);
      assert.match(w.run.out, /--harness is required/);
      assert.match(w.run.out, /valid harnesses: claude-code, opencode, pi/);
      assert.doesNotMatch(w.run.out, /next: in your harness say/, "the no-harness refusal carries NO next-step hint (owner addition: next: before an error is noise)");
      assert.doesNotMatch(w.run.out, /petbox-profile-adoption/, "the refusal does not point at the adoption skill either — one error line only");
      assert.match(w.run.out, /comma-separated or repeat the flag/, "the refusal spells out the --harness format");
      assert.match(w.run.out, /example: petbox-wire \. llama-tooling --harness claude-code,opencode --env PETBOX_LLAMA_TOOLING_API_KEY/, "the refusal ends with a copy-pasteable wire example");
      // UX fix: the refusal is SHORT — the error is the LAST stderr line, no usage dump.
      const errLines = w.run.stderr.split("\n").filter((l) => l.trim().length > 0);
      assert.ok(errLines.length < 15, `refusal must be short (<15 stderr lines), got ${errLines.length}:\n${w.run.stderr}`);
      assert.match(errLines[errLines.length - 1] ?? "", /--harness is required/, "the error is the LAST stderr line");
      assert.match(errLines[errLines.length - 1] ?? "", /full help: petbox-wire --help/, "the last line points at --help");
      assert.doesNotMatch(w.run.stderr, /npx petbox-wire profile derive|model reset  Give one role/, "no full-usage banner on an expected refusal");
      // Nothing written: no registry, no key store, no MCP, no hooks, no delivery.
      assert.equal(existsSync(join(w.homeDir, ".petbox", "projects.json")), false, "no registry entry");
      assert.equal(existsSync(join(w.homeDir, ".petbox", "keys.json")), false, "no key persisted");
      assert.equal(existsSync(join(w.projectDir, ".mcp.json")), false, "no claude-code MCP");
      assert.equal(existsSync(join(w.projectDir, ".opencode", "opencode.json")), false, "no opencode MCP");
      assert.equal(existsSync(join(w.projectDir, ".pi", "mcp.json")), false, "no pi MCP");
      assert.equal(existsSync(join(w.homeDir, ".claude", "settings.json")), false, "no global hooks");
      assert.equal(existsSync(join(w.projectDir, ".claude", "agents")), false, "no roles");
      assert.equal(existsSync(join(w.homeDir, ".claude", "skills")), false, "no skills");
    } finally {
      w.cleanup();
    }
  }
});

// Pi gate on wire: naming pi in --harness without --force refuses the WHOLE run (exit 2,
// requirements listed, nothing written); with --force the pi delivery proceeds as before.
test("wire --harness pi without --force: exit 2 listing the author-config requirements, nothing written; with --force pi delivers", async () => {
  const refused = await scenario(["--harness", "pi"]);
  try {
    assert.equal(refused.run.status, WIRE_EXIT.usage, `ungated pi wire must exit 2. Full output:\n${refused.run.out}`);
    assert.match(refused.run.out, /pi delivery REFUSED/);
    assert.match(refused.run.out, /--force/);
    // UX fix: pi refusal is the short form too — requirements listed, error last.
    const piErrLines = refused.run.stderr.split("\n").filter((l) => l.trim().length > 0);
    assert.ok(piErrLines.length < 15, `pi refusal must stay short, got ${piErrLines.length} lines:\n${refused.run.stderr}`);
    assert.match(piErrLines[piErrLines.length - 1] ?? "", /--force/, "pi refusal ends with the --force instruction");
    assert.match(piErrLines[piErrLines.length - 1] ?? "", /full help: petbox-wire --help/, "pi refusal ends with the help pointer");
    assert.doesNotMatch(refused.run.stderr, /npx petbox-wire profile derive/, "no usage banner on the pi refusal");
    for (const warning of PI_TARGET_WARNINGS) {
      assert.ok(refused.run.out.includes(warning), `refusal must list the requirement: ${warning}`);
    }
    assert.equal(existsSync(join(refused.homeDir, ".petbox", "projects.json")), false, "no registry entry");
    assert.equal(existsSync(join(refused.homeDir, ".petbox", "keys.json")), false, "no key persisted");
    assert.equal(existsSync(join(refused.projectDir, ".pi", "mcp.json")), false, "no pi MCP");
    assert.equal(existsSync(join(refused.projectDir, ".pi", "agents")), false, "no pi roles");
  } finally {
    refused.cleanup();
  }
  const forced = await scenario(["--harness", "pi", "--force"], ({ homeDir }) => pinProjectScope(homeDir));
  try {
    assert.equal(forced.run.status, WIRE_EXIT.ok, `forced pi wire must exit 0. Full output:\n${forced.run.out}`);
    // pi CONTENT (P1): the generated entry is the format pi ACCEPTS — type http, literal ${VAR}.
    const piMcp = JSON.parse(readFileSync(join(forced.projectDir, ".pi", "mcp.json"), "utf8"));
    assert.equal(piMcp.mcpServers.petbox.type, "http", `pi entry type must be http: ${JSON.stringify(piMcp)}`);
    assert.equal(piMcp.mcpServers.petbox.url, "https://petbox.3po.su/mcp");
    assert.equal(
      piMcp.mcpServers.petbox.headers["X-Api-Key"],
      "${PETBOX_WIRE_MINIMAL_PROJ_API_KEY}",
      "pi header is the literal ${VAR} placeholder for this project's env var",
    );
    assert.ok(existsSync(join(forced.projectDir, ".pi", "agents", "petbox-worker.md")), "pi roles delivered with --force");
    assert.match(forced.run.out, /pi target warning/, "forced pi delivery still prints the warnings");
    // Scope is pi only: no claude-code/opencode artifacts.
    assert.equal(existsSync(join(forced.projectDir, ".mcp.json")), false, "no claude-code MCP");
    assert.equal(existsSync(join(forced.projectDir, ".claude", "agents")), false, "no claude-code roles");
    assert.equal(existsSync(join(forced.projectDir, ".opencode", "opencode.json")), false, "no opencode MCP");
    // Owner addition: compact final summary — per-harness delivered/skipped with reasons.
    assert.match(forced.run.out, /wire: summary harnesses=\[pi\]/, "wire summary header names the selected harnesses");
    assert.match(forced.run.out, /wire: summary harness=pi mcp=delivered roles=delivered skills=delivered/, "pi delivered on every surface");
    assert.match(forced.run.out, /wire: summary harness=claude-code skipped reason=not-selected/, "cc skipped as not-selected");
    assert.match(forced.run.out, /wire: summary harness=opencode skipped reason=not-selected/, "opencode skipped as not-selected");
    assert.match(forced.run.out, /wire: summary next: in your harness say "let's set up a profile"/, "wire summary closes with the next-step hint (English-only CLI chrome)");
  } finally {
    forced.cleanup();
  }
});

test("re-wire over pi MCP entries: a correct author entry survives the merge; a wrong-shape entry is corrected to http/${VAR}", async () => {
  const envVar = "PETBOX_WIRE_MINIMAL_PROJ_API_KEY";
  // Phase 1: the author's CORRECT entry (live shape, incl. description) must come through a
  // re-wire byte-equivalent in every field that matters — merge never rewrites type to remote.
  const good = await scenario(["--harness", "pi", "--force"], ({ projectDir }) => {
    const dir = join(projectDir, ".pi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          petbox: {
            type: "http",
            url: "https://petbox.3po.su/mcp",
            headers: { "X-Api-Key": `\${${envVar}}` },
            description: "author entry — must survive",
          },
        },
      }),
      "utf8",
    );
  });
  try {
    assert.equal(good.run.status, WIRE_EXIT.ok, `re-wire must exit 0. Full output:\n${good.run.out}`);
    const after = JSON.parse(readFileSync(join(good.projectDir, ".pi", "mcp.json"), "utf8"));
    assert.equal(after.mcpServers.petbox.type, "http", "correct author entry keeps type http");
    assert.equal(after.mcpServers.petbox.headers["X-Api-Key"], `\${${envVar}}`);
    assert.equal(after.mcpServers.petbox.description, "author entry — must survive", "author description preserved");
  } finally {
    good.cleanup();
  }
  // Phase 2: the WRONG shape wire used to write itself (remote + {env:VAR}, the P1 bug) is
  // corrected to http/${VAR} on the next wire instead of being left standing.
  const bad = await scenario(["--harness", "pi", "--force"], ({ projectDir }) => {
    const dir = join(projectDir, ".pi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          petbox: {
            type: "remote",
            url: "https://petbox.3po.su/mcp",
            enabled: true,
            headers: { "X-Api-Key": `{env:${envVar}}` },
          },
        },
      }),
      "utf8",
    );
  });
  try {
    assert.equal(bad.run.status, WIRE_EXIT.ok, `re-wire must exit 0. Full output:\n${bad.run.out}`);
    const after = JSON.parse(readFileSync(join(bad.projectDir, ".pi", "mcp.json"), "utf8"));
    assert.equal(after.mcpServers.petbox.type, "http", "wrong-shape entry corrected to http");
    assert.equal(after.mcpServers.petbox.headers["X-Api-Key"], `\${${envVar}}`);
  } finally {
    bad.cleanup();
  }
});

test("--harness opencode on bare wire: full delivery filtered to opencode ONLY", async () => {
  const w = await scenario(["--harness", "opencode"], ({ homeDir }) => pinProjectScope(homeDir));
  try {
    assert.equal(w.run.status, WIRE_EXIT.ok, `filtered wire must exit 0. Full output:\n${w.run.out}`);
    assert.ok(existsSync(join(w.projectDir, ".opencode", "agent", "petbox-worker.md")), "opencode role delivered");
    assert.equal(existsSync(join(w.projectDir, ".claude", "agents")), false, "no claude-code roles");
    assert.equal(existsSync(join(w.projectDir, ".pi", "agents")), false, "no pi roles");
    // MCP filtered too.
    assert.ok(existsSync(join(w.projectDir, ".opencode", "opencode.json")), "opencode MCP");
    assert.equal(existsSync(join(w.projectDir, ".mcp.json")), false, "no claude-code MCP");
    assert.equal(existsSync(join(w.projectDir, ".pi", "mcp.json")), false, "no pi MCP");
    // Generic skill → opencode HOME surface ONLY; project-scoped petbox → project .claude/skills.
    assert.ok(
      existsSync(join(w.homeDir, ".config", "opencode", "skills", "petbox-agent-factory", "SKILL.md")),
      "generic skill in the opencode HOME surface",
    );
    assert.equal(
      existsSync(join(w.homeDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")),
      false,
      "generic skill NOT in the claude-code HOME surface (harness filtered out)",
    );
    assert.ok(
      existsSync(join(w.projectDir, ".claude", "skills", "petbox", "SKILL.md")),
      "project-scoped petbox skill stays project-side",
    );
    // pi warnings must NOT print when pi is not targeted.
    assert.doesNotMatch(w.run.out, /pi target warning/);
  } finally {
    w.cleanup();
  }
});

test("unknown harness: exit 2 naming the valid harnesses (bare wire and apply)", async () => {
  const fake = await startFakeServer();
  const homeDir = freshDir("petbox-minimal-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-minimal-proj-"));
  try {
    const res = spawnSync(process.execPath, [WIRE_TS, projectDir, PROJECT, "--key", "fake-key-value", "--harness", "bogus"], {
      cwd: projectDir,
      encoding: "utf8",
      env: sandboxEnv(homeDir, { PETBOX_WIRE_TEST_LOOPBACK_BASE_URL: fake.baseUrl }),
    });
    assert.equal(res.status, WIRE_EXIT.usage, `unknown harness must exit 2. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stderr + res.stdout, /valid harnesses: claude-code, opencode, pi/);
    assert.match(res.stderr + res.stdout, /comma-separated or repeat the flag/, "unknown-harness error spells out the format");
    assert.match(res.stderr + res.stdout, /example: petbox-wire \. llama-tooling --harness claude-code,opencode/, "unknown-harness error ends with the wire example");
    const bogusLines = (res.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
    assert.ok(bogusLines.length <= 2, `garbage harness token refusal stays short, got ${bogusLines.length} stderr lines:\n${res.stderr}`);

    const res2 = spawnSync(process.execPath, [WIRE_TS, "apply", "--harness", "bogus"], {
      cwd: projectDir,
      encoding: "utf8",
      env: sandboxEnv(homeDir),
    });
    assert.equal(res2.status, WIRE_EXIT.usage, `apply unknown harness must exit 2. Output:\n${res2.stdout}${res2.stderr}`);
    assert.match(res2.stderr + res2.stdout, /valid harnesses: claude-code, opencode, pi/);
    assert.match(res2.stderr + res2.stdout, /example: petbox-wire apply --harness opencode --profile laptop-opencode/, "apply unknown-harness error ends with the apply example");
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- A2: --harness separators (owner addition) ------------------------------------------------
// Comma AND whitespace are separators: `--harness "claude-code opencode"`, the mixed
// `claude-code, opencode`, repeated flags — and the live PowerShell case, where
// `--harness pi,opencode` reaches a native process as ONE argument `pi opencode`
// (PowerShell's comma is its array operator). Garbage tokens still exit 2, short.

test("--harness separators: space-separated, comma+space, repeated flag and the PowerShell 'pi opencode' single argument all parse", async () => {
  const cases: ReadonlyArray<{ args: string[]; label: string; harnesses: string }> = [
    { args: ["--harness", "claude-code opencode"], label: "space-separated single argument", harnesses: "claude-code,opencode" },
    { args: ["--harness", "claude-code, opencode"], label: "mixed comma+space", harnesses: "claude-code,opencode" },
    { args: ["--harness", "claude-code", "--harness", "opencode"], label: "repeated flag", harnesses: "claude-code,opencode" },
    { args: ["--harness", "pi opencode", "--force"], label: "PowerShell single argument 'pi opencode'", harnesses: "pi,opencode" },
  ];
  for (const c of cases) {
    const w = await scenario(c.args, ({ homeDir }) => pinProjectScope(homeDir));
    try {
      assert.equal(w.run.status, WIRE_EXIT.ok, `${c.label}: wire must exit 0. Full output:\n${w.run.out}`);
      assert.ok(
        w.run.out.includes(`wire: summary harnesses=[${c.harnesses}]`),
        `${c.label}: summary must show harnesses=[${c.harnesses}]. Output:\n${w.run.out}`,
      );
    } finally {
      w.cleanup();
    }
  }
  // Garbage tokens (space-separated junk included) still refuse exit 2, short, with example.
  const homeDir = freshDir("petbox-sep-garbage-home-");
  try {
    const res = spawnSync(process.execPath, [WIRE_TS, "apply", "--harness", "bogus token"], {
      encoding: "utf8",
      env: sandboxEnv(homeDir),
    });
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, WIRE_EXIT.usage, `garbage harness tokens must exit 2. Output:\n${out}`);
    assert.match(out, /unknown harness\(es\): 'bogus', 'token'/, "space-split garbage tokens are each named");
    assert.match(out, /example: petbox-wire apply --harness opencode --profile laptop-opencode/, "garbage refusal ends with the example");
    const lines = (res.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
    assert.ok(lines.length <= 2, `garbage refusal stays short, got ${lines.length} stderr lines:\n${res.stderr}`);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

// ---- B: apply --harness filter ----------------------------------------------------------------

test("apply --harness pi --roles=project --offline: only pi role files land", async () => {
  const homeDir = freshDir("petbox-minimal-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-minimal-proj-"));
  try {
    const res = spawnSync(
      process.execPath,
      [WIRE_TS, "apply", "--harness", "pi", "--force", "--roles=project", "--offline"],
      { cwd: projectDir, encoding: "utf8", env: sandboxEnv(homeDir) },
    );
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, WIRE_EXIT.ok, `pi-only apply must exit 0. Output:\n${out}`);
    assert.ok(existsSync(join(projectDir, ".pi", "agents", "petbox-worker.md")), "pi role delivered");
    assert.equal(existsSync(join(projectDir, ".claude", "agents")), false, "no cc roles");
    assert.equal(existsSync(join(projectDir, ".opencode", "agent")), false, "no oc roles");
    assert.match(out, /harnesses=\[pi\]/);
    assert.match(out, /pi target warning/);
    assert.match(out, /apply: summary harnesses=\[pi\]/, "apply summary header");
    assert.match(out, /apply: summary harness=pi mcp=skipped\(reason=component-not-selected\) roles=delivered skills=delivered/, "apply summary per-harness line");
    assert.match(out, /apply: summary harness=claude-code skipped reason=not-selected/, "apply summary names the skipped harness");
    assert.match(out, /apply: summary next: in your harness say "let's set up a profile"/, "apply summary closes with the next-step hint (English-only CLI chrome)");
    const piFile = readFileSync(join(projectDir, ".pi", "agents", "petbox-worker.md"), "utf8");
    assert.match(piFile, /petbox-wire pi target/, "generated pi file carries the warning header");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- UX: full usage only on explicit request -------------------------------------------------

test("two-level help: --help/-h/bare `help`/no args print the SHORT command list; help <topic> and <command> --help print only that topic, paragraphs separated", async () => {
  const env = sandboxEnv(freshDir("petbox-help-home-"));
  for (const argv of [["--help"], ["-h"], ["help"], []]) {
    const res = spawnSync(process.execPath, [WIRE_TS, ...argv], { encoding: "utf8", env });
    const label = argv.length === 0 ? "(no args)" : argv.join(" ");
    assert.equal(res.status, 0, `${label} must exit 0. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /commands:/, `${label}: short help lists commands`);
    assert.match(res.stdout, /wire\s+connect a project \(requires --harness\)/, `${label}: one line per command`);
    assert.match(res.stdout, /details: petbox-wire help <command>/, `${label}: points at per-topic help`);
    assert.doesNotMatch(res.stdout, /inside a git working tree/, `${label}: NO long paragraphs in the short help`);
    assert.doesNotMatch(res.stdout, /model reset  Give one role/, `${label}: no detailed sections in the short help`);
    assert.equal(res.stderr.trim(), "", `${label} prints nothing to stderr`);
  }
  // Detailed topic: only apply's text, with blank lines between paragraphs.
  for (const argv of [["help", "apply"], ["apply", "--help"], ["apply", "-h"]]) {
    const res = spawnSync(process.execPath, [WIRE_TS, ...argv], { encoding: "utf8", env });
    assert.equal(res.status, 0, `${argv.join(" ")} must exit 0. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /usage: petbox-wire apply --harness <list>/, `${argv.join(" ")}: apply usage line`);
    assert.match(res.stdout, /comma-separated or repeat the flag/, `${argv.join(" ")}: apply help spells out the --harness format`);
    assert.match(res.stdout, /--harness "claude-code,opencode"/, `${argv.join(" ")}: apply help shows the quoted PowerShell form`);
    assert.match(res.stdout, /example: petbox-wire apply --harness opencode --profile laptop-opencode/, `${argv.join(" ")}: apply help carries the example`);
    assert.match(res.stdout, /inside a git working tree/, `${argv.join(" ")}: the apply long text is present`);
    assert.match(res.stdout, /pi warnings included\.\n\n\s+Exit codes:/, `${argv.join(" ")}: paragraphs are separated by a blank line (--harness paragraph -> Exit codes paragraph)`);
    assert.doesNotMatch(res.stdout, /model reset  Give one role/, `${argv.join(" ")}: other topics' detail must not leak in`);
    assert.equal(res.stderr.trim(), "", `${argv.join(" ")} prints nothing to stderr`);
  }
  // Wire topic: same --harness format + example treatment as apply.
  {
    const res = spawnSync(process.execPath, [WIRE_TS, "help", "wire"], { encoding: "utf8", env });
    assert.equal(res.status, 0, `help wire must exit 0. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /comma-separated or repeat the flag/, "wire help spells out the --harness format");
    assert.match(res.stdout, /--harness "claude-code,opencode"/, "wire help shows the quoted PowerShell form");
    assert.match(res.stdout, /example: petbox-wire \. llama-tooling --harness claude-code,opencode --env PETBOX_LLAMA_TOOLING_API_KEY/, "wire help carries the example");
  }
  // Unknown topic: short error, exit 2, error last.
  const bad = spawnSync(process.execPath, [WIRE_TS, "help", "bogus"], { encoding: "utf8", env });
  assert.equal(bad.status, WIRE_EXIT.usage, `help bogus must exit 2. Output:\n${bad.stdout}${bad.stderr}`);
  const badLines = (bad.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
  assert.ok(badLines.length < 15, `unknown-topic refusal stays short: ${badLines.length} lines`);
  assert.match(badLines[badLines.length - 1] ?? "", /unknown topic 'bogus'/, "error is the last stderr line");
  assert.match(bad.stdout, /^$/, "nothing on stdout");
});

// ---- B2: apply --harness is REQUIRED + the pi gate (card wire-harness-required-pi-force) -----

test("apply without --harness: exit 2 naming the valid harnesses, nothing written (profile does not satisfy it)", async () => {
  for (const args of [
    ["apply", "--offline", "--roles=project"],
    ["apply", "--offline", "--roles=project", "--profile", "whatever"],
  ]) {
    const homeDir = freshDir("petbox-minimal-home-");
    const projectDir = makeGitWorkingTree(freshDir("petbox-minimal-proj-"));
    try {
      const res = spawnSync(process.execPath, [WIRE_TS, ...args], {
        cwd: projectDir,
        encoding: "utf8",
        env: sandboxEnv(homeDir),
      });
      const out = (res.stdout ?? "") + (res.stderr ?? "");
      assert.equal(res.status, WIRE_EXIT.usage, `apply without --harness must exit 2. Output:\n${out}`);
      assert.match(out, /apply: --harness is required/);
      assert.doesNotMatch(out, /next: in your harness say/, "apply no-harness refusal carries NO next-step hint");
      assert.match(out, /example: petbox-wire apply --harness opencode --profile laptop-opencode/, "apply refusal ends with the apply example");
      assert.match(out, /comma-separated or repeat the flag/, "apply refusal spells out the --harness format");
      const applyErrLines = (res.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
      assert.ok(applyErrLines.length < 15, `apply refusal must be short, got ${applyErrLines.length}:\n${res.stderr}`);
      assert.match(applyErrLines[applyErrLines.length - 1] ?? "", /--harness is required/, "apply error is the LAST stderr line");
      assert.doesNotMatch(res.stderr ?? "", /npx petbox-wire profile derive/, "no usage banner on the apply refusal");
      assert.match(out, /valid harnesses: claude-code, opencode, pi/);
      assert.equal(existsSync(join(projectDir, ".claude", "agents")), false, "no roles written");
      assert.equal(existsSync(join(projectDir, ".pi", "agents")), false, "no pi roles written");
      assert.equal(existsSync(join(homeDir, ".petbox", "keys.json")), false, "keys sync did not run");
      assert.equal(existsSync(join(homeDir, ".petbox", "roles.json")), false, "binding seed did not run");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  }
});

test("apply --harness pi without --force: exit 2 with the requirements, no pi delivery; --only mcp is NOT gated", async () => {
  const homeDir = freshDir("petbox-minimal-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-minimal-proj-"));
  try {
    const refused = spawnSync(
      process.execPath,
      [WIRE_TS, "apply", "--harness", "pi", "--roles=project", "--offline"],
      { cwd: projectDir, encoding: "utf8", env: sandboxEnv(homeDir) },
    );
    const out1 = (refused.stdout ?? "") + (refused.stderr ?? "");
    assert.equal(refused.status, WIRE_EXIT.usage, `ungated pi apply must exit 2. Output:\n${out1}`);
    assert.match(out1, /apply: pi delivery REFUSED/);
    assert.match(out1, /--force/);
    for (const warning of PI_TARGET_WARNINGS) {
      assert.ok(out1.includes(warning), `refusal must list the requirement: ${warning}`);
    }
    assert.equal(existsSync(join(projectDir, ".pi", "agents")), false, "no pi roles delivered");
    // MCP-only registration delivers no roles/skills → the gate does not fire. On this
    // unregistered project the mcp component itself reports INCOMPLETE (4) — the pin is
    // that the run is NOT refused by the pi gate (no REFUSED line, not exit 2).
    const mcpOnly = spawnSync(
      process.execPath,
      [WIRE_TS, "apply", "--only", "mcp", "--harness", "pi", "--offline"],
      { cwd: projectDir, encoding: "utf8", env: sandboxEnv(homeDir) },
    );
    const out2 = (mcpOnly.stdout ?? "") + (mcpOnly.stderr ?? "");
    assert.doesNotMatch(out2, /pi delivery REFUSED/, `MCP-only pi registration must not be gated. Output:\n${out2}`);
    assert.equal(mcpOnly.status, WIRE_EXIT.incomplete, `unregistered --only mcp stays incomplete (4), not a gate refusal. Output:\n${out2}`);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- C: pi render (unit) ----------------------------------------------------------------------

const PI_FIXTURE: AgentDefinition = {
  name: "pi-fixture",
  roles: [
    {
      slug: "worker",
      tier: "worker",
      requiredCapabilities: [],
      spawn: { allowed: false },
      escalation: { available: false },
      preloadSkills: ["petbox-agent-factory", "petbox"],
    },
    {
      slug: "explore",
      tier: "utility",
      requiredCapabilities: [],
      spawn: { allowed: false },
      escalation: { available: false },
    },
  ],
} as AgentDefinition;

test("pi render: tintinweb author format (tools/thinking/prompt_mode, comma skills list, warning header)", () => {
  const md = renderPiAgentMarkdown(PI_FIXTURE.roles[0]!, "router/worker-auto");
  assert.match(md, /^name: petbox-worker$/m);
  assert.match(md, /^description: "PetBox worker role \(petbox-worker\)"$/m);
  assert.match(md, /^tools: read, grep, find, ls, bash, powershell, edit, write, codemode, block_end, block_read$/m);
  assert.match(md, /^model: router\/worker-auto$/m);
  assert.match(md, /^thinking: high$/m);
  // Generic preload only: petbox-agent-factory in, project-scoped petbox OUT (pi HOME surface).
  assert.match(md, /^skills: petbox-agent-factory$/m);
  assert.match(md, /^prompt_mode: replace$/m);
  assert.match(md, /^# petbox: managed$/m);
  assert.match(md, /petbox-wire pi target/);
  for (const w of PI_TARGET_WARNINGS) {
    assert.ok(md.includes(w), `pi file header must carry warning: ${w}`);
  }
  // Utility tier: read-only tools, low thinking (the scout sample's shape).
  const scout = renderPiAgentMarkdown(PI_FIXTURE.roles[1]!);
  assert.match(scout, /^tools: read, grep, find, ls, bash, powershell, codemode$/m);
  assert.match(scout, /^thinking: low$/m);
  assert.doesNotMatch(scout, /^model:/m, "no binding → no model line (inherit)");
  assert.doesNotMatch(scout, /^skills:/m, "no preload → no skills line");
  assert.deepEqual(piPreloadSkillIds(PI_FIXTURE.roles[0]!), ["petbox-agent-factory"]);
});

test("pi missing bindings: planApply writes pi roles without model (open space warns, never blocks); chain: renders NO model", () => {
  const plan = planApply(PI_FIXTURE, "pi", {});
  assert.equal(plan.violations.length, 0, `unbound pi roles must not block: ${JSON.stringify(plan.violations)}`);
  assert.equal(plan.files.length, 2);
  assert.ok(plan.files.every((f) => f.relativePath.startsWith(".pi/agents/petbox-")), plan.files.map((f) => f.relativePath).join(","));
  assert.ok(plan.warnings.some((w) => w.includes("no local model binding for harness 'pi'")), "unbound warning names pi");
  assert.ok(
    plan.warnings.some((w) => w.includes("project-scoped preload")),
    "dropped project-scoped preload is warned, not silent",
  );

  const chained = planApply(PI_FIXTURE, "pi", { worker: "chain:fast" });
  const workerFile = chained.files.find((f) => f.relativePath.includes("petbox-worker"))!;
  assert.doesNotMatch(workerFile.content, /^model: chain:/m, "chain runtime is opencode-only — no chain: model in a pi file");
  assert.ok(chained.warnings.some((w) => w.includes("chain runtime delivery is opencode-only")), "chain caveat warned");

  const bound = planApply(PI_FIXTURE, "pi", { worker: "router/worker-auto" });
  assert.match(bound.files.find((f) => f.relativePath.includes("petbox-worker"))!.content, /^model: router\/worker-auto$/m);
});

test("pi capability cells are honest: hooks and builtin_explore NEVER claimed", () => {
  const caps = harnessCapabilities("pi");
  for (const c of ["mcp_main_session", "mcp_subagent", "spawn_subagents", "dynamic_model_at_spawn", "role_files"]) {
    assert.ok(caps.has(c), `pi must declare ${c}`);
  }
  assert.equal(caps.has("hooks"), false, "pi extensions are not hooks");
  assert.equal(caps.has("builtin_explore_inherits_model"), false, "never claimed for pi");
  assert.equal(agentFilesDir("pi"), ".pi/agents");
  assert.equal(userAgentFilesDir("pi"), ".pi/agent/agents");
});

// ---- D + addon: skills scope matrix (unit, writeSkillFiles) ----------------------------------
// Fixtures: petbox-agent-factory = generic (no placeholders, needsWorkspace:false);
// petbox = project-scoped (needsWorkspace:true); petbox-methodology = placeholder-bearing
// ({{PROJECT}}) with needsWorkspace:false — the honest-classification case.

function writeMatrix(scope: "user" | "project" | "both") {
  const homeDir = freshDir("petbox-scope-home-");
  const projectDir = freshDir("petbox-scope-proj-");
  const result = writeSkillFiles(projectDir, TEMPLATES_ROOT, "scopeproj", "scopews", "PETBOX_SCOPE_API_KEY", PROJECT_SKILLS, {
    skillsScope: scope,
    harnesses: ["claude-code", "opencode", "pi"],
    homeDir,
  });
  return { homeDir, projectDir, result };
}

function cleanupDirs(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

test("classification: placeholder-bearing {{PROJECT}} skills are project-scoped even when the flag says false", () => {
  assert.equal(kitSkillIsProjectScoped("petbox"), true);
  assert.equal(kitSkillIsProjectScoped("petbox-methodology"), true, "{{PROJECT}} in template → scoped");
  assert.equal(kitSkillIsProjectScoped("petbox-write-economy"), true, "{{PROJECT}}/{{ENV_VAR}} → scoped");
  assert.equal(
    kitSkillIsProjectScoped("petbox-node-authoring"),
    false,
    "generic: its template carries no placeholder, so a HOME copy is correct for every project",
  );
  assert.equal(kitSkillIsProjectScoped("petbox-agent-factory"), false, "generic");
  assert.equal(kitSkillIsProjectScoped("petbox-profile-adoption"), false, "generic");
  const spec = PROJECT_SKILLS.find((s) => s.dir === "petbox-agent-factory")!;
  assert.equal(skillIsProjectScoped(spec, TEMPLATES_ROOT), false);
});

test("scope=user: generic skills ONLY in HOME surfaces; project-scoped skills project-side (explicitly)", () => {
  const { homeDir, projectDir } = writeMatrix("user");
  try {
    for (const rel of [
      join(".claude", "skills", "petbox-agent-factory", "SKILL.md"),
      join(".config", "opencode", "skills", "petbox-agent-factory", "SKILL.md"),
      join(".pi", "agent", "skills", "petbox-agent-factory", "SKILL.md"),
    ]) {
      assert.ok(existsSync(join(homeDir, rel)), `generic skill at HOME surface ${rel}`);
    }
    assert.equal(
      existsSync(join(projectDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")),
      false,
      "generic skill NOT in the project under scope=user",
    );
    // Project-scoped stays project-side even under user (the addon point 1 rule).
    assert.ok(existsSync(join(projectDir, ".claude", "skills", "petbox", "SKILL.md")), "petbox scoped → project");
    assert.ok(
      existsSync(join(projectDir, ".claude", "skills", "petbox-methodology", "SKILL.md")),
      "placeholder-bearing methodology scoped → project",
    );
    assert.ok(existsSync(join(projectDir, ".pi", "skills", "petbox", "SKILL.md")), "pi project analogue for scoped skills");
    assert.equal(
      existsSync(join(homeDir, ".claude", "skills", "petbox", "SKILL.md")),
      false,
      "scoped skill NEVER on a HOME surface",
    );
  } finally {
    cleanupDirs(homeDir, projectDir);
  }
});

test("scope=project: generic skills ONLY in project surfaces; nothing in HOME", () => {
  const { homeDir, projectDir } = writeMatrix("project");
  try {
    assert.ok(existsSync(join(projectDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")), "generic in project");
    assert.ok(existsSync(join(projectDir, ".pi", "skills", "petbox-agent-factory", "SKILL.md")), "generic in pi project surface");
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")), false);
    assert.equal(existsSync(join(homeDir, ".pi", "agent", "skills", "petbox-agent-factory", "SKILL.md")), false);
    assert.ok(existsSync(join(projectDir, ".claude", "skills", "petbox", "SKILL.md")), "scoped also project");
  } finally {
    cleanupDirs(homeDir, projectDir);
  }
});

test("scope=both: generic skills in HOME and project; scoped still project-only", () => {
  const { homeDir, projectDir } = writeMatrix("both");
  try {
    assert.ok(existsSync(join(homeDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")), "generic HOME");
    assert.ok(existsSync(join(projectDir, ".claude", "skills", "petbox-agent-factory", "SKILL.md")), "generic project");
    assert.ok(existsSync(join(projectDir, ".claude", "skills", "petbox", "SKILL.md")), "scoped project");
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "petbox", "SKILL.md")), false, "scoped never HOME");
  } finally {
    cleanupDirs(homeDir, projectDir);
  }
});

// ---- addon points 1-2: profile field + flag override ------------------------------------------

test("atom profile skillsScope: manifest field validated loudly; default profile records user", () => {
  const base = {
    name: "scope-prof",
    version: "1",
    atoms: { protocol: "full", skillsScope: "both" },
    overrides: {},
    bindings: {},
  };
  const parsed = validateAtomProfile(base, "/tmp/scope-prof.json");
  assert.equal(parsed.atoms.skillsScope, "both");
  assert.throws(
    () => validateAtomProfile({ ...base, atoms: { protocol: "full", skillsScope: "nowhere" } }, "/tmp/scope-prof.json"),
    /atoms\.skillsScope must be one of user, project, both/,
  );
  const saved = defaultAtomProfile("scope-prof", { kitRoleIds: [], kitSkillIds: [] });
  assert.equal(saved.atoms.skillsScope, "user", "defaultAtomProfile records the user default explicitly");
});

test("apply --skills-scope with an invalid value exits 2 naming the valid scopes", () => {
  const homeDir = freshDir("petbox-minimal-home-");
  try {
    const res = spawnSync(process.execPath, [WIRE_TS, "apply", "--skills-scope", "nowhere"], {
      encoding: "utf8",
      env: sandboxEnv(homeDir),
    });
    assert.equal(res.status, WIRE_EXIT.usage, `invalid scope must exit 2. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stderr + res.stdout, /user, project, both/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

// ---- addon point 3: doctor shows final surfaces + pi warnings -----------------------------------

test("doctor --offline: prints per-skill final surfaces, pi warnings, and leftover info (never gates)", async () => {
  const homeDir = freshDir("petbox-minimal-home-");
  const projectDir = freshDir("petbox-minimal-proj-");
  try {
    // A leftover generic project copy (marker-carrying, as an old kit wrote it).
    const leftoverDir = join(projectDir, ".claude", "skills", "petbox-agent-factory");
    mkdirSync(leftoverDir, { recursive: true });
    writeFileSync(
      join(leftoverDir, "SKILL.md"),
      "---\nname: petbox-agent-factory\ndescription: Use x.\n# petbox: managed\n---\n\nold copy\n",
      "utf8",
    );
    const res = spawnSync(process.execPath, [WIRE_TS, "doctor", "--offline"], {
      cwd: projectDir,
      encoding: "utf8",
      env: sandboxEnv(homeDir),
    });
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.match(out, /doctor: skill surfaces \(skillsScope=user\)/);
    assert.match(out, /petbox-agent-factory: user ~\/.claude\/skills\/petbox-agent-factory/);
    assert.match(out, /petbox: project <project>\/.claude\/skills\/petbox/, "scoped skill surface named");
    assert.match(out, /PROJECT-SCOPED/, "the stays-project override is explicit, not silent");
    assert.match(out, /pi target warning/);
    assert.match(out, /skill leftovers \(info, not a failure\)/, "leftover project copy reported as info");
    // Info never gates: exit is whatever the truthfulness gate alone decides (no bindings → OK).
    assert.equal(res.status, WIRE_EXIT.ok, `doctor surfaces/warnings must not gate. Output:\n${out}`);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
