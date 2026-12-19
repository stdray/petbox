// Doctor's opencode runtime-file freshness check + retry-budget notice
// (card opencode-runtime-hardening-pkg2, items #5/#8).
//
// #5: doctor compares the runtime files the opencode plugin will actually load for THIS
// project (~/.petbox/wire-chains/<key>.json, ~/.petbox/wire-preloads/<key>.json) against
// what a fresh apply would write now — the writer and doctor build their expectation
// through the SAME pure helpers (chains.ts buildChainRuntimeAgents /
// buildChainRuntimeFile, preloads.ts buildPreloadRuntime):
//   apply with a chain   → `doctor: chain runtime — MATCHES <path>`
//   edit model-aliases   → DRIFT (`catalog/aliases/roles changed since the last apply —
//                          run petbox-wire apply`), restore → MATCHES again
//   unbind the chain,    → STALE (a file left behind for a chain nobody resolves anymore)
//   no re-apply
//   chain alive, file    → MISSING
//   deleted
//   apply --profile      → plain doctor does NOT report a false drift (the expectation set
//                          includes every local profile's chain override)
//   preload runtime      → same MATCHES / DRIFT / MISSING behaviour
// Every finding is informational: doctor's exit code must stay WIRE_EXIT.ok throughout.
//
// #8: a chain longer than opencode's per-request retry budget (10, hardcoded as
// Schedule.recurs(10) in opencode v2.5.1 core/src/model-retry.ts) gets an informational
// line; a shorter chain does not. The runtime file is NOT truncated to fit.
//
// Fixture pattern: throwaway HOME + `apply --offline --roles=project` in a throwaway git
// tree, doctor spawned as a subprocess — same seam as chains-runtime-per-project.test.ts.
// Run: node --test src/doctor-runtime-files.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");
const ENV_VAR = "PETBOX_DOCTOR_RUNTIME_FILES_API_KEY";
const PROJECT = "runtime-case";

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function runWire(args: string[], homeDir: string, cwd: string): { out: string; status: number | null } {
  const res = spawnSync(process.execPath, [WIRE_TS, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, USERPROFILE: homeDir, HOME: homeDir, HOMEDRIVE: undefined, HOMEPATH: undefined },
  });
  return { out: (res.stdout ?? "") + (res.stderr ?? ""), status: res.status };
}

function writeRegistry(homeDir: string, projectDir: string): void {
  const petboxDir = join(homeDir, ".petbox");
  mkdirSync(petboxDir, { recursive: true });
  writeFileSync(
    join(petboxDir, "projects.json"),
    JSON.stringify({
      entries: [{ prefix: projectDir, project: PROJECT, envVar: ENV_VAR, baseUrl: "http://127.0.0.1:9" }],
    }),
    "utf8",
  );
  writeFileSync(join(petboxDir, "keys.json"), JSON.stringify({ [ENV_VAR]: "fake-key" }), "utf8");
}

function writeChains(homeDir: string, chains: Array<{ id: string; candidates: Array<{ alias: string; thinking?: string }> }>): void {
  const dir = join(homeDir, ".petbox", "atoms");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "atoms.json"),
    JSON.stringify({
      atoms: chains.map((c) => ({
        id: c.id,
        kind: "chain",
        version: "1",
        cost: 0,
        payload: { candidates: c.candidates },
      })),
    }),
    "utf8",
  );
}

function writeAliases(homeDir: string, aliases: Record<string, { opencode: string }>): void {
  writeFileSync(join(homeDir, ".petbox", "model-aliases.json"), JSON.stringify(aliases), "utf8");
}

function setOpencodeRoleModel(homeDir: string, role: string, model: string): void {
  const rolesPath = join(homeDir, ".petbox", "roles.json");
  const doc = JSON.parse(readFileSync(rolesPath, "utf8")) as Record<string, any>;
  const profile = (doc["profiles"][doc["activeProfile"] ?? "default"] ??= { agents: {} });
  const agents = (profile.agents ??= {});
  const opencode = (agents.opencode ??= { roles: {} });
  const roles = (opencode.roles ??= {});
  roles[role] = { ...(roles[role] ?? {}), model };
  writeFileSync(rolesPath, JSON.stringify(doc, null, 2), "utf8");
}

/** Registry + one 2-candidate chain + aliases + a seeded roles.json (first apply) — the
 *  common fixture; callers then bind roles and re-apply. */
function setupChainProject(home: string, proj: string): void {
  writeRegistry(home, proj);
  writeChains(home, [{ id: "fast", candidates: [{ alias: "a", thinking: "low" }, { alias: "b" }] }]);
  writeAliases(home, { a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" } });
  const seed = runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, proj);
  assert.equal(seed.status, WIRE_EXIT.ok, `baseline apply:\n${seed.out}`);
}

function applyProject(home: string, proj: string, extra: string[] = []): { out: string; status: number | null } {
  return runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project", ...extra], home, proj);
}

function doctorOffline(home: string, proj: string, extra: string[] = []): { out: string; status: number | null } {
  return runWire(["doctor", "--offline", ...extra], home, proj);
}

test("doctor chain runtime: MATCHES after apply, DRIFT after an alias edit without apply, MATCHES once restored — exit code never moves", () => {
  const home = freshDir("petbox-doctor-runtime-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-runtime-proj-"));
  const runtimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  try {
    setupChainProject(home, proj);
    setOpencodeRoleModel(home, "worker", "chain:fast");
    const applied = applyProject(home, proj);
    assert.ok(existsSync(runtimePath), `apply wrote the project runtime file:\n${applied.out}`);

    const matched = doctorOffline(home, proj);
    assert.match(
      matched.out,
      new RegExp(`doctor: chain runtime — MATCHES .*${PROJECT}\\.json`),
      `doctor after a clean apply must report MATCHES. Output:\n${matched.out}`,
    );
    assert.doesNotMatch(matched.out, /doctor: chain runtime — (DRIFT|STALE|MISSING)/, `Full output:\n${matched.out}`);
    assert.equal(matched.status, WIRE_EXIT.ok, `runtime MATCHES must not change doctor's exit code. Output:\n${matched.out}`);

    // Alias edit without re-apply: the runtime file now promises a model the catalog no
    // longer maps — exactly the drift doctor exists to show.
    writeAliases(home, { a: { opencode: "prov/m9" }, b: { opencode: "prov/m2" } });
    const drifted = doctorOffline(home, proj);
    assert.match(
      drifted.out,
      new RegExp(`doctor: chain runtime — DRIFT .*${PROJECT}\\.json`),
      `an alias edit without apply must read as DRIFT. Output:\n${drifted.out}`,
    );
    assert.match(
      drifted.out,
      /catalog\/aliases\/roles changed since the last apply — run petbox-wire apply/,
      `the drift line carries the actionable remedy. Output:\n${drifted.out}`,
    );
    assert.equal(drifted.status, WIRE_EXIT.ok, `runtime DRIFT is informational — exit code stays ok. Output:\n${drifted.out}`);

    // Restore the aliases: doctor is back to MATCHES (nothing was rewritten by doctor).
    writeAliases(home, { a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" } });
    const restored = doctorOffline(home, proj);
    assert.match(
      restored.out,
      new RegExp(`doctor: chain runtime — MATCHES .*${PROJECT}\\.json`),
      `restoring the aliases must read as MATCHES again. Output:\n${restored.out}`,
    );
    assert.equal(restored.status, WIRE_EXIT.ok, `Output:\n${restored.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor chain runtime: STALE when the chain was unbound without re-apply; MISSING when the chain still resolves but the file is gone", () => {
  const home = freshDir("petbox-doctor-runtime-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-runtime-proj-"));
  const runtimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  try {
    setupChainProject(home, proj);
    setOpencodeRoleModel(home, "worker", "chain:fast");
    const applied = applyProject(home, proj);
    assert.ok(existsSync(runtimePath), `apply wrote the project runtime file:\n${applied.out}`);

    // 1) Unbind the chain in roles.json, do NOT re-apply: the file is a leftover fallback for
    // a chain nobody resolves anymore — the dangerous stale direction.
    setOpencodeRoleModel(home, "worker", "prov/m1");
    const stale = doctorOffline(home, proj);
    assert.match(
      stale.out,
      new RegExp(`doctor: chain runtime — STALE .*${PROJECT}\\.json`),
      `an unbound chain with the runtime file still on disk must read as STALE. Output:\n${stale.out}`,
    );
    assert.equal(stale.status, WIRE_EXIT.ok, `runtime STALE must not change doctor's exit code. Output:\n${stale.out}`);

    // 2) Rebind + re-apply so the file is fresh again; then delete it: the chain is alive,
    // the file is gone — the other dangerous direction.
    setOpencodeRoleModel(home, "worker", "chain:fast");
    const reapplied = applyProject(home, proj);
    assert.ok(existsSync(runtimePath), `re-apply restored the runtime file:\n${reapplied.out}`);
    rmSync(runtimePath, { force: true });

    const missing = doctorOffline(home, proj);
    assert.match(
      missing.out,
      new RegExp(`doctor: chain runtime — MISSING .*${PROJECT}\\.json`),
      `a live chain with no runtime file must read as MISSING. Output:\n${missing.out}`,
    );
    assert.equal(missing.status, WIRE_EXIT.ok, `runtime MISSING must not change doctor's exit code. Output:\n${missing.out}`);
    assert.equal(existsSync(runtimePath), false, "doctor must never write the runtime file it just missed");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor chain runtime: a profile-extended chain written by `apply --profile` is NOT reported as drift by a plain doctor", () => {
  const home = freshDir("petbox-doctor-runtime-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-runtime-proj-"));
  const runtimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  try {
    setupChainProject(home, proj);
    writeAliases(home, { a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" }, c: { opencode: "prov/m3" } });
    setOpencodeRoleModel(home, "worker", "chain:fast");

    // A local atom profile that EXTENDS the chain with a third candidate (the same shape
    // `profile derive --extend-chains` writes into `overrides["chain:<id>"]`).
    const savedProfile = runWire(["profile", "save", "extended", "--no-bindings"], home, proj);
    assert.equal(savedProfile.status, WIRE_EXIT.ok, `profile save:\n${savedProfile.out}`);
    const profilePath = join(home, ".petbox", "profiles", "extended.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, any>;
    profile["overrides"] = {
      "chain:fast": { candidates: [{ alias: "a", thinking: "low" }, { alias: "b" }, { alias: "c" }] },
    };
    writeFileSync(profilePath, JSON.stringify(profile, null, 2), "utf8");

    const applied = applyProject(home, proj, ["--profile", "extended"]);
    assert.equal(applied.status, WIRE_EXIT.ok, `apply --profile extended:\n${applied.out}`);
    assert.ok(existsSync(runtimePath), `apply --profile wrote the runtime file:\n${applied.out}`);
    assert.deepEqual(
      JSON.parse(readFileSync(runtimePath, "utf8")).agents.worker.candidates.map((c: { id: string }) => c.id),
      ["m1", "m2", "m3"],
      "the profile's extended candidate list is what landed in the runtime file",
    );

    // Plain doctor (no --profile flag): its chain report resolves the bare catalog (2
    // candidates), but its runtime expectation set includes the local profile's override —
    // so the profile-written file must NOT be called drift.
    const doctor = doctorOffline(home, proj);
    assert.match(
      doctor.out,
      new RegExp(`doctor: chain runtime — MATCHES .*${PROJECT}\\.json`),
      `a profile-override runtime file must not false-drift under a plain doctor. Output:\n${doctor.out}`,
    );
    assert.doesNotMatch(doctor.out, /doctor: chain runtime — DRIFT/, `Full output:\n${doctor.out}`);
    assert.equal(doctor.status, WIRE_EXIT.ok, `Output:\n${doctor.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor preload runtime: MATCHES after apply, DRIFT after a layer edit without apply, MISSING when the file is gone", () => {
  const home = freshDir("petbox-doctor-preload-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-preload-proj-"));
  const runtimePath = join(home, ".petbox", "wire-preloads", `${PROJECT}.json`);
  try {
    writeRegistry(home, proj);
    // A project definition layer preloading one kit skill (both cascades so a user-scope
    // pass would see it too, mirroring opencode-preload-hooks.test.ts's D1 fixture).
    for (const layerDir of [join(proj, ".petbox", "agents"), join(home, ".petbox", "agents")]) {
      mkdirSync(layerDir, { recursive: true });
      writeFileSync(join(layerDir, "layer.json"), JSON.stringify({ name: "project", mode: "overlay" }), "utf8");
      writeFileSync(
        join(layerDir, "petbox-worker.json"),
        JSON.stringify({ slug: "worker", preloadSkills: ["petbox-methodology"] }),
        "utf8",
      );
    }
    // The doctor truthfulness pass counts a preload skill as delivered only when its SKILL.md
    // is physically on disk in the project — materialize it so this fixture's exit code is
    // the healthy 0 rather than a preload truthfulness block.
    mkdirSync(join(proj, ".claude", "skills", "petbox-methodology"), { recursive: true });
    writeFileSync(join(proj, ".claude", "skills", "petbox-methodology", "SKILL.md"), "# petbox-methodology\n", "utf8");

    const applied = runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, proj);
    // --offline skips the skills step, but the preload body IS materialized on disk above, so the
    // preload gate counts it and does not block the role (card wire-offline-preload-block). The
    // preload runtime file is written from the definition either way — that is what doctor checks.
    assert.ok(existsSync(runtimePath), `apply wrote the preload runtime file:\n${applied.out}`);

    const matched = doctorOffline(home, proj);
    assert.match(
      matched.out,
      new RegExp(`doctor: preload runtime — MATCHES .*${PROJECT}\\.json`),
      `doctor after a clean apply must report preload MATCHES. Output:\n${matched.out}`,
    );
    assert.equal(matched.status, WIRE_EXIT.ok, `preload MATCHES must not change doctor's exit code. Output:\n${matched.out}`);

    // Layer edit without re-apply: the definition now preloads one more skill than the file
    // records — drift.
    writeFileSync(
      join(proj, ".petbox", "agents", "petbox-worker.json"),
      JSON.stringify({ slug: "worker", preloadSkills: ["petbox-methodology", "petbox-write-economy"] }),
      "utf8",
    );
    mkdirSync(join(proj, ".claude", "skills", "petbox-write-economy"), { recursive: true });
    writeFileSync(join(proj, ".claude", "skills", "petbox-write-economy", "SKILL.md"), "# petbox-write-economy\n", "utf8");
    const drifted = doctorOffline(home, proj);
    assert.match(
      drifted.out,
      new RegExp(`doctor: preload runtime — DRIFT .*${PROJECT}\\.json`),
      `a definition edit without apply must read as preload DRIFT. Output:\n${drifted.out}`,
    );
    assert.match(
      drifted.out,
      /catalog\/aliases\/roles changed since the last apply — run petbox-wire apply/,
      `the preload drift line carries the actionable remedy. Output:\n${drifted.out}`,
    );
    assert.equal(drifted.status, WIRE_EXIT.ok, `preload DRIFT is informational — exit code stays ok. Output:\n${drifted.out}`);

    // Re-apply, then delete the file: preloads are still expected, the file is gone.
    const reapplied = runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=project"], home, proj);
    assert.ok(existsSync(runtimePath), `re-apply restored the preload runtime file:\n${reapplied.out}`);
    rmSync(runtimePath, { force: true });
    const missing = doctorOffline(home, proj);
    assert.match(
      missing.out,
      new RegExp(`doctor: preload runtime — MISSING .*${PROJECT}\\.json`),
      `expected preloads with no runtime file must read as MISSING. Output:\n${missing.out}`,
    );
    assert.equal(missing.status, WIRE_EXIT.ok, `preload MISSING must not change doctor's exit code. Output:\n${missing.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor chain runtime: user.json is compared only when selectChainRuntimeFile actually picks it (no project file) \u2014 MATCHES, then DRIFT on that file", () => {
  const home = freshDir("petbox-doctor-runtime-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-runtime-proj-"));
  const projectRuntimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  const userRuntimePath = join(home, ".petbox", "wire-chains", "user.json");
  try {
    setupChainProject(home, proj);
    setOpencodeRoleModel(home, "worker", "chain:fast");
    // A user-scope apply writes ONLY user.json; the project file is then removed so the
    // plugin's selection (and doctor's) falls back to user.json for this project.
    const userApply = runWire(["apply", "--harness", "claude-code,opencode", "--offline", "--roles=user"], home, proj);
    assert.equal(userApply.status, WIRE_EXIT.ok, `user-scope apply:\n${userApply.out}`);
    assert.ok(existsSync(userRuntimePath), `user-scope apply wrote user.json:\n${userApply.out}`);
    rmSync(projectRuntimePath, { force: true });

    const matched = doctorOffline(home, proj);
    assert.match(
      matched.out,
      /doctor: chain runtime — MATCHES .*user\.json/,
      `with no project file the selected user.json must be compared and match. Output:\n${matched.out}`,
    );
    assert.equal(matched.status, WIRE_EXIT.ok, `Output:\n${matched.out}`);

    // Corrupt the selected file's content: drift is reported against THAT path.
    const doc = JSON.parse(readFileSync(userRuntimePath, "utf8")) as Record<string, any>;
    doc["agents"]["worker"]["candidates"] = [{ providerID: "prov", id: "m-stale" }];
    writeFileSync(userRuntimePath, JSON.stringify(doc, null, 2), "utf8");
    const drifted = doctorOffline(home, proj);
    assert.match(
      drifted.out,
      /doctor: chain runtime — DRIFT .*user\.json/,
      `a stale user.json must read as DRIFT on the selected path. Output:\n${drifted.out}`,
    );
    assert.equal(drifted.status, WIRE_EXIT.ok, `Output:\n${drifted.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor retry-budget notice: printed for a 12-candidate chain, absent for a 3-candidate one, runtime file never truncated", () => {
  const home = freshDir("petbox-doctor-budget-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-budget-proj-"));
  const runtimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  try {
    writeRegistry(home, proj);
    const longCandidates = Array.from({ length: 12 }, (_, i) => ({ alias: `m${i + 1}` }));
    writeChains(home, [
      { id: "long", candidates: longCandidates },
      { id: "short", candidates: [{ alias: "m1" }, { alias: "m2" }, { alias: "m3" }] },
    ]);
    writeAliases(
      home,
      Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`m${i + 1}`, { opencode: `prov/m${i + 1}` }]),
      ),
    );
    const seed = applyProject(home, proj);
    assert.equal(seed.status, WIRE_EXIT.ok, `baseline apply:\n${seed.out}`);
    setOpencodeRoleModel(home, "worker", "chain:long");
    setOpencodeRoleModel(home, "explore", "chain:short");
    const applied = applyProject(home, proj);
    assert.equal(applied.status, WIRE_EXIT.ok, `apply with chains:\n${applied.out}`);
    assert.ok(existsSync(runtimePath), `apply wrote the runtime file:\n${applied.out}`);

    const doctor = doctorOffline(home, proj);
    assert.match(
      doctor.out,
      /doctor: chain 'long' has 12 candidates — opencode's per-request retry budget \(10, not configurable in 2\.5\.1\) will not reach the tail in one turn; the next user turn restarts at chain\[0\]/,
      `a 12-candidate chain must get the retry-budget notice. Output:\n${doctor.out}`,
    );
    assert.doesNotMatch(
      doctor.out,
      /doctor: chain 'short' has/,
      `a 3-candidate chain is inside the budget and must stay quiet. Output:\n${doctor.out}`,
    );
    assert.match(
      doctor.out,
      /chain:short for explore@opencode — resolved/,
      `the 3-candidate chain was actually resolved by this doctor run. Output:\n${doctor.out}`,
    );
    assert.equal(doctor.status, WIRE_EXIT.ok, `the notice is informational — exit code stays ok. Output:\n${doctor.out}`);

    // The notice is a fact about opencode, not a reason to trim the owner's chain: the runtime
    // file still carries all 12 candidates.
    const runtime = JSON.parse(readFileSync(runtimePath, "utf8")) as {
      agents: Record<string, { candidates: Array<{ id: string }> }>;
    };
    assert.equal(runtime.agents["worker"]?.candidates.length, 12, "the runtime file keeps every candidate");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("doctor chain runtime: an OVERLAY profile-extended chain is NOT reported as drift by a plain doctor", () => {
  const home = freshDir("petbox-doctor-runtime-overlay-home-");
  const proj = makeGitWorkingTree(freshDir("petbox-doctor-runtime-overlay-proj-"));
  const runtimePath = join(home, ".petbox", "wire-chains", `${PROJECT}.json`);
  try {
    setupChainProject(home, proj);
    writeAliases(home, { a: { opencode: "prov/m1" }, b: { opencode: "prov/m2" }, c: { opencode: "prov/m3" } });
    setOpencodeRoleModel(home, "worker", "chain:fast");

    // A profile that lives in the OVERLAY layer (~/.petbox/overlay/profiles) — the same
    // shape `profile derive` writes, moved out of the local profiles dir so only the overlay
    // layer supplies it (the expectation set must scan overlay/public, not only local).
    const savedProfile = runWire(["profile", "save", "extended", "--no-bindings"], home, proj);
    assert.equal(savedProfile.status, WIRE_EXIT.ok, `profile save:\n${savedProfile.out}`);
    const localPath = join(home, ".petbox", "profiles", "extended.json");
    const profile = JSON.parse(readFileSync(localPath, "utf8")) as Record<string, any>;
    profile["overrides"] = {
      "chain:fast": { candidates: [{ alias: "a", thinking: "low" }, { alias: "b" }, { alias: "c" }] },
    };
    const overlayDir = join(home, ".petbox", "overlay", "profiles");
    mkdirSync(overlayDir, { recursive: true });
    writeFileSync(join(overlayDir, "extended.json"), JSON.stringify(profile, null, 2), "utf8");
    // A present overlay layer must carry atoms.json — an empty catalog keeps the layer valid.
    writeFileSync(join(home, ".petbox", "overlay", "atoms.json"), JSON.stringify({ atoms: [] }), "utf8");
    rmSync(localPath, { force: true });

    const applied = applyProject(home, proj, ["--profile", "extended"]);
    assert.equal(applied.status, WIRE_EXIT.ok, `apply --profile (overlay) extended:\n${applied.out}`);
    assert.ok(existsSync(runtimePath), `apply --profile wrote the runtime file:\n${applied.out}`);
    assert.deepEqual(
      JSON.parse(readFileSync(runtimePath, "utf8")).agents.worker.candidates.map((c: { id: string }) => c.id),
      ["m1", "m2", "m3"],
      "the overlay profile's extended candidate list is what landed in the runtime file",
    );

    // Plain doctor (no --profile flag) must include the overlay profile's chain override in
    // its expectation set — otherwise it reports a false drift on a machine whose extension
    // lives in the overlay layer.
    const doctor = doctorOffline(home, proj);
    assert.match(
      doctor.out,
      new RegExp(`doctor: chain runtime — MATCHES .*${PROJECT}\\.json`),
      `an overlay-profile runtime file must not false-drift under a plain doctor. Output:\n${doctor.out}`,
    );
    assert.doesNotMatch(doctor.out, /doctor: chain runtime — DRIFT/, `Full output:\n${doctor.out}`);
    assert.equal(doctor.status, WIRE_EXIT.ok, `Output:\n${doctor.out}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
