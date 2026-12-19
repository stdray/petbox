// Unit tests for the local role→model binding store (roles.ts).
//
// Run: node --test src/roles.test.ts   (Node >= 23.6 native TS type-stripping; no build step)

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_ROLE_MODEL_SEED,
  formatResolvedBinding,
  HARNESS_ROLE_MODEL_SEEDS,
  isEmptyRoles,
  loadRoles,
  makeRoleBinding,
  resetRoleModelSlice,
  resetRoleModelToKitDefault,
  resolveAgentRoles,
  resolveObservedBinding,
  ROLES_FORMAT_VERSION,
  type RolesFile,
  rolesPath,
  saveRoles,
  seedMissingRoleBindings,
  setRoleModel,
  setRoleModelSlice,
  unsetRoleModel,
  unsetRoleModelSlice,
  useProfile,
  exportRolesBootstrap,
} from "./roles.ts";
import { readWireLogTail } from "./wire-log.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), "petbox-wire-roles-"));
}

const SAMPLE: RolesFile = {
  formatVersion: ROLES_FORMAT_VERSION,
  activeProfile: "default",
  profiles: {
    default: {
      agents: {
        "claude-code": {
          roles: {
            orchestrator: makeRoleBinding("claude-code", "claude-opus-4"),
            worker: makeRoleBinding("claude-code", "claude-sonnet-4"),
          },
        },
        opencode: {
          roles: {
            orchestrator: makeRoleBinding("opencode", "deepseek-chat"),
            worker: makeRoleBinding("opencode", "deepseek-coder"),
          },
        },
      },
    },
  },
};

test("load missing file → empty shell (never throws)", () => {
  const home = freshHome();
  try {
    assert.equal(existsSync(rolesPath(home)), false);
    const data = loadRoles(home);
    assert.equal(data.activeProfile, "default");
    assert.deepEqual(data.profiles, {});
    assert.equal(isEmptyRoles(data), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("load corrupt / non-object JSON → empty shell", () => {
  const home = freshHome();
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(rolesPath(home), "not-json{{{", "utf8");
    const data = loadRoles(home);
    assert.equal(data.activeProfile, "default");
    assert.deepEqual(data.profiles, {});

    writeFileSync(rolesPath(home), "null", "utf8");
    assert.deepEqual(loadRoles(home).profiles, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// wire-silent-failures-invisible taxonomy: a missing file is Class A (fresh machine) and never
// throws even in strict mode; a PRESENT-but-corrupt file is where apply's polarity (strict)
// differs from every other caller (doctor, roles/model CLI, session push).
test("loadRoles strict: missing file stays silent (Class A), never throws even in strict mode", () => {
  const home = freshHome();
  try {
    assert.doesNotThrow(() => loadRoles(home, { strict: true }));
    const data = loadRoles(home, { strict: true });
    assert.deepEqual(data.profiles, {});
    assert.deepEqual(readWireLogTail(20, home), [], "no roles.json at all must never trace to wire.log");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("loadRoles strict: corrupt roles.json THROWS (apply's hard-failure polarity — the 2026-07-12 incident shape)", () => {
  const home = freshHome();
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(rolesPath(home), "not-json{{{", "utf8");
    assert.throws(
      () => loadRoles(home, { strict: true }),
      /corrupt roles\.json/,
      "apply must hard-fail on a corrupt roles.json, never silently compile as if unbound",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("loadRoles non-strict: corrupt roles.json stays silent on stdout but leaves a Class-Б trace in wire.log", () => {
  const home = freshHome();
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(rolesPath(home), "not-json{{{", "utf8");
    // Non-strict (doctor / roles CLI / session push's polarity): behaves exactly as before —
    // empty shell, never throws — but now also traces the event so doctor can surface it.
    const data = loadRoles(home);
    assert.deepEqual(data.profiles, {});
    const tail = readWireLogTail(20, home);
    assert.ok(tail.length > 0, "a present-but-corrupt roles.json must leave a wire.log trace");
    assert.match(tail.join("\n"), /roles.*failed to parse/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("save/load roundtrip under temp HOME", () => {
  const home = freshHome();
  try {
    saveRoles(SAMPLE, home);
    assert.equal(existsSync(rolesPath(home)), true);
    const loaded = loadRoles(home);
    assert.equal(loaded.activeProfile, "default");
    const defaultProfile = loaded.profiles["default"];
    assert.ok(defaultProfile, "the 'default' profile must round-trip");
    const claudeCode = defaultProfile.agents["claude-code"];
    assert.ok(claudeCode, "claude-code agent bindings must round-trip");
    assert.equal(claudeCode.roles["orchestrator"]?.model, "claude-opus-4");
    const opencode = defaultProfile.agents["opencode"];
    assert.ok(opencode, "opencode agent bindings must round-trip");
    assert.equal(opencode.roles["worker"]?.model, "deepseek-coder");
    // file is pretty-printed JSON
    const raw = JSON.parse(readFileSync(rolesPath(home), "utf8"));
    assert.equal(raw.activeProfile, "default");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("profile use: set activeProfile and create shell if missing", () => {
  const home = freshHome();
  try {
    let data = loadRoles(home);
    data = useProfile(data, "work");
    assert.equal(data.activeProfile, "work");
    const workProfile = data.profiles["work"];
    assert.ok(workProfile);
    assert.deepEqual(workProfile.agents, {});
    saveRoles(data, home);

    // switching again keeps the shell and updates active
    data = useProfile(loadRoles(home), "default");
    assert.equal(data.activeProfile, "default");
    assert.ok(data.profiles["work"], "prior profile shell retained");
    saveRoles(data, home);

    const reloaded = loadRoles(home);
    assert.equal(reloaded.activeProfile, "default");
    assert.ok(reloaded.profiles["work"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("export shape is bootstrap-safe RolesFile (no secrets field)", () => {
  const exported = exportRolesBootstrap(SAMPLE);
  assert.equal(exported.activeProfile, "default");
  const defaultProfile = exported.profiles["default"];
  assert.ok(defaultProfile, "the 'default' profile must round-trip through export");
  const claudeCode = defaultProfile.agents["claude-code"];
  assert.ok(claudeCode, "claude-code agent bindings must round-trip through export");
  assert.equal(
    claudeCode.roles["worker"]?.model,
    "claude-sonnet-4",
  );
  // no accidental secret-looking top-level keys
  const keys = Object.keys(exported).sort();
  assert.deepEqual(keys, ["activeProfile", "formatVersion", "profiles"]);
});

test("resolveAgentRoles / resolveObservedBinding do not invent defaults", () => {
  const home = freshHome();
  try {
    assert.deepEqual(resolveAgentRoles(loadRoles(home), "claude-code"), {});
    assert.equal(resolveObservedBinding("claude-code", home), null);

    saveRoles(SAMPLE, home);
    assert.deepEqual(resolveAgentRoles(loadRoles(home), "claude-code"), {
      orchestrator: "claude-opus-4",
      worker: "claude-sonnet-4",
    });
    const obs = resolveObservedBinding("claude-code", home);
    assert.deepEqual(obs, {
      profile: "default",
      agent: "claude-code",
      roles: { orchestrator: "claude-opus-4", worker: "claude-sonnet-4" },
    });
    // truly unknown agent → null observation
    assert.equal(resolveObservedBinding("not-a-harness", home), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("formatResolvedBinding surfaces empty vs populated", () => {
  const home = freshHome();
  try {
    const empty = formatResolvedBinding(loadRoles(home));
    assert.match(empty, /activeProfile: default/);
    assert.match(empty, /no agent role bindings/);

    const filled = formatResolvedBinding(SAMPLE);
    assert.match(filled, /claude-code:/);
    assert.match(filled, /orchestrator: claude-opus-4/);
    assert.match(filled, /opencode:/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("setRoleModel: known alias writes clean, no warning", () => {
  const home = freshHome();
  try {
    const data = loadRoles(home);
    const result = setRoleModel(data, { agent: "claude-code", role: "worker", model: "sonnet" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.warning, undefined);
    saveRoles(result.data, home);
    assert.deepEqual(resolveAgentRoles(loadRoles(home), "claude-code"), { worker: "sonnet" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// In-memory empty store for setRoleModel/unsetRoleModel cases that never touch disk (no
// freshHome() needed — these are pure-function tests, not load/save round trips).
const EMPTY_ROLES: RolesFile = {
  formatVersion: ROLES_FORMAT_VERSION,
  activeProfile: "default",
  profiles: {},
};

test("setRoleModel: shape-valid-but-unlisted claude id writes with a warning (unknown tier)", () => {
  const data = EMPTY_ROLES;
  const result = setRoleModel(data, {
    agent: "claude-code",
    role: "orchestrator",
    model: "claude-opus-9000",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.warning ?? "", /not on the known-alias list/);
  assert.deepEqual(resolveAgentRoles(result.data, "claude-code"), {
    orchestrator: "claude-opus-9000",
  });
});

test("setRoleModel: foreign-shaped id is REFUSED by default (the 2026-07-12 incident shape)", () => {
  const data = EMPTY_ROLES;
  const result = setRoleModel(data, {
    agent: "claude-code",
    role: "worker",
    model: "custom:DeepSeek-V4-Pro-0",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /looks like another harness's id shape/);
  assert.match(result.reason, /--allow-unknown-model/);
  // nothing written — the store is untouched
  assert.deepEqual(resolveAgentRoles(data, "claude-code"), {});
});

test("setRoleModel: foreign-shaped id writes anyway with --allow-unknown-model, still warns", () => {
  const data = EMPTY_ROLES;
  const result = setRoleModel(data, {
    agent: "claude-code",
    role: "worker",
    model: "custom:DeepSeek-V4-Pro-0",
    allowUnknownModel: true,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.warning ?? "", /--allow-unknown-model was passed/);
  assert.deepEqual(resolveAgentRoles(result.data, "claude-code"), {
    worker: "custom:DeepSeek-V4-Pro-0",
  });
});

test("setRoleModel: open-policy harness (opencode) never blocks, never warns", () => {
  const data = EMPTY_ROLES;
  const result = setRoleModel(data, {
    agent: "opencode",
    role: "worker",
    model: "deepseek/deepseek-v4-pro",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.warning, undefined);
});

test("setRoleModel: agent alias resolves to the canonical bucket; --profile targets a non-active profile", () => {
  const data = EMPTY_ROLES;
  const result = setRoleModel(data, {
    agent: "cc", // alias for claude-code
    role: "worker",
    model: "sonnet",
    profile: "work",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // activeProfile is untouched (still "default") — model set does not switch profiles
  assert.equal(result.data.activeProfile, "default");
  const workProfile = result.data.profiles["work"];
  assert.ok(workProfile, "the named profile is created as a shell");
  assert.equal(workProfile.agents["claude-code"]?.roles["worker"]?.model, "sonnet");
});

test("setRoleModel: rejects a blank role or model", () => {
  const data = EMPTY_ROLES;
  const blankRole = setRoleModel(data, { agent: "claude-code", role: "  ", model: "sonnet" });
  assert.equal(blankRole.ok, false);
  const blankModel = setRoleModel(data, { agent: "claude-code", role: "worker", model: "  " });
  assert.equal(blankModel.ok, false);
  if (blankModel.ok) return;
  assert.match(blankModel.reason, /model unset/);
});

// ---- slice operations (task role-model-bindings-review-refactor, stage D, defect #5) -----------

const CANONICAL_ROLES = Object.keys(DEFAULT_ROLE_MODEL_SEED);

test("setRoleModelSlice: --all-roles on one agent writes the whole canonical roster to one command, does not touch another agent", () => {
  const data: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: {
        agents: {
          "claude-code": { roles: { worker: makeRoleBinding("claude-code", "sonnet") } },
        },
      },
    },
  };
  const result = setRoleModelSlice(data, {
    profiles: ["default"],
    agents: ["opencode"],
    roles: "all",
    model: "deepseek/deepseek-v4-pro",
    allowUnknownModel: true,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // Every canonical role got the same model, for opencode only.
  assert.deepEqual(resolveAgentRoles(result.data, "opencode"), Object.fromEntries(CANONICAL_ROLES.map((r) => [r, "deepseek/deepseek-v4-pro"])));
  // claude-code's own pre-existing binding is byte-for-byte untouched — outside the slice.
  assert.deepEqual(resolveAgentRoles(result.data, "claude-code"), { worker: "sonnet" });
  assert.equal(result.changes.length, CANONICAL_ROLES.length);
});

test("setRoleModelSlice: one role across --all-agents touches only that role on every canonical agent", () => {
  const result = setRoleModelSlice(EMPTY_ROLES, {
    profiles: ["default"],
    agents: "all",
    roles: ["reserve"],
    model: "fable",
    allowUnknownModel: true,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  for (const agent of ["claude-code", "opencode"]) {
    assert.deepEqual(resolveAgentRoles(result.data, agent), { reserve: "fable" });
  }
});

test("setRoleModelSlice: --all-profiles applies to every EXISTING profile only, never invents one", () => {
  const data: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: { agents: {} },
      alt: { agents: {} },
    },
  };
  const result = setRoleModelSlice(data, {
    profiles: "all",
    agents: ["opencode"],
    roles: ["worker"],
    model: "deepseek/deepseek-v4-pro",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.profiles["default"]?.agents["opencode"]?.roles["worker"]?.model, "deepseek/deepseek-v4-pro");
  assert.equal(result.data.profiles["alt"]?.agents["opencode"]?.roles["worker"]?.model, "deepseek/deepseek-v4-pro");
  assert.equal(Object.keys(result.data.profiles).length, 2, "no profile was invented");
});

test("setRoleModelSlice: ALL-OR-NOTHING — one refused cell refuses the whole slice, nothing is written", () => {
  const before = EMPTY_ROLES;
  const result = setRoleModelSlice(before, {
    profiles: ["default"],
    agents: "all",
    roles: ["worker"],
    model: "custom:DeepSeek-V4-Pro-0", // foreign shape for claude-code, refused there
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /refused/);
  // The one bad cell is named...
  assert.ok(result.outcomes.some((o) => !o.ok && o.cell.agent === "claude-code"));
  // ...and even the cells that WOULD have succeeded (droid, open policy) were not applied: the
  // function never returns a `data` to save on refusal, so there is nothing to assert on disk —
  // the caller (wire.ts) only ever calls saveRoles on the ok:true branch.
});

test("unsetRoleModelSlice: --all-roles removes every canonical role for one agent, no-op-safe per absent cell", () => {
  const data: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: {
        agents: {
          droid: { roles: { worker: makeRoleBinding("droid", "inherit") } },
        },
      },
    },
  };
  const result = unsetRoleModelSlice(data, { profiles: ["default"], agents: ["droid"], roles: "all" });
  assert.deepEqual(resolveAgentRoles(result.data, "droid"), {});
  const removed = result.changes.filter((c) => c.removed);
  assert.equal(removed.length, 1, "only the one cell that actually had a binding reports removed:true");
  assert.equal(result.changes.length, CANONICAL_ROLES.length);
});

test("resetRoleModelToKitDefault: overwrites an OWNER binding back to the kit's current default, origin flips to kit", () => {
  const owner = setRoleModel(EMPTY_ROLES, { agent: "claude-code", role: "worker", model: "opus" });
  assert.equal(owner.ok, true);
  if (!owner.ok) return;
  assert.equal(owner.data.profiles["default"]?.agents["claude-code"]?.roles["worker"]?.origin, "owner");
  const reset = resetRoleModelToKitDefault(owner.data, { agent: "claude-code", role: "worker" });
  assert.equal(reset.ok, true);
  if (!reset.ok) return;
  assert.equal(reset.modelBefore, "opus");
  assert.equal(reset.modelAfter, DEFAULT_ROLE_MODEL_SEED["worker"]);
  const cell = reset.data.profiles["default"]?.agents["claude-code"]?.roles["worker"];
  assert.equal(cell?.origin, "kit");
  assert.equal(cell?.model, DEFAULT_ROLE_MODEL_SEED["worker"]);
});

test("resetRoleModelToKitDefault: refuses a cell the kit has never seeded (opencode) — never invents a value", () => {
  const result = resetRoleModelToKitDefault(EMPTY_ROLES, { agent: "opencode", role: "worker" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /no kit default/);
});

test("resetRoleModelSlice: --all-roles resets every seeded role and reports (not errors on) cells with no kit default", () => {
  const data: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: {
        agents: {
          opencode: { roles: { worker: makeRoleBinding("opencode", "deepseek/deepseek-v4-pro") } },
        },
      },
    },
  };
  const result = resetRoleModelSlice(data, { profiles: ["default"], agents: ["opencode"], roles: "all" });
  // opencode has NO kit seed at all — matrixRolesFor still walks the canonical roster (plus the
  // one role opencode already has bound), and every one of those cells is skipped, not written.
  const ok = result.changes.filter((c) => c.ok);
  const skipped = result.changes.filter((c) => !c.ok);
  assert.equal(ok.length, 0);
  assert.ok(skipped.length >= CANONICAL_ROLES.length);
  // opencode's own pre-existing binding is completely untouched.
  assert.deepEqual(resolveAgentRoles(result.data, "opencode"), { worker: "deepseek/deepseek-v4-pro" });
});

test("resetRoleModelSlice: --all-roles on a harness the kit DOES seed (claude-code) resets every canonical role to the kit default, origin kit", () => {
  const owner = setRoleModel(EMPTY_ROLES, { agent: "claude-code", role: "reserve", model: "claude-opus-4-1" });
  assert.equal(owner.ok, true);
  if (!owner.ok) return;
  const result = resetRoleModelSlice(owner.data, { profiles: ["default"], agents: ["claude-code"], roles: "all" });
  const ok = result.changes.filter((c) => c.ok);
  assert.equal(ok.length, CANONICAL_ROLES.length);
  assert.deepEqual(resolveAgentRoles(result.data, "claude-code"), { ...DEFAULT_ROLE_MODEL_SEED });
  for (const role of CANONICAL_ROLES) {
    assert.equal(result.data.profiles["default"]?.agents["claude-code"]?.roles[role]?.origin, "kit");
  }
});

test("unsetRoleModel: removes an existing binding, no-ops when absent", () => {
  const home = freshHome();
  try {
    saveRoles(SAMPLE, home);
    const before = loadRoles(home);
    const result = unsetRoleModel(before, { agent: "claude-code", role: "worker" });
    assert.equal(result.removed, true);
    saveRoles(result.data, home);
    assert.deepEqual(resolveAgentRoles(loadRoles(home), "claude-code"), {
      orchestrator: "claude-opus-4",
    });

    // second unset of the same role is a no-op, not an error
    const again = unsetRoleModel(loadRoles(home), { agent: "claude-code", role: "worker" });
    assert.equal(again.removed, false);

    // unknown agent / unknown role / no bindings at all — all no-op-safe
    const emptyResult = unsetRoleModel(EMPTY_ROLES, { agent: "claude-code", role: "worker" });
    assert.equal(emptyResult.removed, false);
    assert.equal(emptyResult.data, EMPTY_ROLES); // same reference back — genuinely untouched
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("light validation drops junk role entries without model", () => {
  const home = freshHome();
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(
      rolesPath(home),
      JSON.stringify({
        activeProfile: "default",
        profiles: {
          default: {
            agents: {
              "claude-code": {
                roles: {
                  orchestrator: makeRoleBinding("claude-code", "ok-model"),
                  broken: { notModel: true },
                  empty: makeRoleBinding("claude-code", "  "),
                },
              },
            },
          },
        },
      }),
      "utf8",
    );
    const data = loadRoles(home);
    assert.deepEqual(resolveAgentRoles(data, "claude-code"), { orchestrator: "ok-model" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// seedMissingRoleBindings — regression coverage for bug
// harness-seed-skipped-when-roles-json-exists (task wire-support-codex-qwen): a machine whose
// roles.json predates codex/qwen being added to HARNESS_IDS got NO bindings for either, forever,
// because the old seeder (wire.ts's seedDefaultRoleBindingsIfMissing) only ever ran on a totally
// ABSENT file.

test("seedMissingRoleBindings: a profile with no claude-code entry gains the full seed, in every profile, and a user's own binding is untouched", () => {
  const before: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "opencode-main",
    profiles: {
      "opencode-main": {
        agents: {
          "claude-code": { roles: { orchestrator: makeRoleBinding("claude-code", "MY-CUSTOM-MODEL") } },
          opencode: { roles: { orchestrator: makeRoleBinding("opencode", "deepseek-chat") } },
          droid: { roles: { orchestrator: makeRoleBinding("droid", "inherit") } },
        },
      },
      // A second profile — seeding must reach every profile in the file, not just active.
      "opencode-go-max": {
        agents: {
          droid: { roles: { worker: makeRoleBinding("droid", "inherit") } },
        },
      },
    },
  };

  const { data: after, changed } = seedMissingRoleBindings(before);
  assert.equal(changed, true);

  // opencode-main already HAS a claude-code entry (partial — left completely alone, see the
  // byte-identical assertions below); opencode-go-max has none and gains the full seed.
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(after.profiles["opencode-go-max"]!.agents["claude-code"]!.roles).map(([r, b]) => [r, b.model]),
    ),
    DEFAULT_ROLE_MODEL_SEED,
    "opencode-go-max: claude-code seeded with DEFAULT_ROLE_MODEL_SEED",
  );

  // Pre-existing bindings, byte-identical: the user's own claude-code/opencode/droid values,
  // and opencode itself (not in HARNESS_ROLE_MODEL_SEEDS — intentionally never auto-bound).
  assert.equal(
    after.profiles["opencode-main"]!.agents["claude-code"]!.roles["orchestrator"]!.model,
    "MY-CUSTOM-MODEL",
  );
  assert.deepEqual(
    after.profiles["opencode-main"]!.agents["opencode"],
    before.profiles["opencode-main"]!.agents["opencode"],
  );
  assert.deepEqual(
    after.profiles["opencode-main"]!.agents["droid"],
    before.profiles["opencode-main"]!.agents["droid"],
  );
  assert.deepEqual(
    after.profiles["opencode-go-max"]!.agents["droid"],
    before.profiles["opencode-go-max"]!.agents["droid"],
  );

  // Idempotent: seeding an already-fully-seeded file is a true no-op (same reference back).
  const second = seedMissingRoleBindings(after);
  assert.equal(second.changed, false);
  assert.equal(second.data, after);
});

test("seedMissingRoleBindings: a harness already present but bound for only SOME roles is left completely alone (roles too) — that gap is apply's unbound-role refusal to catch, not this seeder's to paper over", () => {
  const before: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: {
        agents: {
          // claude-code present, but only "orchestrator" bound — deliberately partial.
          "claude-code": { roles: { orchestrator: makeRoleBinding("claude-code", "operator-chosen") } },
        },
      },
    },
  };
  const { data: after, changed } = seedMissingRoleBindings(before);
  // The only seeded harness is claude-code, and it is already present — so nothing is seeded,
  // no partial cell is backfilled, and the file comes back untouched (same reference).
  assert.equal(changed, false);
  assert.equal(after, before);
  assert.deepEqual(
    after.profiles["default"]!.agents["claude-code"],
    before.profiles["default"]!.agents["claude-code"],
  );
});
test("seedMissingRoleBindings: HARNESS_ROLE_MODEL_SEEDS excludes opencode (its model space is open/unknowable) — a file with no harnesses at all never gets an opencode entry invented", () => {
  const before: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: { default: { agents: {} } },
  };
  const { data: after } = seedMissingRoleBindings(before);
  assert.equal("opencode" in after.profiles["default"]!.agents, false);
  assert.equal(Object.keys(HARNESS_ROLE_MODEL_SEEDS).includes("opencode"), false);
});

// ---- withdrawn harnesses (canon 2026-12-13): loud refusal + backup semantics -----------------------

test("setRoleModel: a withdrawn harness is REFUSED loudly (removed from the wire canon), never a silent no-op", () => {
  for (const agent of ["droid", "codex", "qwen", "factory", "factory-droid"]) {
    const result = setRoleModel(EMPTY_ROLES, { agent, role: "worker", model: "sonnet" });
    assert.equal(result.ok, false, `${agent}: must refuse`);
    if (!result.ok) {
      assert.match(
        result.reason,
        /removed from the wire canon 2026-12-13 \(supported: claude-code, opencode\)/,
        `${agent}: reason must name the canon change`,
      );
    }
  }
});

test("CLI model set: a withdrawn harness exits nonzero, says why, and writes NO roles.json", () => {
  const home = freshHome();
  try {
    const res = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "wire.ts"), "model", "set", "worker", "sonnet", "--agent", "droid"],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, HOMEDRIVE: undefined, HOMEPATH: undefined },
      },
    );
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.notEqual(res.status, 0, `model set --agent droid must fail. Output:\n${out}`);
    assert.match(out, /removed from the wire canon 2026-12-13 \(supported: claude-code, opencode\)/, `Output:\n${out}`);
    assert.equal(existsSync(rolesPath(home)), false, "a refused model set must not write roles.json");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI model set/unset/reset without --agent (and without --all-agents): exit 2, --agent required, NO roles.json written (card wire-harness-required-pi-force symmetry — the silent claude-code default is gone)", () => {
  for (const argv of [
    ["model", "set", "worker", "sonnet"],
    ["model", "unset", "worker"],
    ["model", "reset", "worker"],
  ]) {
    const home = freshHome();
    try {
      const res = spawnSync(process.execPath, [join(import.meta.dirname, "wire.ts"), ...argv], {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, HOMEDRIVE: undefined, HOMEPATH: undefined },
      });
      const out = (res.stdout ?? "") + (res.stderr ?? "");
      assert.equal(res.status, WIRE_EXIT.usage, `${argv.join(" ")} without --agent must exit 2. Output:\n${out}`);
      assert.match(out, /--agent is required/, `Output:\n${out}`);
      assert.match(out, /--all-agents/, `Output:\n${out}`);
      // UX fix: short form — error last, no usage banner.
      const errLines = (res.stderr ?? "").split("\n").filter((l) => l.trim().length > 0);
      assert.ok(errLines.length < 15, `refusal must be short, got ${errLines.length} lines:\n${res.stderr}`);
      assert.match(errLines[errLines.length - 1] ?? "", /--agent is required/, "the --agent error is the LAST stderr line");
      assert.match(errLines[errLines.length - 1] ?? "", /full help: petbox-wire --help/);
      assert.doesNotMatch(res.stderr ?? "", /npx petbox-wire profile derive/, "no usage banner on the --agent refusal");
      assert.equal(existsSync(rolesPath(home)), false, "a refused model command must not write roles.json");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

// Fix D1 (reviewer BLOCK, card wire-harness-required-pi-force): the derived refresh after a
// roles.json write must render ONLY the harness scope the calling command named — never all
// three — and pi role files only with --force (the binding write itself is never gated).
function runModelCli(home: string, argv: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "wire.ts"), ...argv], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, HOMEDRIVE: undefined, HOMEPATH: undefined },
  });
}

test("D1(a): model set --agent claude-code on a fresh machine refreshes ONLY claude-code user files (no pi, no opencode)", () => {
  const home = freshHome();
  try {
    const res = runModelCli(home, ["model", "set", "worker", "sonnet", "--agent", "claude-code"]);
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, 0, `model set cc must succeed. Output:\n${out}`);
    assert.ok(existsSync(join(home, ".claude", "agents", "petbox-worker.md")), "cc user role file rendered");
    assert.equal(existsSync(join(home, ".pi", "agent", "agents")), false, "pi user files must NOT be rendered by a cc-only scope");
    assert.equal(existsSync(join(home, ".config", "opencode", "agents")), false, "opencode user files must NOT be rendered by a cc-only scope");
    assert.match(out, /model set: summary — harnesses=\[claude-code\] delivered=\[claude-code\]/, `summary line must name the refreshed harness. Output:\n${out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D1(b): model set --agent pi without --force writes the BINDING but REFUSES pi role files (requirements listed)", () => {
  const home = freshHome();
  try {
    const res = runModelCli(home, ["model", "set", "worker", "router/worker-auto", "--agent", "pi"]);
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, 0, `the binding write itself is not gated. Output:\n${out}`);
    const stored = JSON.parse(readFileSync(rolesPath(home), "utf8"));
    assert.equal(
      stored.profiles.default.agents.pi.roles.worker.model,
      "router/worker-auto",
      "binding landed in roles.json exactly as before",
    );
    assert.equal(existsSync(join(home, ".pi", "agent", "agents")), false, "no pi role files without --force");
    assert.match(out, /pi role-file refresh REFUSED/, `Output:\n${out}`);
    assert.match(out, /tintinweb pi-subagents/, `requirements must be listed. Output:\n${out}`);
    assert.match(out, /apply --harness pi --force/, `the refusal must name the way through. Output:\n${out}`);
    assert.match(out, /model set: summary — harnesses=\[pi\] delivered=\[\] skipped=\[pi\]/, `summary must show pi skipped. Output:\n${out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D1(c): model set --agent pi --force delivers pi role files", () => {
  const home = freshHome();
  try {
    const res = runModelCli(home, ["model", "set", "worker", "router/worker-auto", "--agent", "pi", "--force"]);
    const out = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, 0, `forced pi model set must succeed. Output:\n${out}`);
    assert.ok(existsSync(join(home, ".pi", "agent", "agents", "petbox-worker.md")), "pi user role file rendered with --force");
    assert.doesNotMatch(out, /pi role-file refresh REFUSED/);
    assert.match(out, /model set: summary — harnesses=\[pi\] delivered=\[pi\]/, `summary must show pi delivered. Output:\n${out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D1(d): profile use refreshes only the activated profile's bound agents; pi only with --force", () => {
  const home = freshHome();
  try {
    const seed: RolesFile = {
      formatVersion: ROLES_FORMAT_VERSION,
      activeProfile: "default",
      profiles: {
        default: { agents: { "claude-code": { roles: { worker: makeRoleBinding("claude-code", "sonnet") } } } },
        pious: { agents: { pi: { roles: { worker: makeRoleBinding("pi", "router/worker-auto") } } } },
      },
    };
    saveRoles(seed, home);
    const plain = runModelCli(home, ["profile", "use", "pious"]);
    const out1 = (plain.stdout ?? "") + (plain.stderr ?? "");
    assert.equal(plain.status, 0, `profile use must succeed. Output:\n${out1}`);
    assert.equal(JSON.parse(readFileSync(rolesPath(home), "utf8")).activeProfile, "pious", "profile switch landed");
    assert.equal(existsSync(join(home, ".pi", "agent", "agents")), false, "no pi files without --force");
    assert.equal(existsSync(join(home, ".claude", "agents")), false, "no cc files — cc is not bound in the activated profile");
    assert.match(out1, /profile use: pi role-file refresh REFUSED/, `Output:\n${out1}`);
    assert.match(out1, /profile use: summary — harnesses=\[pi\] delivered=\[\] skipped=\[pi\]/, `Output:\n${out1}`);
    const forced = runModelCli(home, ["profile", "use", "pious", "--force"]);
    const out2 = (forced.stdout ?? "") + (forced.stderr ?? "");
    assert.equal(forced.status, 0, `forced profile use must succeed. Output:\n${out2}`);
    assert.ok(existsSync(join(home, ".pi", "agent", "agents", "petbox-worker.md")), "pi files delivered with --force");
    assert.match(out2, /profile use: summary — harnesses=\[pi\] delivered=\[pi\]/, `Output:\n${out2}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("saveRoles: a second withdrawal save never clobbers the original .bak (.bak-withdrawn instead); a plain save keeps the normal cycle", () => {
  const home = freshHome();
  try {
    const path = rolesPath(home);
    mkdirSync(join(path, ".."), { recursive: true });
    const original =
      JSON.stringify(
        {
          formatVersion: 2,
          activeProfile: "default",
          profiles: { default: { agents: { "claude-code": { roles: { worker: { model: "opus" } } } } } },
        },
        null,
        2,
      ) + "\n";
    writeFileSync(path, original, "utf8");
    const withDroid = (model: string): RolesFile => ({
      formatVersion: ROLES_FORMAT_VERSION,
      activeProfile: "default",
      profiles: {
        default: {
          agents: {
            "claude-code": { roles: { worker: makeRoleBinding("claude-code", model) } },
            droid: { roles: { worker: makeRoleBinding("droid", "inherit") } },
          },
        },
      },
    });

    // First withdrawal save: no .bak yet, so the ordinary backup takes the original file — and
    // the drop is announced on stderr in the same breath (not left for doctor to discover).
    const warned: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warned.push(String(chunk));
      return true;
    }) as unknown as typeof process.stderr.write;
    try {
      saveRoles(withDroid("sonnet"), home);
    } finally {
      process.stderr.write = origWrite;
    }
    assert.match(warned.join(""), /dropped 1 binding\(s\) for withdrawn harness\(es\) droid/);
    assert.equal(readFileSync(`${path}.bak`, "utf8"), original, "first save: .bak is the pre-existing file");
    const afterFirst = readFileSync(path, "utf8");
    assert.ok(!afterFirst.includes("droid"), "the withdrawn binding must not reach the file");

    // Second withdrawal save: a .bak exists AND this save drops again — the original .bak (the
    // pre-withdrawal recovery copy) must survive; the superseded file lands in .bak-withdrawn.
    saveRoles(withDroid("haiku"), home);
    assert.equal(readFileSync(`${path}.bak`, "utf8"), original, "second withdrawal save must NOT clobber the original .bak");
    assert.equal(readFileSync(`${path}.bak-withdrawn`, "utf8"), afterFirst, "the superseded file lands in .bak-withdrawn");

    // A plain save with no withdrawal drop keeps the ordinary one-generation cycle: .bak becomes
    // the file it supersedes, exactly as before this rule existed.
    const afterSecond = readFileSync(path, "utf8");
    saveRoles(loadRoles(home), home);
    assert.equal(readFileSync(`${path}.bak`, "utf8"), afterSecond, "a non-withdrawal save overwrites .bak as usual");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// card wire-profile-declares-roles §11: a profile that declares its role list declares the
// COMPLETE list — the seed fills a brand-new harness with those roles only, never the rest of
// the kit's defaults.
test("seedMissingRoleBindings(seedRoles): the declared role list governs what a new harness is seeded with — nothing outside it, ever", () => {
  const before: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: { default: { agents: {} } },
  };
  const { data, changed } = seedMissingRoleBindings(before, { seedRoles: ["orchestrator", "worker"] });
  assert.equal(changed, true);
  assert.deepEqual(
    Object.keys(data.profiles["default"]!.agents["claude-code"]!.roles).sort(),
    ["orchestrator", "worker"],
  );
  // A declared role the kit has no seed for is simply not seeded (it stays unbound — apply's
  // own unbound-role handling is what talks about it), never invented.
  const withUnknown = seedMissingRoleBindings(
    { formatVersion: ROLES_FORMAT_VERSION, activeProfile: "default", profiles: { default: { agents: {} } } },
    { seedRoles: ["scout"] },
  );
  assert.equal(withUnknown.changed, false);
  assert.equal(withUnknown.data.profiles["default"]!.agents["claude-code"], undefined);
});

test("seedMissingRoleBindings(seedRoles): an empty declared list creates NO harness entry at all; existing cells are never deleted by the filter", () => {
  const empty = seedMissingRoleBindings(
    { formatVersion: ROLES_FORMAT_VERSION, activeProfile: "default", profiles: { default: { agents: {} } } },
    { seedRoles: [] },
  );
  assert.equal(empty.changed, false);
  assert.deepEqual(empty.data.profiles["default"]!.agents, {});

  // A harness that already carries bindings outside the declared list keeps them untouched:
  // the filter governs what the seeder ADDS, never what it removes.
  const before: RolesFile = {
    formatVersion: ROLES_FORMAT_VERSION,
    activeProfile: "default",
    profiles: {
      default: {
        agents: {
          "claude-code": { roles: { reserve: makeRoleBinding("claude-code", "fable") } },
        },
      },
    },
  };
  const after = seedMissingRoleBindings(before, { seedRoles: ["worker"] });
  assert.equal(after.changed, false);
  assert.deepEqual(after.data, before);
});
