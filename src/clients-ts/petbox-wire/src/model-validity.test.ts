// Stage B2's write gate: three outcomes, and the boundary between them.
//
// The property under test is NOT "does it find the model" — it is that `unverified` (the source
// could not be consulted) is never reported as `invalid` (the source WAS consulted and does not
// know this id), in either direction. Collapsing them is the defect
// `apply-reports-missing-key-as-unregistered-project-and-exits-0`, and for codex it is measured
// to be unavoidable at the transport level: a missing key and a wrong key both answer 401.
//
// Every network call and every subprocess spawn is INJECTED here — this file touches no provider
// and spawns no CLI, so it runs identically on a machine with no keys and no harnesses installed.
//
// Run: node --test src/model-validity.test.ts

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  checkModelValidity,
  checkRolesModelValidity,
  createModelSourceCache,
  formatModelValidity,
  listHarnessModels,
  type CommandRun,
  type ModelValidityOptions,
} from "./model-validity.ts";
import { makeRoleBinding, ROLES_FORMAT_VERSION, type RolesFile } from "./roles.ts";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "petbox-model-validity-"));
}

function okRun(stdout: string): (ms: number) => Promise<CommandRun> {
  return async () => ({ ok: true, stdout });
}

function failRun(reason: string): (ms: number) => Promise<CommandRun> {
  return async () => ({ ok: false, reason });
}

test("claude-code: a tier alias is valid, and the harness is the one that blocks", async () => {
  const v = await checkModelValidity("claude-code", "opus", { homeDir: tempHome() });
  assert.equal(v.verdict, "valid");
  assert.equal(v.blocking, true);
});

test("claude-code: a foreign-shaped id is INVALID and blocking (the 2026-07-12 incident shape)", async () => {
  const v = await checkModelValidity("claude-code", "custom:DeepSeek-V4-Pro-0", { homeDir: tempHome() });
  assert.equal(v.verdict, "invalid");
  assert.equal(v.blocking, true);
});

test("claude-code: a concrete claude-* id is UNVERIFIED, not invalid — the 2026-07-13 decision survives", async () => {
  // A closed catalog of concrete Anthropic ids was deliberately dropped after it false-blocked
  // genuinely new models. In this module's vocabulary that tier is "could not check", and it must
  // never drift into "invalid" (which for claude-code would BLOCK the write).
  const v = await checkModelValidity("claude-code", "claude-opus-9-9", { homeDir: tempHome() });
  assert.equal(v.verdict, "unverified");
  assert.notEqual(v.verdict, "invalid");
});

test("opencode: an id in the listing is valid", async () => {
  const v = await checkModelValidity("opencode", "deepseek/deepseek-v4-pro", {
    homeDir: tempHome(),
    runOpencodeModels: okRun("opencode/big-pickle\ndeepseek/deepseek-v4-pro\n"),
  });
  assert.equal(v.verdict, "valid");
});

test("opencode: an id absent from the listing is INVALID and non-blocking", async () => {
  const v = await checkModelValidity("opencode", "deepseek/deepseek-v4-prro", {
    homeDir: tempHome(),
    runOpencodeModels: okRun("deepseek/deepseek-v4-pro\n"),
  });
  assert.equal(v.verdict, "invalid");
  assert.equal(v.blocking, false);
});

test("opencode: an unprefixed id is invalid AND named as the observed grammar defect", async () => {
  const v = await checkModelValidity("opencode", "deepseek-v4-pro", {
    homeDir: tempHome(),
    runOpencodeModels: okRun("deepseek/deepseek-v4-pro\n"),
  });
  assert.equal(v.verdict, "invalid");
  assert.match(v.detail, /wire-accepts-unprefixed-model-id-opencode/);
});

test("opencode: not on PATH is UNVERIFIED — a missing CLI is not a wrong model", async () => {
  const v = await checkModelValidity("opencode", "deepseek/deepseek-v4-pro", {
    homeDir: tempHome(),
    runOpencodeModels: failRun("`opencode` is not on PATH"),
  });
  assert.equal(v.verdict, "unverified");
  assert.notEqual(v.verdict, "invalid");
});

test("opencode: an EMPTY listing is UNVERIFIED, not a catalog that knows nothing", async () => {
  const v = await checkModelValidity("opencode", "deepseek/deepseek-v4-pro", {
    homeDir: tempHome(),
    runOpencodeModels: okRun("\n\n"),
  });
  assert.equal(v.verdict, "unverified");
});

test("opencode: the CLI is spawned ONCE per cache", async () => {
  let calls = 0;
  const opts: ModelValidityOptions = {
    homeDir: tempHome(),
    cache: createModelSourceCache(),
    runOpencodeModels: async () => {
      calls++;
      return { ok: true, stdout: "deepseek/deepseek-v4-pro\n" };
    },
  };
  await checkModelValidity("opencode", "deepseek/deepseek-v4-pro", opts);
  await checkModelValidity("opencode", "deepseek/deepseek-v4-flash", opts);
  assert.equal(calls, 1, `expected one spawn for the whole sweep, made ${calls}`);
});

// ---- cross-cutting -------------------------------------------------------------------------------

test("`inherit` and blank bind no model, so there is nothing to look up on any harness", async () => {
  for (const harness of ["claude-code", "opencode"]) {
    for (const model of ["inherit", "", "  "]) {
      const v = await checkModelValidity(harness, model, { homeDir: tempHome() });
      assert.equal(v.verdict, "valid", `${harness} / '${model}' should short-circuit, got ${v.verdict}`);
    }
  }
});

test("only claude-code ever blocks — opencode warns and writes", async () => {
  const home = tempHome();
  const blocking: Record<string, boolean> = {};
  for (const harness of ["claude-code", "opencode"]) {
    const v = await checkModelValidity(harness, "zz-definitely-not-a-model", {
      homeDir: home,
      runOpencodeModels: failRun("stubbed"),
    });
    blocking[harness] = v.blocking;
  }
  assert.deepEqual(blocking, {
    "claude-code": true,
    opencode: false,
  });
});

test("an unknown harness is UNVERIFIED — the kit invents neither a source nor a verdict", async () => {
  const v = await checkModelValidity("some-future-harness", "whatever", { homeDir: tempHome() });
  assert.equal(v.verdict, "unverified");
});

test("formatModelValidity leads with the verdict word, so no reader has to infer which outcome it is", async () => {
  const home = tempHome();
  const bad = await checkModelValidity("opencode", "deepseek/nope", {
    homeDir: home,
    runOpencodeModels: okRun("deepseek/deepseek-v4-pro\n"),
  });
  assert.match(formatModelValidity(bad), /^INVALID: /);
  const unverified = await checkModelValidity("opencode", "deepseek/nope", {
    homeDir: tempHome(),
    runOpencodeModels: failRun("stubbed unreachable"),
  });
  assert.match(formatModelValidity(unverified), /^UNVERIFIED: /);
  const good = await checkModelValidity("opencode", "deepseek/deepseek-v4-pro", {
    homeDir: home,
    runOpencodeModels: okRun("deepseek/deepseek-v4-pro\n"),
  });
  assert.match(formatModelValidity(good), /^OK: /);
});

// ---- the batch sweep -----------------------------------------------------------------------------

test("checkRolesModelValidity covers every binding and is READ-ONLY (nothing under the home dir changes)", async () => {
  const home = tempHome();
  try {
    const data: RolesFile = {
      formatVersion: ROLES_FORMAT_VERSION,
      activeProfile: "p",
      profiles: {
        p: {
          agents: {
            opencode: {
              roles: {
                orchestrator: makeRoleBinding("opencode", "deepseek/deepseek-v4-pro"),
                worker: makeRoleBinding("opencode", "deepseek/deepseek-v4-prro"),
              },
            },
            "claude-code": { roles: { orchestrator: makeRoleBinding("claude-code", "opus") } },
          },
        },
      },
    };
    const rows = await checkRolesModelValidity(data, {
      homeDir: home,
      runOpencodeModels: okRun("opencode/big-pickle\ndeepseek/deepseek-v4-pro\n"),
    });
    assert.equal(rows.length, 3);
    const byRole = new Map(rows.map((r) => [`${r.agent}/${r.role}`, r.validity.verdict]));
    assert.equal(byRole.get("opencode/orchestrator"), "valid");
    assert.equal(byRole.get("opencode/worker"), "invalid");
    assert.equal(byRole.get("claude-code/orchestrator"), "valid");
    // Read-only: the sweep wrote no roles.json of its own anywhere under the temp home.
    assert.equal(existsSync(join(home, ".petbox", "roles.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("listHarnessModels: opencode lists the live snapshot; failures are unavailable (never an empty catalog); claude-code lists aliases honestly", async () => {
  const oc = await listHarnessModels("opencode", { runOpencodeModels: okRun("opencode-go/flash\n# comment\n\nzen/model-x\n") });
  assert.equal(oc.ok, true);
  assert.deepEqual(oc.ids, ["opencode-go/flash", "zen/model-x"]);

  const down = await listHarnessModels("opencode", { runOpencodeModels: failRun("`opencode` is not on PATH") });
  assert.equal(down.ok, false);
  assert.deepEqual(down.ids, []);
  assert.match(down.reason ?? "", /not on PATH/);

  const cc = await listHarnessModels("claude-code");
  assert.equal(cc.ok, true);
  assert.ok(cc.ids.includes("opus") && cc.ids.includes("inherit"));
  assert.match(cc.note, /concrete claude-\* ids are real but deliberately not enumerated/);

  const unknown = await listHarnessModels("droid");
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason ?? "", /unknown harness 'droid'/);
});
