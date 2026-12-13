// Atom-profile manifest tests (work: wire-atoms-profiles, phase 4):
//   - save/load/list round-trip under a throwaway home; broken/mismatched files are loud;
//   - the default profile snapshots roles.json bindings for BOTH canon harnesses as
//     preferences (the machine truth itself is never written by this module);
//   - resolution: missing-required vs missing-optional, and the phase-4 renderability
//     downgrade (a catalog-only role resolves as data but cannot be rendered → refused);
//   - the component gate (delivery/protocol mode/mcp list intersected with the CLI selection);
//   - binding-preference diffs (model divergences + chain preferences, matches excluded).
//
// Run: node --test src/atom-profile.test.ts   (or bun test src/atom-profile.test.ts)

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AtomProfileError,
  applyProfileComponentGate,
  bindingPreferenceDiffs,
  defaultAtomProfile,
  listAtomProfiles,
  loadAtomProfile,
  resolveAtomProfile,
  saveAtomProfile,
  validateAtomProfile,
  type AtomProfile,
} from "./atom-profile.ts";
import { buildAtomLayers } from "./atoms.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import type { RolesFile } from "./roles.ts";

const TEMPLATES_ROOT = join(import.meta.dirname, "templates");

const DEFINITION: AgentDefinition = {
  name: "fixture",
  roles: [
    { slug: "worker", tier: "worker", requiredCapabilities: [] },
    { slug: "scout", tier: "scout", requiredCapabilities: [] },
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
          roles: {
            worker: { model: "vendor/worker-1", origin: "owner", provider: "vendor" },
            scout: { model: "vendor/scout-1", origin: "kit", provider: "vendor" },
          },
        },
      },
    },
  },
};

function freshHome(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "petbox-wire-atom-profile-")));
}

function profile(overrides: Partial<AtomProfile> = {}): AtomProfile {
  return {
    name: "demo",
    version: "1",
    atoms: { protocol: "full" },
    overrides: {},
    bindings: {},
    ...overrides,
  };
}

test("validate: a well-formed manifest passes; malformed fields are loud and name the path", () => {
  const ok = validateAtomProfile(
    {
      name: "demo",
      version: "1",
      atoms: { roles: ["worker"], protocol: "full", delivery: ["roles"] },
      bindings: { "worker@claude-code": "opus" },
    },
    "/x/demo.json",
  );
  assert.equal(ok.name, "demo");
  assert.deepEqual(ok.atoms.roles, ["worker"]);

  assert.throws(
    () => validateAtomProfile({ name: "demo", version: "1", atoms: { protocol: "loud" } }, "/x/demo.json"),
    (e: unknown) => e instanceof AtomProfileError && /atoms\.protocol must be one of/.test(e.message),
  );
  assert.throws(
    () =>
      validateAtomProfile(
        { name: "demo", version: "1", atoms: { protocol: "full", delivery: ["warp-drive"] } },
        "/x/demo.json",
      ),
    /unknown component\(s\): 'warp-drive'/,
  );
  assert.throws(
    () =>
      validateAtomProfile(
        { name: "demo", version: "1", atoms: { protocol: "full" }, bindings: { "worker@droid": "opus" } },
        "/x/demo.json",
      ),
    /bindings key 'worker@droid'/,
  );
  assert.throws(
    () => validateAtomProfile({ name: "../escape", version: "1", atoms: { protocol: "full" } }, "/x/demo.json"),
    /invalid atom profile name/,
  );
  assert.throws(() => validateAtomProfile({ version: "1", atoms: { protocol: "full" } }, "/x/demo.json"), /name is required/);
});

test("overrides keys must be <kind>:<id> with a known kind — a bad key is a LOUD load error, not a no-op", () => {
  const good = validateAtomProfile(
    {
      name: "demo",
      version: "1",
      atoms: { protocol: "full" },
      overrides: { "role:worker": { tier: "worker" }, "skill:petbox": { x: 1 } },
    },
    "/x/demo.json",
  );
  assert.deepEqual(Object.keys(good.overrides).sort(), ["role:worker", "skill:petbox"]);

  // No separator, no kind, unknown kind, and an empty id are all malformed.
  for (const key of ["worker", "role", ":worker", "widget:worker", "role:"]) {
    assert.throws(
      () =>
        validateAtomProfile(
          { name: "demo", version: "1", atoms: { protocol: "full" }, overrides: { [key]: {} } },
          "/x/demo.json",
        ),
      (e: unknown) =>
        e instanceof AtomProfileError &&
        /overrides key\(s\) must be <kind>:<id> with kind one of/.test(e.message) &&
        e.message.includes(`'${key}'`),
      `override key '${key}' must be refused`,
    );
  }
});

test("save/load/list round-trip under a throwaway home; missing and broken files are loud", () => {
  const home = freshHome();
  try {
    const saved = saveAtomProfile(
      profile({
        atoms: { roles: ["worker"], skills: ["petbox"], protocol: "off", delivery: ["roles"], mcp: [] },
        bindings: { "worker@opencode": "vendor/worker-1" },
      }),
      home,
    );
    assert.equal(saved, join(home, ".petbox", "profiles", "demo.json"));
    const loaded = loadAtomProfile("demo", home);
    assert.deepEqual(loaded.atoms.roles, ["worker"]);
    assert.equal(loaded.bindings["worker@opencode"], "vendor/worker-1");
    // The bytes on disk are the public manifest shape (export is a re-serialization of these).
    const onDisk = JSON.parse(readFileSync(saved, "utf8")) as AtomProfile;
    assert.equal(onDisk.name, "demo");

    assert.deepEqual(
      listAtomProfiles(home).map((p) => p.name),
      ["demo"],
    );
    assert.throws(() => loadAtomProfile("nope", home), /not found at .*nope\.json/);
    assert.throws(() => loadAtomProfile("../escape", home), /invalid atom profile name/);

    // Broken JSON in the winning location: loud, path named — never a silent empty profile.
    const profilesDir = join(home, ".petbox", "profiles");
    writeFileSync(join(profilesDir, "broken.json"), "{nope", "utf8");
    assert.throws(() => loadAtomProfile("broken", home), /is not valid JSON/);

    // A malformed overrides key fails the LOAD (not silently ignored at resolution time).
    writeFileSync(
      join(profilesDir, "badoverride.json"),
      JSON.stringify({ name: "badoverride", version: "1", atoms: { protocol: "full" }, overrides: { worker: {} } }),
      "utf8",
    );
    assert.throws(() => loadAtomProfile("badoverride", home), /overrides key\(s\) must be <kind>:<id>/);

    // Filename/name mismatch: the filename is the identity the operator typed.
    writeFileSync(
      join(profilesDir, "renamed.json"),
      JSON.stringify({ name: "original", version: "1", atoms: { protocol: "full" } }),
      "utf8",
    );
    assert.throws(() => loadAtomProfile("renamed", home), /declares name 'original' but lives at <renamed>\.json/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("overlay fallback: a profile only in the overlay loads; a local one wins the same name", () => {
  const home = freshHome();
  const overlay = join(home, "my-overlay");
  try {
    mkdirSync(join(overlay, "profiles"), { recursive: true });
    writeFileSync(
      join(overlay, "profiles", "shared.json"),
      JSON.stringify({ name: "shared", version: "1", atoms: { roles: ["scout"], protocol: "full" } }),
      "utf8",
    );
    const fromOverlay = loadAtomProfile("shared", home, { overlayDir: overlay });
    assert.deepEqual(fromOverlay.atoms.roles, ["scout"]);

    saveAtomProfile(profile({ name: "shared", atoms: { roles: ["worker"], protocol: "full" } }), home);
    const localWins = loadAtomProfile("shared", home, { overlayDir: overlay });
    assert.deepEqual(localWins.atoms.roles, ["worker"]);

    const listed = listAtomProfiles(home, { overlayDir: overlay });
    assert.equal(listed.filter((p) => p.name === "shared").length, 1);
    assert.equal(listed.find((p) => p.name === "shared")?.source, "local");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("default profile: every kit role/skill + a roles.json binding snapshot for BOTH canon harnesses", () => {
  const p = defaultAtomProfile("snap", {
    kitRoleIds: ["worker", "scout"],
    kitSkillIds: ["petbox", "petbox-methodology"],
    roles: ROLES,
  });
  assert.deepEqual(p.atoms.roles, ["worker", "scout"]);
  assert.deepEqual(p.atoms.skills, ["petbox", "petbox-methodology"]);
  assert.equal(p.atoms.protocol, "full");
  assert.deepEqual(p.bindings, {
    "worker@claude-code": "opus",
    "worker@opencode": "vendor/worker-1",
    "scout@opencode": "vendor/scout-1",
  });

  const noBindings = defaultAtomProfile("snap", {
    kitRoleIds: ["worker"],
    kitSkillIds: ["petbox"],
    roles: ROLES,
    includeBindings: false,
    rolesSubset: ["worker"],
  });
  assert.deepEqual(noBindings.atoms.roles, ["worker"]);
  assert.deepEqual(noBindings.bindings, {});
});

test("resolution: a named-but-absent atom is missing-required; a chain preference gap is missing-required too (phase 7)", () => {
  const home = freshHome();
  try {
    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      roles: ROLES,
      homeDir: home,
    });
    const p = profile({
      atoms: { roles: ["worker", "ghost"], chains: [], protocol: "full" },
      bindings: { "worker@opencode": "chain:absent-chain" },
    });
    const res = resolveAtomProfile(p, layers, {
      roles: new Set(["worker", "scout"]),
      skills: new Set(["petbox"]),
    });
    // Phase 7 semantics change: a chain named by a binding PREFERENCE grades
    // missing-required (apply --profile refuses) — a binding on an absent chain
    // renders nothing. (Phase 4 graded it missing-optional; that contract is retired.)
    assert.deepEqual(
      res.missingRequired.map((r) => r.id),
      ["ghost", "absent-chain"],
    );
    assert.ok(res.missingRequired.some((r) => r.kind === "chain" && r.id === "absent-chain"));
    assert.ok(res.resolutions.some((r) => r.kind === "role" && r.id === "worker" && r.status === "resolved"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("renderability downgrade: a catalog-only role resolves as data but phase-4 delivery refuses it", () => {
  const home = freshHome();
  try {
    const overlayDir = join(home, "overlay");
    mkdirSync(overlayDir, { recursive: true });
    writeFileSync(
      join(overlayDir, "atoms.json"),
      JSON.stringify({
        atoms: [{ id: "catalog-only", kind: "role", version: "7", cost: 3, payload: { tier: "worker" } }],
      }),
      "utf8",
    );
    const layers = buildAtomLayers({
      definition: DEFINITION,
      templatesRoot: TEMPLATES_ROOT,
      roles: ROLES,
      homeDir: home,
      dirs: {
        publicDir: join(home, "catalogs", "public"),
        overlayDir,
        localDir: join(home, "atoms"),
      },
    });
    const p = profile({ atoms: { roles: ["catalog-only"], protocol: "off" } });

    const plain = resolveAtomProfile(p, layers);
    assert.equal(plain.resolutions.find((r) => r.id === "catalog-only")?.status, "substituted");

    const gated = resolveAtomProfile(p, layers, {
      roles: new Set(DEFINITION.roles.map((r) => r.slug)),
      skills: new Set(["petbox"]),
    });
    const downgraded = gated.resolutions.find((r) => r.id === "catalog-only");
    assert.equal(downgraded?.status, "missing-required");
    assert.match(downgraded?.note ?? "", /phase-4 delivery renders only definition roles/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("component gate: delivery list + protocol mode + mcp list intersect the CLI selection (narrow-only)", () => {
  const cli = new Set(["roles", "skills", "gitignore"] as const);

  // Protocol mode full ADDS protocol to the profile's allowed set — but the gate only ever
  // narrows the CLI selection, so it appears only when the CLI selected it too (--only protocol).
  const full = applyProfileComponentGate(
    profile({ atoms: { roles: ["worker"], protocol: "full", delivery: ["roles", "skills"] } }),
    new Set(["roles", "skills", "protocol"] as const),
  );
  assert.deepEqual([...full.selected].sort(), ["protocol", "roles", "skills"]);
  const fullNarrowed = applyProfileComponentGate(
    profile({ atoms: { roles: ["worker"], protocol: "full", delivery: ["roles", "skills"] } }),
    cli,
  );
  assert.deepEqual([...fullNarrowed.selected].sort(), ["roles", "skills"]);

  const off = applyProfileComponentGate(
    profile({ atoms: { protocol: "off", delivery: ["roles", "skills", "protocol"], mcp: [] } }),
    new Set(["roles", "skills", "protocol", "mcp"] as const),
  );
  assert.deepEqual([...off.selected].sort(), ["roles", "skills"]);
  assert.ok(off.notes.some((n) => /protocol mode off/.test(n)));
  assert.ok(off.notes.some((n) => /atoms\.mcp is empty/.test(n)));

  const pointer = applyProfileComponentGate(
    profile({ atoms: { protocol: "pointer-only", delivery: ["roles", "protocol"] } }),
    new Set(["roles", "protocol"] as const),
  );
  assert.deepEqual([...pointer.selected], ["roles"]);
  assert.ok(pointer.notes.some((n) => /RESERVED|reserved/.test(n)), "pointer-only is announced as reserved, never imitated");

  // Absent policy fields leave the CLI selection untouched (protocol/mcp follow the mode/list
  // only when declared; with protocol full + no delivery list the CLI set still caps the result).
  const open = applyProfileComponentGate(profile({ atoms: { protocol: "full" } }), cli);
  assert.deepEqual([...open.selected].sort(), ["gitignore", "roles", "skills"]);
});

test("binding preference diffs: divergences and chain prefs reported, matches and roles.json untouched", () => {
  const p = profile({
    bindings: {
      "worker@claude-code": "opus", // matches ROLES → no diff
      "worker@opencode": "vendor/other", // diverges
      "scout@claude-code": "sonnet", // unbound in ROLES
      "scout@opencode": "chain:fast", // chain preference: always reported
    },
  });
  const diffs = bindingPreferenceDiffs(p, ROLES);
  assert.deepEqual(
    diffs.map((d) => d.key).sort(),
    ["scout@claude-code", "scout@opencode", "worker@opencode"],
  );
  const divergent = diffs.find((d) => d.key === "worker@opencode");
  assert.equal(divergent?.current, "vendor/worker-1");
  assert.equal(divergent?.kind, "model");
  const unbound = diffs.find((d) => d.key === "scout@claude-code");
  assert.equal(unbound?.current, null);
  const chain = diffs.find((d) => d.key === "scout@opencode");
  assert.equal(chain?.kind, "chain");
  assert.equal(chain?.current, "vendor/scout-1");
});
