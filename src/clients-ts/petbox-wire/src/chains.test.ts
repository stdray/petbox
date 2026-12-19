// Unit tests for chain atoms, alias resolution, routing and binding gates (chains.ts,
// phase 7). Run: node --test src/chains.test.ts (via the package test script).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  chainRuntimeDir,
  chainRuntimePath,
  decideRoute,
  findChainAtom,
  formatChainBindingReport,
  hasLegacyChainRuntime,
  isRetryableChainError,
  isSafeChainRuntimeProjectKey,
  legacyChainRuntimePath,
  listChainRuntimeProjectKeys,
  loadModelAliases,
  parseChainRef,
  resolveChainBindings,
  resolveChainCandidates,
  buildChainRuntimeFile,
  selectChainRuntimeFile,
  USER_CHAIN_RUNTIME_KEY,
  validateChainPayload,
  THINKING_LEVELS,
  type ChainRuntimeFile,
} from "./chains.ts";
import { loadCatalogAtoms, type AtomLayer } from "./atoms.ts";
import { validateAtomProfile, resolveAtomProfile } from "./atom-profile.ts";
import { classifyModel } from "./harness-models.ts";
import { checkModelValidity } from "./model-validity.ts";
import { parseChainRuntime } from "./chains.ts";
import type { RolesFile } from "./roles.ts";

function rolesWith(bindings: Record<string, Record<string, string>>): RolesFile {
  const agents: Record<string, { roles: Record<string, { model: string }> }> = {};
  for (const [harness, roles] of Object.entries(bindings)) {
    agents[harness] = { roles: Object.fromEntries(Object.entries(roles).map(([r, m]) => [r, { model: m }])) };
  }
  return {
    formatVersion: 2,
    activeProfile: "default",
    profiles: { default: { agents } },
  } as unknown as RolesFile;
}

const FAST_CHAIN = {
  id: "fast",
  kind: "chain",
  version: "1",
  payload: {
    candidates: [
      { alias: "go-flash", thinking: "low" },
      { alias: "go-pro" },
      { alias: "gone" },
    ],
  },
};

function catalogDir(atoms: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "petbox-chains-"));
  writeFileSync(join(dir, "atoms.json"), JSON.stringify({ atoms }), "utf8");
  return dir;
}

test("validateChainPayload: normalization, defaults, enum and shape refusals", () => {
  const ok = validateChainPayload(FAST_CHAIN.payload, "fast");
  assert.deepEqual(ok.candidates[0], { alias: "go-flash", thinking: "low" });
  assert.deepEqual(ok.candidates[1], { alias: "go-pro" });
  assert.deepEqual(ok.triggers, ["user", "retry"]); // absent = pi parity default
  assert.throws(() => validateChainPayload({ candidates: [] }, "x"), /non-empty/);
  assert.throws(() => validateChainPayload({ candidates: [{ thinking: "low" }] }, "x"), /alias is required/);
  assert.throws(() => validateChainPayload({ candidates: [{ alias: "a", thinking: "ultra" }] }, "x"), /thinking must be one of/);
  assert.throws(() => validateChainPayload({ candidates: [{ alias: "a" }], triggers: ["explode"] }, "x"), /triggers/);
  assert.throws(() => validateChainPayload(null, "x"), /payload must be an object/);
  for (const level of THINKING_LEVELS) {
    assert.equal(validateChainPayload({ candidates: [{ alias: "a", thinking: level }] }, "x").candidates[0]?.thinking, level);
  }
});

test("catalog chain atoms: validated at load, bad payloads and ids are loud with the path", () => {
  const good = catalogDir([FAST_CHAIN]);
  try {
    const atoms = loadCatalogAtoms(good, "public");
    assert.equal(atoms[0]?.kind, "chain");
    assert.deepEqual((atoms[0]?.payload as any).triggers, ["user", "retry"]);
  } finally {
    rmSync(good, { recursive: true, force: true });
  }
  const badThinking = catalogDir([{ ...FAST_CHAIN, payload: { candidates: [{ alias: "a", thinking: "ultra" }] } }]);
  try {
    assert.throws(() => loadCatalogAtoms(badThinking, "public"), /thinking must be one of/);
  } finally {
    rmSync(badThinking, { recursive: true, force: true });
  }
  const badId = catalogDir([{ ...FAST_CHAIN, id: "bad/id" }]);
  try {
    assert.throws(() => loadCatalogAtoms(badId, "public"), /chain id must match/);
  } finally {
    rmSync(badId, { recursive: true, force: true });
  }
  const empty = catalogDir([{ ...FAST_CHAIN, payload: { candidates: [] } }]);
  try {
    assert.throws(() => loadCatalogAtoms(empty, "public"), /non-empty/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("parseChainRef: well-formed refs only", () => {
  assert.equal(parseChainRef("chain:fast"), "fast");
  assert.equal(parseChainRef(" chain:fast-2.v1 "), "fast-2.v1");
  assert.equal(parseChainRef("chain:"), null);
  assert.equal(parseChainRef("chain:bad/id"), null);
  assert.equal(parseChainRef("chain:..x"), null);
  assert.equal(parseChainRef("opus"), null);
  assert.equal(parseChainRef("provider/model"), null);
});

test("resolveChainCandidates: opencode split, skipped aliases with reasons, claude-code mapping", () => {
  const payload = validateChainPayload(FAST_CHAIN.payload, "fast");
  const aliases = {
    "go-flash": { opencode: "opencode-go/deepseek-v4.1-flash", "claude-code": "haiku" },
    "go-pro": { opencode: "opencode-go/deepseek-v4-pro" },
    noslash: { opencode: "just-a-model" },
  };
  const oc = resolveChainCandidates(payload, "opencode", aliases);
  assert.deepEqual(oc.resolved.map((c) => [c.providerID, c.modelID, c.thinking]), [
    ["opencode-go", "deepseek-v4.1-flash", "low"],
    ["opencode-go", "deepseek-v4-pro", undefined],
  ]);
  assert.equal(oc.skipped.length, 1);
  assert.match(oc.skipped[0]!.reason, /not in .*model-aliases/);

  const cc = resolveChainCandidates(payload, "claude-code", aliases);
  assert.deepEqual(cc.resolved.map((c) => c.model), ["haiku"]);
  assert.equal(cc.skipped.length, 2);
  assert.match(cc.skipped[0]!.reason, /no 'claude-code' mapping/);

  const bad = resolveChainCandidates(
    validateChainPayload({ candidates: [{ alias: "noslash" }] }, "x"),
    "opencode",
    aliases,
  );
  assert.equal(bad.resolved.length, 0);
  assert.match(bad.skipped[0]!.reason, /not a provider\/model/);
});

test("loadModelAliases: absent = {}, broken = loud ChainSourceError naming the path", () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-aliases-"));
  try {
    assert.deepEqual(loadModelAliases(home), {});
    mkdirSync(join(home, ".petbox"), { recursive: true });
    writeFileSync(join(home, ".petbox", "model-aliases.json"), "{nope", "utf8");
    assert.throws(() => loadModelAliases(home), /model-aliases\.json/);
    writeFileSync(join(home, ".petbox", "model-aliases.json"), JSON.stringify({ a: { opencode: 3 } }), "utf8");
    assert.throws(() => loadModelAliases(home), /non-empty string/);
    writeFileSync(join(home, ".petbox", "model-aliases.json"), JSON.stringify({ a: { opencode: "p/m" } }), "utf8");
    assert.deepEqual(loadModelAliases(home), { a: { opencode: "p/m" } });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveChainBindings: resolved, partial, missing-chain and fully-unresolved verdicts", () => {
  const layers: AtomLayer[] = [
    { source: "public", atoms: loadCatalogAtoms(catalogDir([FAST_CHAIN]), "public") },
  ];
  try {
    const roles = rolesWith({ opencode: { worker: "chain:fast", scout: "chain:absent", main: "chain:gone-only" } });
    // add a chain whose only alias is unmapped
    const goneAtom = loadCatalogAtoms(
      catalogDir([{ id: "gone-only", kind: "chain", version: "1", payload: { candidates: [{ alias: "gone" }] } }]),
      "public",
    );
    layers[0] = { source: "public", atoms: [...layers[0]!.atoms, ...goneAtom] };
    const aliases = { "go-flash": { opencode: "opencode-go/flash" } }; // go-pro unmapped too -> partial

    const res = resolveChainBindings(roles, "opencode", layers, aliases);
    assert.equal(res.effectiveModels["worker"], "opencode-go/flash");
    assert.equal(res.effectiveModels["scout"], undefined);
    assert.deepEqual(res.missingRequired.map((r) => r.role).sort(), ["main", "scout"]);
    const worker = res.reports.find((r) => r.role === "worker")!;
    assert.equal(worker.status, "partial");
    assert.match(formatChainBindingReport(worker).join("\n"), /candidate 'go-pro' skipped/);
    assert.match(formatChainBindingReport(worker).join("\n"), /candidate 'gone' skipped/);
    const scout = res.reports.find((r) => r.role === "scout")!;
    assert.equal(scout.status, "missing-chain");
    assert.match(formatChainBindingReport(scout).join("\n"), /missing-required/);
    const main = res.reports.find((r) => r.role === "main")!;
    assert.equal(main.status, "unresolved");
    assert.deepEqual(worker.triggers, ["user", "retry"]);
    assert.equal(findChainAtom(layers, "fast")?.id, "fast");
  } finally {
    rmSync(layers[0]!.atoms[0]?.provenance.split(":").slice(1).join(":").split("/atoms.json")[0] ?? "", {
      recursive: true,
      force: true,
    });
  }
});

test("formatChainBindingReport: claude-code wording promises NO runtime fallback; opencode keeps the fallback count", () => {
  const dir = catalogDir([FAST_CHAIN]);
  try {
    const layers: AtomLayer[] = [{ source: "public", atoms: loadCatalogAtoms(dir, "public") }];
    const cc = resolveChainBindings(rolesWith({ "claude-code": { worker: "chain:fast" } }), "claude-code", layers, {
      "go-flash": { "claude-code": "haiku" },
      "go-pro": { "claude-code": "opus" },
    });
    const ccLine = formatChainBindingReport(cc.reports[0]!).join("\n");
    assert.match(
      ccLine,
      /renders first candidate 'haiku' only; NO runtime fallback on claude-code \(chains are opencode-only runtime\)/,
    );
    assert.doesNotMatch(ccLine, /fallback candidate\(s\) after it/);

    const oc = resolveChainBindings(rolesWith({ opencode: { worker: "chain:fast" } }), "opencode", layers, {
      "go-flash": { opencode: "opencode-go/flash" },
      "go-pro": { opencode: "opencode-go/pro" },
    });
    const ocLine = formatChainBindingReport(oc.reports[0]!).join("\n");
    assert.match(ocLine, /renders first candidate 'opencode-go\/flash'; 1 fallback candidate\(s\) after it/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decideRoute: pi parity cases (user/continuation/direct/retry, clamping, bare-id match)", () => {
  const chain = [
    { model: "opencode-go/m1", thinkingLevel: "low" },
    { model: "opencode-go/m2", thinkingLevel: "high" },
    { model: "other/m3" },
  ];
  assert.equal(decideRoute(chain, { reason: "user" }).model, "opencode-go/m1");
  assert.equal(decideRoute(chain, { reason: "continuation", previous: { model: "opencode-go/m2" } }).model, "opencode-go/m2");
  assert.equal(decideRoute(chain, { reason: "direct", previous: { model: "m3" } }).model, "other/m3");
  assert.equal(decideRoute(chain, { reason: "continuation", previous: { model: "nope" } }).model, "opencode-go/m1");
  assert.equal(decideRoute(chain, { reason: "retry", failed: { model: "opencode-go/m1" } }).model, "opencode-go/m2");
  assert.equal(decideRoute(chain, { reason: "retry", failed: { model: "other/m3" } }).model, "other/m3"); // clamped
  assert.equal(decideRoute(chain, { reason: "retry", failed: { model: "unknown" } }).model, "opencode-go/m1");
  assert.throws(() => decideRoute([], { reason: "user" }), /chain is empty/);
});

test("isRetryableChainError: candidate-local failures advance, request-wide ones do not", () => {
  for (const status of [401, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableChainError({ status }), true, `status ${status}`);
  }
  for (const status of [400, 402, 422]) {
    assert.equal(isRetryableChainError({ status }), false, `status ${status}`);
  }
  assert.equal(isRetryableChainError({ message: "fetch failed" }), true);
  assert.equal(isRetryableChainError({ type: "provider.timeout" }), true);
  assert.equal(isRetryableChainError({}), false);
  assert.equal(isRetryableChainError({ message: "something odd" }), false);
});

test("chain binding form is known to harness policy; validity verdict is form-only", async () => {
  assert.equal(classifyModel("claude-code", "chain:fast"), "known");
  assert.equal(classifyModel("opencode", "chain:fast"), "known");
  assert.equal(classifyModel("claude-code", "chain:"), "foreign"); // malformed falls through
  const v = await checkModelValidity("opencode", "chain:fast", {
    runOpencodeModels: async () => ({ ok: true, stdout: "opencode-go/flash\n" }),
  });
  assert.equal(v.verdict, "valid");
  const cc = await checkModelValidity("claude-code", "chain:fast");
  assert.equal(cc.verdict, "valid");
});

test("profile bindings: malformed chain ref refused at load; missing preference chain is missing-required", () => {
  assert.throws(
    () =>
      validateAtomProfile(
        { name: "p1", version: "1", atoms: { protocol: "full" }, bindings: { "worker@opencode": "chain:" } },
        "/tmp/p1.json",
      ),
    /not a well-formed chain reference/,
  );
  const profile = validateAtomProfile(
    { name: "p1", version: "1", atoms: { protocol: "full" }, bindings: { "worker@opencode": "chain:absent" } },
    "/tmp/p1.json",
  );
  const res = resolveAtomProfile(profile, [{ source: "kit", atoms: [] }]);
  const chainRes = res.resolutions.find((r) => r.kind === "chain" && r.id === "absent")!;
  assert.equal(chainRes.status, "missing-required");
  // (protocol:protocol is also missing-required against the empty kit layer — the
  // assertion that matters is the chain's own grade.)
  assert.ok(res.missingRequired.includes(chainRes));
});

test("chain runtime paths: per-project files under wire-chains/, legacy global named for the ignore-log", () => {
  const home = join(tmpdir(), "petbox-chains-paths-home");
  assert.equal(chainRuntimePath("acme", home), join(home, ".petbox", "wire-chains", "acme.json"));
  assert.equal(chainRuntimePath(USER_CHAIN_RUNTIME_KEY, home), join(chainRuntimeDir(home), "user.json"));
  assert.equal(legacyChainRuntimePath(home), join(home, ".petbox", "wire-chains.json"));
  // `$system`-style keys are legitimate registry keys and must stay usable verbatim.
  assert.equal(chainRuntimePath("$system", home), join(home, ".petbox", "wire-chains", "$system.json"));
});

test("chain runtime project keys: unsafe keys are refused, never sanitized into a collision", () => {
  for (const bad of ["", ".", "..", "../evil", "a/b", "a\\b", "a:b", "a?b", "a|b"]) {
    assert.equal(isSafeChainRuntimeProjectKey(bad), false, JSON.stringify(bad));
    assert.throws(() => chainRuntimePath(bad, tmpdir()), /cannot name a runtime file/, JSON.stringify(bad));
  }
  for (const good of ["acme", "$system", "my-proj_2", "user"]) {
    assert.equal(isSafeChainRuntimeProjectKey(good), true, good);
  }
});

test("chain runtime project keys: Windows reserved device stems are refused in every family (P2-1)", () => {
  // The key names `<key>.json`; Win32 reserves the stem before the first dot,
  // case-insensitively — con, nul, prn, aux, com1-9, lpt1-9.
  const reserved = [
    "con", "CON", "Con",
    "nul", "NUL",
    "prn", "PRN",
    "aux", "AUX",
    "com1", "com9", "COM3", "Com5",
    "lpt1", "lpt9", "LPT2", "Lpt7",
    "con.json", "con.foo", "nul.txt", "com1.backup", // stem before the dot still reserves
    "con ", // trailing space is stripped by Win32 filename handling
  ];
  for (const bad of reserved) {
    assert.equal(isSafeChainRuntimeProjectKey(bad), false, JSON.stringify(bad));
    assert.throws(() => chainRuntimePath(bad, tmpdir()), /reserved device name/, JSON.stringify(bad));
  }
  // Near-misses stay usable: only the exact stems are devices.
  for (const good of ["com10", "com0", "lpt0", "lpt10", "console", "auxiliary", "conman", "prn2", "nul-1"]) {
    assert.equal(isSafeChainRuntimeProjectKey(good), true, good);
  }
});

test("selectChainRuntimeFile: project file wins, user is only the fallback, no resolved project never guesses", () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-chains-select-"));
  try {
    const dir = chainRuntimeDir(home);
    mkdirSync(dir, { recursive: true });
    // Nothing on disk: none for a project, none without one.
    assert.equal(selectChainRuntimeFile("acme", home).kind, "none");
    assert.equal(selectChainRuntimeFile(null, home).kind, "none");
    assert.deepEqual(listChainRuntimeProjectKeys(home), []);
    assert.equal(hasLegacyChainRuntime(home), false);
    // User file only: fallback for a named project AND the only pick without one.
    writeFileSync(join(dir, "user.json"), "{}", "utf8");
    assert.deepEqual(selectChainRuntimeFile("acme", home), { kind: "user", path: join(dir, "user.json") });
    assert.equal(selectChainRuntimeFile(null, home).kind, "user");
    // Project file present: it wins over user — and only ITS project may select it.
    writeFileSync(join(dir, "acme.json"), "{}", "utf8");
    assert.deepEqual(selectChainRuntimeFile("acme", home), {
      kind: "project",
      projectKey: "acme",
      path: join(dir, "acme.json"),
    });
    assert.equal(selectChainRuntimeFile("globex", home).kind, "user"); // never acme's file
    assert.deepEqual(listChainRuntimeProjectKeys(home), ["acme"]); // user.json is not a project
    // Unsafe key: refusal, not a sanitized guess.
    assert.equal(selectChainRuntimeFile("../evil", home).kind, "unsafe");
    // Legacy global presence is detectable for the plugin's log+ignore line.
    writeFileSync(legacyChainRuntimePath(home), "{}", "utf8");
    assert.equal(hasLegacyChainRuntime(home), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("harnesses availability: candidate- and alias-level marks skip with a note; free/harnesses validate loudly", () => {
  const payload = validateChainPayload(
    {
      candidates: [
        { alias: "oc-free" },
        { alias: "both" },
        { alias: "cc-cand", harnesses: ["claude-code"] },
      ],
    },
    "fast",
  );
  assert.deepEqual(payload.candidates[2], { alias: "cc-cand", harnesses: ["claude-code"] });
  const aliases = {
    "oc-free": { opencode: "opencode-go/free-model", harnesses: ["opencode"], free: true },
    both: { opencode: "opencode-go/both", "claude-code": "sonnet" },
    "cc-cand": { opencode: "opencode-go/cc", "claude-code": "opus" },
  };
  // opencode: the alias-marked-free candidate resolves; the candidate marked claude-code-only is skipped with a note.
  const oc = resolveChainCandidates(payload, "opencode", aliases);
  assert.deepEqual(oc.resolved.map((c) => c.alias), ["oc-free", "both"]);
  assert.equal(oc.skipped.length, 1);
  assert.match(oc.skipped[0]!.reason, /marked for harness\(es\) \[claude-code\] only, not 'opencode'/);
  // claude-code: the opencode-only ALIAS is skipped with a note (not a crash, not a silent drop).
  const cc = resolveChainCandidates(payload, "claude-code", aliases);
  assert.deepEqual(cc.resolved.map((c) => c.alias), ["both", "cc-cand"]);
  assert.match(cc.skipped[0]!.reason, /alias 'oc-free' is available only for harness\(es\) \[opencode\]/);
  // Absent mark = available everywhere (back-compat): "both" resolved on both harnesses above.
  // Validation: malformed marks are loud at load, in both files' grammars.
  assert.throws(() => validateChainPayload({ candidates: [{ alias: "a", harnesses: "opencode" }] }, "x"), /harnesses must be a non-empty array/);
  assert.throws(() => validateChainPayload({ candidates: [{ alias: "a", harnesses: [] }] }, "x"), /harnesses must be a non-empty array/);
  const home = mkdtempSync(join(tmpdir(), "petbox-alias-harness-"));
  try {
    mkdirSync(join(home, ".petbox"), { recursive: true });
    const write = (v: unknown) => writeFileSync(join(home, ".petbox", "model-aliases.json"), JSON.stringify(v), "utf8");
    write({ a: { opencode: "p/m", free: "yes" } });
    assert.throws(() => loadModelAliases(home), /\.free must be a boolean/);
    write({ a: { opencode: "p/m", harnesses: "opencode" } });
    assert.throws(() => loadModelAliases(home), /harnesses must be a non-empty array/);
    write({ a: { opencode: "p/m", harnesses: ["opencode"], free: true } });
    assert.deepEqual(loadModelAliases(home), { a: { opencode: "p/m", harnesses: ["opencode"], free: true } });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseChainRuntime: shape-checked, tolerant of hand-written files", () => {
  const good: ChainRuntimeFile = {
    version: 1,
    agents: { worker: { chainId: "fast", candidates: [{ providerID: "p", id: "m", variant: "low" }] } },
  };
  assert.deepEqual(parseChainRuntime(good), good);
  assert.equal(parseChainRuntime({ version: 2, agents: {} }), null);
  assert.equal(parseChainRuntime({ version: 1, agents: { w: { chainId: "x", candidates: [{ providerID: "p" }] } } })?.agents["w"], undefined);
  const withTriggers = parseChainRuntime({
    version: 1,
    agents: { w: { chainId: "x", triggers: ["retry"], candidates: [{ providerID: "p", id: "m" }] } },
  });
  assert.deepEqual(withTriggers?.agents["w"]?.triggers, ["retry"]);
});

// ---- work wire-chain-alias-full-id ----------------------------------------------------------
// A candidate that already IS a full `provider/model` id must not require a machine-local alias
// record; a bare name still does. And when a binding resolves to zero, the report has to NAME the
// alias that was missing and where to add it (it used to say only "add the aliases").

test("resolveChainCandidates: full provider/model candidates resolve with NO model-aliases.json; bare names still need one", () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-aliases-absent-"));
  try {
    // Acceptance: no ~/.petbox/model-aliases.json on this machine at all.
    assert.deepEqual(loadModelAliases(home), {});
    const payload = validateChainPayload(
      {
        candidates: [
          { alias: "opencode-go/deepseek-v4.1-flash", thinking: "low" },
          { alias: "anthropic/claude-sonnet-4" },
        ],
      },
      "fullid",
    );
    const oc = resolveChainCandidates(payload, "opencode", loadModelAliases(home));
    assert.deepEqual(oc.skipped, []);
    assert.deepEqual(
      oc.resolved.map((c) => [c.alias, c.providerID, c.modelID, c.thinking]),
      [
        ["opencode-go/deepseek-v4.1-flash", "opencode-go", "deepseek-v4.1-flash", "low"],
        ["anthropic/claude-sonnet-4", "anthropic", "claude-sonnet-4", undefined],
      ],
    );

    // The alias rule is NOT weakened: a bare name is still unresolved with an empty catalog,
    // and the skip reason names the alias AND where to add it.
    const bare = resolveChainCandidates(
      validateChainPayload({ candidates: [{ alias: "go-flash" }] }, "x"),
      "opencode",
      {},
    );
    assert.equal(bare.resolved.length, 0);
    assert.match(bare.skipped[0]!.reason, /alias 'go-flash' is not in .*model-aliases\.json/);
    assert.match(bare.skipped[0]!.reason, /add \{"go-flash": \{"opencode": "<provider\/model>"\}\}/);

    // A `provider/model` string is NOT self-resolving on claude-code (that shape is foreign
    // there — classifyModel) — the alias mapping stays the only way in on that harness.
    const cc = resolveChainCandidates(payload, "claude-code", {});
    assert.equal(cc.resolved.length, 0);
    assert.equal(cc.skipped.length, 2);
    assert.match(cc.skipped[0]!.reason, /alias 'opencode-go\/deepseek-v4\.1-flash' is not in .*model-aliases\.json/);
    // …and the advice is a value claude-code actually ACCEPTS: the `provider/model` placeholder
    // would be a closed loop (classifyModel calls that shape foreign and the kit's own gate
    // refuses the render), so the reason must not suggest it (review P2).
    assert.match(
      cc.skipped[0]!.reason,
      /add \{"opencode-go\/deepseek-v4\.1-flash": \{"claude-code": "<claude-code model id, e\.g\. sonnet>"\}\} there/,
    );
    assert.doesNotMatch(cc.skipped[0]!.reason, /<provider\/model>/);
    assert.equal(classifyModel("claude-code", "anthropic/claude-sonnet-4"), "foreign");
    assert.notEqual(classifyModel("claude-code", "sonnet"), "foreign");

    // A mapping that is not a provider/model id is still refused, and the message says how to fix it.
    const bad = resolveChainCandidates(
      validateChainPayload({ candidates: [{ alias: "noslash" }] }, "x"),
      "opencode",
      { noslash: { opencode: "just-a-model" } },
    );
    assert.equal(bad.resolved.length, 0);
    assert.match(bad.skipped[0]!.reason, /not a provider\/model id — fix its "opencode" value in ~\/.petbox\/model-aliases\.json/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveChainBindings: a chain of full ids resolves without model-aliases.json; an unresolved binding NAMES the missing alias", () => {
  const dir = catalogDir([
    {
      id: "full",
      kind: "chain",
      version: "1",
      payload: {
        candidates: [
          { alias: "opencode-go/deepseek-v4.1-flash", thinking: "low" },
          { alias: "opencode-go/deepseek-v4-pro" },
        ],
      },
    },
    { id: "one-missing", kind: "chain", version: "1", payload: { candidates: [{ alias: "nowhere-alias" }] } },
  ]);
  try {
    const layers: AtomLayer[] = [{ source: "public", atoms: loadCatalogAtoms(dir, "public") }];
    // Empty alias catalog = the machine has no ~/.petbox/model-aliases.json.
    const ok = resolveChainBindings(rolesWith({ opencode: { worker: "chain:full" } }), "opencode", layers, {});
    assert.deepEqual(ok.missingRequired, []);
    const report = ok.reports[0]!;
    assert.equal(report.status, "resolved");
    assert.equal(ok.effectiveModels["worker"], "opencode-go/deepseek-v4.1-flash");
    assert.equal(report.resolution.resolved[1]?.modelID, "deepseek-v4-pro");
    // The opencode runtime file the plugin reads carries the split ids + the thinking variant.
    assert.deepEqual(buildChainRuntimeFile(ok).agents["worker"]?.candidates, [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" },
      { providerID: "opencode-go", id: "deepseek-v4-pro" },
    ]);
    assert.match(formatChainBindingReport(report).join("\n"), /renders first candidate 'opencode-go\/deepseek-v4\.1-flash'; 1 fallback/);

    // Unresolved: the report NAMES the alias that did not resolve, and the per-candidate skip
    // line names the alias AND the file to add it to.
    const bad = resolveChainBindings(
      rolesWith({ opencode: { worker: "chain:one-missing" } }),
      "opencode",
      layers,
      {},
    );
    assert.deepEqual(bad.missingRequired.map((r) => r.role), ["worker"]);
    assert.equal(bad.effectiveModels["worker"], undefined);
    const badLines = formatChainBindingReport(bad.reports[0]!);
    const text = badLines.join("\n");
    assert.match(badLines[0]!, /chain resolves to ZERO candidates for opencode/);
    assert.match(badLines[0]!, /candidates that did not resolve: 'nowhere-alias'/);
    assert.match(text, /candidate 'nowhere-alias' skipped — alias 'nowhere-alias' is not in ~\/.petbox\/model-aliases\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatChainBindingReport: the unresolved head line is truthful for NON-alias zeros (harness mark, broken profile override)", () => {
  const dir = catalogDir([
    {
      id: "cc-only",
      kind: "chain",
      version: "1",
      payload: { candidates: [{ alias: "go-flash", harnesses: ["claude-code"] }] },
    },
    { id: "plain", kind: "chain", version: "1", payload: { candidates: [{ alias: "go-flash" }] } },
  ]);
  try {
    const layers: AtomLayer[] = [{ source: "public", atoms: loadCatalogAtoms(dir, "public") }];

    // (a) The zero comes from a candidate HARNESS MARK, not from a missing alias: the head line
    // must not send the owner to model-aliases.json for it.
    const marked = resolveChainBindings(rolesWith({ opencode: { worker: "chain:cc-only" } }), "opencode", layers, {});
    const markedLines = formatChainBindingReport(marked.reports[0]!);
    assert.equal(marked.reports[0]!.status, "unresolved");
    assert.match(markedLines[0]!, /candidates that did not resolve: 'go-flash'/);
    assert.doesNotMatch(markedLines[0]!, /model-aliases\.json/);
    assert.match(markedLines[1]!, /marked for harness\(es\) \[claude-code\] only, not 'opencode'/);

    // (b) A BROKEN profile chain override fails closed with `skipped` EMPTY: there are no skip
    // lines at all, so the head line must say that instead of deferring to skip reasons.
    const broken = resolveChainBindings(rolesWith({ opencode: { worker: "chain:plain" } }), "opencode", layers, {}, {
      "chain:plain": { candidates: [{ alias: "go-flash", thinking: "ultra" }] },
    });
    assert.equal(broken.reports[0]!.status, "unresolved");
    assert.deepEqual(broken.reports[0]!.resolution.skipped, []);
    const brokenLines = formatChainBindingReport(broken.reports[0]!);
    assert.equal(brokenLines.length, 1); // head line ONLY — nothing to defer to
    assert.match(brokenLines[0]!, /no candidate was evaluated/);
    assert.match(brokenLines[0]!, /did not validate/);
    assert.doesNotMatch(brokenLines[0]!, /each skip reason below|add the aliases to/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveChainCandidates: an existing alias RECORD wins over the full-id shortcut (provider/model key marked for another harness does not self-resolve)", () => {
  const id = "opencode-go/deepseek-v4.1-flash";
  const payload = validateChainPayload({ candidates: [{ alias: id, thinking: "low" }] }, "x");

  // The key LOOKS like a full id, but the catalog HAS a record for it — and that record is
  // marked claude-code-only, so on opencode the alias-level harness mark skips the candidate.
  // The explicit record decides; the shortcut never overrides it.
  const marked = resolveChainCandidates(payload, "opencode", {
    [id]: { "claude-code": "sonnet", harnesses: ["claude-code"] },
  });
  assert.equal(marked.resolved.length, 0);
  assert.equal(marked.skipped.length, 1);
  assert.equal(marked.skipped[0]!.alias, id);
  assert.ok(
    marked.skipped[0]!.reason.includes(
      `alias '${id}' is available only for harness(es) [claude-code] (model-aliases.json harnesses), not 'opencode'`,
    ),
  );

  // Same catalog without the mark: the record's MAPPING is what resolves, not the shortcut's
  // own provider/model split of the key.
  const mapped = resolveChainCandidates(payload, "opencode", { [id]: { opencode: "other/model-x" } });
  assert.deepEqual(
    mapped.resolved.map((c) => [c.model, c.providerID, c.modelID, c.thinking]),
    [["other/model-x", "other", "model-x", "low"]],
  );
});
