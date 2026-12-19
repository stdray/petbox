// Chain atoms: data, alias resolution, routing decision (work: virtual-chains-opencode,
// phase 7 — the chain RUNTIME phase of wire-atoms-profiles).
//
// A CHAIN is an ordered fallback list of model candidates an owner binds a role to instead
// of one concrete model: `model set worker chain:fast` (roles.json) or a profile binding
// preference `worker@opencode: chain:fast`. This module owns everything about chains that
// is not rendering files:
//
//   DATA (atoms of kind "chain", supplied by a catalog layer — the kit ships none):
//     { "id": "fast", "kind": "chain", "version": "1",
//       "payload": { "candidates": [ { "alias": "go-flash", "thinking": "low" }, ... ],
//                    "triggers": ["retry"] } }
//   `alias` names a machine-local model alias (below); `thinking` is optional and, when
//   present, must be one of THINKING_LEVELS — the SAME enum pi's model-tuning skill uses
//   (tools/pi/skills/model-tuning/model-tune.mjs), because a chain authored for pi's
//   virtual models and one authored here must not drift into two vocabularies.
//   `triggers` names the decideRoute reasons this chain reacts to; absent =
//   ["user", "retry"] — pi parity (a new user turn restarts at chain[0]; a retryable
//   failure advances). Continuation needs no trigger: the switched model simply stays
//   selected, which IS pi's continuation arm under opencode's session model.
//
// ALIASES are machine-local, never catalog data: ~/.petbox/model-aliases.json maps
//   { "<alias>": { "opencode": "provider/model", "claude-code": "opus",
//                   "harnesses": ["opencode"], "free": true } }
// (`harnesses`/`free` optional — availability/price-class marks, see ModelAliasEntry;
// chain candidates carry the same `harnesses` mark — see ChainCandidateInput).
// One alias, two harness spellings — the same `go-flash` candidate means an opencode
// provider/model on one harness and a claude-code tier alias on the other. An absent file
// is no opinion ({} — every candidate unresolved, reported, never a crash); a PRESENT but
// broken file is loud (ChainSourceError), exactly like a present-but-broken catalog layer
// in atoms.ts: silently treating it as absent would deliver first-candidate renders the
// owner believes resolve.
//
// RESOLUTION (resolveChainCandidates): per harness, each candidate alias either resolves
// through the alias catalog or is SKIPPED with a reason (reported, never fatal — brief:
// "неразрешённый алиас → кандидат пропускается с логом, не падением"). ONE exception, never
// a weakening of the alias rule: a candidate written as a FULL `provider/model` id needs no
// alias record on opencode, because that string already IS a model id in opencode's own id
// space (harness-models.ts: opencode is an open-policy harness addressed by provider/model).
// A bare name is NOT self-resolving — every string looks like an id to an open policy, so that
// would accept any typo and erase what the catalog is for. Work `wire-chain-alias-full-id`.
// A chain with ZERO resolved candidates for a harness is fully unresolved: a binding on it is
// missing-required (resolveChainBindings → the apply/doctor gate), because rendering
// `model: chain:<id>` into a harness file would hand the harness a model it cannot resolve
// (measured Phase-7 research: opencode rejects an unregistered provider/model loudly at
// dispatch, and claude-code has no chain concept at all).
//
// RENDERING (wire.ts apply): a chain binding renders its FIRST resolved candidate — the
// same "user → chain[0]" arm of decideRoute below. Fallback past the first candidate is
// RUNTIME behavior, not rendering: apply writes ~/.petbox/wire-chains/<projectKey>.json
// (the resolved candidate lists per opencode agent for THAT project; user-scope applies
// write user.json) and the global opencode plugin
// (opencode-plugin.ts) advances the chain on retryable failures via its retry hook +
// session.switchModel. Claude Code has no equivalent runtime hook in this kit, so a
// claude-code chain binding renders the first candidate only — reported as such, never
// silently presented as a working fallback (see the phase report's semantics section).
//
// ROUTING (decideRoute): a faithful port of pi model-tuning's pure function
// (model-tune.mjs `decideRoute`, embedded verbatim into pi's generated router extension):
//   user         → chain[0]
//   continuation → the item matching the previous model (else chain[0])
//   direct       → same as continuation
//   retry        → the item AFTER the failed one, clamped at the last (unknown → chain[0])
// The port keeps pi's signature and matching rules (full "provider/id" or bare id) so the
// two runtimes decide identically on the same chain; unit tests pin the shared cases.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Atom, AtomLayer } from "./atoms.ts";
import { petboxDir } from "./petbox-dir.ts";
import { resolveAgentRoles, type RolesFile } from "./roles.ts";

/** Thinking levels — the pi model-tuning enum, verbatim (model-tune.mjs THINKING_LEVELS). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** decideRoute reasons a chain may declare in `triggers` (pi's routing reasons). */
export const CHAIN_TRIGGERS = ["user", "continuation", "retry", "direct"] as const;
export type ChainTrigger = (typeof CHAIN_TRIGGERS)[number];

export type ChainCandidateInput = {
  readonly alias: string;
  readonly thinking?: ThinkingLevel;
  /** Harnesses this candidate is available on; absent = every harness. Present-but-not-
   * containing the resolve harness = the candidate is skipped with a note (same contract
   * as an unresolved alias). This is how a harness-only free model (e.g. an opencode-only
   * free tier) stays out of another harness's chain without deleting it from the catalog. */
  readonly harnesses?: readonly string[];
};

export type ChainPayload = {
  readonly candidates: readonly ChainCandidateInput[];
  /** Reasons this chain reacts to; normalized to ["user", "retry"] when omitted. */
  readonly triggers: readonly ChainTrigger[];
};

/**
 * Chain ids share the profile-name grammar (atom-profile.ts PROFILE_NAME_RE): one
 * conservative `[A-Za-z0-9][A-Za-z0-9._-]*` shape, no separators — a chain id lands in
 * `chain:<id>` binding strings, `router/<id>`-style references and file names, and every
 * one of those parsers must agree on where the id ends.
 */
export const CHAIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isChainId(value: unknown): value is string {
  return typeof value === "string" && CHAIN_ID_RE.test(value) && !value.includes("..");
}

/** `"chain:<id>"` → the id when the reference is well-formed, else null. Form only —
 * existence/resolution is resolveChainBindings' job (doctor/apply), not this parser's. */
export function parseChainRef(model: string): string | null {
  const m = model.trim();
  if (!m.startsWith("chain:")) return null;
  const id = m.slice("chain:".length);
  return isChainId(id) ? id : null;
}

export function isChainRef(model: string): boolean {
  return parseChainRef(model) !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `harnesses` availability list (chain candidates AND model aliases — one grammar):
 * absent = no restriction; present must be a non-empty array of non-empty strings. */
export function parseHarnessList(value: unknown, where: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error(`${where}: harnesses must be a non-empty array of harness id strings when present`);
  }
  return [...new Set((value as string[]).map((s) => s.trim()))];
}

/** Availability check shared by candidate- and alias-level `harnesses` marks: absent = available everywhere. */
export function harnessesAllow(harnesses: readonly string[] | undefined, harness: string): boolean {
  return harnesses === undefined || harnesses.includes(harness);
}

/** True when a mark restricts availability to exactly this one harness (present and every entry is it). */
export function harnessMarkIsOnlyFor(harnesses: readonly string[] | undefined, harness: string): boolean {
  return harnesses !== undefined && harnesses.length > 0 && harnesses.every((h) => h === harness);
}

/**
 * Validate + normalize a chain atom's payload. Throws a plain Error whose message names
 * the atom and the broken field; atoms.ts wraps it into AtomSourceError with the catalog
 * path (the file that broke is atoms.ts's to name, the shape is this module's).
 */
export function validateChainPayload(raw: unknown, atomId: string): ChainPayload {
  const at = `chain atom '${atomId}'`;
  if (!isPlainObject(raw)) {
    throw new Error(`${at}: payload must be an object {candidates:[{alias,thinking?}], triggers?}`);
  }
  const candidatesRaw = raw["candidates"];
  if (!Array.isArray(candidatesRaw) || candidatesRaw.length === 0) {
    throw new Error(`${at}: payload.candidates must be a non-empty array of {alias, thinking?}`);
  }
  const candidates: ChainCandidateInput[] = candidatesRaw.map((c, i) => {
    if (!isPlainObject(c)) {
      throw new Error(`${at}: payload.candidates[${i}] must be an object {alias, thinking?}`);
    }
    const alias = c["alias"];
    if (typeof alias !== "string" || !alias.trim()) {
      throw new Error(`${at}: payload.candidates[${i}].alias is required (non-empty string)`);
    }
    const thinking = c["thinking"];
    if (thinking !== undefined && !isThinkingLevel(thinking)) {
      throw new Error(
        `${at}: payload.candidates[${i}] (alias '${alias.trim()}'): thinking must be one of ` +
          `${THINKING_LEVELS.join(", ")} when present (got ${JSON.stringify(thinking)})`,
      );
    }
    const harnesses = parseHarnessList(c["harnesses"], `${at}: payload.candidates[${i}] (alias '${alias.trim()}')`);
    return {
      alias: alias.trim(),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
    };
  });
  const triggersRaw = raw["triggers"];
  let triggers: ChainTrigger[] = ["user", "retry"];
  if (triggersRaw !== undefined) {
    if (!Array.isArray(triggersRaw) || triggersRaw.some((t) => typeof t !== "string" || !(CHAIN_TRIGGERS as readonly string[]).includes(t))) {
      throw new Error(
        `${at}: payload.triggers must be an array drawn from ${CHAIN_TRIGGERS.join(", ")} when present (got ${JSON.stringify(triggersRaw)})`,
      );
    }
    triggers = [...new Set(triggersRaw as ChainTrigger[])];
  }
  return { candidates, triggers };
}

/** A chain atom's payload, defensively re-read (atoms validated it at load; a hand-built
 * Atom in a test may not have passed through parseCatalogAtom — re-validating here keeps
 * resolution from trusting an unchecked shape). null when the payload is not a chain. */
export function chainPayloadOf(atom: Atom): ChainPayload | null {
  if (atom.kind !== "chain") return null;
  try {
    return validateChainPayload(atom.payload, atom.id);
  } catch {
    return null;
  }
}

// ---- model aliases (machine-local) ---------------------------------------------------------

export type ModelAliasEntry = {
  readonly opencode?: string;
  readonly "claude-code"?: string;
  /** Harnesses this alias's model is available on; absent = everywhere. A restricted
   * alias resolves to "skipped with a note" on other harnesses (resolveChainCandidates),
   * exactly like a missing mapping — the availability mark is data, not a hard error. */
  readonly harnesses?: readonly string[];
  /** The model behind this alias is on a free tier. Recorded for reporting/proposals
   * (profile derive's chain-extension candidates); resolution does not branch on it. */
  readonly free?: boolean;
};

export type ModelAliases = Readonly<Record<string, ModelAliasEntry>>;

export class ChainSourceError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "ChainSourceError";
    this.path = path;
  }
}

export function modelAliasesPath(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "model-aliases.json");
}

/** Directory holding the PER-PROJECT opencode chain-runtime files (card:
 * wire-chains-runtime-per-project). One file per registry project key, plus `user.json`
 * for user-scope applies. NOT inside the stable kit mirror (~/.petbox/wire) — the mirror
 * is pruned to an exact copy of the kit on every sync, so a runtime file there would be
 * deleted as a stale orphan. */
export function chainRuntimeDir(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "wire-chains");
}

/** Chain-runtime project key for user-scope applies (no registry project). */
export const USER_CHAIN_RUNTIME_KEY = "user";

/** The pre-per-project GLOBAL runtime file. No longer written by apply and no longer read
 * by the plugin (logged + ignored there, never migrated silently); exported so the plugin
 * can name it in that log line. */
export function legacyChainRuntimePath(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "wire-chains.json");
}

/** Windows reserved device-name stems (compared case-insensitively, on the part of the
 * key before the first dot — `con.anything.json` is still the CON device on Win32). */
const WINDOWS_RESERVED_DEVICE_STEMS: ReadonlySet<string> = new Set([
  "con",
  "nul",
  "prn",
  "aux",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** A registry project key becomes a filename stem verbatim — but only when it cannot
 * escape the runtime directory (or name a non-file on common filesystems). Keys like
 * `$system` are fine; anything with a path separator, a trailing-dot special, a
 * Windows-forbidden/control character, or a Windows reserved device stem (con, nul,
 * prn, aux, com1–com9, lpt1–lpt9 — the key is used as `<key>.json`, so the stem before
 * the first dot is what Win32 reserves) is refused loudly instead of being sanitized
 * into a COLLISION with another project. */
export function isSafeChainRuntimeProjectKey(projectKey: string): boolean {
  if (
    projectKey.length === 0 ||
    projectKey === "." ||
    projectKey === ".." ||
    /[\/\\:*?"<>|\u0000-\u001f]/.test(projectKey)
  ) {
    return false;
  }
  const stem = projectKey.split(".")[0]!.replace(/[. ]+$/, "").toLowerCase();
  return !WINDOWS_RESERVED_DEVICE_STEMS.has(stem);
}

/** The opencode chain-runtime file for ONE project key (see chainRuntimeDir). Throws on
 * an unsafe key — callers on the apply/plugin paths surface that as a loud refusal. */
export function chainRuntimePath(projectKey: string, homeDir: string = homedir()): string {
  if (!isSafeChainRuntimeProjectKey(projectKey)) {
    throw new Error(
      `chain runtime project key ${JSON.stringify(projectKey)} cannot name a runtime file in ${chainRuntimeDir(homeDir)} ` +
        `(empty, "."/"..", containing a path separator or one of \\/:*?"<>| / control characters, or a Windows reserved device name — con, nul, prn, aux, com1-com9, lpt1-lpt9)`,
    );
  }
  return join(chainRuntimeDir(homeDir), `${projectKey}.json`);
}

/**
 * Read ~/.petbox/model-aliases.json.
 *   - file absent  → {} (no opinion: every candidate reports unresolved, never a crash)
 *   - file present → MUST parse and match {alias: {opencode?, "claude-code"?}} with
 *                    non-empty string values; anything else throws ChainSourceError
 *                    naming the path (loud-first, same contract as catalog layers).
 */
export function loadModelAliases(homeDir: string = homedir()): ModelAliases {
  const path = modelAliasesPath(homeDir);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ChainSourceError(
      path,
      `model aliases: ${path} is not valid JSON — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateModelAliases(parsed, path);
}

export function validateModelAliases(raw: unknown, path: string): ModelAliases {
  if (!isPlainObject(raw)) {
    throw new ChainSourceError(path, `model aliases: ${path} must be a JSON object {alias:{opencode?,claude-code?}}`);
  }
  const out: Record<string, ModelAliasEntry> = {};
  for (const [alias, entry] of Object.entries(raw)) {
    if (!alias.trim()) {
      throw new ChainSourceError(path, `model aliases: ${path} has an empty alias key`);
    }
    if (!isPlainObject(entry)) {
      throw new ChainSourceError(path, `model aliases: ${path} aliases['${alias}'] must be an object {opencode?, claude-code?}`);
    }
    const normalized: { opencode?: string; "claude-code"?: string; harnesses?: string[]; free?: boolean } = {};
    for (const harness of ["opencode", "claude-code"] as const) {
      const v = entry[harness];
      if (v === undefined) continue;
      if (typeof v !== "string" || !v.trim()) {
        throw new ChainSourceError(path, `model aliases: ${path} aliases['${alias}'].${harness} must be a non-empty string when present`);
      }
      normalized[harness] = v.trim();
    }
    try {
      const harnesses = parseHarnessList(entry["harnesses"], `model aliases: ${path} aliases['${alias}']`);
      if (harnesses !== undefined) normalized.harnesses = harnesses;
    } catch (e) {
      throw new ChainSourceError(path, e instanceof Error ? e.message : String(e));
    }
    const free = entry["free"];
    if (free !== undefined) {
      if (typeof free !== "boolean") {
        throw new ChainSourceError(path, `model aliases: ${path} aliases['${alias}'].free must be a boolean when present`);
      }
      normalized.free = free;
    }
    out[alias.trim()] = normalized;
  }
  return out;
}

// ---- candidate resolution --------------------------------------------------------------------

export type ResolvedChainCandidate = {
  readonly alias: string;
  /** The harness-native model string (opencode: "provider/model"; claude-code: tier/id). */
  readonly model: string;
  readonly thinking?: ThinkingLevel;
  /** opencode only: model split at the first "/" (wire/opencode-plugin consume these). */
  readonly providerID?: string;
  readonly modelID?: string;
};

export type SkippedChainCandidate = {
  readonly alias: string;
  readonly reason: string;
};

export type ChainCandidateResolution = {
  readonly resolved: readonly ResolvedChainCandidate[];
  readonly skipped: readonly SkippedChainCandidate[];
};

/**
 * Split a full `provider/model` model id at its FIRST slash (opencode's model-id shape);
 * null unless BOTH sides are non-empty. Shared by the alias-mapping path and the direct
 * full-id path so one grammar decides both (never two drifting copies).
 */
function splitProviderModelId(model: string): { providerID: string; modelID: string } | null {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

/**
 * The value shape a skip message suggests for a harness's alias mapping. It MUST be a shape
 * that harness actually accepts: advising `provider/model` for claude-code would be a closed
 * loop — that shape is `foreign` there and the kit's own model gate refuses the render
 * (harness-models.ts classifyModel / apply-artifacts.ts), so following the advice could never
 * produce a written file.
 */
function aliasValuePlaceholder(harness: string): string {
  if (harness === "opencode") return "<provider/model>";
  if (harness === "claude-code") return "<claude-code model id, e.g. sonnet>";
  return `<${harness} model id>`;
}

/**
 * Resolve a chain payload's candidates for ONE harness through the alias catalog.
 * Unresolved candidates are skipped WITH a reason — never thrown (a chain whose first
 * alias is unmapped on this machine still serves its remaining candidates; only a fully
 * unresolved chain blocks a binding, and that verdict is the caller's to gate on
 * `resolved.length === 0`).
 *
 * A candidate written as a FULL `provider/model` id resolves WITHOUT a model-aliases.json
 * record on opencode (that string already is a model id there — work
 * `wire-chain-alias-full-id`); a bare name still requires an alias.
 */
export function resolveChainCandidates(
  payload: ChainPayload,
  harness: string,
  aliases: ModelAliases,
): ChainCandidateResolution {
  const resolved: ResolvedChainCandidate[] = [];
  const skipped: SkippedChainCandidate[] = [];
  for (const candidate of payload.candidates) {
    if (!harnessesAllow(candidate.harnesses, harness)) {
      skipped.push({
        alias: candidate.alias,
        reason: `chain candidate '${candidate.alias}' is marked for harness(es) [${candidate.harnesses!.join(", ")}] only, not '${harness}'`,
      });
      continue;
    }
    const entry = aliases[candidate.alias];
    if (entry !== undefined && !harnessesAllow(entry.harnesses, harness)) {
      skipped.push({
        alias: candidate.alias,
        reason: `alias '${candidate.alias}' is available only for harness(es) [${entry.harnesses!.join(", ")}] (model-aliases.json harnesses), not '${harness}'`,
      });
      continue;
    }
    if (entry === undefined) {
      // No alias record. A candidate that already IS a full model id needs none — but only
      // where that shape is a native id: opencode addresses models as `provider/model`
      // (harness-models.ts: open-policy, ids provider-defined). A BARE name is deliberately
      // NOT self-resolving (on an open policy every string looks like an id, so "it is
      // already an id" would accept any typo and erase the alias requirement), and claude-code
      // has no provider/model shape at all (classifyModel: foreign) — there the alias mapping
      // stays the only way in.
      const direct = harness === "opencode" ? splitProviderModelId(candidate.alias) : null;
      if (direct !== null) {
        resolved.push({
          alias: candidate.alias,
          model: candidate.alias,
          ...(candidate.thinking !== undefined ? { thinking: candidate.thinking } : {}),
          providerID: direct.providerID,
          modelID: direct.modelID,
        });
        continue;
      }
      skipped.push({
        alias: candidate.alias,
        reason:
          `alias '${candidate.alias}' is not in ~/.petbox/model-aliases.json — add ` +
          `{"${candidate.alias}": {"${harness}": "${aliasValuePlaceholder(harness)}"}} there` +
          (harness === "opencode" ? ", or write the candidate as a full provider/model id" : ""),
      });
      continue;
    }
    // Only the two harness-mapping keys are models; `harnesses`/`free` are metadata
    // (an indexed read over ModelAliasEntry would now widen to string[]/boolean).
    const model = harness === "opencode" ? entry.opencode : harness === "claude-code" ? entry["claude-code"] : undefined;
    if (model === undefined) {
      skipped.push({
        alias: candidate.alias,
        reason:
          `alias '${candidate.alias}' has no '${harness}' mapping in ~/.petbox/model-aliases.json — ` +
          `add "${harness}": "${aliasValuePlaceholder(harness)}" to that alias's entry there`,
      });
      continue;
    }
    if (harness === "opencode") {
      const split = splitProviderModelId(model);
      if (split === null) {
        skipped.push({
          alias: candidate.alias,
          reason:
            `alias '${candidate.alias}' opencode mapping '${model}' is not a provider/model id — ` +
            `fix its "opencode" value in ~/.petbox/model-aliases.json`,
        });
        continue;
      }
      resolved.push({
        alias: candidate.alias,
        model,
        ...(candidate.thinking !== undefined ? { thinking: candidate.thinking } : {}),
        providerID: split.providerID,
        modelID: split.modelID,
      });
      continue;
    }
    resolved.push({
      alias: candidate.alias,
      model,
      ...(candidate.thinking !== undefined ? { thinking: candidate.thinking } : {}),
    });
  }
  return { resolved, skipped };
}

/** First layer (precedence order) holding a chain atom with this id — atoms.ts's
 * findAtom is private; this is the same walk over the public layer shape. */
export function findChainAtom(layers: readonly AtomLayer[], chainId: string): Atom | undefined {
  for (const layer of layers) {
    const hit = layer.atoms.find((a) => a.kind === "chain" && a.id === chainId);
    if (hit) return hit;
  }
  return undefined;
}

// ---- binding resolution (doctor/apply gate + render seam) ------------------------------------

export type ChainBindingStatus = "resolved" | "partial" | "missing-chain" | "unresolved";

export type ChainBindingReport = {
  readonly role: string;
  readonly harness: string;
  readonly chainId: string;
  readonly status: ChainBindingStatus;
  /** All candidates when the chain atom exists (resolved ones only carry a model). */
  readonly resolution: ChainCandidateResolution;
  readonly chainSource?: string;
  /** The chain's triggers (empty for a missing chain atom). */
  readonly triggers: readonly ChainTrigger[];
};

export type ChainBindingResolution = {
  /** role → first resolved candidate's harness model, for chain-bound roles ONLY.
   * Callers merge this over resolveAgentRoles' map before rendering — non-chain bindings
   * pass through untouched. */
  readonly effectiveModels: Readonly<Record<string, string>>;
  readonly reports: readonly ChainBindingReport[];
  /** Reports that must refuse the binding: chain atom absent, or zero candidates
   * resolved for this harness (missing-required for the binding — brief point 2). */
  readonly missingRequired: readonly ChainBindingReport[];
};

/**
 * Resolve every `chain:<id>` binding in roles.json's ACTIVE profile for one harness
 * against the atom layers + alias catalog. Pure over its inputs (no fs) so apply, doctor
 * and tests share one verdict.
 */
export function resolveChainBindings(
  roles: RolesFile,
  harness: string,
  layers: readonly AtomLayer[],
  aliases: ModelAliases,
  /** Profile `overrides` (atom-profile.ts): a `chain:<id>` plain-object patch carrying a
   * `candidates` array REPLACES the catalog atom's candidates for this resolution — this
   * is where `profile derive --extend-chains` records its appended/dropped list, and the
   * apply/doctor paths pass the active profile's overrides so the extension is what
   * actually renders (not just what the manifest records). An invalid override candidate
   * list fails closed as unresolved (the null-payload branch below), never silently
   * falling back to candidates the profile meant to replace. */
  overrides?: Readonly<Record<string, unknown>>,
): ChainBindingResolution {
  const bound = resolveAgentRoles(roles, harness);
  const effectiveModels: Record<string, string> = {};
  const reports: ChainBindingReport[] = [];
  const missingRequired: ChainBindingReport[] = [];
  for (const [role, model] of Object.entries(bound)) {
    const chainId = parseChainRef(model);
    if (chainId === null) continue;
    const atom = findChainAtom(layers, chainId);
    if (atom === undefined) {
      const report: ChainBindingReport = {
        role,
        harness,
        chainId,
        status: "missing-chain",
        resolution: { resolved: [], skipped: [] },
        triggers: [],
      };
      reports.push(report);
      missingRequired.push(report);
      continue;
    }
    let payload = chainPayloadOf(atom);
    const override = overrides?.[`chain:${chainId}`];
    if (payload !== null && isPlainObject(override) && Array.isArray(override["candidates"])) {
      try {
        payload = validateChainPayload(
          { candidates: override["candidates"], triggers: payload.triggers },
          chainId,
        );
      } catch {
        payload = null; // fail closed: broken override = unresolved binding (see param doc)
      }
    }
    if (payload === null) {
      // Unreachable through loadCatalogAtoms (it validates), reachable only for a
      // hand-built Atom — treat as fully unresolved rather than trusting the shape.
      const report: ChainBindingReport = {
        role,
        harness,
        chainId,
        status: "unresolved",
        resolution: { resolved: [], skipped: [] },
        chainSource: atom.provenance,
        triggers: [],
      };
      reports.push(report);
      missingRequired.push(report);
      continue;
    }
    const resolution = resolveChainCandidates(payload, harness, aliases);
    const status: ChainBindingStatus =
      resolution.resolved.length === 0 ? "unresolved" : resolution.skipped.length > 0 ? "partial" : "resolved";
    const report: ChainBindingReport = {
      role,
      harness,
      chainId,
      status,
      resolution,
      chainSource: atom.provenance,
      triggers: payload.triggers,
    };
    reports.push(report);
    if (resolution.resolved.length === 0) {
      missingRequired.push(report);
    } else {
      effectiveModels[role] = resolution.resolved[0]!.model;
    }
  }
  return { effectiveModels, reports, missingRequired };
}

/** One report line per binding (+ one per skipped candidate — skipping is loud). */
export function formatChainBindingReport(report: ChainBindingReport): string[] {
  const head = `chain:${report.chainId} for ${report.role}@${report.harness} — ${report.status}`;
  const lines: string[] = [];
  if (report.status === "missing-chain") {
    lines.push(`${head}: no chain atom '${report.chainId}' in any layer (kit/public/overlay/local) — binding is missing-required`);
  } else if (report.status === "unresolved") {
    // The head line must be true for WHATEVER produced the zero (work wire-chain-alias-full-id,
    // review P2). Two cases it used to lie about: (a) a skip is not always a missing alias —
    // candidate/alias `harnesses` marks skip a candidate that needs no new alias at all; (b) a
    // broken profile chain override (or an invalid hand-built payload) fails closed in
    // resolveChainBindings with `skipped` EMPTY, so there are no skip lines to defer to and
    // model-aliases.json is not the thing to fix. So: name the candidates that did not resolve
    // when there are any, and say so plainly when none was even evaluated.
    const skipped = report.resolution.skipped;
    const detail =
      skipped.length === 0
        ? "no candidate was evaluated — the chain's candidate list (the atom's payload, or the " +
          "active profile's chain override that replaced it) did not validate and the binding fails " +
          "closed; fix that source, not model-aliases.json"
        : `candidates that did not resolve: ${skipped.map((s) => `'${s.alias}'`).join(", ")} — ` +
          "each skip reason below names its own gap";
    lines.push(`${head}: chain resolves to ZERO candidates for ${report.harness} — binding is missing-required (${detail})`);
  } else {
    const first = report.resolution.resolved[0]!;
    if (report.harness === "claude-code") {
      // Honesty (phase-7 review P2): claude-code has NO chain runtime in this kit — the
      // fallback candidates exist as data only. The opencode wording below must never be
      // reused here, or the report promises a fallback nothing executes.
      lines.push(
        `${head} (${report.chainSource ?? "chain atom"}): renders first candidate '${first.model}' only; ` +
          `NO runtime fallback on claude-code (chains are opencode-only runtime)`,
      );
    } else {
      lines.push(
        `${head} (${report.chainSource ?? "chain atom"}): renders first candidate '${first.model}'` +
          (report.resolution.resolved.length > 1
            ? `; ${report.resolution.resolved.length - 1} fallback candidate(s) after it`
            : "; single resolved candidate, no fallback"),
      );
    }
  }
  for (const s of report.resolution.skipped) {
    lines.push(`  chain:${report.chainId} candidate '${s.alias}' skipped — ${s.reason}`);
  }
  return lines;
}

// ---- routing decision (port of pi model-tuning decideRoute) ----------------------------------

export type ChainRouteItem = {
  /** "provider/id" (pi shape) — decideRoute matches on this, provider prefix optional. */
  readonly model: string;
  readonly thinkingLevel?: string;
};

export type ChainRouteRequest = {
  readonly reason: "user" | "continuation" | "retry" | "direct";
  readonly previous?: { readonly model: string } | null;
  readonly failed?: { readonly model: string } | null;
};

/**
 * Pure routing decision for a virtual-model fallback chain — ported from pi's
 * model-tune.mjs `decideRoute` (self-contained there because generated extensions embed
 * its source; kept equally dependency-free here so the opencode plugin and tests share
 * the exact pi semantics). Matching accepts "provider/id" or a bare model id.
 */
export function decideRoute(chain: readonly ChainRouteItem[], request: ChainRouteRequest): ChainRouteItem {
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new Error("decideRoute: chain is empty");
  }
  const targetOf = (value: unknown): string | null => {
    if (value == null) return null;
    if (typeof value === "object") {
      const o = value as Record<string, unknown>;
      if (typeof o["provider"] === "string" && typeof o["id"] === "string") return `${o["provider"]}/${o["id"]}`;
      if (typeof o["id"] === "string") return o["id"];
      if (typeof o["model"] === "string") return o["model"];
      return null;
    }
    return String(value);
  };
  const indexOfModel = (target: unknown): number => {
    const t = targetOf(target);
    if (t == null || t === "") return -1;
    return chain.findIndex((item) => {
      const m = item && item.model != null ? String(item.model) : "";
      if (m === t) return true;
      const slash = m.indexOf("/");
      const mid = slash >= 0 ? m.slice(slash + 1) : m;
      return mid === t;
    });
  };
  const reason = request ? request.reason : undefined;
  const previous = request ? targetOf(request.previous ? request.previous.model : null) : null;
  const failed = request ? targetOf(request.failed ? request.failed.model : null) : null;
  if (reason === "retry") {
    let idx = indexOfModel(failed);
    if (idx < 0) idx = indexOfModel(previous);
    if (idx < 0) return chain[0]!;
    return chain[Math.min(idx + 1, chain.length - 1)]!;
  }
  if (reason === "continuation" || reason === "direct") {
    const idx = indexOfModel(previous);
    return idx >= 0 ? chain[idx]! : chain[0]!;
  }
  return chain[0]!;
}

/**
 * Is this provider failure CANDIDATE-LOCAL — i.e. would the next chain candidate plausibly
 * succeed where this one failed? (The opencode plugin's retry hook advances the chain
 * only on these; everything else keeps opencode's own retry policy untouched.)
 *
 *   retryable (advance): 408, 409, 425, 429, 500, 502, 503, 504 (transient/provider-side),
 *     401/403 (this provider's credentials for this candidate — another provider may hold
 *     a working key), 404 (model/endpoint not served by this candidate's provider).
 *     Bounded by chain length: at the last candidate the plugin stops advancing, so a
 *     request-wide failure still fails loudly, just after trying each candidate.
 *   NOT retryable: 400/422 and unknown shapes — a malformed-request failure would fail
 *     identically on every candidate; switching only delays the loud error. Unknown
 *     error shapes stay with opencode's default policy (no chain opinion invented).
 *   Timeout/network-shaped messages (no status) count retryable: "timed out", "fetch
 *     failed", ECONNRESET/ECONNREFUSED/ENOTFOUND, "network".
 */
export function isRetryableChainError(error: {
  readonly status?: number;
  readonly type?: string;
  readonly message?: string;
}): boolean {
  if (error === null || typeof error !== "object") return false;
  const status = error.status;
  if (typeof status === "number" && Number.isFinite(status)) {
    return [401, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504].includes(status);
  }
  const text = `${error.type ?? ""} ${error.message ?? ""}`.toLowerCase();
  if (!text.trim()) return false;
  return /timed?\s?out|timeout|fetch failed|network|econnreset|econnrefused|enotfound|socket hang up|connection (reset|refused|closed)/.test(text);
}

// ---- opencode chain runtime file -------------------------------------------------------------

export type ChainRuntimeCandidate = {
  readonly providerID: string;
  readonly id: string;
  /** Candidate thinking, applied as the opencode model variant by the plugin. */
  readonly variant?: string;
};

export type ChainRuntimeAgent = {
  readonly chainId: string;
  readonly candidates: readonly ChainRuntimeCandidate[];
  /** decideRoute reasons the plugin honors for this agent; absent in a hand-written
   * file = ["user", "retry"] (pi parity, see ChainPayload). */
  readonly triggers?: readonly ChainTrigger[];
};

/** ~/.petbox/wire-chains/<projectKey>.json — written by apply (wire.ts) for ONE project
 * (or `user` for user-scope), read ONCE at plugin load by opencode-plugin.ts. Keyed by
 * roles.json role slug; the plugin normalizes the `petbox-` emitted-name prefix
 * (agent-definition.ts emittedRoleName) when looking up. */
export type ChainRuntimeFile = {
  readonly version: 1;
  readonly agents: Readonly<Record<string, ChainRuntimeAgent>>;
};

/**
 * opencode's per-request model-retry budget. Hardcoded as `Schedule.recurs(10)` in opencode
 * v2.5.1 (core/src/model-retry.ts) and NOT configurable in that version — the chain runtime
 * cannot raise it, so a chain with more candidates than this cannot reach its tail in ONE
 * turn through retries alone (the decided routes still work: the next user turn restarts at
 * chain[0], and the plugin's own retry hook advances per request). Doctor reports a chain
 * that exceeds it as informational; the runtime file is never truncated to fit. */
export const OPENCODE_RETRY_BUDGET = 10;

/**
 * The chain-runtime `agents` map for ONE resolution — the ONE formula both the writer
 * (wire.ts writeChainRuntimeFile) and doctor's runtime-freshness check build their
 * expectation through, so the file apply writes and the content doctor expects can never
 * drift into two copies. Roles with zero resolved candidates are omitted (they were already
 * reported missing-required at render/doctor).
 */
export function buildChainRuntimeAgents(
  resolution: ChainBindingResolution,
): Record<string, ChainRuntimeAgent> {
  const agents: Record<string, ChainRuntimeAgent> = {};
  for (const report of resolution.reports) {
    if (report.resolution.resolved.length === 0) continue;
    agents[report.role] = {
      chainId: report.chainId,
      triggers: [...report.triggers],
      candidates: report.resolution.resolved.map((c) => ({
        providerID: c.providerID!,
        id: c.modelID!,
        ...(c.thinking !== undefined ? { variant: c.thinking } : {}),
      })),
    };
  }
  return agents;
}

/** The whole runtime document apply writes for a project: `{ version: 1, agents }`. */
export function buildChainRuntimeFile(resolution: ChainBindingResolution): ChainRuntimeFile {
  return { version: 1, agents: buildChainRuntimeAgents(resolution) };
}

/**
 * Canonical string form of a chain-runtime file, for the doctor's expectation comparison:
 * agent keys in sorted order, candidate objects rebuilt in a fixed field order, `triggers`
 * defaulted the way the plugin reads them (absent = ["user", "retry"], see ChainPayload) —
 * so two files that mean the same thing to the plugin compare equal regardless of key order
 * or of an omitted default list.
 */
export function canonicalChainRuntime(file: ChainRuntimeFile): string {
  const agents: Record<string, unknown> = {};
  for (const agent of Object.keys(file.agents).sort()) {
    const a = file.agents[agent]!;
    agents[agent] = {
      chainId: a.chainId,
      triggers: [...(a.triggers ?? ["user", "retry"])],
      candidates: a.candidates.map((c) => ({
        providerID: c.providerID,
        id: c.id,
        ...(c.variant !== undefined ? { variant: c.variant } : {}),
      })),
    };
  }
  return JSON.stringify({ version: file.version, agents });
}

export function parseChainRuntime(raw: unknown): ChainRuntimeFile | null {
  if (!isPlainObject(raw) || raw["version"] !== 1 || !isPlainObject(raw["agents"])) return null;
  const agents: Record<string, ChainRuntimeAgent> = {};
  for (const [agent, value] of Object.entries(raw["agents"] as Record<string, unknown>)) {
    if (!isPlainObject(value) || typeof value["chainId"] !== "string" || !Array.isArray(value["candidates"])) continue;
    const candidates: ChainRuntimeCandidate[] = [];
    for (const c of value["candidates"] as unknown[]) {
      if (!isPlainObject(c) || typeof c["providerID"] !== "string" || !c["providerID"] || typeof c["id"] !== "string" || !c["id"]) continue;
      candidates.push({
        providerID: c["providerID"],
        id: c["id"],
        ...(typeof c["variant"] === "string" && c["variant"] ? { variant: c["variant"] } : {}),
      });
    }
    const triggersRaw = value["triggers"];
    const triggers =
      Array.isArray(triggersRaw) && triggersRaw.every((t) => typeof t === "string" && (CHAIN_TRIGGERS as readonly string[]).includes(t))
        ? (triggersRaw as ChainTrigger[])
        : undefined;
    if (candidates.length > 0) agents[agent] = { chainId: value["chainId"], candidates, ...(triggers !== undefined ? { triggers } : {}) };
  }
  return { version: 1, agents };
}

/** Tolerant loader for the plugin hot path: absent/broken → null (plugin no-ops — a
 * broken runtime file must never break a turn; apply rewrites it every run, and doctor
 * reports the underlying alias/layer problems loudly upstream). */
export function tryLoadChainRuntime(path: string): ChainRuntimeFile | null {
  try {
    if (!existsSync(path)) return null;
    return parseChainRuntime(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return null;
  }
}

/** Which runtime file (if any) the plugin may load for a session directory. Pure file
 * existence — the plugin still owns the registered-project gate and the logging:
 *   projectKey given, its file present → project file (NEVER another project's)
 *   project file absent, user file present → user fallback
 *   otherwise → none (reason says why, for the loud logs)
 * A null projectKey (unregistered directory) can only ever select the user fallback;
 * picking among project files there would be a guess, which is exactly what the
 * per-project scheme exists to make impossible. */
export type ChainRuntimeSelection =
  | { readonly kind: "project"; readonly projectKey: string; readonly path: string }
  | { readonly kind: "user"; readonly path: string }
  | { readonly kind: "unsafe"; readonly projectKey: string; readonly reason: string }
  | { readonly kind: "none"; readonly projectKey: string | null; readonly reason: string };

export function selectChainRuntimeFile(
  projectKey: string | null,
  homeDir: string = homedir(),
): ChainRuntimeSelection {
  if (projectKey !== null) {
    if (!isSafeChainRuntimeProjectKey(projectKey)) {
      return {
        kind: "unsafe",
        projectKey,
        reason: `project key ${JSON.stringify(projectKey)} cannot name a chain-runtime file`,
      };
    }
    const path = chainRuntimePath(projectKey, homeDir);
    if (existsSync(path)) return { kind: "project", projectKey, path };
  }
  const userPath = chainRuntimePath(USER_CHAIN_RUNTIME_KEY, homeDir);
  if (existsSync(userPath)) return { kind: "user", path: userPath };
  return {
    kind: "none",
    projectKey,
    reason:
      projectKey === null
        ? "no resolved project and no user chain runtime"
        : `no chain runtime for project "${projectKey}" and no user fallback`,
  };
}

/** Project keys that have a runtime file (user.json excluded), sorted. Absent directory
 * → []. Used by the plugin to LOG the cannot-choose case (project files present, but no
 * resolved project and no user file to fall back to) instead of silently picking one. */
export function listChainRuntimeProjectKeys(homeDir: string = homedir()): string[] {
  try {
    return readdirSync(chainRuntimeDir(homeDir))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((key) => key !== USER_CHAIN_RUNTIME_KEY)
      .sort();
  } catch {
    return [];
  }
}

/** True when the legacy GLOBAL runtime file still sits at ~/.petbox/wire-chains.json.
 * The plugin logs + ignores it (no silent migration, no read); a fresh apply of a
 * project writes that project's own file instead. */
export function hasLegacyChainRuntime(homeDir: string = homedir()): boolean {
  return existsSync(legacyChainRuntimePath(homeDir));
}
