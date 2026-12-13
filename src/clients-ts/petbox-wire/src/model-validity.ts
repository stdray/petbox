// Is a role→model binding's identifier KNOWN to the live source that would have to resolve it?
//
// WHY THIS EXISTS (task role-model-bindings-review-refactor, defect #3, stage B2): four of the
// five harnesses have an `open` model policy in harness-models.ts, so `model set --agent qwen
// petbox-worker ds-deepsek-v4-pro` (one letter short) was accepted in silence. Qwen itself does
// NOT fail on an unresolvable id either — it quietly falls back to the FIRST registered model of
// the protocol (measured, `getDefaultModelForAuthType`) — so a typo moved a role to a different
// model and nothing anywhere said so. This gate is the only place that mistake can be caught.
//
// ---- THREE OUTCOMES, NEVER TWO -----------------------------------------------------------
//
//   valid       the live source was consulted AND it knows this identifier.
//   invalid     the live source was consulted, it is complete for its own id space, and this
//               identifier is NOT in it.
//   unverified  the source could NOT be consulted at all — no network, no key, no binary on
//               PATH, no config file yet, unparseable answer. This says NOTHING about the model.
//
// Collapsing `unverified` into `invalid` is forbidden, and not on taste grounds: it is exactly
// the defect recorded as `apply-reports-missing-key-as-unregistered-project-and-exits-0` — a
// missing credential reported as a fact about the subject. Measured for codex in stage B1: a
// MISSING key and a WRONG key both answer 401 in ~0.4s, so a 401 cannot distinguish "this model
// does not exist" from "I was not allowed to look". Collapsing them the other way (`invalid`
// silently downgraded to a warning nobody reads) is the original defect #3.
//
// ---- WHAT "valid" DOES NOT MEAN ------------------------------------------------------------
//
// No source below proves the model WORKS. Every one of them proves only that some catalog knows
// the identifier. The live counter-example is `codex`/`reserve` bound to `grok-4.6`: the id is
// real and served by the `opencode-go` provider, while the ACTIVE `model_provider` is `deepseek`,
// which has never heard of it (observation `codex-reserve-bound-to-unreachable-grok`). Reachable
// and existing are different questions; every message this module emits is worded to say which
// one it answered, and none of them promises the other.
//
// ---- BLOCKING IS A PER-HARNESS POLICY, NOT A PROPERTY OF THE VERDICT -----------------------
//
//   claude-code  BLOCKING. The kit owns positive, free, offline knowledge here (the alias list
//                in harness-models.ts) and already refuses the foreign-id shape that caused the
//                2026-07-12 incident. Delegated to classifyModel — no policy is re-derived here.
//                Note the deliberate 2026-07-13 decision this preserves: a concrete `claude-*`
//                id is NOT checked against any enumerable catalog, because a closed catalog of
//                concrete ids produced false blocks on genuinely new models. In this module's
//                vocabulary that tier is `unverified`, which is precisely what it always was.
//   qwen, droid  WARN AND WRITE. Both sources are local files describing THIS machine, and an
//                absent or empty one is a legitimate "not configured yet", not an error — the
//                owner's normal order is roles.json first, provider setup second. Refusing here
//                would punish that order.
//   codex,       WARN AND WRITE, and `unverified` is the common case rather than an accident:
//   opencode     one is a network round trip against a paid provider, the other spawns a foreign
//                CLI. Both fail for reasons that have nothing to do with the model.
//
// ---- COST, AND WHY THERE IS NO DISK CACHE --------------------------------------------------
//
// Measured in stage B1 on the owner's machine: qwen/droid files ~0ms, codex `/models` 0.6-0.7s,
// `opencode models` ~1.1s. A ModelSourceCache memoizes each source for the LIFE OF ONE PROCESS,
// so a batch check of 75 bindings costs one round trip and one spawn, not 75. It is deliberately
// not persisted: a stale on-disk answer would resurrect the exact confusion this module exists to
// prevent — reporting a remembered catalog as a live fact.
//
// Plain TS for native node type-stripping: zero deps beyond node's own stdlib.

import { exec } from "node:child_process";

import { allowedModels, classifyModel } from "./harness-models.ts";
import { parseChainRef } from "./chains.ts";
import { canonicalAgentId, type RolesFile } from "./roles.ts";

export type ModelValidityVerdict = "valid" | "invalid" | "unverified";

export type ModelValidity = {
  readonly verdict: ModelValidityVerdict;
  readonly harness: string;
  readonly model: string;
  /** The live source consulted — or the one that could not be reached. Always named, so a reader
   * can tell WHICH catalog answered (or failed) without reading this file. */
  readonly source: string;
  /** Why this verdict: the rule applied, or the concrete reason the source was unreachable. */
  readonly detail: string;
  /** Does an `invalid` verdict REFUSE the write for this harness, or only warn? Meaningless for
   * the other two verdicts, which never block anywhere. */
  readonly blocking: boolean;
};

/** Default budget for the expensive source (`opencode models` spawn).
 * Generous against B1's measurements and small enough that an unreachable source
 * costs a pause, not a hang: a write is never held hostage by a provider being down. */
export const MODEL_SOURCE_TIMEOUT_MS = 5000;

/** Result of consulting one live source: the id set it knows, or why it could not be consulted. */
type SourceSnapshot =
  | { readonly ok: true; readonly ids: readonly string[]; readonly source: string; readonly note: string }
  | { readonly ok: false; readonly source: string; readonly reason: string };

/**
 * Per-process memo of the expensive sources. Create one per batch (checkRolesModelValidity does),
 * or let checkModelValidity create a throwaway for a single check.
 */
export type ModelSourceCache = {
  opencode?: Promise<SourceSnapshot>;
};

export function createModelSourceCache(): ModelSourceCache {
  return {};
}

/** Spawn result for `opencode models`, injectable so tests never touch a real CLI. */
export type CommandRun = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly reason: string };

export type ModelValidityOptions = {
  readonly homeDir?: string;
  readonly timeoutMs?: number;
  readonly cache?: ModelSourceCache;
  /** Injected runner for `opencode models`. Tests pass a stub; nothing else may. */
  readonly runOpencodeModels?: (timeoutMs: number) => Promise<CommandRun>;
};

// ---- shared helpers ---------------------------------------------------------------------------

/** A value that binds no concrete model: blank, or the documented "use the parent's" alias. */
function isUnboundValue(model: string): boolean {
  const m = model.trim();
  return m === "" || m === "inherit";
}

/** Strip a trailing context-window suffix: `claude-opus-4-8[1m]` → `claude-opus-4-8`. Mirrors the
 * private helpers in harness-models.ts / binding-provider.ts (same fact, three call sites). */
function stripContextSuffix(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/** Unquote a TOML scalar literal (`"https://x"` → `https://x`). Basic strings only — the two
 * fields this module reads (`base_url`, `env_key`) are plain quoted strings in every config the
 * kit has ever printed, and a value it cannot unquote is returned as-is rather than guessed at. */
function sampleIds(ids: readonly string[], max = 12): string {
  if (ids.length <= max) return ids.join(", ");
  return `${ids.slice(0, max).join(", ")}, … (${ids.length} total)`;
}

// ---- claude-code: the kit's own alias list (offline, blocking) --------------------------------

/**
 * claude-code has no live source and needs none: the id space the kit makes a claim about is the
 * five aliases compiled into harness-models.ts. This function only TRANSLATES that module's
 * three-tier classification into this module's three verdicts — it does not re-derive the policy,
 * and it deliberately keeps the 2026-07-13 decision that a concrete `claude-*` id is unverifiable
 * rather than invalid (a closed catalog of concrete ids produced false blocks on new models).
 */
function checkClaudeCodeModel(model: string): ModelValidity {
  const source = "harness-models.ts CLAUDE_CODE_MODELS (the kit's own alias list — offline)";
  const cls = classifyModel("claude-code", model);
  if (cls === "known") {
    return {
      verdict: "valid",
      harness: "claude-code",
      model,
      source,
      detail: `'${stripContextSuffix(model.trim())}' is one of the aliases claude-code documents`,
      blocking: true,
    };
  }
  if (cls === "unknown") {
    return {
      verdict: "unverified",
      harness: "claude-code",
      model,
      source,
      detail:
        `'${model}' has claude-code's own id shape but the kit keeps NO enumerable catalog of ` +
        `concrete Anthropic ids (decision 2026-07-13: a closed list blocked genuinely new, valid ` +
        `models). Nothing here can confirm or deny it; claude-code itself fails loudly at run time ` +
        `if it is wrong.`,
      blocking: true,
    };
  }
  return {
    verdict: "invalid",
    harness: "claude-code",
    model,
    source,
    detail:
      `'${model}' is neither a claude-code alias nor a claude-* id — it has another harness's id ` +
      `shape (the 2026-07-12 incident shape: a foreign id landing in the wrong harness's binding)`,
    blocking: true,
  };
}

// ---- qwen: $QWEN_HOME/settings.json → modelProviders (local file, warn) -----------------------

/** Every bare id registered in `modelProviders`, with the provider key that registers it. Reads
 * through qwen-live-providers.ts — the SAME live reader binding-provider.ts's `provider` field
 * now derives from, so this gate and that field can never again disagree about what this
 * machine's `modelProviders` says (defect `qwen-binding-provider-null-for-live-registered-id`). */
function runOpencodeModelsDefault(timeoutMs: number): Promise<CommandRun> {
  return new Promise<CommandRun>((resolve) => {
    try {
      exec("opencode models", { timeout: timeoutMs, encoding: "utf8", windowsHide: true }, (err, stdout) => {
        if (err) {
          // `exec` reports a missing command through the SHELL, not through errno: cmd.exe says
          // "is not recognized as an internal or external command", sh says "command not found".
          // ExecException.code is the shell's numeric exit status, so the message is the only
          // signal available for this distinction — matched on both spellings, not guessed.
          const notFound = /not recognized|command not found|not found/i.test(err.message);
          resolve({
            ok: false,
            reason: notFound
              ? "`opencode` is not on PATH"
              : `\`opencode models\` failed (exit ${err.code ?? "?"}: ${err.message.trim().split("\n")[0] ?? ""})`,
          });
          return;
        }
        resolve({ ok: true, stdout });
      });
    } catch (e) {
      resolve({ ok: false, reason: `\`opencode models\` could not be started (${e instanceof Error ? e.message : String(e)})` });
    }
  });
}

async function readOpencodeModels(timeoutMs: number, run: (ms: number) => Promise<CommandRun>): Promise<SourceSnapshot> {
  const source = "`opencode models` (the locally configured providers)";
  const res = await run(timeoutMs);
  if (!res.ok) return { ok: false, source, reason: res.reason };
  const ids = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (ids.length === 0) {
    return { ok: false, source, reason: "it printed nothing, which names no model either way" };
  }
  return { ok: true, ids, source, note: sampleIds(ids) };
}

function checkOpencodeModel(model: string, snap: SourceSnapshot): ModelValidity {
  const raw = model.trim();
  if (!snap.ok) {
    return {
      verdict: "unverified",
      harness: "opencode",
      model,
      source: snap.source,
      detail: `${snap.reason}. The binding is written; nothing was learned about '${raw}' either way.`,
      blocking: false,
    };
  }
  if (snap.ids.includes(raw)) {
    return {
      verdict: "valid",
      harness: "opencode",
      model,
      source: snap.source,
      detail: `'${raw}' is listed by this machine's opencode`,
      blocking: false,
    };
  }
  const hint = raw.includes("/")
    ? ""
    : ` It also carries no '<provider>/' prefix, which opencode's grammar requires (observation \`wire-accepts-unprefixed-model-id-opencode\`).`;
  return {
    verdict: "invalid",
    harness: "opencode",
    model,
    source: snap.source,
    detail: `'${raw}' is NOT in this machine's \`opencode models\` listing (${snap.note}).${hint}`,
    blocking: false,
  };
}

// ---- entry points -----------------------------------------------------------------------------

/**
 * The verdict on binding `model` to `harness`, against that harness's LIVE source (see the file
 * header for the source table, the three verdicts, and which harness blocks).
 *
 * `inherit`/blank short-circuits to `valid`: it binds no concrete model, so there is nothing to
 * look up and no source to fail. Everything else consults the harness's own source.
 */
export async function checkModelValidity(
  harness: string,
  model: string,
  opts: ModelValidityOptions = {},
): Promise<ModelValidity> {
  const canon = canonicalAgentId(harness);
  // Phase 7: a well-formed `chain:<id>` is a binding FORM, not a harness model id — no
  // live model source (opencode models, the cc alias list) can know it, and grading it
  // "invalid" there would be a category error repeated on every doctor sweep. The form
  // is valid here; whether the chain EXISTS and resolves candidates on this machine is
  // the doctor/apply chain gate (chains.ts resolveChainBindings), which reports it as
  // missing-required in its own lines. A malformed chain: falls through to the harness
  // source below (foreign for claude-code, invalid-warn for opencode).
  const chainId = parseChainRef(model);
  if (chainId !== null) {
    return {
      verdict: "valid",
      harness: canon,
      model,
      source: "chains.ts chain form check (offline)",
      detail: `'${model.trim()}' is a well-formed chain reference (chain:${chainId}) — its existence and candidate resolution are checked by the doctor/apply chain gate, not against a model list`,
      blocking: canon === "claude-code",
    };
  }
  if (isUnboundValue(model)) {
    return {
      verdict: "valid",
      harness: canon,
      model,
      source: "(none needed)",
      detail: `'${model.trim() || "(blank)"}' binds no concrete model, so there is no identifier to check`,
      blocking: canon === "claude-code",
    };
  }
  const timeoutMs = opts.timeoutMs ?? MODEL_SOURCE_TIMEOUT_MS;
  const cache = opts.cache ?? createModelSourceCache();
  switch (canon) {
    case "claude-code":
      return checkClaudeCodeModel(model);
    case "opencode": {
      cache.opencode ??= readOpencodeModels(timeoutMs, opts.runOpencodeModels ?? runOpencodeModelsDefault);
      return checkOpencodeModel(model, await cache.opencode);
    }
    case "pi":
      // pi's model space is pi-local (its own providers + virtual router/* models);
      // wire spawns no pi listing and makes no enumerable claim — unverified, never
      // "invalid". The pfaternoster/author pi config is the operator's, not the kit's.
      return {
        verdict: "unverified",
        harness: canon,
        model,
        source: "(pi-local configuration — wire enumerates no pi models)",
        detail: `pi resolves '${model.trim()}' against its own local provider/router configuration; wire makes no claim about pi's model space`,
        blocking: false,
      };
    default:
      // An unknown harness has no source to consult and the kit makes no claim about its id
      // space — saying "invalid" would be an invention, saying "valid" would be a lie.
      return {
        verdict: "unverified",
        harness: canon,
        model,
        source: "(no source known for this harness)",
        detail: `this kit knows no model source for harness '${canon}', so it can make no claim about '${model.trim()}'`,
        blocking: false,
      };
  }
}

/** One binding's coordinates plus its verdict — the batch checker's row type. */
export type RoleBindingValidity = {
  readonly profile: string;
  readonly agent: string;
  readonly role: string;
  readonly validity: ModelValidity;
};

/**
 * Check EVERY binding in a roles file against the live sources, READ-ONLY: this function never
 * writes roles.json and never touches a harness config. One ModelSourceCache is shared across the
 * whole sweep, so the two expensive sources are consulted once for the entire file rather than
 * once per binding.
 */
export async function checkRolesModelValidity(
  data: RolesFile,
  opts: ModelValidityOptions = {},
): Promise<RoleBindingValidity[]> {
  const cache = opts.cache ?? createModelSourceCache();
  const rows: RoleBindingValidity[] = [];
  for (const [profile, prof] of Object.entries(data.profiles)) {
    for (const [agent, agentRoles] of Object.entries(prof.agents)) {
      for (const [role, binding] of Object.entries(agentRoles.roles)) {
        rows.push({
          profile,
          agent,
          role,
          validity: await checkModelValidity(agent, binding.model, { ...opts, cache }),
        });
      }
    }
  }
  return rows;
}

/** What one harness's live/kit source can enumerate — the inventory behind
 * `roles --list-models` (adoption-skill inventory step). Deliberately NOT a validity
 * verdict: listing what a source knows proves nothing about reachability or credentials. */
export type HarnessModelListing = {
  readonly harness: string;
  readonly ok: boolean;
  readonly ids: readonly string[];
  readonly source: string;
  /** Why nothing was listed (source unavailable) — present only when ok is false. */
  readonly reason?: string;
  readonly note: string;
};

/**
 * List the model ids one harness's source can name on THIS machine:
 *   - opencode: the `opencode models` snapshot (same spawn the validity gate uses);
 *   - claude-code: the kit's closed alias list (harness-models.ts) — concrete `claude-*`
 *     ids are unverifiable-by-design (2026-07-13 policy), so they are NOT enumerated here
 *     and the note says so instead of implying the aliases are the whole id space;
 *   - any other harness: not listed (the kit makes no claim about its id space).
 * READ-ONLY; failures report `ok: false` with the reason, never a fabricated empty catalog.
 */
export async function listHarnessModels(
  harness: string,
  opts: ModelValidityOptions = {},
): Promise<HarnessModelListing> {
  if (harness === "opencode") {
    const snap = await readOpencodeModels(
      opts.timeoutMs ?? MODEL_SOURCE_TIMEOUT_MS,
      opts.runOpencodeModels ?? runOpencodeModelsDefault,
    );
    return snap.ok
      ? {
          harness,
          ok: true,
          ids: snap.ids,
          source: snap.source,
          note: "every id this machine's locally configured opencode providers report; listing is not proof of reachability or a working credential",
        }
      : { harness, ok: false, ids: [], source: snap.source, reason: snap.reason, note: "the source could not be consulted — nothing is claimed about this machine's opencode models" };
  }
  if (harness === "claude-code") {
    return {
      harness,
      ok: true,
      ids: allowedModels(harness) ?? [],
      source: "harness-models.ts claude-code alias list (the kit's own, offline)",
      note: "tier aliases only — concrete claude-* ids are real but deliberately not enumerated by the kit (2026-07-13 policy: a closed catalog blocked genuinely new valid ids); claude-code itself fails loudly at run time on an unresolvable id",
    };
  }
  if (harness === "pi") {
    return {
      harness,
      ok: false,
      ids: [],
      source: "(pi-local configuration)",
      reason: "pi model ids (incl. virtual router/* models) are configured inside pi itself — wire enumerates no pi models and claims nothing about pi's id space",
      note: "nothing listed — pi-local is not empty",
    };
  }
  return {
    harness,
    ok: false,
    ids: [],
    source: "(none)",
    reason: `unknown harness '${harness}' — the kit makes no claim about its model id space`,
    note: "nothing listed",
  };
}

/** One-line rendering of a verdict, with the verdict word FIRST so a reader never has to infer
 * which of the three outcomes they are looking at. */
export function formatModelValidity(v: ModelValidity): string {
  const label =
    v.verdict === "valid" ? "OK" : v.verdict === "invalid" ? (v.blocking ? "INVALID (refused)" : "INVALID") : "UNVERIFIED";
  return `${label}: ${v.detail}\n  source: ${v.source}`;
}
