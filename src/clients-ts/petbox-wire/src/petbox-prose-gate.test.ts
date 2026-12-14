// Card role-prose-petbox-layer-split — the petbox prose layer, its config gate, and the
// hook gates. Parity anchor: test-fixtures/pre-split-notes.json holds all four marker-bearing roles'
// notes EXACTLY as shipped before the split (copied from origin/main's default-agents.json);
// gate-ON assembly must reproduce them byte-for-byte.
//
// Run: node --test src/petbox-prose-gate.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_AGENT_DEFINITION,
  DEFAULT_AGENT_DEFINITION_PATH,
  validateAgentDefinition,
  type AgentDefinition,
} from "./agent-definition.ts";
import { assemblePetboxProse, petboxMarkersIn } from "./petbox-prose.ts";
import { declaresPetboxMcp } from "./petbox-gate.ts";
import { renderAgentMarkdown, planApply } from "./apply-artifacts.ts";
import { resolveDefinitionLayers } from "./layer-cascade.ts";
import { PetboxPlugin } from "./opencode-plugin.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PRE_SPLIT = JSON.parse(
  readFileSync(join(HERE, "..", "test-fixtures", "pre-split-notes.json"), "utf8"),
) as Record<string, string>;

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function cloneDefault(): AgentDefinition {
  return JSON.parse(readFileSync(DEFAULT_AGENT_DEFINITION_PATH, "utf8")) as AgentDefinition;
}

// ---------------------------------------------------------------- parity (gate ON)

test("parity: gate-ON assembly of all marker-bearing roles' notes is byte-identical to the pre-split prose", () => {
  for (const slug of ["orchestrator", "worker", "worker-highstakes", "reserve"]) {
    const role = DEFAULT_AGENT_DEFINITION.roles.find((r) => r.slug === slug)!;
    const assembled = assemblePetboxProse(role.notes!, DEFAULT_AGENT_DEFINITION.petboxBlocks, true);
    assert.equal(assembled, PRE_SPLIT[slug], `${slug}: assembled notes drifted from the pre-split fixture`);
  }
});

test("every role assembles (gate ON) with no marker left, and explore carries no petbox block at all", () => {
  for (const role of DEFAULT_AGENT_DEFINITION.roles) {
    const assembled = assemblePetboxProse(role.notes ?? "", DEFAULT_AGENT_DEFINITION.petboxBlocks, true);
    assert.ok(!assembled.includes("{{petbox:"), `${role.slug}: marker leaked at gate ON`);
  }
  const explore = DEFAULT_AGENT_DEFINITION.roles.find((r) => r.slug === "explore")!;
  assert.deepEqual(petboxMarkersIn(explore.notes ?? ""), []);
});

// ---------------------------------------------------------------- gate OFF rendering

test("gate OFF: no marker, no petbox block text, generic items survive, no blank-line gaps — on every harness", () => {
  const worker = DEFAULT_AGENT_DEFINITION.roles.find((r) => r.slug === "worker")!;
  for (const harness of ["claude-code", "opencode", "pi"] as const) {
    const off = renderAgentMarkdown(worker, undefined, {
      harness,
      petboxGate: false,
      petboxBlocks: DEFAULT_AGENT_DEFINITION.petboxBlocks,
    });
    assert.ok(!off.includes("{{petbox:"), `${harness}: marker leaked at gate OFF`);
    assert.ok(!off.includes("You DO have PetBox MCP"), `${harness}: petbox-mcp item survived gate OFF`);
    assert.ok(!off.includes("observations"), `${harness}: findings-route item survived gate OFF`);
    assert.ok(!off.includes("Don't invent a priority"), `${harness}: priority item survived gate OFF`);
    assert.ok(!off.includes("tasks_methodology_rules_get"), `${harness}: lane item survived gate OFF`);
    assert.ok(!off.includes("\n\n\n"), `${harness}: gate OFF left a whitespace gap`);
    // The generic spine is untouched:
    assert.ok(off.includes("You are a LEAF"), `${harness}: generic leaf rule lost`);
    assert.ok(off.includes("Verify empirically"), `${harness}: generic verify rule lost`);
    assert.ok(off.includes("Report as DATA"), `${harness}: generic report rule lost`);

    const on = renderAgentMarkdown(worker, undefined, {
      harness,
      petboxGate: true,
      petboxBlocks: DEFAULT_AGENT_DEFINITION.petboxBlocks,
    });
    assert.ok(on.includes("You DO have PetBox MCP"), `${harness}: petbox item missing at gate ON`);
    assert.ok(on.includes(PRE_SPLIT["worker"]!), `${harness}: gate-ON body is not the pre-split notes`);
  }
});

test("planApply threads the gate: files for the same role differ only by the petbox layer", () => {
  const on = planApply(DEFAULT_AGENT_DEFINITION, "opencode", {}, undefined, { petboxGate: true });
  const off = planApply(DEFAULT_AGENT_DEFINITION, "opencode", {}, undefined, { petboxGate: false });
  const workerOn = on.files.find((f) => f.relativePath.endsWith("petbox-worker.md"))!;
  const workerOff = off.files.find((f) => f.relativePath.endsWith("petbox-worker.md"))!;
  assert.ok(workerOn.content.includes("tasks_search"), "control: gate ON carries the petbox items");
  assert.ok(!workerOff.content.includes("tasks_search"), "gate OFF drops them");
  assert.ok(!workerOff.content.includes("{{petbox:"), "gate OFF leaks no marker");
});

// ---------------------------------------------------------------- validator sync

test("validator: the shipped default passes; marker/block desyncs are loud", () => {
  assert.doesNotThrow(() => validateAgentDefinition(cloneDefault()));

  const orphan = cloneDefault();
  (orphan as { petboxBlocks?: Record<string, string> }).petboxBlocks = { ...orphan.petboxBlocks, "worker-ghost-block": "boo" };
  assert.throws(() => validateAgentDefinition(orphan), /not referenced by any .* marker.*orphan block/s);

  const missing = cloneDefault();
  const blocks = { ...missing.petboxBlocks };
  delete blocks["worker-lane"];
  (missing as { petboxBlocks?: Record<string, string> }).petboxBlocks = blocks;
  assert.throws(() => validateAgentDefinition(missing), /notes reference \{\{petbox:worker-lane\}\} but .* no "worker-lane" block/s);

  const alien = cloneDefault();
  (alien as { petboxBlocks?: Record<string, string> }).petboxBlocks = { ...alien.petboxBlocks, "nosuchrole-block": "boo" };
  assert.throws(() => validateAgentDefinition(alien), /no role slug prefixes this block/);

  const malformed = cloneDefault();
  const orch = malformed.roles.find((r) => r.slug === "orchestrator")!;
  (malformed as { roles: AgentDefinition["roles"] }).roles = malformed.roles.map((r) =>
    r.slug === "orchestrator" ? { ...r, notes: `${r.notes}\n{{petbox:Bad Slug}}` } : r,
  );
  void orch;
  assert.throws(() => validateAgentDefinition(malformed), /malformed petbox marker/);

  const foreign = cloneDefault();
  (foreign as { roles: AgentDefinition["roles"] }).roles = foreign.roles.map((r) =>
    r.slug === "orchestrator" ? { ...r, notes: `${r.notes}\n{{petbox:worker-lane}}` } : r,
  );
  assert.throws(() => validateAgentDefinition(foreign), /that block belongs to role 'worker'/);
});

test("cascade: a prose replacement prunes its role's blocks, other roles' blocks survive, result validates", async () => {
  const layerDir = freshDir("petbox-gate-layer-");
  try {
    writeJson(join(layerDir, "layer.json"), { name: "project", mode: "overlay" });
    writeFileSync(join(layerDir, "petbox-worker.md"), "CUSTOM WORKER PROSE — no markers here.", "utf8");
    const resolution = resolveDefinitionLayers([layerDir], {
      base: { name: "base", dir: HERE, definition: DEFAULT_AGENT_DEFINITION },
    });
    const def = resolution.definition;
    assert.doesNotThrow(() => validateAgentDefinition(def));
    const workerBlocks = Object.keys(def.petboxBlocks ?? {}).filter(
      (k) => k.startsWith("worker-") && !k.startsWith("worker-highstakes-"),
    );
    assert.deepEqual(workerBlocks, [], "replaced worker prose must not keep orphaned worker blocks");
    assert.ok(def.petboxBlocks?.["orchestrator-lane"], "untouched roles keep their blocks");
  } finally {
    rmSync(layerDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- config gate

test("gate: project configs declare per harness (cc .mcp.json, opencode mcp.petbox, pi .pi/mcp.json)", () => {
  const home = freshDir("petbox-gate-home-");
  const project = freshDir("petbox-gate-proj-");
  try {
    // Nothing declared anywhere.
    assert.equal(declaresPetboxMcp("claude-code", { projectDir: project, homeDir: home }).declared, false);
    assert.equal(declaresPetboxMcp("opencode", { projectDir: project, homeDir: home }).declared, false);
    assert.equal(declaresPetboxMcp("pi", { projectDir: project, homeDir: home }).declared, false);

    writeJson(join(project, ".mcp.json"), { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } });
    const cc = declaresPetboxMcp("claude-code", { projectDir: project, homeDir: home });
    assert.equal(cc.declared, true);
    assert.equal(cc.source, join(project, ".mcp.json"));

    writeJson(join(project, ".opencode", "opencode.json"), { mcp: { petbox: { type: "remote", url: "http://x/mcp", enabled: true } } });
    assert.equal(declaresPetboxMcp("opencode", { projectDir: project, homeDir: home }).declared, true);

    writeJson(join(project, ".pi", "mcp.json"), { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } });
    assert.equal(declaresPetboxMcp("pi", { projectDir: project, homeDir: home }).declared, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("gate: home configs declare for user scope (cc ~/.claude.json, opencode ~/.config, pi ~/.pi/agent)", () => {
  const home = freshDir("petbox-gate-home-");
  try {
    writeJson(join(home, ".claude.json"), { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } });
    assert.equal(declaresPetboxMcp("claude-code", { homeDir: home }).declared, true);
    writeJson(join(home, ".config", "opencode", "opencode.json"), { mcp: { petbox: { type: "remote", url: "http://x/mcp" } } });
    assert.equal(declaresPetboxMcp("opencode", { homeDir: home }).declared, true);
    writeJson(join(home, ".pi", "agent", "mcp.json"), { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } });
    assert.equal(declaresPetboxMcp("pi", { homeDir: home }).declared, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("gate: opencode enabled:false does not declare; legacy mcpServers.petbox does; cc projects[] nesting counts", () => {
  const home = freshDir("petbox-gate-home-");
  const project = freshDir("petbox-gate-proj-");
  try {
    writeJson(join(project, ".opencode", "opencode.json"), { mcp: { petbox: { type: "remote", url: "http://x/mcp", enabled: false } } });
    assert.equal(declaresPetboxMcp("opencode", { projectDir: project, homeDir: home }).declared, false);
    writeJson(join(project, ".opencode", "opencode.json"), { mcpServers: { petbox: { type: "remote", url: "http://x/mcp" } } });
    assert.equal(declaresPetboxMcp("opencode", { projectDir: project, homeDir: home }).declared, true);

    writeJson(join(home, ".claude.json"), { projects: { [project]: { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } } } });
    assert.equal(declaresPetboxMcp("claude-code", { projectDir: project, homeDir: home }).declared, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("gate: a broken config declares nothing, is reported, and never throws", () => {
  const home = freshDir("petbox-gate-home-");
  const project = freshDir("petbox-gate-proj-");
  try {
    writeJson(join(project, ".mcp.json"), "{not json!");
    const gate = declaresPetboxMcp("claude-code", { projectDir: project, homeDir: home });
    assert.equal(gate.declared, false);
    assert.equal(gate.broken.length, 1);
    assert.equal(gate.broken[0]!.path, join(project, ".mcp.json"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- doctor lines

test("doctor prints petbox-connected per harness with the declaring source; broken config is a line, not a failure", () => {
  const home = freshDir("petbox-gate-doc-home-");
  const project = freshDir("petbox-gate-doc-proj-");
  const run = () =>
    spawnSync(process.execPath, [join(HERE, "wire.ts"), "doctor", "--offline"], {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, USERPROFILE: home, HOME: home },
    });
  try {
    let res = run();
    let out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.match(out, /doctor: petbox-connected claude-code: no/);
    assert.match(out, /doctor: petbox-connected opencode: no/);
    assert.match(out, /doctor: petbox-connected pi: no/);
    assert.equal(res.status, 0, out);

    writeJson(join(project, ".mcp.json"), { mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } });
    writeJson(join(project, ".opencode", "opencode.json"), "{broken");
    res = run();
    out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.match(out, /doctor: petbox-connected claude-code: yes — .*\.mcp\.json/);
    assert.match(out, /doctor: petbox-connected opencode: config unreadable/);
    assert.equal(res.status, 0, `broken config must not hard-fail doctor:\n${out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- hook gates

function spawnHook(script: string, input: string, env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(input);
    child.stdin.end();
  });
}

test("pull-memory hook gate: registered project WITHOUT petbox in .mcp.json → no banner; with it → banner", async () => {
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/canon")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ project: null, workspace: null }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const home = freshDir("petbox-gate-hook-home-");
  const projectDir = join(home, "fake-project");
  mkdirSync(join(home, ".petbox"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: "fake-project", envVar: "FAKE_GATE_KEY", baseUrl: `http://127.0.0.1:${port}` }] }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, FAKE_GATE_KEY: "fake-key" };
  const input = JSON.stringify({ cwd: projectDir, source: "startup", hook_event_name: "SessionStart" });
  try {
    const off = await spawnHook(join(HERE, "pull-memory.ts"), input, env, projectDir);
    assert.equal(off.code, 0);
    assert.equal(off.stdout, "", `no .mcp.json declaration → no banner, got: ${off.stdout.slice(0, 200)}`);

    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { petbox: { type: "http", url: "http://x/mcp" } } }));
    const on = await spawnHook(join(HERE, "pull-memory.ts"), input, env, projectDir);
    assert.equal(on.code, 0);
    assert.ok(on.stdout.includes("PetBox memory"), `declared petbox → banner expected, got: ${on.stdout.slice(0, 200)}`);
    assert.ok(!on.stdout.includes("{{petbox:"), "banner must not leak markers");
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("opencode plugin gate: no petbox in opencode config → no protocol banner (push path untouched)", async () => {
  const home = freshDir("petbox-gate-oc-home-");
  const projectDir = freshDir("petbox-gate-oc-proj-");
  const envVar = "PETBOX_GATE_OC_KEY";
  mkdirSync(join(home, ".petbox"), { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: "gate-test", envVar, baseUrl: "http://127.0.0.1:1" }] }),
  );
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  const prevKey = process.env[envVar];
  process.env[envVar] = "gate-test-key";
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  try {
    const drive = async (hooks: any): Promise<string> => {
      const output = { system: ["<<BASE>>"] };
      await hooks["experimental.chat.system.transform"]({ sessionID: "s1", model: {} }, output);
      return output.system.join("\n");
    };
    let hooks: any = await PetboxPlugin({ client: {}, directory: projectDir } as any);
    let text = await drive(hooks);
    assert.ok(!text.includes("## PetBox memory"), `undeclared petbox → no protocol banner, got:\n${text.slice(0, 300)}`);

    writeJson(join(projectDir, ".opencode", "opencode.json"), { mcp: { petbox: { type: "remote", url: "http://x/mcp", enabled: true } } });
    hooks = await PetboxPlugin({ client: {}, directory: projectDir } as any);
    text = await drive(hooks);
    assert.ok(text.includes("## PetBox memory"), "declared petbox → protocol banner expected");
    assert.ok(!text.includes("{{petbox:"), "banner must not leak markers");
  } finally {
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    if (prevKey === undefined) delete process.env[envVar];
    else process.env[envVar] = prevKey;
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
