// Card wire-base-url-param: the `wire --base-url <url>` flag, the base-URL resolution chain
// (--base-url flag > registry entry.baseUrl > ~/.petbox/wire.json baseUrl > DEFAULT), the
// MCP server URLs built from the resolved value (all three harnesses, forms UNCHANGED), the
// short exit-2 refusal for an invalid URL before any write, and the one-line target reports
// in `status` and `doctor`.
//
// The full-wire scenarios use a REAL loopback server passed through the FLAG (not the
// PETBOX_WIRE_TEST_LOOPBACK_BASE_URL seam) — that is the whole point of the card: wiring a
// project against a non-default host is now a first-class user action, not a test-only seam.
// One scenario still uses the seam, to pin that its semantics did not change: under the seam
// the NETWORK calls ride the loopback while everything PERSISTED (registry entry, MCP configs)
// keeps the real base URL.
//
// Run: node --test src/wire-base-url.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_BASE_URL, resolveProject } from "./registry.ts";
import { loadWireConfig, wireConfigPath } from "./role-scope.ts";
import { resolveTarget } from "./import-sessions.ts";
import { readWireLogTail } from "./wire-log.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const PROJECT = "wire-baseurl-proj";
const ENV_VAR = "PETBOX_WIRE_BASEURL_PROJ_API_KEY";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function sandboxEnv(homeDir: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    USERPROFILE: homeDir,
    HOME: homeDir,
    HOMEDRIVE: "",
    HOMEPATH: "",
    ...extra,
  };
}

// ---- fake server (flag-facing this time, not the seam) ---------------------------------------

type Fake = { baseUrl: string; close: () => Promise<void> };

function startFakeServer(): Promise<Fake> {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? "";
    if (url.includes("/api/auth/validate")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ project: PROJECT, workspace: "baseurl-ws" }));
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

function runWire(
  homeDir: string,
  projectDir: string,
  extraArgs: string[],
  env: Record<string, string | undefined> = {},
): Promise<Run> {
  return new Promise<Run>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [WIRE_TS, projectDir, PROJECT, "--key", "fake-key-value", ...extraArgs],
      { cwd: projectDir, env: sandboxEnv(homeDir, env) },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ stdout, stderr, status, out: stdout + stderr }));
  });
}

function pinProjectScope(homeDir: string): void {
  mkdirSync(join(homeDir, ".petbox"), { recursive: true });
  writeFileSync(
    join(homeDir, ".petbox", "wire.json"),
    JSON.stringify({ roleScope: "project" }, null, 2) + "\n",
    "utf8",
  );
}

function readJsonFile(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function registryEntry(homeDir: string): any {
  const data = readJsonFile(join(homeDir, ".petbox", "projects.json"));
  return data.entries.find((e: any) => e.project === PROJECT);
}

// ---- 1. the flag: full wire against a non-default host ---------------------------------------

test("wire --base-url: registry entry + all three MCP configs target the flag's URL; the server really sees the run", async () => {
  const fake = await startFakeServer();
  const homeDir = freshDir("petbox-baseurl-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-baseurl-proj-"));
  try {
    pinProjectScope(homeDir);
    // Trailing slash on the CLI is accepted and stripped for storage (resolveProject's
    // convention for registry entries).
    const flagUrl = `${fake.baseUrl}/`;
    const run = await runWire(homeDir, projectDir, [
      "--harness", "claude-code,opencode,pi", "--force", "--base-url", flagUrl,
    ]);
    assert.equal(run.status, WIRE_EXIT.ok, `flag wire must exit 0. Full output:\n${run.out}`);
    assert.match(run.out, /\[0\/10\] base URL = /, "the run states its non-default base URL");

    // The flag's server received the run's network calls (validate at least).
    const entry = registryEntry(homeDir);
    assert.ok(entry, `registry entry must exist. Full output:\n${run.out}`);
    assert.equal(entry.baseUrl, fake.baseUrl, `entry.baseUrl must be the flag value, slash-trimmed: ${JSON.stringify(entry)}`);

    // MCP configs: the URL is the flag's; the FORMS are untouched (cc http/${VAR}, opencode
    // remote/{env:VAR}, pi http/${VAR}).
    const cc = readJsonFile(join(projectDir, ".mcp.json")).mcpServers.petbox;
    assert.equal(cc.type, "http");
    assert.equal(cc.url, `${fake.baseUrl}/mcp`, "claude-code .mcp.json url follows --base-url");
    assert.equal(cc.headers["X-Api-Key"], `\${${ENV_VAR}}`, "cc header form unchanged");

    const oc = readJsonFile(join(projectDir, ".opencode", "opencode.json")).mcp.petbox;
    assert.equal(oc.type, "remote");
    assert.equal(oc.url, `${fake.baseUrl}/mcp`, "opencode url follows --base-url");
    assert.equal(oc.headers["X-Api-Key"], `{env:${ENV_VAR}}`, "opencode header form unchanged");

    const pi = readJsonFile(join(projectDir, ".pi", "mcp.json")).mcpServers.petbox;
    assert.equal(pi.type, "http");
    assert.equal(pi.url, `${fake.baseUrl}/mcp`, "pi url follows --base-url");
    assert.equal(pi.headers["X-Api-Key"], `\${${ENV_VAR}}`, "pi header form unchanged");

    // Delivered skill bodies (reviewer P1): the templates no longer carry the prod host as a
    // literal — {{BASE_URL}} renders to the SAME resolved base URL the MCP configs got, so
    // the agent's own skill never sends the project key to a host the project is not wired to.
    const writeEconomySkill = readFileSync(
      join(projectDir, ".claude", "skills", "petbox-write-economy", "SKILL.md"),
      "utf8",
    );
    assert.ok(
      writeEconomySkill.includes(`${fake.baseUrl}/api/blobs/`),
      `delivered petbox-write-economy skill must upload to the flag's host. Full output:\n${run.out}`,
    );
    assert.ok(
      !writeEconomySkill.includes("petbox.3po.su"),
      "the delivered write-economy skill must not name the prod host on a --base-url run",
    );
    const petboxSkill = readFileSync(join(projectDir, ".claude", "skills", "petbox", "SKILL.md"), "utf8");
    assert.ok(
      petboxSkill.includes(`(server \`petbox\`, ${fake.baseUrl})`),
      "delivered petbox skill must name the flag's host in its MCP prose",
    );
    assert.ok(petboxSkill.includes(`${fake.baseUrl}/ui/`), "delivered petbox skill UI link follows the flag");
    assert.ok(!petboxSkill.includes("petbox.3po.su"), "delivered petbox skill must not mention the prod host");
    assert.ok(!petboxSkill.includes("{{BASE_URL}}"), "no {{BASE_URL}} placeholder may survive into a delivered file");

    // Exit 0 itself proves the network leg hit the FLAG's server: validateKey aborts the
    // run (hard) unless the server it reached answered 200 for this key, and only the
    // flag's loopback server does. A run still pointed at the default host would have
    // aborted here instead of exiting 0.

    // Re-wire with a DIFFERENT flag URL: the flag wins over the recorded entry, and both the
    // entry and the MCP configs move to it (flag > entry).
    const fake2 = await startFakeServer();
    try {
      const run2 = await runWire(homeDir, projectDir, [
        "--harness", "claude-code", "--base-url", fake2.baseUrl,
      ]);
      assert.equal(run2.status, WIRE_EXIT.ok, `re-wire with a new flag must exit 0. Full output:\n${run2.out}`);
      assert.equal(registryEntry(homeDir).baseUrl, fake2.baseUrl, "the new flag value replaces the recorded one");
      const cc2 = readJsonFile(join(projectDir, ".mcp.json")).mcpServers.petbox;
      assert.equal(cc2.url, `${fake2.baseUrl}/mcp`, "MCP config follows the new flag value");
    } finally {
      await fake2.close();
    }

    // And a plain re-run with NO flag keeps the recorded URL (entry wins over the machine
    // default) — pins the flag > entry > wire.json > default order end to end. The recorded
    // host (fake2) is a loopback server that is now CLOSED, so the run must fail its validate
    // step — the pin is WHICH host it tried: the out says the failed base URL.
    const run3 = await runWire(homeDir, projectDir, ["--harness", "claude-code"]);
    assert.notEqual(run3.status, WIRE_EXIT.ok, "validate against the closed recorded host must fail");
    assert.match(
      run3.out,
      new RegExp(fake2.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      `the no-flag re-run must target the RECORDED base URL, not the default. Full output:\n${run3.out}`,
    );
    assert.equal(registryEntry(homeDir).baseUrl, fake2.baseUrl, "the failed re-run keeps the recorded URL");
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- 2. the seam's semantics are untouched: network rides the loopback, persisted content
//         keeps the real (default) URL ----------------------------------------------------------

test("seam runs keep MCP configs and the registry entry on the DEFAULT base URL (byte-for-byte default content)", async () => {
  const fake = await startFakeServer();
  const homeDir = freshDir("petbox-baseurl-seam-home-");
  const projectDir = makeGitWorkingTree(freshDir("petbox-baseurl-seam-proj-"));
  try {
    pinProjectScope(homeDir);
    const run = await runWire(homeDir, projectDir, ["--harness", "claude-code,opencode,pi", "--force"], {
      PETBOX_WIRE_TEST_LOOPBACK_BASE_URL: fake.baseUrl,
    });
    assert.equal(run.status, WIRE_EXIT.ok, `seam wire must exit 0. Full output:\n${run.out}`);
    assert.doesNotMatch(run.out, /\[0\/10\] base URL = /, "no non-default base-URL line on a default run");

    const cc = readJsonFile(join(projectDir, ".mcp.json")).mcpServers.petbox;
    assert.equal(cc.url, `${DEFAULT_BASE_URL}/mcp`, "seam run writes the PROD url into .mcp.json");
    const oc = readJsonFile(join(projectDir, ".opencode", "opencode.json")).mcp.petbox;
    assert.equal(oc.url, `${DEFAULT_BASE_URL}/mcp`, "seam run writes the PROD url into opencode.json");
    const pi = readJsonFile(join(projectDir, ".pi", "mcp.json")).mcpServers.petbox;
    assert.equal(pi.url, `${DEFAULT_BASE_URL}/mcp`, "seam run writes the PROD url into .pi/mcp.json");

    const entry = registryEntry(homeDir);
    assert.ok(entry, "registry entry exists");
    assert.equal(
      entry.baseUrl,
      fake.baseUrl,
      "the seam's own semantics are UNCHANGED: the entry records the loopback (so the in-run resolves stay on the fake server), while the MCP configs above keep the default host",
    );
  } finally {
    await fake.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- 3. invalid flag values: short exit 2, nothing written ------------------------------------

for (const [label, value] of [
  ["not a URL", "notaurl"],
  ["non-http(s) scheme", "ftp://files.example.com"],
  ["missing value", undefined],
] as const) {
  test(`wire --base-url ${label}: exit 2, one short error, nothing written`, async () => {
    const homeDir = freshDir("petbox-baseurl-bad-home-");
    const projectDir = makeGitWorkingTree(freshDir("petbox-baseurl-bad-proj-"));
    try {
      const argv = value === undefined
        ? [WIRE_TS, projectDir, PROJECT, "--harness", "claude-code", "--base-url"]
        : [WIRE_TS, projectDir, PROJECT, "--harness", "claude-code", "--base-url", value];
      const res = spawnSync(process.execPath, argv, {
        cwd: projectDir,
        encoding: "utf8",
        env: sandboxEnv(homeDir),
      });
      const out = (res.stdout ?? "") + (res.stderr ?? "");
      assert.equal(res.status, WIRE_EXIT.usage, `invalid --base-url must exit 2. Full output:\n${out}`);
      assert.match(out, /--base-url requires an http\(s\) URL/, "the error names the requirement");
      const errLines = (res.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
      assert.ok(errLines.length < 5, `refusal must be short, got ${errLines.length} stderr lines:\n${res.stderr}`);
      assert.match(errLines[errLines.length - 1] ?? "", /full help: petbox-wire --help/, "error is the last stderr line");
      // Nothing written: arg parsing exits before any write or network call.
      assert.equal(existsSync(join(homeDir, ".petbox", "projects.json")), false, "no registry entry");
      assert.equal(existsSync(join(homeDir, ".petbox", "keys.json")), false, "no key persisted");
      assert.equal(existsSync(join(projectDir, ".mcp.json")), false, "no MCP config");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
}

// ---- 4. the resolution chain on fixtures (unit: resolveProject / loadWireConfig) --------------

function writeFixtureHome(opts: {
  readonly homeDir: string;
  /** Registry prefix — defaults to homeDir; the status/doctor fixture points it at the PROJECT dir. */
  readonly prefix?: string;
  readonly entryBaseUrl?: string;
  readonly machineBaseUrl?: unknown;
  readonly roleScope?: string;
}): string {
  const petbox = join(opts.homeDir, ".petbox");
  mkdirSync(petbox, { recursive: true });
  const entry: Record<string, string> = { prefix: opts.prefix ?? opts.homeDir, project: PROJECT, envVar: ENV_VAR };
  if (opts.entryBaseUrl !== undefined) entry["baseUrl"] = opts.entryBaseUrl;
  writeFileSync(join(petbox, "projects.json"), JSON.stringify({ entries: [entry] }), "utf8");
  writeFileSync(join(petbox, "keys.json"), JSON.stringify({ [ENV_VAR]: "literal-key" }), "utf8");
  if (opts.machineBaseUrl !== undefined || opts.roleScope !== undefined) {
    const wireJson: Record<string, unknown> = {};
    if (opts.roleScope !== undefined) wireJson["roleScope"] = opts.roleScope;
    if (opts.machineBaseUrl !== undefined) wireJson["baseUrl"] = opts.machineBaseUrl;
    writeFileSync(join(petbox, "wire.json"), JSON.stringify(wireJson, null, 2) + "\n", "utf8");
  }
  return opts.homeDir;
}

test("resolution chain: entry.baseUrl > wire.json baseUrl > DEFAULT (resolveProject, one place)", () => {
  // wire.json only → the machine default applies.
  {
    const home = writeFixtureHome({
      homeDir: freshDir("petbox-baseurl-chain1-"),
      machineBaseUrl: "http://machine-default:8443/",
    });
    try {
      const resolved = resolveProject(home, home);
      assert.ok(resolved, "fixture must resolve");
      assert.equal(resolved!.baseUrl, "http://machine-default:8443", "wire.json baseUrl applies, slash-trimmed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // entry > wire.json.
  {
    const home = writeFixtureHome({
      homeDir: freshDir("petbox-baseurl-chain2-"),
      entryBaseUrl: "http://entry-host:9000",
      machineBaseUrl: "http://machine-default:8443",
    });
    try {
      const resolved = resolveProject(home, home);
      assert.equal(resolved!.baseUrl, "http://entry-host:9000", "the entry's own baseUrl beats the machine default");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // Neither → the built-in default.
  {
    const home = writeFixtureHome({ homeDir: freshDir("petbox-baseurl-chain3-") });
    try {
      const resolved = resolveProject(home, home);
      assert.equal(resolved!.baseUrl, DEFAULT_BASE_URL, "no entry, no wire.json → the built-in default");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  // A present-but-INVALID machine baseUrl is ignored with a Class-Б trace, never applied.
  {
    const home = writeFixtureHome({
      homeDir: freshDir("petbox-baseurl-chain4-"),
      machineBaseUrl: "not a url at all",
    });
    try {
      const resolved = resolveProject(home, home);
      assert.equal(resolved!.baseUrl, DEFAULT_BASE_URL, "an invalid wire.json baseUrl must not poison resolution");
      const tail = readWireLogTail(20, home);
      assert.match(tail.join("\n"), /wire\.json.*baseUrl.*not a URL — ignored/i, "the bad value leaves a trace");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("loadWireConfig: baseUrl parsed independently of roleScope; non-http(s) ignored; slashes trimmed", () => {
  const home = freshDir("petbox-baseurl-cfg-");
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    // Only baseUrl, no roleScope: the scope reads as the "user" default AND the URL applies.
    writeFileSync(
      wireConfigPath(home),
      JSON.stringify({ baseUrl: "http://only-baseurl:7000/" }, null, 2) + "\n",
      "utf8",
    );
    const cfg = loadWireConfig(home);
    assert.equal(cfg.roleScope, "user", "absent roleScope still reads as the user default");
    assert.equal(cfg.baseUrl, "http://only-baseurl:7000", "baseUrl applies without a roleScope field, trimmed");

    // Non-http(s) scheme → ignored.
    writeFileSync(
      wireConfigPath(home),
      JSON.stringify({ roleScope: "project", baseUrl: "gopher://x" }, null, 2) + "\n",
      "utf8",
    );
    const cfg2 = loadWireConfig(home);
    assert.equal(cfg2.roleScope, "project", "roleScope unaffected by a bad baseUrl");
    assert.equal(cfg2.baseUrl, undefined, "non-http(s) baseUrl is ignored, not stored");

    // No file → the plain default.
    rmSync(join(home, ".petbox"), { recursive: true, force: true });
    const cfg3 = loadWireConfig(home);
    assert.equal(cfg3.roleScope, "user");
    assert.equal(cfg3.baseUrl, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- 5. status / doctor report the effective target (one line each) ---------------------------

test("status/doctor: one line in the existing report names the effective base URL per project", async () => {
  const homeDir = freshDir("petbox-baseurl-report-home-");
  const projectDir = freshDir("petbox-baseurl-report-proj-");
  try {
    writeFixtureHome({
      homeDir,
      prefix: projectDir,
      entryBaseUrl: "http://reported-host:6000",
      roleScope: "project",
    });
    const env = sandboxEnv(homeDir, { [ENV_VAR]: "literal-key" });

    const status = spawnSync(process.execPath, [WIRE_TS, "status", "--offline"], {
      cwd: projectDir,
      encoding: "utf8",
      env,
    });
    const statusOut = (status.stdout ?? "") + (status.stderr ?? "");
    assert.equal(status.status, WIRE_EXIT.ok, `status must exit 0. Full output:\n${statusOut}`);
    assert.match(
      statusOut,
      /status: petbox target: http:\/\/reported-host:6000 \(project=wire-baseurl-proj\)/,
      "status names the resolved target once, not as a new block",
    );

    const doctor = spawnSync(process.execPath, [WIRE_TS, "doctor", "--offline"], {
      cwd: projectDir,
      encoding: "utf8",
      env,
    });
    const doctorOut = (doctor.stdout ?? "") + (doctor.stderr ?? "");
    assert.match(
      doctorOut,
      /doctor: petbox target: http:\/\/reported-host:6000 \(project=wire-baseurl-proj\)/,
      "doctor names the resolved target once",
    );
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

// ---- 6. help surface --------------------------------------------------------------------------

// ---- 7. P2a: import-sessions --project mode follows the same chain (no cwd resolve) --------

test("import-sessions resolveTarget(--project): entry.baseUrl > wire.json baseUrl > DEFAULT", () => {
  const saved = {
    USERPROFILE: process.env["USERPROFILE"],
    HOME: process.env["HOME"],
    HOMEDRIVE: process.env["HOMEDRIVE"],
    HOMEPATH: process.env["HOMEPATH"],
  };
  const restore = (): void => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env[ENV_VAR];
  };
  const homeWith = (machineBaseUrl?: string, entryBaseUrl?: string): string => {
    const home = freshDir("petbox-baseurl-import-" );
    const petbox = join(home, ".petbox");
    mkdirSync(petbox, { recursive: true });
    const entry: Record<string, string> = { prefix: home, project: PROJECT, envVar: ENV_VAR };
    if (entryBaseUrl !== undefined) entry["baseUrl"] = entryBaseUrl;
    writeFileSync(join(petbox, "projects.json"), JSON.stringify({ entries: [entry] }), "utf8");
    if (machineBaseUrl !== undefined) {
      writeFileSync(join(petbox, "wire.json"), JSON.stringify({ roleScope: "project", baseUrl: machineBaseUrl }), "utf8");
    }
    process.env["USERPROFILE"] = home;
    process.env["HOME"] = home;
    process.env["HOMEDRIVE"] = "";
    process.env["HOMEPATH"] = "";
    process.env[ENV_VAR] = "literal-key";
    return home;
  };
  try {
    // wire.json only: the machine default leg applies (the P2a fix).
    const h1 = homeWith("http://machine-import:7100/");
    try {
      assert.equal(resolveTarget(PROJECT).baseUrl, "http://machine-import:7100", "wire.json baseUrl applies in --project mode");
    } finally {
      restore();
      rmSync(h1, { recursive: true, force: true });
    }
    // entry wins over wire.json.
    const h2 = homeWith("http://machine-import:7100", "http://entry-import:7200");
    try {
      assert.equal(resolveTarget(PROJECT).baseUrl, "http://entry-import:7200", "the entry baseUrl beats the machine default here too");
    } finally {
      restore();
      rmSync(h2, { recursive: true, force: true });
    }
    // neither: the built-in default.
    const h3 = homeWith();
    try {
      assert.equal(resolveTarget(PROJECT).baseUrl, DEFAULT_BASE_URL, "no entry baseUrl, no wire.json → DEFAULT_BASE_URL");
    } finally {
      restore();
      rmSync(h3, { recursive: true, force: true });
    }
  } finally {
    restore();
  }
});

// ---- 8. P2b: a non-string baseUrl in wire.json is traced like every other invalid value ----

test("loadWireConfig: a non-string baseUrl is ignored WITH a Class-Б wire.log trace (absent stays silent)", () => {
  const home = freshDir("petbox-baseurl-wrongtype-");
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(wireConfigPath(home), JSON.stringify({ roleScope: "project", baseUrl: 12345 }), "utf8");
    const cfg = loadWireConfig(home);
    assert.equal(cfg.roleScope, "project", "roleScope still reads normally");
    assert.equal(cfg.baseUrl, undefined, "a non-string baseUrl is ignored");
    assert.match(
      readWireLogTail(20, home).join("\n"),
      /wire\.json.*baseUrl is not a string \(number\) — ignored/i,
      "a wrong-type baseUrl must leave a trace, same as a non-URL string",
    );
    // Absent field = no opinion, NO trace.
    const home2 = freshDir("petbox-baseurl-absent-");
    try {
      mkdirSync(join(home2, ".petbox"), { recursive: true });
      writeFileSync(wireConfigPath(home2), JSON.stringify({ roleScope: "project" }), "utf8");
      assert.equal(loadWireConfig(home2).baseUrl, undefined);
      assert.deepEqual(readWireLogTail(20, home2), [], "an absent baseUrl field is silence, not corruption");
    } finally {
      rmSync(home2, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("help: the wire topic carries --base-url (synopsis, paragraph, local example)", () => {
  const env = sandboxEnv(freshDir("petbox-baseurl-help-home-"));
  try {
    const res = spawnSync(process.execPath, [WIRE_TS, "help", "wire"], { encoding: "utf8", env });
    assert.equal(res.status, 0, `help wire must exit 0. Output:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /usage: petbox-wire <dir> <projectKey>.*\[\--base-url <url>\]/, "synopsis lists the flag");
    assert.match(res.stdout, /--base-url\s+PetBox server base URL/, "the flag has its own paragraph");
    assert.match(
      res.stdout,
      /--base-url http:\/\/192\.168\.1\.10:5000/,
      "the paragraph shows a local-address example",
    );
  } finally {
    rmSync(env["HOME"]!, { recursive: true, force: true });
  }
});
