// Unit tests for `profile derive` (profile-derive.ts, card wire-adoption-guidance-gaps):
//   - bindings rewritten from roles.json's target-harness cells, previous preferences
//     kept only when classifyModel accepts them for the target, drops always reported;
//   - destination collision refused at the local profiles dir;
//   - chains unchanged by default (proposals only), --extend-chains appends target-only
//     aliases and drops other-harness-only candidates, recorded as a chain override;
//   - source loading from a public catalog's profiles/ (the petbox-atoms layout);
//   - resolveChainBindings honoring a profile chain override (the render seam).
// Run: node --test src/profile-derive.test.ts (via the package test script).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  listAtomProfiles,
  loadAtomProfile,
  saveAtomProfile,
  validateAtomProfile,
  type AtomProfile,
} from "./atom-profile.ts";
import type { AtomLayer } from "./atoms.ts";
import { resolveChainBindings } from "./chains.ts";
import { assertDeriveDestinationFree, deriveAtomProfile } from "./profile-derive.ts";
import type { RolesFile } from "./roles.ts";

function rolesWith(bindings: Record<string, Record<string, string>>): RolesFile {
  const agents: Record<string, { roles: Record<string, { model: string }> }> = {};
  for (const [harness, roles] of Object.entries(bindings)) {
    agents[harness] = { roles: Object.fromEntries(Object.entries(roles).map(([r, m]) => [r, { model: m }])) };
  }
  return { formatVersion: 2, activeProfile: "default", profiles: { default: { agents } } } as unknown as RolesFile;
}

function chainLayer(candidates: unknown[], extraChains: Array<{ id: string; candidates: unknown[] }> = []): AtomLayer[] {
  const mk = (id: string, cands: unknown[]) => ({
    id,
    kind: "chain" as const,
    version: "1",
    payload: { candidates: cands, triggers: ["user", "retry"] },
    cost: 0,
    depends_on: [] as string[],
    provenance: `public:test/${id}`,
    source: "public" as const,
  });
  return [{ source: "public", atoms: [mk("fast", candidates), ...extraChains.map((c) => mk(c.id, c.candidates))] }];
}

const SOURCE: AtomProfile = validateAtomProfile(
  {
    name: "base",
    version: "1",
    atoms: { roles: ["worker", "scout", "main"], skills: [], chains: ["fast"], protocol: "full" },
    bindings: {
      "worker@claude-code": "opus",
      "scout@claude-code": "chain:fast",
      "main@claude-code": "vendor/main-model",
    },
  },
  "/x/base.json",
);

const ALIASES = {
  "go-flash": { opencode: "opencode-go/flash", "claude-code": "haiku" },
  "go-pro": { opencode: "opencode-go/pro", harnesses: ["opencode"], free: true },
  "cc-only": { "claude-code": "opus", harnesses: ["claude-code"] },
};

test("derive bindings: roles.json target wins; valid previous preference kept; foreign dropped with a note", () => {
  const roles = rolesWith({ opencode: { worker: "opencode-go/worker-1" } });
  const res = deriveAtomProfile(SOURCE, "base-opencode", {
    targetHarness: "opencode",
    roles,
    aliases: ALIASES,
    layers: chainLayer([{ alias: "go-flash" }]),
  });
  // worker: rewritten from roles.json's opencode cell.
  assert.equal(res.profile.bindings["worker@opencode"], "opencode-go/worker-1");
  assert.match(res.lines.join("\n"), /binding worker@opencode: rewritten from roles\.json/);
  // scout: no roles.json opencode cell; chain:fast is known to every harness → kept.
  assert.equal(res.profile.bindings["scout@opencode"], "chain:fast");
  assert.match(res.lines.join("\n"), /binding scout@claude-code -> scout@opencode: kept/);
  // main: previous preference "vendor/main-model" — opencode is open-policy (known), so kept.
  assert.equal(res.profile.bindings["main@opencode"], "vendor/main-model");
  // Nothing leaks at the old harness, and the selection is carried over untouched.
  assert.equal(Object.keys(res.profile.bindings).some((k) => k.endsWith("@claude-code")), false);
  assert.deepEqual(res.profile.atoms.roles, ["worker", "scout", "main"]);
  assert.equal(res.profile.name, "base-opencode");

  // Same source derived for claude-code with NO roles.json claude-code cells: "opus" is
  // known (kept), chain kept, but "vendor/main-model" is foreign-shaped for claude-code
  // (provider/model) → DROPPED, loudly.
  const cc = deriveAtomProfile(SOURCE, "base-cc", {
    targetHarness: "claude-code",
    roles: rolesWith({}),
    aliases: ALIASES,
    layers: chainLayer([{ alias: "go-flash" }]),
  });
  assert.equal(cc.profile.bindings["worker@claude-code"], "opus");
  assert.equal(cc.profile.bindings["main@claude-code"], undefined);
  assert.match(
    cc.lines.join("\n"),
    /binding main@claude-code: DROPPED — 'vendor\/main-model' is not valid for harness 'claude-code'/,
  );
  assert.match(cc.lines.join("\n"), /binding main@claude-code: no binding carried over/);
});

test("derive chains default: unchanged, target-only alias reported as an extension candidate (no override written)", () => {
  const res = deriveAtomProfile(SOURCE, "base-opencode", {
    targetHarness: "opencode",
    roles: rolesWith({}),
    aliases: ALIASES,
    layers: chainLayer([{ alias: "go-flash" }]),
  });
  assert.equal(res.profile.overrides["chain:fast"], undefined);
  const text = res.lines.join("\n");
  assert.match(text, /chain fast: unchanged \(1 candidate\(s\)\)/);
  assert.match(text, /chain fast: extension candidate 'go-pro' \(free\) — alias marked harnesses=\[opencode\] only/);
});

test("derive --extend-chains: appends target-only alias (thinking from another chain), drops other-harness-only candidates", () => {
  const layers = chainLayer(
    [
      { alias: "go-flash" },
      { alias: "cc-only" }, // alias-level harnesses=[claude-code] → dropped for opencode
      { alias: "other-only", harnesses: ["claude-code"] }, // candidate-level mark → dropped
    ],
    [{ id: "deep", candidates: [{ alias: "go-pro", thinking: "high" }] }],
  );
  const res = deriveAtomProfile(SOURCE, "base-opencode", {
    targetHarness: "opencode",
    roles: rolesWith({}),
    aliases: ALIASES,
    layers,
    extendChains: true,
  });
  const text = res.lines.join("\n");
  assert.match(text, /chain fast: candidate 'cc-only' DROPPED/);
  assert.match(text, /chain fast: candidate 'other-only' DROPPED/);
  assert.match(text, /chain fast: candidate 'go-pro' APPENDED \(thinking 'high'/);
  const override = res.profile.overrides["chain:fast"] as { candidates: Array<{ alias: string; thinking?: string }> };
  assert.deepEqual(
    override.candidates.map((c) => c.alias),
    ["go-flash", "go-pro"],
  );
  assert.equal(override.candidates[1]?.thinking, "high");
  // The derived manifest re-validates as-is (saveAtomProfile's own gate).
  validateAtomProfile(JSON.parse(JSON.stringify(res.profile)) as unknown, "/x/base-opencode.json");
});

test("derive: a referenced chain with no atom in any layer is reported unchanged, never invented", () => {
  const res = deriveAtomProfile(SOURCE, "base-opencode", {
    targetHarness: "opencode",
    roles: rolesWith({}),
    aliases: ALIASES,
    layers: [{ source: "kit", atoms: [] }],
    extendChains: true,
  });
  assert.match(res.lines.join("\n"), /chain fast: no chain atom in any layer — candidates unchanged/);
  assert.equal(res.profile.overrides["chain:fast"], undefined);
});

test("derive destination collision refuses; a free name passes", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "petbox-derive-")));
  try {
    saveAtomProfile(
      validateAtomProfile({ name: "taken", version: "1", atoms: { protocol: "full" } }, "/x/taken.json"),
      home,
    );
    assert.throws(() => assertDeriveDestinationFree("taken", home), /already exists at .*taken\.json — derive refuses/);
    assert.equal(assertDeriveDestinationFree("free-name", home), join(home, ".petbox", "profiles", "free-name.json"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("catalog example profiles load from <public>/profiles/ and list with source 'public'; local wins ties", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "petbox-derive-load-")));
  const publicDir = join(home, "catalogs", "public");
  try {
    mkdirSync(join(publicDir, "profiles"), { recursive: true });
    writeFileSync(
      join(publicDir, "profiles", "full.json"),
      JSON.stringify({
        name: "full",
        version: "1",
        atoms: { roles: ["worker"], chains: [], protocol: "full" },
        bindings: { "worker@claude-code": "opus" },
      }),
      "utf8",
    );
    const loaded = loadAtomProfile("full", home, { publicDir });
    assert.equal(loaded.name, "full");
    assert.deepEqual(
      listAtomProfiles(home, { publicDir }).map((p) => `${p.name}:${p.source}`),
      ["full:public"],
    );
    // A local profile with the same name shadows the catalog example (local > public),
    // and a name present in neither still names every checked path.
    saveAtomProfile(
      validateAtomProfile({ name: "full", version: "1", atoms: { roles: ["scout"], protocol: "off" } }, "/x/full.json"),
      home,
    );
    assert.deepEqual(loadAtomProfile("full", home, { publicDir }).atoms.roles, ["scout"]);
    assert.throws(() => loadAtomProfile("nope", home, { publicDir }), /checked .*nope\.json and .*nope\.json/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveChainBindings honors a profile chain override (extended candidates render; broken overrides fail closed)", () => {
  const layers = chainLayer([{ alias: "go-flash" }]);
  const roles = rolesWith({ opencode: { worker: "chain:fast" } });
  const plain = resolveChainBindings(roles, "opencode", layers, ALIASES);
  assert.deepEqual(
    plain.reports[0]!.resolution.resolved.map((c) => c.alias),
    ["go-flash"],
  );
  const extended = resolveChainBindings(roles, "opencode", layers, ALIASES, {
    "chain:fast": { candidates: [{ alias: "go-pro" }, { alias: "go-flash" }] },
  });
  assert.deepEqual(
    extended.reports[0]!.resolution.resolved.map((c) => c.alias),
    ["go-pro", "go-flash"],
  );
  assert.equal(extended.effectiveModels["worker"], "opencode-go/pro");
  const broken = resolveChainBindings(roles, "opencode", layers, ALIASES, {
    "chain:fast": { candidates: [{ thinking: "low" }] },
  });
  assert.equal(broken.reports[0]!.status, "unresolved");
  assert.equal(broken.missingRequired.length, 1);
});

test("derive rejects an unknown target harness and an invalid new name", () => {
  assert.throws(
    () =>
      deriveAtomProfile(SOURCE, "x", {
        targetHarness: "droid",
        roles: rolesWith({}),
        aliases: ALIASES,
        layers: [],
      }),
    /unknown harness 'droid'/,
  );
  assert.throws(
    () =>
      deriveAtomProfile(SOURCE, "../escape", {
        targetHarness: "opencode",
        roles: rolesWith({}),
        aliases: ALIASES,
        layers: [],
      }),
    /invalid atom profile name/,
  );
});
