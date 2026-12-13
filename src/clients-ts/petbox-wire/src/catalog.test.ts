// Catalog pull + catalog skill materialization tests (work: wire-atoms-catalog-repo, phase 5):
//   - `catalog pull` clones into an empty cache (public + overlay targets), a repeat pull
//     fast-forwards, a dirty cache refuses without touching the dirt, and a BROKEN catalog
//     refuses loudly without being activated (fresh: cache not created; update: rolled back);
//   - a profile-selected catalog skill (id absent from the kit) resolves as `substituted`
//     (not the phase-4 missing-required downgrade) and materializes into .claude/skills with
//     the managed marker guaranteed, through the real writeSkillFiles pipeline AND end-to-end
//     via `apply --profile`;
//   - a catalog-only ROLE stays data-only: still downgraded to missing-required.
// All fixtures are LOCAL temp git repos — no network anywhere (file paths as remotes).
//
// Run: node --test src/catalog.test.ts   (or bun test src/catalog.test.ts)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pullCatalog, CatalogPullError } from "./catalog-pull.ts";
import { catalogSkillMaterializations, renderableSkillIds } from "./catalog-skills.ts";
import { buildAtomLayers } from "./atoms.ts";
import { resolveAtomProfile, type AtomProfile } from "./atom-profile.ts";
import { writeSkillFiles } from "./skill-files.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const TEMPLATES_ROOT = join(import.meta.dirname, "templates");

const DEFINITION: AgentDefinition = {
  name: "fixture",
  roles: [{ slug: "worker", tier: "worker", requiredCapabilities: [] }],
};

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function git(dir: string, args: string[]): void {
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
}

/** A temp git repo shaped like a catalog: atoms.json + skills/<id>/SKILL.md (+ optional extras). */
function makeCatalogRepo(
  dir: string,
  opts: {
    readonly atomsJson?: string;
    readonly skillId?: string;
    readonly skillBody?: string;
    readonly extraFile?: { readonly name: string; readonly body: string };
  } = {},
): string {
  mkdirSync(dir, { recursive: true });
  const skillId = opts.skillId ?? "acme-catalog-skill";
  const atoms =
    opts.atomsJson ??
    JSON.stringify({
      atoms: [
        {
          id: skillId,
          kind: "skill",
          version: "1",
          cost: 10,
          payload: {
            path: `skills/${skillId}/SKILL.md`,
            digestMode: "manual",
            ...(opts.extraFile ? { extraFiles: [opts.extraFile.name] } : {}),
          },
        },
        { id: "catalog-only-role", kind: "role", version: "1", cost: 3, payload: { tier: "worker" } },
      ],
    });
  writeFileSync(join(dir, "atoms.json"), atoms, "utf8");
  if (opts.skillBody !== undefined) {
    const skillDir = join(dir, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    // Deliberately NO managed marker in the source body: materialization must guarantee it.
    writeFileSync(join(skillDir, "SKILL.md"), opts.skillBody, "utf8");
    if (opts.extraFile) writeFileSync(join(skillDir, opts.extraFile.name), opts.extraFile.body, "utf8");
  }
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "catalog@test.invalid"]);
  git(dir, ["config", "user.name", "catalog-test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "catalog v1"]);
  return dir;
}

function commitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message]);
}

test("pull into an empty cache clones and validates with the resolver's loader; overlay goes to the overlay dir", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const src = makeCatalogRepo(join(freshDir("petbox-wire-catalog-src-"), "repo"));
  try {
    const pub = pullCatalog({ source: src, homeDir: home, env: {} });
    assert.equal(pub.action, "cloned");
    assert.equal(pub.dir, join(home, ".petbox", "catalogs", "public"));
    assert.equal(pub.atomCount, 2);
    assert.ok(existsSync(join(pub.dir, "atoms.json")));

    const ovl = pullCatalog({ source: src, overlay: true, homeDir: home, env: {} });
    assert.equal(ovl.target, "overlay");
    assert.equal(ovl.dir, join(home, ".petbox", "overlay"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(dirnameOf(src), { recursive: true, force: true });
  }
});

function dirnameOf(p: string): string {
  return join(p, "..");
}

test("repeat pull fast-forwards the cache to the new catalog commit", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"));
  try {
    const first = pullCatalog({ source: src, homeDir: home, env: {} });
    assert.match(readFileSync(join(first.dir, "atoms.json"), "utf8"), /"version":"1"/);

    // v2: rename the skill atom version.
    const atomsPath = join(src, "atoms.json");
    const v2 = JSON.parse(readFileSync(atomsPath, "utf8")) as { atoms: Array<Record<string, unknown>> };
    v2.atoms[0]!["version"] = "2";
    writeFileSync(atomsPath, JSON.stringify(v2), "utf8");
    commitAll(src, "catalog v2");

    const second = pullCatalog({ source: src, homeDir: home, env: {} });
    assert.equal(second.action, "pulled");
    assert.match(readFileSync(join(second.dir, "atoms.json"), "utf8"), /"version":"2"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
  }
});

test("a dirty cache refuses the pull and the local edit survives byte-for-byte", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"));
  try {
    const first = pullCatalog({ source: src, homeDir: home, env: {} });
    const dirtyText = `${readFileSync(join(first.dir, "atoms.json"), "utf8")}\n// local edit\n`;
    writeFileSync(join(first.dir, "atoms.json"), dirtyText, "utf8");

    assert.throws(
      () => pullCatalog({ source: src, homeDir: home, env: {} }),
      (e: unknown) => e instanceof CatalogPullError && /dirty working tree/.test(e.message) && e.message.includes(first.dir),
    );
    assert.equal(readFileSync(join(first.dir, "atoms.json"), "utf8"), dirtyText);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
  }
});

test("a broken catalog refuses a fresh pull and the cache is NOT created", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"), { atomsJson: "{not json" });
  try {
    assert.throws(
      () => pullCatalog({ source: src, homeDir: home, env: {} }),
      (e: unknown) => e instanceof CatalogPullError && /INVALID/.test(e.message) && /not activated|not created/.test(e.message),
    );
    assert.ok(!existsSync(join(home, ".petbox", "catalogs", "public")), "no broken cache left behind as a present layer");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
  }
});

test("a broken catalog on UPDATE refuses and rolls the cache back to the previous valid HEAD", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"));
  try {
    const first = pullCatalog({ source: src, homeDir: home, env: {} });
    const goodText = readFileSync(join(first.dir, "atoms.json"), "utf8");

    writeFileSync(join(src, "atoms.json"), JSON.stringify({ atoms: [{ id: "x", kind: "widget", version: "1" }] }), "utf8");
    commitAll(src, "break the catalog");

    assert.throws(
      () => pullCatalog({ source: src, homeDir: home, env: {} }),
      (e: unknown) => e instanceof CatalogPullError && /INVALID after pull/.test(e.message) && /rolled back/.test(e.message),
    );
    assert.equal(readFileSync(join(first.dir, "atoms.json"), "utf8"), goodText, "previous valid catalog restored");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
  }
});

test("catalog skill: resolves substituted (materialized note), materializes with marker + substitution, idempotent", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"), {
    skillBody:
      "---\nname: acme-catalog-skill\ndescription: Use in fixture project {{PROJECT}} only.\n---\n\nBody for {{PROJECT}}.\n",
    extraFile: { name: "helper.mjs", body: "export const x = 1;\n" },
  });
  const project = freshDir("petbox-wire-catalog-proj-");
  try {
    const pulled = pullCatalog({ source: src, homeDir: home, env: {} });
    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      homeDir: home,
      env: {},
    });

    const profile: AtomProfile = {
      name: "withcat",
      version: "1",
      atoms: {
        roles: ["worker", "catalog-only-role"],
        skills: ["acme-catalog-skill"],
        protocol: "off",
        delivery: ["roles", "skills"],
        mcp: [],
      },
      overrides: {},
      bindings: {},
    };
    const resolution = resolveAtomProfile(profile, layers, {
      roles: new Set(DEFINITION.roles.map((r) => r.slug)),
      skills: renderableSkillIds(layers),
    });
    const skillRes = resolution.resolutions.find((r) => r.kind === "skill");
    assert.equal(skillRes?.status, "substituted", "catalog skill is substituted, not downgraded");
    assert.equal(skillRes?.source, "public");
    assert.match(skillRes?.note ?? "", /catalog skill materialized from the public payload/);

    const roleRes = resolution.resolutions.find((r) => r.kind === "role" && r.id === "catalog-only-role");
    assert.equal(roleRes?.status, "missing-required", "catalog roles stay data-only (phase 4 downgrade unchanged)");

    const mats = catalogSkillMaterializations(layers, new Set(["acme-catalog-skill"]));
    assert.equal(mats.length, 1);
    const mat = mats[0]!;
    assert.equal(mat.templatesRoot, join(pulled.dir, "skills"));

    const out1 = writeSkillFiles(project, mat.templatesRoot, "fixture-proj", "ws-1", "PETBOX_FIXTURE_API_KEY", [mat.spec]);
    assert.ok(out1.writes.every((w) => w.kind === "written"), JSON.stringify(out1.writes));
    const skillMd = readFileSync(join(project, ".claude", "skills", "acme-catalog-skill", "SKILL.md"), "utf8");
    assert.match(skillMd, /# petbox: managed/, "managed marker guaranteed despite marker-less source");
    assert.match(skillMd, /name: acme-catalog-skill/);
    assert.ok(!skillMd.includes("{{PROJECT}}"), "template substitution ran");
    assert.match(skillMd, /fixture-proj/);
    // The marker sits INSIDE the frontmatter (before the closing ---), where the provenance reader looks.
    const fmEnd = skillMd.indexOf("\n---", 3);
    assert.ok(skillMd.slice(0, fmEnd).includes("# petbox: managed"));

    const asset = readFileSync(join(project, ".claude", "skills", "acme-catalog-skill", "helper.mjs"), "utf8");
    assert.ok(asset.startsWith("// petbox: managed\n"), "asset first line is the comment marker");

    // Idempotent refresh: second write recognizes its own marker and reports unchanged.
    const out2 = writeSkillFiles(project, mat.templatesRoot, "fixture-proj", "ws-1", "PETBOX_FIXTURE_API_KEY", [mat.spec]);
    assert.ok(out2.writes.some((w) => w.kind === "written" && w.reason === "unchanged"), JSON.stringify(out2.writes));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

// ---- CLI end-to-end (the apply-profile.test.ts harness, trimmed) ------------------------------

const ENV_VAR = "PETBOX_CATALOG_TEST_API_KEY";

function runWireSync(args: string[], homeDir: string, cwd: string, extraEnv: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [WIRE_TS, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, USERPROFILE: homeDir, HOME: homeDir, HOMEDRIVE: undefined, HOMEPATH: undefined, ...extraEnv },
  });
  return { out: `${r.stdout ?? ""}${r.stderr ?? ""}`, status: r.status };
}

// Async twin for runs that talk to the fake /api/auth/validate server IN THIS PROCESS — a
// spawnSync there would deadlock the server until the probe times out (skills skipped).
function runWire(
  args: string[],
  homeDir: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WIRE_TS, ...args], {
      cwd,
      env: { ...process.env, USERPROFILE: homeDir, HOME: homeDir, HOMEDRIVE: undefined, HOMEPATH: undefined, ...extraEnv },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ out, status }));
  });
}

async function startFakeServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if ((req.url ?? "").includes("/api/auth/validate")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ workspace: "ws-catalog" }));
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

test("CLI: catalog pull clones; apply --profile materializes the catalog skill into .claude/skills", async () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"), {
    skillBody: "---\nname: acme-catalog-skill\ndescription: Use in {{PROJECT}}.\n---\n\nFor {{PROJECT}}.\n",
  });
  const project = makeGitWorkingTree(freshDir("petbox-wire-catalog-proj-"));
  const server = await startFakeServer();
  try {
    // CLI pull first (the phase-5 verb itself), into the throwaway HOME cache.
    const pull = runWireSync(["catalog", "pull", src], home, project);
    assert.equal(pull.status, 0, pull.out);
    assert.match(pull.out, /catalog pull: cloned/);
    assert.match(pull.out, /2 atom\(s\) validated/);

    // Registry + profile selecting the catalog skill and one kit role.
    const petboxDir = join(home, ".petbox");
    mkdirSync(petboxDir, { recursive: true });
    writeFileSync(
      join(petboxDir, "projects.json"),
      JSON.stringify({ entries: [{ prefix: project, project: "catalog-proj", envVar: ENV_VAR, baseUrl: server.baseUrl }] }, null, 2),
      "utf8",
    );
    writeFileSync(join(petboxDir, "keys.json"), JSON.stringify({ [ENV_VAR]: "fake-key-value" }), "utf8");
    const profilesDir = join(petboxDir, "profiles");
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(
      join(profilesDir, "withcat.json"),
      JSON.stringify({
        name: "withcat",
        version: "1",
        atoms: { roles: ["worker"], skills: ["acme-catalog-skill"], chains: [], protocol: "off", delivery: ["roles", "skills", "gitignore"], mcp: [] },
        overrides: {},
        bindings: {},
      }),
      "utf8",
    );

    const run = await runWire(["apply", "--harness", "claude-code,opencode", "--roles=project", "--profile", "withcat"], home, project);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /skill:acme-catalog-skill — substituted/);
    assert.match(run.out, /catalog skill materialized/);

    const skillMdPath = join(project, ".claude", "skills", "acme-catalog-skill", "SKILL.md");
    assert.ok(existsSync(skillMdPath), run.out);
    const skillMd = readFileSync(skillMdPath, "utf8");
    assert.match(skillMd, /# petbox: managed/);
    assert.match(skillMd, /catalog-proj/);

    // Reviewer P2-2: doctor must SEE catalog skills. Move the catalog payload on after
    // materialization: the materialized copy is now stale relative to its catalog source, and
    // doctor has to say so instead of "every materialized copy matches".
    const cacheSkill = join(home, ".petbox", "catalogs", "public", "skills", "acme-catalog-skill", "SKILL.md");
    writeFileSync(cacheSkill, `${readFileSync(cacheSkill, "utf8")}\nThe catalog moved on.\n`, "utf8");
    const doctor = await runWire(["doctor"], home, project);
    assert.match(doctor.out, /DRIFTED from the current template/);
    assert.match(doctor.out, /acme-catalog-skill/, "the drift line names the catalog skill, not just a count");
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("a cache directory inside ANOTHER git working tree refuses the pull and leaves that repo alone", () => {
  // Reviewer P2-1: `--is-inside-work-tree` is true for any path inside any checkout, so a cache
  // directory nested in a foreign repository used to reach the update path — `remote set-url` +
  // `pull` against somebody else's repo. Only a directory that IS its own toplevel is a cache.
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"));
  const parent = makeGitWorkingTree(freshDir("petbox-wire-catalog-parent-"));
  try {
    writeFileSync(join(parent, "README.md"), "# somebody else's repo\n", "utf8");
    commitAll(parent, "parent repo");
    const nested = join(parent, "cache");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "local-note.txt"), "not ours\n", "utf8");

    assert.throws(
      () => pullCatalog({ source: src, homeDir: home, env: { PETBOX_CATALOG_DIR: nested } }),
      (e: unknown) =>
        e instanceof CatalogPullError && /is not a git repository root/.test(e.message) && e.message.includes(nested),
    );
    // The foreign repository is untouched: no remote added, no index/HEAD movement, no clone.
    assert.equal(execFileSync("git", ["-C", parent, "remote"], { encoding: "utf8" }).trim(), "");
    assert.equal(readFileSync(join(nested, "local-note.txt"), "utf8"), "not ours\n");
    assert.ok(!existsSync(join(nested, ".git")), "nothing was cloned into the nested directory");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test("CLI: catalog pull of a broken catalog exits 1 and creates no cache", () => {
  const home = freshDir("petbox-wire-catalog-home-");
  const srcRoot = freshDir("petbox-wire-catalog-src-");
  const src = makeCatalogRepo(join(srcRoot, "repo"), { atomsJson: "{broken" });
  const cwd = freshDir("petbox-wire-catalog-cwd-");
  try {
    const run = runWireSync(["catalog", "pull", src], home, cwd);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, /INVALID/);
    assert.ok(!existsSync(join(home, ".petbox", "catalogs", "public")));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
