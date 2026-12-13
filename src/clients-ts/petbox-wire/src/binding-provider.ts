// Which PROVIDER (subscription / gateway / registry) serves a role→model binding, derived from
// the binding's harness-dialect model value.
//
// WHY THIS EXISTS (task role-model-bindings-review-refactor, defect #4, stage 1): the
// harnesses write the same model different ways and only ONE of them puts the provider in
// the value itself. Opening `~/.petbox/roles.json` therefore could not answer "which subscription
// pays for this role" without knowing all five grammars by heart — and that is precisely what the
// Codex/Qwen rollout burned on: those two harnesses ended up on the gateway while opencode's same
// roles sat on the direct subscription, and nothing in the file said so.
//
// WHAT THIS IS NOT (owner decision, handoff `handoff-new-session`): NOT a single canonical model
// grammar translated into each harness's dialect at render time. There is no name valid in all
// harnesses, and roles.json already IS the correspondence table. The stored `model` value
// stays the harness's own dialect, byte for byte; the provider is a SEPARATE, derived, validatable
// label beside it.
//
// SCOPE (stage boundary): this module PARSES the stored value by the harness's own grammar
// for claude-code and opencode (the two wire-supported harnesses since the 2026-12-13 canon)
// and reads NO config file or network for any of them. checkModelValidity in model-validity.ts
// remains the only place that checks a derived provider against a live source.
//
// EVERY per-harness rule below is a factual claim, sourced in its own comment (wiki
// `imena-modeley-i-perenosimost-profilya-po-pyati-harnessam` §1 measured 09.09.2026, or the kit's
// own code). Do not invent a rule; an unparseable value derives `null` (honest unknown), never a
// guess.
//
// Plain TS for native node type-stripping: zero deps beyond node's own stdlib.

import { homedir } from "node:os";

/** Provider label for a binding, plus WHY when it could not be determined. */
export type ProviderDerivation = {
  /** The provider/subscription serving this binding, or null when this value cannot name one. */
  readonly provider: string | null;
  /** Human-readable justification — the grammar rule applied, or the reason for null. */
  readonly reason: string;
};

/** A binding that names no concrete model at all (`inherit`, blank) has no provider to name. */
function isUnboundValue(model: string): boolean {
  const m = model.trim();
  return m === "" || m === "inherit";
}

/** Strip a trailing context-window suffix: `opus[1m]` → `opus` (wiki §1: `[1m]` is a context
 * window marker, not part of the id). Mirrors harness-models.ts's own private helper. */
function stripContextSuffix(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/**
 * claude-code — provider `anthropic`, or null.
 *
 * Fact: claude-code's `model:` value is a tier alias (`opus|sonnet|haiku|fable`), `inherit`, or a
 * concrete `claude-*` id; there is no provider segment in the grammar at all (wiki §1: "псевдоним,
 * провайдера нет"), and the kit writes no provider configuration for this harness whatsoever
 * (no base-url / gateway key is emitted anywhere in the kit — grep `ANTHROPIC_BASE_URL`: zero
 * hits). Every value the grammar can express therefore belongs to exactly one id namespace,
 * Anthropic's, served by whatever Anthropic account the CLI is authenticated as.
 *
 * The label names the ID NAMESPACE's owner, not a proof of billing route: a user who points the
 * CLI at a compatible gateway through the environment is invisible to roles.json by construction.
 * That is a known limit of the field, stated rather than papered over.
 */
function deriveClaudeCodeProvider(model: string): ProviderDerivation {
  const m = stripContextSuffix(model.trim()).toLowerCase();
  if (m === "haiku" || m === "sonnet" || m === "opus" || m === "fable") {
    return { provider: "anthropic", reason: `'${m}' is a claude-code tier alias — Anthropic's own id namespace` };
  }
  if (/^claude-/i.test(m)) {
    return { provider: "anthropic", reason: `'${m}' is a concrete claude-* id — Anthropic's own id namespace` };
  }
  return {
    provider: null,
    reason:
      `'${model}' is neither a claude-code tier alias nor a claude-* id, so it names no id ` +
      `namespace this harness owns — provider unknown`,
  };
}

/**
 * opencode — the segment before the FIRST `/`.
 *
 * Fact (wiki §1, measured): opencode's value is `<provider>/<model>`; the first `/` is the
 * separator and any further slashes are part of the model id (`lmstudio/openai/gpt-oss-20b`).
 * The provider is a locally configured provider key (`deepseek`, `opencode-go`, `llama.cpp`, …),
 * so this is the one harness where the value already carries the answer.
 *
 * A value with no `/` is not a provider-less opencode id — it is the defect observation
 * `wire-accepts-unprefixed-model-id-opencode` (opencode itself refuses such a value at runtime).
 * Derives null and says so, rather than inventing a default provider.
 */
function deriveOpencodeProvider(model: string): ProviderDerivation {
  const m = model.trim();
  const i = m.indexOf("/");
  if (i <= 0) {
    return {
      provider: null,
      reason:
        `'${model}' has no '<provider>/' prefix — opencode's grammar requires one (observation ` +
        `wire-accepts-unprefixed-model-id-opencode), so no provider can be read off it`,
    };
  }
  return { provider: m.slice(0, i), reason: `opencode grammar: the segment before the first '/'` };
}

export function deriveBindingProvider(
  harness: string,
  model: string,
  homeDir: string = homedir(),
): ProviderDerivation {
  void homeDir;
  if (isUnboundValue(model)) {
    return { provider: null, reason: `'${model.trim() || "(blank)"}' binds no concrete model, so it names no provider` };
  }
  switch (harness) {
    case "claude-code":
      return deriveClaudeCodeProvider(model);
    case "opencode":
      return deriveOpencodeProvider(model);
    case "pi": {
      // pi model ids are pi-local (provider/model or a virtual router/* id configured
      // in pi itself): the segment before the first '/' names the pi-local provider
      // namespace. No '/' → pi-local id with no provider segment to read.
      const m = stripContextSuffix(model.trim());
      const i = m.indexOf("/");
      if (i > 0) return { provider: m.slice(0, i), reason: `pi grammar: the segment before the first '/' (pi-local provider/router namespace)` };
      return { provider: null, reason: `'${m}' has no '<provider>/' prefix — a pi-local id (e.g. a virtual router/* model configured inside pi) names no provider to wire` };
    }
    default:
      return { provider: null, reason: `unknown harness '${harness}' — this kit makes no provider claim about it` };
  }
}
