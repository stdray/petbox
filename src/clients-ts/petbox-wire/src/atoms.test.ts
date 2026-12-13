// Atom registry + layered resolution unit tests (work: wire-atoms-profiles, phase 4):
//   - the kit registry is DERIVED from definition / PROJECT_SKILLS / delivery-components /
//     roles.json (one source each — kinds and ids must match those registries exactly);
//   - a catalog layer that is ABSENT has no opinion (resolution still succeeds from the kit),
//     while a PRESENT-but-broken layer is a loud AtomSourceError naming the path;
//   - precedence local > roles.json bindings > overlay > public > kit, with the
//     resolved (kit) vs substituted (non-kit winner) distinction visible;
//   - missing-required (direct request) vs missing-optional (transitive depends_on).
//
// Run: node --test src/atoms.test.ts   (or bun test src/atoms.test.ts)

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AtomSourceError,
  atomLayerDirs,
  buildAtomLayers,
  buildBindingAtoms,
  buildKitAtoms,
  loadCatalogAtoms,
  resolveAtomRequests,
  type AtomLayerDirs,
} from "./atoms.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import { DELIVERY_COMPONENT_IDS } from "./delivery-components.ts";
import { PROJECT_SKILLS } from "./skill-files.ts";
import type { RolesFile } from "./roles.ts";

const TEMPLATES_ROOT = join(import.meta.dirname, "templates");

const DEFINITION: AgentDefinition = {
  name: "fixture",
  roles: [
    { slug: "worker", tier: "worker", requiredCapabilities: [] },
    { slug: "scout", tier: "scout", requiredCapabilities: ["spawn_subagents"] },
  ],
};

const ROLES: RolesFile = {
  formatVersion: 2,
  activeProfile: "default",
  profiles: {
    default: {
      agents: {
        "claude-code": {
          roles: { worker: { model: "opus", origin: "owner", provider: null } },
        },
        opencode: {
          roles: { scout: { model: "vendor/model-x", origin: "kit", provider: "vendor" } },
        },
      },
    },
  },
};

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeCatalog(dir: string, atoms: unknown): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "atoms.json");
  writeFileSync(path, typeof atoms === "string" ? atoms : JSON.stringify({ atoms }), "utf8");
  return path;
}

function emptyDirs(home: string): AtomLayerDirs {
  return {
    publicDir: join(home, "catalogs", "public"),
    overlayDir: join(home, "overlay"),
    localDir: join(home, "atoms"),
  };
}

test("kit registry: roles from the definition, skills from PROJECT_SKILLS, chain empty in phase 4", () => {
  const atoms = buildKitAtoms({ definition: DEFINITION, templatesRoot: TEMPLATES_ROOT, kitVersion: "9.9.9" });
  const byKind = (kind: string) => atoms.filter((a) => a.kind === kind);

  assert.deepEqual(
    byKind("role").map((a) => a.id).sort(),
    ["scout", "worker"],
  );
  assert.ok(byKind("role").every((a) => a.version === "9.9.9" && a.cost > 0 && a.source === "kit"));

  assert.deepEqual(
    byKind("skill").map((a) => a.id).sort(),
    PROJECT_SKILLS.map((s) => s.dir).sort(),
  );
  assert.ok(byKind("skill").some((a) => a.id === "petbox-profile-adoption"));

  // Phase 4: chain is a TYPE with validation, not a kit registry — zero kit chain atoms.
  assert.deepEqual(byKind("chain"), []);
});

test("kit registry: protocol/mcp/delivery atoms are derived from delivery-components (no second list)", () => {
  const atoms = buildKitAtoms({ definition: DEFINITION, templatesRoot: TEMPLATES_ROOT });
  const protocol = atoms.find((a) => a.kind === "protocol");
  const mcp = atoms.find((a) => a.kind === "mcp");
  assert.equal(protocol?.id, "protocol");
  assert.equal(mcp?.id, "mcp");
  assert.ok((protocol?.cost ?? 0) > 0, "protocol price comes from componentPrices");
  assert.ok((mcp?.cost ?? 0) > 0);

  const deliveryIds = atoms
    .filter((a) => a.kind === "delivery")
    .map((a) => a.id)
    .sort();
  const expected = DELIVERY_COMPONENT_IDS.filter((id) => id !== "protocol" && id !== "mcp").sort();
  assert.deepEqual(deliveryIds, expected);

  const rolesAtom = atoms.find((a) => a.kind === "delivery" && a.id === "roles");
  const payload = rolesAtom?.payload as { component: string; applyDefault: boolean };
  assert.equal(payload.component, "roles");
  assert.equal(payload.applyDefault, true);
});

test("binding atoms: one per bound <role>@<harness> cell of the active roles profile, canon harnesses only", () => {
  const atoms = buildBindingAtoms(ROLES);
  assert.deepEqual(
    atoms.map((a) => a.id).sort(),
    ["scout@opencode", "worker@claude-code"],
  );
  const worker = atoms.find((a) => a.id === "worker@claude-code");
  assert.equal(worker?.kind, "binding");
  assert.equal(worker?.source, "roles.json");
  assert.deepEqual(worker?.payload, {
    model: "opus",
    provider: null,
    origin: "owner",
    rolesProfile: "default",
  });
  // Unbound cells have NO atom — absence is the fact, never an invented default binding.
  assert.ok(!atoms.some((a) => a.id === "scout@claude-code"));
});

test("absent catalog layers have no opinion: resolution succeeds purely from the kit", () => {
  const home = freshDir("petbox-wire-atoms-absent-");
  try {
    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      roles: ROLES,
      homeDir: home,
      dirs: emptyDirs(home),
      kitVersion: "1.2.3",
    });
    const res = resolveAtomRequests(layers, [
      { kind: "role", id: "worker", required: true },
      { kind: "binding", id: "worker@claude-code", required: true },
    ]);
    const role = res.find((r) => r.kind === "role");
    assert.equal(role?.status, "resolved");
    assert.equal(role?.source, "kit");
    assert.equal(role?.version, "1.2.3");
    const binding = res.find((r) => r.kind === "binding");
    assert.equal(binding?.status, "substituted", "a roles.json binding wins at the local layer, not the kit layer");
    assert.equal(binding?.source, "roles.json");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("present-but-broken catalog layers are LOUD: bad JSON, missing atoms.json, malformed atom, duplicate", () => {
  const home = freshDir("petbox-wire-atoms-broken-");
  try {
    // Directory exists but carries no atoms.json — a promise the layer may not silently break.
    const bare = join(home, "bare");
    mkdirSync(bare, { recursive: true });
    assert.throws(
      () => loadCatalogAtoms(bare, "overlay"),
      (e: unknown) => e instanceof AtomSourceError && /must carry atoms\.json/.test(e.message) && e.path === join(bare, "atoms.json"),
    );

    const badJson = join(home, "badjson");
    writeCatalog(badJson, "{not json");
    assert.throws(() => loadCatalogAtoms(badJson, "public"), /is not valid JSON/);

    const noArray = join(home, "noarray");
    mkdirSync(noArray, { recursive: true });
    writeFileSync(join(noArray, "atoms.json"), JSON.stringify({ nope: [] }), "utf8");
    assert.throws(() => loadCatalogAtoms(noArray, "local"), /"atoms" array/);

    const badKind = join(home, "badkind");
    writeCatalog(badKind, [{ id: "x", kind: "widget", version: "1" }]);
    assert.throws(() => loadCatalogAtoms(badKind, "public"), /kind must be one of/);

    const noVersion = join(home, "noversion");
    writeCatalog(noVersion, [{ id: "x", kind: "chain", version: "" }]);
    assert.throws(() => loadCatalogAtoms(noVersion, "public"), /version is required/);

    const dup = join(home, "dup");
    // Valid phase-7 chain payloads, so the DUPLICATE check (not payload validation)
    // is the failure under test.
    writeCatalog(dup, [
      { id: "x", kind: "chain", version: "1", payload: { candidates: [{ alias: "a" }] } },
      { id: "x", kind: "chain", version: "2", payload: { candidates: [{ alias: "a" }] } },
    ]);
    assert.throws(() => loadCatalogAtoms(dup, "overlay"), /duplicate atom chain:x/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("precedence: local > overlay > public > kit; a non-kit winner is 'substituted' with its provenance", () => {
  const home = freshDir("petbox-wire-atoms-prec-");
  try {
    const dirs = emptyDirs(home);
    // Same skill id in three layers with distinct versions: local must win.
    writeCatalog(dirs.publicDir, [{ id: "petbox", kind: "skill", version: "pub-1", cost: 1 }]);
    writeCatalog(dirs.overlayDir, [{ id: "petbox", kind: "skill", version: "ovl-1", cost: 1 }]);
    writeCatalog(dirs.localDir, [{ id: "petbox", kind: "skill", version: "loc-1", cost: 1 }]);
    // A role only the public catalog seeds (kit lacks it) — substituted, source named.
    writeCatalog(dirs.publicDir, [
      { id: "petbox", kind: "skill", version: "pub-1", cost: 1 },
      { id: "catalog-only", kind: "role", version: "pub-1", cost: 5 },
    ]);

    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      homeDir: home,
      dirs,
      kitVersion: "kit-1",
    });
    const res = resolveAtomRequests(layers, [
      { kind: "skill", id: "petbox", required: true },
      { kind: "role", id: "catalog-only", required: true },
      { kind: "role", id: "worker", required: true },
    ]);
    const skill = res.find((r) => r.kind === "skill");
    assert.equal(skill?.status, "substituted");
    assert.equal(skill?.source, "local");
    assert.equal(skill?.version, "loc-1");
    assert.match(skill?.provenance ?? "", /local:.*atoms\.json$/);
    // Reviewer P2-2: a substituted atom SAYS that its payload is not what gets rendered.
    assert.match(skill?.note ?? "", /catalog payload not rendered in phase 4/);
    assert.match(skill?.note ?? "", /kit SKILL\.md templates/);

    const catalogRole = res.find((r) => r.id === "catalog-only");
    assert.equal(catalogRole?.status, "substituted");
    assert.equal(catalogRole?.source, "public");
    assert.match(catalogRole?.note ?? "", /delivery still renders the kit definition role roster/);

    const kitRole = res.find((r) => r.id === "worker");
    assert.equal(kitRole?.status, "resolved");
    assert.equal(kitRole?.version, "kit-1");
    assert.equal(kitRole?.note, undefined, "a kit-resolved atom carries no substitution note");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("missing-required is a direct request absent everywhere; missing depends_on is only missing-optional", () => {
  const home = freshDir("petbox-wire-atoms-missing-");
  try {
    const dirs = emptyDirs(home);
    writeCatalog(dirs.overlayDir, [
      {
        id: "fast",
        kind: "chain",
        version: "1",
        // Phase 7: a chain atom must carry a valid chain payload (chains.ts) — the
        // phase-4 passthrough of an absent payload is gone by design.
        payload: { candidates: [{ alias: "a" }] },
        depends_on: ["role:ghost", "skill:petbox", "nowhere-atom"],
      },
    ]);
    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      homeDir: home,
      dirs,
    });
    const res = resolveAtomRequests(layers, [
      { kind: "chain", id: "fast", required: true },
      { kind: "role", id: "ghost", required: true },
      { kind: "skill", id: "also-ghost", required: false },
    ]);
    const byKey = new Map(res.map((r) => [`${r.kind}:${r.id}`, r]));
    assert.equal(byKey.get("chain:fast")?.status, "substituted");
    assert.equal(byKey.get("role:ghost")?.status, "missing-required");
    assert.equal(byKey.get("skill:also-ghost")?.status, "missing-optional");
    // role:ghost appears BOTH as a direct required request and as fast's dependency —
    // the direct entry (required) must be the one reported, not downgraded by the dep walk.
    assert.equal(res.filter((r) => r.id === "ghost").length, 1);
    // skill:petbox IS resolvable (kit) — a satisfied dependency produces no line.
    assert.ok(!res.some((r) => r.id === "petbox" && r.status.startsWith("missing")));
    // The bare unknown dep is missing-optional (dependent still resolves).
    const bare = res.find((r) => r.id === "nowhere-atom");
    assert.equal(bare?.status, "missing-optional");
    assert.match(bare?.note ?? "", /chain:fast/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("profile overrides merge into the returned atom payload at the registry level and say so", () => {
  const layers = buildAtomLayers({
    definition: DEFINITION,
    templatesRoot: TEMPLATES_ROOT,
    homeDir: freshDir("petbox-wire-atoms-ovr-"),
    dirs: emptyDirs(freshDir("petbox-wire-atoms-ovr2-")),
  });
  const res = resolveAtomRequests(
    layers,
    [{ kind: "role", id: "worker", required: true }],
    { "role:worker": { tier: "worker-x" } },
  );
  const payload = res[0]?.atom?.payload as { tier: string };
  assert.equal(payload.tier, "worker-x");
  assert.match(res[0]?.note ?? "", /registry level/);
});

test("a substituted atom's override note and its not-rendered note both reach the report", () => {
  const home = freshDir("petbox-wire-atoms-ovr3-");
  try {
    const dirs = emptyDirs(home);
    writeCatalog(dirs.overlayDir, [
      { id: "worker", kind: "role", version: "ovl-1", cost: 1, payload: { tier: "worker", notes: "x" } },
    ]);
    const layers = buildAtomLayers({ definition: DEFINITION, templatesRoot: TEMPLATES_ROOT, homeDir: home, dirs });
    const res = resolveAtomRequests(layers, [{ kind: "role", id: "worker", required: true }], {
      "role:worker": { tier: "worker-y" },
    });
    assert.equal(res[0]?.status, "substituted");
    assert.match(res[0]?.note ?? "", /catalog payload not rendered in phase 4/);
    assert.match(res[0]?.note ?? "", /profile override applied at registry level/);
    assert.equal((res[0]?.atom?.payload as { tier: string }).tier, "worker-y");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("atomLayerDirs: env overrides win, whitespace env is unset, defaults sit under ~/.petbox", () => {
  const home = freshDir("petbox-wire-atoms-dirs-");
  try {
    const defaults = atomLayerDirs(home, {});
    assert.equal(defaults.publicDir, join(home, ".petbox", "catalogs", "public"));
    assert.equal(defaults.overlayDir, join(home, ".petbox", "overlay"));
    assert.equal(defaults.localDir, join(home, ".petbox", "atoms"));

    const custom = atomLayerDirs(home, {
      PETBOX_CATALOG_DIR: "/somewhere/pub",
      PETBOX_OVERLAY_DIR: "  ",
      PETBOX_ATOMS_DIR: "/somewhere/local",
    });
    assert.equal(custom.publicDir, "/somewhere/pub");
    assert.equal(custom.overlayDir, join(home, ".petbox", "overlay"));
    assert.equal(custom.localDir, "/somewhere/local");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
