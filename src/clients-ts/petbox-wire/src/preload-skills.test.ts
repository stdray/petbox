// Role preload skills (work: role-preload-skills, phase 6):
//   - validation: skill-id shape, de-duplication in place;
//   - claude-code render: frontmatter `skills: [..]` only when non-empty (byte parity otherwise);
//   - opencode render: bodies inlined at apply/render time under `# Preloaded Skill: <id>`,
//     through the same renderSkillTemplate substitution, from kit templates AND from a
//     catalog layer's materialization payload (phase 5) — no second renderer;
//   - gates: a preload id outside the delivered set, and >32 ids on claude-code, are
//     truthfulness violations that block the role (never a silent trim/drop);
//   - cascade: a layer sets preloadSkills with provenance, a higher layer clears it with [].
//
// Run: node --test src/preload-skills.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildKitAtoms,
  buildAtomLayers,
  type AtomLayerDirs,
} from "./atoms.ts";
import {
  planApply,
  renderAgentMarkdown,
  renderOpencodeAgentMarkdown,
} from "./apply-artifacts.ts";
import {
  validateAgentDefinition,
  type AgentDefinition,
  type AgentRole,
} from "./agent-definition.ts";
import { estimateTokens } from "./delivery-components.ts";
import { resolveDefinitionLayers } from "./layer-cascade.ts";
import { diskMaterializedSkillIds, type PreloadRenderContext } from "./preload-skills.ts";
import { checkTruthfulness, formatViolations, isPreloadViolation } from "./truthfulness.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const TEMPLATES = join(import.meta.dirname, "templates");
const WIRE_TS = join(import.meta.dirname, "wire.ts");

function role(extra: Partial<AgentRole> = {}): AgentRole {
  return {
    slug: "worker",
    tier: "leaf",
    requiredCapabilities: [],
    spawn: { allowed: false },
    escalation: { available: false },
    ...extra,
  };
}

function def(...roles: AgentRole[]): AgentDefinition {
  return { name: "fixture", roles };
}

const BOUND = { worker: "sonnet" };

// ── validation ────────────────────────────────────────────────────────────────

test("validation: preloadSkills ids must match the skill-id shape; duplicates are de-duplicated", () => {
  const ok = def(role({ preloadSkills: ["petbox-write-economy", "petbox-write-economy", "acme.skill_1"] }));
  validateAgentDefinition(ok);
  assert.deepEqual(
    ok.roles[0]?.preloadSkills,
    ["petbox-write-economy", "acme.skill_1"],
    "duplicates collapse in place, first occurrence wins",
  );
  for (const bad of ["../evil", "has space", "", "a..b", "-leading-dash"]) {
    assert.throws(
      () => validateAgentDefinition(def(role({ preloadSkills: [bad] }))),
      /preloadSkills\[0\].*not a skill id/,
      `id ${JSON.stringify(bad)} must be rejected`,
    );
  }
  assert.throws(
    () => validateAgentDefinition(def(role({ preloadSkills: "petbox" as never }))),
    /preloadSkills must be an array/,
  );
});

// ── claude-code render ────────────────────────────────────────────────────────

test("claude-code: frontmatter skills: [..] carries the ids, name still first, bodies NOT inlined", () => {
  const md = renderAgentMarkdown(role({ preloadSkills: ["petbox-write-economy", "petbox-methodology"] }));
  assert.match(md, /^---\nname: petbox-worker\n/);
  assert.match(md, /^skills: \[petbox-write-economy, petbox-methodology\]$/m);
  assert.ok(!md.includes("# Preloaded Skill:"), "cc loads bodies at spawn — the file must not carry them");
});

// ── byte parity ───────────────────────────────────────────────────────────────

test("byte parity: absent preloadSkills and [] render exactly as a role that never had the field", () => {
  const plain = role();
  const absent: AgentRole = { slug: "worker", tier: "leaf", requiredCapabilities: [], spawn: { allowed: false }, escalation: { available: false } };
  const empty = role({ preloadSkills: [] });
  for (const r of [plain, absent, empty]) {
    assert.equal(renderAgentMarkdown(r, "sonnet"), renderAgentMarkdown(plain, "sonnet"));
    assert.equal(
      renderAgentMarkdown(r, "sonnet", { harness: "opencode" }),
      renderAgentMarkdown(plain, "sonnet", { harness: "opencode" }),
    );
    assert.ok(!renderAgentMarkdown(r).includes("skills:"));
    assert.ok(!renderAgentMarkdown(r, undefined, { harness: "opencode" }).includes("Preloaded Skill"));
  }
});

// ── opencode render: substitution through the existing renderer ──────────────

test("opencode: bodies inlined under '# Preloaded Skill: <id>' with {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}} substituted", () => {
  const ctx: PreloadRenderContext = {
    templatesRoot: TEMPLATES,
    project: "demo-proj",
    workspace: "ws-42",
    envVar: "DEMO_API_KEY",
    bodies: new Map([["custom-skill", "Body for {{PROJECT}} in {{WORKSPACE}} via {{ENV_VAR}}."]]),
    deliveredSkillIds: new Set(["custom-skill"]),
  };
  const md = renderAgentMarkdown(role({ preloadSkills: ["custom-skill"] }), undefined, {
    harness: "opencode",
    preloadCtx: ctx,
  });
  assert.ok(md.includes("# Preloaded Skill: custom-skill\n\nBody for demo-proj in ws-42 via DEMO_API_KEY."));
  assert.ok(!/^skills:/m.test(md), "opencode has no frontmatter preload — none may be emitted");
  assert.equal(
    renderOpencodeAgentMarkdown(role({ preloadSkills: ["custom-skill"] }), undefined, { preloadCtx: ctx }),
    md,
    "the deprecated alias renders the same opencode composition",
  );
});

test("opencode: a kit template body is inlined verbatim (substituted), from the real templates root", () => {
  const plan = planApply(def(role({ preloadSkills: ["petbox-methodology"] })), "opencode", {}, {
    templatesRoot: TEMPLATES,
    project: "demo-proj",
    workspace: "ws-42",
    envVar: "DEMO_API_KEY",
  });
  assert.equal(plan.violations.length, 0, formatViolations(plan.violations));
  const content = plan.files[0]?.content ?? "";
  assert.ok(content.includes("# Preloaded Skill: petbox-methodology"));
  assert.ok(content.length > renderAgentMarkdown(role()).length, "the body must actually be in the file");
  assert.ok(!content.includes("{{PROJECT}}"), "no unsubstituted placeholder may survive into the role file");
});

test("opencode: {{WORKSPACE}} with no resolved workspace blocks the role (unrenderable), cc still writes", () => {
  const d = def(role({ preloadSkills: ["petbox"] })); // the one kit skill needing a workspace
  const ctx: PreloadRenderContext = { templatesRoot: TEMPLATES, project: "demo-proj", envVar: "K" };
  const oc = planApply(d, "opencode", {}, ctx);
  assert.equal(oc.files.length, 0);
  assert.deepEqual(oc.skippedRoles, ["worker"]);
  assert.ok(oc.violations.some((v) => isPreloadViolation(v) && v.reason === "unrenderable" && v.skill === "petbox"));
  assert.match(formatViolations(oc.violations), /cannot be.*rendered in this apply context/);
  const cc = planApply(d, "claude-code", BOUND, ctx);
  assert.equal(cc.violations.length, 0, "cc never loads the body — an unresolved workspace cannot block it");
  assert.match(cc.files[0]?.content ?? "", /^skills: \[petbox\]$/m);
});

// ── gates ─────────────────────────────────────────────────────────────────────

test("gate: a preload id outside the delivered set blocks the role on both harnesses (doctor sees it too)", () => {
  const d = def(role({ preloadSkills: ["no-such-skill"] }));
  for (const harness of ["claude-code", "opencode"]) {
    const plan = planApply(d, harness, harness === "claude-code" ? BOUND : {});
    assert.equal(plan.files.length, 0, `${harness}: the role must not be written`);
    assert.deepEqual(plan.skippedRoles, ["worker"]);
    const v = plan.violations.find(isPreloadViolation);
    assert.ok(v && v.reason === "missing-skill" && v.skill === "no-such-skill", formatViolations(plan.violations));
  }
  // doctor's gate is checkTruthfulness — same violation, same loud formatting.
  const doctorViolations = checkTruthfulness(d, "opencode", {});
  assert.ok(doctorViolations.some((v) => isPreloadViolation(v) && v.reason === "missing-skill"));
  assert.match(formatViolations(doctorViolations), /not among\s*\n?\s*the skills this apply delivers|not among the skills this apply delivers/);
});

test("gate: >32 preloads is a claude-code violation (never a silent trim); opencode has no such limit", () => {
  const ids = Array.from({ length: 33 }, (_, i) => `skill-${i}`);
  const bodies = new Map(ids.map((id) => [id, `body ${id}`]));
  const ctx: PreloadRenderContext = {
    templatesRoot: TEMPLATES,
    project: "p",
    workspace: "w",
    envVar: "K",
    bodies,
    deliveredSkillIds: new Set(ids),
  };
  const d = def(role({ preloadSkills: ids }));
  const cc = planApply(d, "claude-code", BOUND, ctx);
  assert.equal(cc.files.length, 0, "cc would silently drop names past 32 — the role must be blocked instead");
  const v = cc.violations.find(isPreloadViolation);
  assert.ok(v && v.reason === "claude-code-limit" && v.preloadCount === 33);
  assert.match(formatViolations(cc.violations), /at most the first 32/);
  const oc = planApply(d, "opencode", {}, ctx);
  assert.equal(oc.violations.length, 0, formatViolations(oc.violations));
  assert.equal(oc.files.length, 1);
  assert.ok((oc.files[0]?.content ?? "").includes("# Preloaded Skill: skill-32"), "opencode inlines all 33");
});

// ── catalog source (phase 5 payload, reused) ─────────────────────────────────

test("opencode: a catalog skill body inlines from its materialization payload (phase 5 reuse)", () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-preload-home-"));
  const catalogDir = join(home, ".petbox", "catalogs", "public");
  try {
    const skillDir = join(catalogDir, "skills", "acme-preload");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(catalogDir, "atoms.json"),
      JSON.stringify({
        atoms: [
          {
            id: "acme-preload",
            kind: "skill",
            version: "1",
            payload: { path: "skills/acme-preload/SKILL.md", digestMode: "manual" },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(join(skillDir, "SKILL.md"), "# Acme preload\n\nFor {{PROJECT}} via {{ENV_VAR}}.\n", "utf8");
    const dirs: AtomLayerDirs = {
      publicDir: catalogDir,
      overlayDir: join(home, ".petbox", "overlay"),
      localDir: join(home, ".petbox", "atoms"),
    };
    const layers = buildAtomLayers({ definition: def(role()), templatesRoot: TEMPLATES, dirs, homeDir: home });
    const ctx: PreloadRenderContext = {
      templatesRoot: TEMPLATES,
      project: "demo-proj",
      workspace: "ws-42",
      envVar: "DEMO_API_KEY",
      layers,
    };
    const d = def(role({ preloadSkills: ["acme-preload"] }));
    const oc = planApply(d, "opencode", {}, ctx);
    assert.equal(oc.violations.length, 0, formatViolations(oc.violations));
    const content = oc.files[0]?.content ?? "";
    assert.ok(content.includes("# Preloaded Skill: acme-preload"));
    assert.ok(content.includes("For demo-proj via DEMO_API_KEY."), "catalog body substituted like a kit body");
    // The catalog skill is in the delivered set via its layer — no missing-skill violation.
    assert.ok(!oc.violations.some((v) => isPreloadViolation(v) && v.reason === "missing-skill"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── cascade ───────────────────────────────────────────────────────────────────

test("cascade: a layer sets preloadSkills (deduped, provenance tracked); a higher layer clears it with []", () => {
  const root = mkdtempSync(join(tmpdir(), "petbox-preload-cascade-"));
  try {
    const layer = (name: string, mode: string, files: Record<string, string>) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "layer.json"), JSON.stringify({ name, mode }), "utf8");
      for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body, "utf8");
      return dir;
    };
    const base = layer("l1", "replace", {
      "petbox-worker.json": JSON.stringify({ slug: "worker", tier: "leaf", requiredCapabilities: [] }),
    });
    const user = layer("l2", "overlay", {
      "petbox-worker.json": JSON.stringify({
        slug: "worker",
        preloadSkills: ["petbox-write-economy", "petbox-write-economy", "petbox-methodology"],
      }),
    });
    const mid = resolveDefinitionLayers([base, user]);
    const midRole = mid.definition.roles.find((r) => r.slug === "worker");
    assert.deepEqual(midRole?.preloadSkills, ["petbox-write-economy", "petbox-methodology"]);
    assert.equal(mid.provenance.get("worker")?.preloadSkills, "l2");

    const project = layer("l3", "overlay", {
      "petbox-worker.json": JSON.stringify({ slug: "worker", preloadSkills: [] }),
    });
    const cleared = resolveDefinitionLayers([base, user, project]);
    const clearedRole = cleared.definition.roles.find((r) => r.slug === "worker");
    assert.deepEqual(clearedRole?.preloadSkills, [], "[] is the supported clear — a lower layer's list is dropped");
    assert.equal(cleared.provenance.get("worker")?.preloadSkills, "l3");
    assert.ok(!renderAgentMarkdown(clearedRole!).includes("skills:"), "cleared = byte parity with never-declared");
    assert.doesNotThrow(() => validateAgentDefinition(cleared.definition));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── atom cost ─────────────────────────────────────────────────────────────────

test("atoms: role cost counts the opencode inline render; the basis names the cc difference", () => {
  const d = def(role({ preloadSkills: ["petbox-methodology"] }));
  const ctx = {
    definition: d,
    templatesRoot: TEMPLATES,
    project: "demo-proj",
    workspace: "ws-42",
    envVar: "DEMO_API_KEY",
  };
  const atom = buildKitAtoms(ctx).find((a) => a.kind === "role");
  assert.ok(atom);
  const ocRender = renderAgentMarkdown(d.roles[0]!, undefined, {
    harness: "opencode",
    preloadCtx: {
      templatesRoot: TEMPLATES,
      project: "demo-proj",
      workspace: "ws-42",
      envVar: "DEMO_API_KEY",
    },
  });
  assert.equal(atom.cost, estimateTokens(ocRender.length), "cost is the opencode render incl. bodies");
  assert.ok(atom.cost > estimateTokens(renderAgentMarkdown(d.roles[0]!).length), "strictly above the cc file");
  const payload = atom.payload as Record<string, unknown>;
  assert.deepEqual(payload["preloadSkills"], ["petbox-methodology"]);
  assert.match(String(payload["costBasis"]), /opencode render inlines 1 preloaded/);
  assert.match(String(payload["costBasis"]), /claude-code file is \d+ chars \(skills: frontmatter only/);
  assert.deepEqual(atom.depends_on, ["skill:petbox-methodology"]);
});

test("atoms: an unrenderable preload body is excluded from cost LOUDLY (basis + flag), never silently", () => {
  const d = def(role({ preloadSkills: ["acme-catalog-only"] }));
  const atom = buildKitAtoms({ definition: d, templatesRoot: TEMPLATES }).find((a) => a.kind === "role");
  assert.ok(atom);
  assert.equal(atom.cost, estimateTokens(renderAgentMarkdown(d.roles[0]!).length));
  const payload = atom.payload as Record<string, unknown>;
  assert.equal(payload["preloadCostIncomplete"], true);
  assert.match(String(payload["costBasis"]), /preload bodies NOT counted/);
});

// ── P2: the gate models THIS run's delivery, not the deliverable universe ────

test("P2: a skipped skills step empties the delivered set — missing-skill names the skipped step", () => {
  const d = def(role({ preloadSkills: ["petbox-write-economy"] }));
  const ctx: PreloadRenderContext = {
    templatesRoot: TEMPLATES,
    project: "demo-proj",
    workspace: "ws-42",
    envVar: "K",
    skillsStepSkippedReason: "skills component not selected (--only/--except)",
  };
  for (const harness of ["claude-code", "opencode"]) {
    const plan = planApply(d, harness, harness === "claude-code" ? BOUND : {}, ctx);
    assert.equal(plan.files.length, 0, `${harness}: this run delivers no skills, so the preload role must block`);
    const v = plan.violations.find(isPreloadViolation);
    assert.ok(v && v.reason === "missing-skill" && v.skill === "petbox-write-economy");
    assert.match(v.detail ?? "", /skills step does not run \(skills component not selected/);
    assert.match(formatViolations(plan.violations), /This run delivers no skills: its skills step does not run/);
  }
});

test("P2(c): {{PROJECT}} with no resolved project — opencode role unrenderable, claude-code still writes", () => {
  const d = def(role({ preloadSkills: ["proj-skill"] }));
  const ctx: PreloadRenderContext = {
    templatesRoot: TEMPLATES,
    workspace: "ws-42",
    envVar: "K",
    bodies: new Map([["proj-skill", "For project {{PROJECT}}."]]),
    deliveredSkillIds: new Set(["proj-skill"]),
  };
  const oc = planApply(d, "opencode", {}, ctx);
  assert.equal(oc.files.length, 0);
  const v = oc.violations.find(isPreloadViolation);
  assert.ok(v && v.reason === "unrenderable" && v.skill === "proj-skill");
  assert.match(v.detail ?? "", /needs \{\{PROJECT\}\} but no project is resolved/);
  assert.ok(!formatViolations(oc.violations).includes("For project ."), "no emptily-substituted body may be written");
  const cc = planApply(d, "claude-code", BOUND, ctx);
  assert.equal(cc.violations.length, 0, "cc carries ids only — an unresolved project cannot block it");
  assert.match(cc.files[0]?.content ?? "", /^skills: \[proj-skill\]$/m);
});

test("P2 doctor side: diskMaterializedSkillIds counts only skills physically on disk", () => {
  const root = mkdtempSync(join(tmpdir(), "petbox-preload-disk-"));
  try {
    const presentDir = join(root, ".claude", "skills", "petbox-write-economy");
    mkdirSync(presentDir, { recursive: true });
    writeFileSync(join(presentDir, "SKILL.md"), "present from a previous apply", "utf8");
    const universe = new Set(["petbox-write-economy", "petbox-methodology"]);
    // {homeDir: root} — diskMaterializedSkillIds now also checks HOME surfaces (card D), and the
    // developer machine's real HOME may legitimately hold petbox-methodology; root is empty of them.
    assert.deepEqual([...diskMaterializedSkillIds(root, universe, { homeDir: root })], ["petbox-write-economy"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── P2 CLI: unregistered project / --only roles (spawn pattern of apply-skills-skip.test.ts) ──

function writePreloadLayer(projectDir: string): void {
  const dir = join(projectDir, ".petbox", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "layer.json"), JSON.stringify({ name: "project", mode: "overlay" }), "utf8");
  writeFileSync(
    join(dir, "petbox-worker.json"),
    JSON.stringify({ slug: "worker", preloadSkills: ["petbox-write-economy"] }),
    "utf8",
  );
}

function runApplyCli(cwd: string, homeDir: string, args: string[]): { out: string; status: number | null } {
  const res = spawnSync(process.execPath, [WIRE_TS, "apply", "--harness", "claude-code,opencode", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, USERPROFILE: homeDir, HOME: homeDir, HOMEDRIVE: undefined, HOMEPATH: undefined },
  });
  return { out: (res.stdout ?? "") + (res.stderr ?? ""), status: res.status };
}

test("P2(a): custom layer preload + unregistered project — apply blocks the role, delivers no SKILL.md, names the skip", () => {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-home-")));
  const projectDir = makeGitWorkingTree(realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-proj-"))));
  try {
    writePreloadLayer(projectDir);
    const { out, status } = runApplyCli(projectDir, homeDir, ["--roles=project"]);
    assert.equal(status, WIRE_EXIT.truthfulness, `Full output:\n${out}`);
    assert.match(out, /preloads skill 'petbox-write-economy'/);
    assert.match(out, /skills step does not run \([^)]*not a registered project/);
    assert.ok(
      !existsSync(join(projectDir, ".opencode", "agent", "petbox-worker.md")),
      "the gated role file must not be written (SKILL.md also absent — the skills step never ran)",
    );
    assert.ok(!existsSync(join(projectDir, ".claude", "skills", "petbox-write-economy", "SKILL.md")));
    assert.ok(
      existsSync(join(projectDir, ".claude", "agents", "petbox-explore.md")) ||
        existsSync(join(projectDir, ".opencode", "agent", "petbox-explore.md")),
      "non-preload roles still write in the same run",
    );
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("P2(b): apply --only roles with a preload role — violation, role not written", () => {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-home-")));
  const projectDir = makeGitWorkingTree(realpathSync(mkdtempSync(join(tmpdir(), "petbox-preload-proj-"))));
  try {
    writePreloadLayer(projectDir);
    const { out, status } = runApplyCli(projectDir, homeDir, ["--roles=project", "--only", "roles"]);
    assert.equal(status, WIRE_EXIT.truthfulness, `Full output:\n${out}`);
    assert.match(out, /skills step does not run \(skills component not selected \(--only\/--except\)\)/);
    assert.ok(!existsSync(join(projectDir, ".opencode", "agent", "petbox-worker.md")));
    assert.equal(readFileSync(join(projectDir, ".petbox", "agents", "petbox-worker.json"), "utf8").includes("petbox-write-economy"), true, "fixture sanity: the layer really declares the preload");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("planApply: a clean preload role writes on both harnesses, each in its own shape", () => {
  const d = def(role({ preloadSkills: ["petbox-write-economy"] }));
  const ctx: PreloadRenderContext = {
    templatesRoot: TEMPLATES,
    project: "demo-proj",
    workspace: "ws-42",
    envVar: "DEMO_API_KEY",
  };
  const cc = planApply(d, "claude-code", BOUND, ctx);
  assert.equal(cc.violations.length, 0, formatViolations(cc.violations));
  assert.match(cc.files[0]?.content ?? "", /^skills: \[petbox-write-economy\]$/m);
  const oc = planApply(d, "opencode", {}, ctx);
  assert.equal(oc.violations.length, 0, formatViolations(oc.violations));
  assert.ok((oc.files[0]?.content ?? "").includes("# Preloaded Skill: petbox-write-economy"));
});
