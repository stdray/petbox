// Register the local Strata server ("strata") as a pi provider whose model list comes from the
// server itself, so the context window follows the profile that is actually running.
//
// Why this exists: a custom provider in models.json carries a STATIC `contextWindow` (default
// 128000). The Strata profiles in D:\my\prj\llama-tooling\launchers\strata-profiles differ only in
// `--max-context` (262K / 512K / 704K / 1M), and pi has no way to notice the switch. A stale value
// is not cosmetic: pi compacts at `contextTokens > contextWindow - reserveTokens`, so too small
// compacts a conversation the model could still hold, and too large asks the server for a prompt it
// refuses with `400 request exceeds the context window`.
//
// Strata publishes everything needed in GET /v1/models:
//   context_length / max_model_len / max_context_length / limit.context / meta.n_ctx
//   limit.output / meta.llamaswap.max_output_tokens        (how much it will generate)
//   architecture.input_modalities                          ("image" when the server runs --vision on)
//   status.value                                            ("loaded", "sleeping", ...)
//
// The mapping keeps pi's own llama.cpp extension semantics (meta.n_ctx first, then the trained
// context) and caps the output budget: the server offers context-minus-a-few-tokens, but asking for
// 260K output tokens is not a useful request for a coding agent and some providers reject it.
//
// This provider is refreshed on every model refresh and not persisted, so switching a profile needs
// no edit here and no restart of pi — a refresh (or a new session) picks up the new ceiling.

export const DEFAULT_BASE = "http://127.0.0.1:8080/v1";

// Generous for a 35B-A3B local model, and small enough that a stray request cannot ask the server
// to reserve the whole context for output.
export const MAX_OUTPUT_CAP = 32768;

// Values pi sends for each thinking level. Strata accepts off/low/high/xhigh for its effort; the
// levels it does not have fold onto the nearest one it does.
export const THINKING_LEVELS = {
  off: "off",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

export function positiveInt(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return undefined;
}

export function contextWindowOf(model) {
  return (
    positiveInt(
      model?.meta?.n_ctx,
      model?.context_length,
      model?.max_model_len,
      model?.max_context_length,
      model?.limit?.context,
    ) ?? 131072
  );
}

export function maxTokensOf(model, contextWindow) {
  const offered = positiveInt(model?.limit?.output, model?.meta?.llamaswap?.max_output_tokens);
  return Math.min(offered ?? MAX_OUTPUT_CAP, MAX_OUTPUT_CAP, contextWindow);
}

export function inputOf(model) {
  const modalities = model?.architecture?.input_modalities;
  return Array.isArray(modalities) && modalities.includes("image") ? ["text", "image"] : ["text"];
}

export function toPiModel(model) {
  const contextWindow = contextWindowOf(model);
  return {
    id: model.id,
    name: model.id,
    reasoning: true,
    thinkingLevelMap: THINKING_LEVELS,
    input: inputOf(model),
    // Local inference: nothing is billed, but pi expects the numbers.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: maxTokensOf(model, contextWindow),
  };
}

export default function strataModels(pi) {
  const baseUrl = (process.env.STRATA_BASE_URL ?? DEFAULT_BASE).replace(/\/+$/, "");

  pi.registerProvider("strata", {
    name: "Strata (local)",
    baseUrl,
    apiKey: "none",
    api: "openai-completions",
    async refreshModels({ signal }) {
      const response = await fetch(`${baseUrl}/models`, { signal });
      if (!response.ok) {
        throw new Error(`strata: GET ${baseUrl}/models -> ${response.status}`);
      }
      const body = await response.json();
      const models = Array.isArray(body?.data) ? body.data : [];
      return models.filter((m) => typeof m?.id === "string" && m.id.length > 0).map(toPiModel);
    },
  });
}
