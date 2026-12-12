#!/usr/bin/env node
// model-tune.mjs — collect pi / opencode-go facts, estimate nominal costs, resolve
// effective roles, and generate quota-aware virtual-model router extensions.
//
// Zero dependencies (Node >= 18, global fetch). Pure helpers are exported and the
// CLI is main-guarded, so tests can import this file without side effects.
//
// Secrets rule: API keys are read at runtime from ~/.pi/agent/auth.json
// (opencode-go entry) and $OPENCODE_GO_KEY2, and are NEVER printed. Subscription
// output selects fields explicitly — subscriber/org/workspace ids and emails in
// the API payloads are never copied to stdout.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Chrome UA string. Cloudflare 1010-bans Python-urllib style agents on the
// opencode console API — this value is load-bearing, do not drop it.
export const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const STATUS_URL = "https://opencode.ai/console/api/go/status";
const ACTIVITY_URL = "https://opencode.ai/console/api/activity/go";

// Go per-model monthly caps in USD (nominal). Source: owner plan table screenshots
// 2026-12-12, Go tier — re-verify in the console before trusting a flag.
// Default cap applies to every Go model not listed here.
export const GO_DEFAULT_CAP = 15;
export const GO_CAPS = {
  "glm-5.3": 200,
  "kimi-k3.1-pro": 60,
  "step-5": 60,
  hy4: 60,
};

export function capForModel(modelId) {
  return Object.hasOwn(GO_CAPS, modelId) ? GO_CAPS[modelId] : GO_DEFAULT_CAP;
}

export function piHome() {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function asNonNegNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** microCents (string or number) -> dollars. 1 dollar = 1e8 microCents here. */
export function microToUsd(value) {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return 0;
  return n / 1e8;
}

function fmtUsd(n) {
  return `$${(typeof n === "number" && Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/**
 * Subscription meters as text lines. Takes the parsed go/status JSON and reads
 * ONLY meters + termEndsAt by explicit field name, so id-like fields present in
 * the payload (subscriberUserId, paymentMethodId, ...) can never leak into output.
 */
export function formatMeters(status) {
  const lines = [];
  const meters = isObject(status?.access?.meters)
    ? status.access.meters
    : isObject(status?.meters)
      ? status.meters
      : {};
  const wanted = [
    ["fiveHour", "fiveHour"],
    ["week", "week"],
    ["month", "month"],
  ];
  for (const [key, label] of wanted) {
    const m = meters[key];
    if (!isObject(m)) continue;
    const limit = microToUsd(m.limitMicroCents);
    const used = microToUsd(m.usedMicroCents);
    const pct = limit > 0 ? `${((used / limit) * 100).toFixed(1)}%` : "-";
    const resets = typeof m.resetsAt === "string" && m.resetsAt !== "" ? ` resetsAt ${m.resetsAt}` : "";
    lines.push(`${label}: limit ${fmtUsd(limit)} used ${fmtUsd(used)} (${pct})${resets}`);
  }
  const termEndsAt =
    typeof status?.termEndsAt === "string"
      ? status.termEndsAt
      : typeof status?.access?.endsAt === "string"
        ? status.access.endsAt
        : undefined;
  if (termEndsAt) lines.push(`termEndsAt: ${termEndsAt}`);
  return lines.join("\n");
}

function activityEntries(activity) {
  if (Array.isArray(activity)) return activity;
  if (!isObject(activity)) return [];
  for (const key of ["days", "daily", "activity", "data", "results", "items"]) {
    if (Array.isArray(activity[key])) return activity[key];
  }
  return [];
}

function entryDate(e) {
  for (const k of ["date", "day", "dateUtc", "dayUtc"]) {
    if (typeof e?.[k] === "string" && e[k] !== "") return e[k];
  }
  return "-";
}

function entryCostUsd(e) {
  if (e == null || typeof e !== "object") return 0;
  for (const k of ["costMicroCents", "totalCostMicroCents", "microCents"]) {
    if (e[k] !== undefined) return microToUsd(e[k]);
  }
  for (const k of ["costUsd", "costUSD", "usd"]) {
    if (typeof e[k] === "number") return e[k];
  }
  if (typeof e.cost === "number") return e.cost;
  return 0;
}

function entryNumber(e, keys) {
  for (const k of keys) {
    if (typeof e?.[k] === "number" && Number.isFinite(e[k])) return e[k];
    if (typeof e?.[k] === "string" && e[k] !== "" && Number.isFinite(Number(e[k]))) return Number(e[k]);
  }
  return 0;
}

/** Last `days` activity rows as text lines (oldest first). Explicit fields only. */
export function formatActivity(activity, days = 7) {
  const rows = activityEntries(activity)
    .filter(isObject)
    .map((e) => ({
      date: entryDate(e),
      cost: entryCostUsd(e),
      tokens: entryNumber(e, ["tokens", "totalTokens", "tokenCount"]),
      requests: entryNumber(e, ["totalRequests", "requests", "requestCount", "request_count"]),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const sliced = Number.isFinite(days) && days > 0 ? rows.slice(-days) : rows;
  if (sliced.length === 0) return "(no activity rows)";
  return sliced
    .map((r) => `${r.date}: cost ${fmtUsd(r.cost)} tokens ${r.tokens} requests ${r.requests}`)
    .join("\n");
}

export function formatTopModels(activity) {
  if (!isObject(activity)) return "";
  let list;
  for (const k of ["topModels", "models", "top_models", "byModel"]) {
    if (Array.isArray(activity[k])) {
      list = activity[k];
      break;
    }
  }
  if (!list || list.length === 0) return "";
  const lines = list
    .filter(isObject)
    .map((e) => {
      const model =
        typeof e.model === "string"
          ? e.model
          : typeof e.modelId === "string"
            ? e.modelId
            : typeof e.name === "string"
              ? e.name
              : undefined;
      if (!model) return undefined;
      const req = entryNumber(e, ["totalRequests", "requests", "requestCount", "count"]);
      const tok = entryNumber(e, ["tokens", "totalTokens"]);
      const hasCost = ["costMicroCents", "totalCostMicroCents", "microCents", "costUsd", "costUSD", "usd", "cost"].some(
        (k) => e[k] !== undefined,
      );
      return `${model}: ${req} requests${tok ? ` tokens ${tok}` : ""}${hasCost ? ` cost ${fmtUsd(entryCostUsd(e))}` : ""}`;
    })
    .filter(Boolean);
  return lines.length ? `top models by requests:\n${lines.join("\n")}` : "";
}

/**
 * Pure routing decision for a virtual-model fallback chain. SELF-CONTAINED on
 * purpose: `virtual` embeds this function's source (decideRoute.toString())
 * into generated extensions, so it must not reference module-scope helpers.
 *
 * chain: [{model: "provider/id", thinkingLevel}, ...]
 * request: {reason: "user"|"continuation"|"retry"|"direct",
 *           previous: {model}|null, failed: {model}|null}
 * Matching accepts "provider/id" or a bare model id.
 */
export function decideRoute(chain, request) {
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new Error("decideRoute: chain is empty");
  }
  const targetOf = (value) => {
    if (value == null) return null;
    if (typeof value === "object") {
      if (typeof value.provider === "string" && typeof value.id === "string") return value.provider + "/" + value.id;
      if (typeof value.id === "string") return value.id;
      if (typeof value.model === "string") return value.model;
      return null;
    }
    return String(value);
  };
  const indexOfModel = (target) => {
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
    if (idx < 0) return chain[0];
    return chain[Math.min(idx + 1, chain.length - 1)];
  }
  if (reason === "continuation" || reason === "direct") {
    const idx = indexOfModel(previous);
    return idx >= 0 ? chain[idx] : chain[0];
  }
  return chain[0];
}

/**
 * Nominal monthly estimate. Accepts either an options object
 * {requestsPerDay, inputPerRequest, outputPerRequest, costInput, costOutput, days}
 * or positional (requestsPerDay, inputPerRequest, outputPerRequest, costInput, costOutput, days).
 * Prices are USD per 1M tokens. Nominal cost != allowance debit (see costs output).
 */
export function estimateMonthlyUsd(a, b, c, d, e, f) {
  let o;
  if (isObject(a)) {
    o = a;
  } else {
    o = {
      requestsPerDay: a,
      inputPerRequest: b,
      outputPerRequest: c,
      costInput: d,
      costOutput: e,
      days: f,
    };
  }
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const days = o.days === undefined ? 30 : num(o.days);
  const req = num(o.requestsPerDay);
  const costIn = num(o.costInput ?? o.inputPrice ?? o.pin);
  const costOut = num(o.costOutput ?? o.outputPrice ?? o.pout);
  return (days * req * (num(o.inputPerRequest) * costIn + num(o.outputPerRequest) * costOut)) / 1e6;
}

/** Leading `---` frontmatter block as a plain object; quoted values unwrapped. */
export function parseFrontmatter(text) {
  const out = {};
  if (typeof text !== "string") return out;
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return out;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    const m = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    if (key === "__proto__") continue;
    let value = (m[2] ?? "").trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    if (value !== "") out[key] = value;
  }
  return out;
}

function listRoleFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort()
    .map((name) => ({
      name: name.slice(0, -".md".length),
      file: join(dir, name),
      text: (() => {
        try {
          return readFileSync(join(dir, name), "utf8");
        } catch {
          return "";
        }
      })(),
    }));
}

/**
 * Effective roles across tiers: project (<cwd>/.pi/agents) > workspace
 * (<cwd>/.agents/agents) > global (~/.pi/agent/agents). First tier containing
 * a name wins whole-file; later files with the same name are shadowed.
 */
export function resolveRoles(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const home = options.piHome ?? piHome();
  const tiers = [
    { tier: "project", dir: join(cwd, ".pi", "agents") },
    { tier: "workspace", dir: join(cwd, ".agents", "agents") },
    { tier: "global", dir: join(home, "agents") },
  ];
  const byName = new Map();
  const shadowed = [];
  for (const { tier, dir } of tiers) {
    for (const file of listRoleFiles(dir)) {
      if (byName.has(file.name)) {
        shadowed.push({ role: file.name, tier, file: file.file });
        continue;
      }
      const fields = parseFrontmatter(file.text);
      const thinking =
        fields.thinking !== undefined && THINKING_LEVELS.includes(fields.thinking)
          ? fields.thinking
          : "inherit";
      byName.set(file.name, {
        role: file.name,
        name: file.name,
        tier,
        file: file.file,
        model: fields.model ?? null,
        thinking,
      });
    }
  }
  const roles = [...byName.values()].sort((x, y) => x.role.localeCompare(y.role));

  const projectSettings = readJsonFile(join(cwd, ".pi", "settings.json"));
  const overrides =
    isObject(projectSettings?.subagents) && isObject(projectSettings.subagents.agentOverrides)
      ? projectSettings.subagents.agentOverrides
      : {};
  const deadOverrides = Object.entries(overrides)
    .map(([role, entry]) => ({
      role,
      model: isObject(entry) && typeof entry.model === "string" ? entry.model : null,
    }))
    .sort((x, y) => x.role.localeCompare(y.role));

  const globalSettings = readJsonFile(join(home, "settings.json"));
  const sessionDefault = {
    provider: typeof globalSettings?.defaultProvider === "string" ? globalSettings.defaultProvider : null,
    model: typeof globalSettings?.defaultModel === "string" ? globalSettings.defaultModel : null,
    thinking:
      typeof globalSettings?.defaultThinkingLevel === "string" &&
      THINKING_LEVELS.includes(globalSettings.defaultThinkingLevel)
        ? globalSettings.defaultThinkingLevel
        : null,
  };

  return { roles, shadowed, deadOverrides, default: sessionDefault, sessionDefault, tiers };
}

/** Second-account provider snippet. apiKey is ONLY the env-var reference. */
export function buildProviders2Snippet(models) {
  const list = Array.isArray(models) ? models : [];
  return {
    providers: {
      "opencode-go2": {
        baseUrl: "https://opencode.ai/inference/go/openai/v1",
        api: "openai-completions",
        apiKey: "$OPENCODE_GO2_KEY",
        models: list.map((m) => {
          const cost = isObject(m.cost) ? m.cost : {};
          const entry = {
            id: String(m.id),
            name: typeof m.name === "string" && m.name !== "" ? m.name : String(m.id),
            reasoning: m.reasoning === true,
            input: Array.isArray(m.input) && m.input.length > 0 ? [...m.input] : ["text"],
          };
          if (typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)) {
            entry.contextWindow = m.contextWindow;
          }
          entry.cost = {
            input: asNonNegNumber(cost.input) ?? 0,
            output: asNonNegNumber(cost.output) ?? 0,
            cacheRead: asNonNegNumber(cost.cacheRead) ?? 0,
            cacheWrite: asNonNegNumber(cost.cacheWrite) ?? 0,
          };
          if (isObject(m.thinkingLevelMap) && Object.keys(m.thinkingLevelMap).length > 0) {
            entry.thinkingLevelMap = { ...m.thinkingLevelMap };
          }
          return entry;
        }),
      },
    },
  };
}

/** Generated pi virtual-model extension source for a {roles:{...}} config. */
export function buildVirtualExtension(config) {
  if (!isObject(config) || !isObject(config.roles)) {
    throw new Error("virtual config must be {roles:{<role>:{provider,id,levels,chain}}}");
  }
  const blocks = [];
  for (const [role, r] of Object.entries(config.roles)) {
    if (!isObject(r) || typeof r.provider !== "string" || typeof r.id !== "string") {
      throw new Error(`virtual config role "${role}": provider and id (strings) are required`);
    }
    if (!Array.isArray(r.chain) || r.chain.length === 0) {
      throw new Error(`virtual config role "${role}": chain must be a non-empty array`);
    }
    for (const item of r.chain) {
      if (!isObject(item) || typeof item.model !== "string" || !item.model.includes("/")) {
        throw new Error(`virtual config role "${role}": every chain item needs model "provider/id"`);
      }
    }
    const levels = Array.isArray(r.levels) ? r.levels : [];
    const name = typeof r.name === "string" && r.name !== "" ? r.name : r.id;
    blocks.push(
      `  pi.registerVirtualModel({\n` +
        `    provider: ${JSON.stringify(r.provider)},\n` +
        `    id: ${JSON.stringify(r.id)},\n` +
        `    name: ${JSON.stringify(name)},\n` +
        `    thinkingLevels: ${JSON.stringify(levels)},\n` +
        `    route(request, ctx) {\n` +
        `      const chain = ${JSON.stringify(r.chain)};\n` +
        `      const pick = decideRoute(chain, request);\n` +
        `      const slashIndex = pick.model.indexOf("/");\n` +
        `      const prov = slashIndex >= 0 ? pick.model.slice(0, slashIndex) : pick.model;\n` +
        `      const mid = slashIndex >= 0 ? pick.model.slice(slashIndex + 1) : pick.model;\n` +
        `      const found = ctx.modelRegistry.find(prov, mid);\n` +
        `      if (!found) throw new Error("model-tuning: model not found: " + pick.model);\n` +
        `      return { model: found, thinkingLevel: pick.thinkingLevel };\n` +
        `    },\n` +
        `  });`,
    );
  }
  return (
    `// Generated by model-tune.mjs virtual — do not edit by hand; regenerate from the chains config.\n` +
    `// decideRoute below is embedded verbatim from model-tune.mjs (decideRoute.toString()).\n\n` +
    `${decideRoute.toString()}\n\n` +
    `export default function (pi) {\n` +
    blocks.join("\n") +
    `\n}\n`
  );
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

function normalizeModel(raw, providerId) {
  if (!isObject(raw) || typeof raw.id !== "string" || raw.id === "") return undefined;
  const cost = isObject(raw.cost) ? raw.cost : {};
  const tiers = Array.isArray(cost.tiers)
    ? cost.tiers
        .filter(isObject)
        .map((t) => {
          const above = asNonNegNumber(t.inputTokensAbove);
          if (above === undefined) return undefined;
          return {
            inputTokensAbove: above,
            input: asNonNegNumber(t.input) ?? asNonNegNumber(cost.input) ?? 0,
            output: asNonNegNumber(t.output) ?? asNonNegNumber(cost.output) ?? 0,
            cacheRead: asNonNegNumber(t.cacheRead) ?? asNonNegNumber(cost.cacheRead) ?? 0,
            cacheWrite: asNonNegNumber(t.cacheWrite) ?? asNonNegNumber(cost.cacheWrite) ?? 0,
          };
        })
        .filter(Boolean)
    : [];
  const thinkingLevelMap = isObject(raw.thinkingLevelMap) ? { ...raw.thinkingLevelMap } : undefined;
  const thinkingLevels = thinkingLevelMap
    ? THINKING_LEVELS.filter((l) => typeof thinkingLevelMap[l] === "string")
    : [];
  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name !== "" ? raw.name : raw.id,
    provider: typeof raw.provider === "string" && raw.provider !== "" ? raw.provider : providerId,
    type: raw.type === "image" || raw.type === "classifier" ? raw.type : "chat",
    reasoning: raw.reasoning === true,
    input: Array.isArray(raw.input) ? raw.input.filter((i) => i === "text" || i === "image") : [],
    thinkingLevels,
    thinkingLevelMap,
    contextWindow: asNonNegNumber(raw.contextWindow) ?? null,
    maxTokens: asNonNegNumber(raw.maxTokens) ?? null,
    cost: {
      input: asNonNegNumber(cost.input) ?? 0,
      output: asNonNegNumber(cost.output) ?? 0,
      cacheRead: asNonNegNumber(cost.cacheRead) ?? 0,
      cacheWrite: asNonNegNumber(cost.cacheWrite) ?? 0,
      tiers,
    },
  };
}

export function loadCatalog(home = piHome()) {
  // models-store.json shape (discovered live + petpi-viewer catalog.ts):
  //   { "<providerId>": {models: [...], checkedAt, ...}, ... }
  // models.json shape: { providers: { "<id>": {baseUrl, api, apiKey, models: [...]} } }
  // Model entry fields in both: id, name?, provider?, type?, reasoning, input,
  // thinkingLevelMap (level -> string|null; null = unsupported), contextWindow,
  // maxTokens, cost {input, output, cacheRead, cacheWrite, tiers?}.
  const store = readJsonFile(join(home, "models-store.json"));
  const custom = readJsonFile(join(home, "models.json"));
  const auth = readJsonFile(join(home, "auth.json"));

  const customProviders = isObject(custom?.providers) ? custom.providers : {};
  const configuredIds = new Set([
    ...(isObject(auth) ? Object.keys(auth) : []),
    ...Object.keys(customProviders),
  ]);

  const merged = new Map();
  if (isObject(store)) {
    for (const [id, entry] of Object.entries(store)) {
      if (!isObject(entry)) continue;
      const models = (Array.isArray(entry.models) ? entry.models : [])
        .map((m) => normalizeModel(m, id))
        .filter(Boolean);
      merged.set(id, { checkedAt: asNonNegNumber(entry.checkedAt) ?? null, models });
    }
  }
  for (const [id, entry] of Object.entries(customProviders)) {
    if (!isObject(entry)) continue;
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .map((m) => normalizeModel(m, id))
      .filter(Boolean);
    const existing = merged.get(id);
    if (!existing) {
      merged.set(id, { checkedAt: null, models });
    } else {
      const seen = new Set(existing.models.map((m) => m.id));
      existing.models.push(...models.filter((m) => !seen.has(m.id)));
    }
  }

  const providers = [...merged.entries()].map(([id, entry]) => ({
    id,
    configured: configuredIds.has(id),
    checkedAt: entry.checkedAt,
    models: entry.models,
  }));
  providers.sort(
    (a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id),
  );
  return { providers, configuredIds };
}

// ---------------------------------------------------------------------------
// Subscription (opencode-go)
// ---------------------------------------------------------------------------

async function fetchJson(url, key, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      "User-Agent": CHROME_UA,
    },
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function accountsFrom(home) {
  const accounts = [];
  const auth = readJsonFile(join(home, "auth.json"));
  const key1 = isObject(auth?.["opencode-go"]) && typeof auth["opencode-go"].key === "string" ? auth["opencode-go"].key : "";
  if (key1) accounts.push({ label: "account1", key: key1 });
  const key2 = process.env.OPENCODE_GO_KEY2 ?? "";
  if (key2) accounts.push({ label: "account2", key: key2 });
  return accounts;
}

async function fetchAccount(account, fetchImpl) {
  const result = { label: account.label, status: null, activity: null, notes: [] };
  try {
    result.status = await fetchJson(STATUS_URL, account.key, fetchImpl);
  } catch (e) {
    result.notes.push(`${account.label}: status unavailable (HTTP ${e?.status ?? "error"})`);
    return result;
  }
  try {
    result.activity = await fetchJson(ACTIVITY_URL, account.key, fetchImpl);
  } catch (e) {
    result.notes.push(`${account.label}: activity unavailable (HTTP ${e?.status ?? "error"})`);
  }
  return result;
}

function subscriptionText(result) {
  const lines = [`== ${result.label} ==`];
  if (result.status) {
    const meters = formatMeters(result.status);
    if (meters) lines.push(meters);
  }
  if (result.activity) {
    lines.push("activity (last 7 days):");
    lines.push(formatActivity(result.activity, 7));
    const top = formatTopModels(result.activity);
    if (top) lines.push(top);
  }
  lines.push(...result.notes);
  return lines.join("\n");
}

async function cmdSubscription(fetchImpl = globalThis.fetch) {
  const accounts = accountsFrom(piHome());
  if (accounts.length === 0) {
    console.log("subscription: no opencode-go key found (auth.json opencode-go / OPENCODE_GO_KEY2)");
    return 1;
  }
  let ok = 0;
  for (const account of accounts) {
    const result = await fetchAccount(account, fetchImpl);
    console.log(subscriptionText(result));
    if (result.status) ok += 1;
  }
  return ok > 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function mdCell(v) {
  return String(v ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

function cmdCatalog(opts) {
  const { providers } = loadCatalog();
  if (opts.json) {
    const out = {
      providers: providers.map((p) => ({
        id: p.id,
        configured: p.configured,
        checkedAt: p.checkedAt,
        models: p.models.map((m) => ({
          id: m.id,
          provider: m.provider,
          type: m.type,
          reasoning: m.reasoning,
          input: m.input,
          thinkingLevels: m.thinkingLevels,
          contextWindow: m.contextWindow,
          cost: { input: m.cost.input, output: m.cost.output },
        })),
      })),
    };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  const lines = ["| provider | model | type | reasoning | input | thinkingLevels | contextWindow | costIn | costOut | configured |", "|---|---|---|---|---|---|---|---|---|---|"];
  for (const p of providers) {
    for (const m of p.models) {
      lines.push(
        `| ${mdCell(p.id)} | ${mdCell(m.id)} | ${m.type} | ${m.reasoning} | ${mdCell(m.input.join(","))} | ${mdCell(m.thinkingLevels.join(","))} | ${m.contextWindow ?? "-"} | ${m.cost.input} | ${m.cost.output} | ${p.configured} |`,
      );
    }
  }
  console.log(lines.join("\n"));
  return 0;
}

function cmdCosts(opts) {
  const req = Number(opts["requests-per-day"]);
  const inp = Number(opts["input-per-request"]);
  const outp = Number(opts["output-per-request"]);
  const days = opts.days === undefined ? 30 : Number(opts.days);
  if (![req, inp, outp, days].every((n) => Number.isFinite(n))) {
    console.error("costs: --requests-per-day N --input-per-request K --output-per-request K [--days 30] are required numbers");
    return 2;
  }
  const { providers } = loadCatalog();
  const go = providers.find((p) => p.id === "opencode-go");
  const lines = [
    "| model | est $/month (nominal) | Go cap $ | % of cap | flag |",
    "|---|---|---|---|---|",
  ];
  const caveat =
    "Note: nominal cost != allowance debit — per-model allowance rates differ; the subscription meters are the truth.";
  if (!go) {
    console.log(`no opencode-go models in catalog\n${caveat}`);
    return 0;
  }
  const rows = go.models
    .map((m) => {
      const est = estimateMonthlyUsd({
        requestsPerDay: req,
        inputPerRequest: inp,
        outputPerRequest: outp,
        costInput: m.cost.input,
        costOutput: m.cost.output,
        days,
      });
      const cap = capForModel(m.id);
      return { m, est, cap, pct: cap > 0 ? (est / cap) * 100 : 0 };
    })
    .sort((a, b) => b.est - a.est);
  for (const r of rows) {
    const flag = r.est > 0.8 * r.cap ? "OVER-80%" : "";
    lines.push(`| ${mdCell(r.m.id)} | ${r.est.toFixed(2)} | ${r.cap} | ${r.pct.toFixed(1)}% | ${flag} |`);
  }
  lines.push("", caveat);
  console.log(lines.join("\n"));
  return 0;
}

function rolesText(resolved) {
  const lines = ["| role | tier | model | thinking | file |", "|---|---|---|---|---|"];
  for (const r of resolved.roles) {
    lines.push(`| ${mdCell(r.role)} | ${r.tier} | ${mdCell(r.model ?? "-")} | ${r.thinking} | ${mdCell(r.file)} |`);
  }
  lines.push("");
  lines.push(
    `session default: provider=${resolved.sessionDefault.provider ?? "-"} model=${resolved.sessionDefault.model ?? "-"} thinking=${resolved.sessionDefault.thinking ?? "-"}`,
  );
  if (resolved.shadowed.length) {
    lines.push("", "shadowed (same name in a lower tier, not effective):");
    for (const s of resolved.shadowed) lines.push(`- ${s.role} (${s.tier}): ${s.file}`);
  }
  if (resolved.deadOverrides.length) {
    lines.push("", "dead subagents.agentOverrides (<cwd>/.pi/settings.json):");
    for (const d of resolved.deadOverrides) lines.push(`- ${d.role}: model=${d.model ?? "-"}`);
  }
  return lines.join("\n");
}

function cmdRoles(opts) {
  const cwd = typeof opts.cwd === "string" && opts.cwd !== "" ? opts.cwd : process.cwd();
  const resolved = resolveRoles({ cwd });
  console.log(rolesText(resolved));
  return 0;
}

async function cmdReport(opts, fetchImpl = globalThis.fetch) {
  const cwd = typeof opts.cwd === "string" && opts.cwd !== "" ? opts.cwd : process.cwd();
  const home = piHome();
  const resolved = resolveRoles({ cwd, piHome: home });
  const { providers } = loadCatalog(home);
  const lines = ["# model-tuning report", "", "## Roles (effective)", "", rolesText(resolved), "", "## Catalog (configured only)", ""];
  for (const p of providers) {
    if (!p.configured) continue;
    lines.push(`- ${p.id}: ${p.models.length} models`);
  }
  lines.push("", "## Subscription", "");
  const accounts = accountsFrom(home);
  if (accounts.length === 0) {
    lines.push("no opencode-go key found (auth.json opencode-go / OPENCODE_GO_KEY2)");
  } else {
    for (const account of accounts) {
      const result = await fetchAccount(account, fetchImpl);
      lines.push(subscriptionText(result), "");
    }
  }
  console.log(lines.join("\n"));
  return 0;
}

function cmdVirtual(opts) {
  if (typeof opts.config !== "string" || typeof opts.out !== "string") {
    console.error("virtual: --config <chains.json> --out <ext.ts> are required");
    return 2;
  }
  let config;
  try {
    config = JSON.parse(readFileSync(opts.config, "utf8"));
  } catch (e) {
    console.error(`virtual: cannot read config: ${e.message}`);
    return 1;
  }
  let source;
  try {
    source = buildVirtualExtension(config);
  } catch (e) {
    console.error(`virtual: ${e.message}`);
    return 1;
  }
  mkdirSync(dirname(resolve(opts.out)), { recursive: true });
  writeFileSync(opts.out, source, "utf8");
  console.log(`virtual: wrote ${opts.out}`);
  return 0;
}

function cmdProviders2(opts) {
  const home = piHome();
  const { providers } = loadCatalog(home);
  const go = providers.find((p) => p.id === "opencode-go");
  let models = go ? go.models : [];
  if (typeof opts.models === "string" && opts.models !== "") {
    const wanted = new Set(opts.models.split(",").map((s) => s.trim()).filter(Boolean));
    models = models.filter((m) => wanted.has(m.id));
  }
  const snippet = buildProviders2Snippet(models);
  if (!opts.apply) {
    console.log(JSON.stringify(snippet, null, 2));
    return 0;
  }
  const modelsPath = join(home, "models.json");
  let existing = {};
  if (existsSync(modelsPath)) {
    try {
      existing = JSON.parse(readFileSync(modelsPath, "utf8"));
    } catch {
      console.error("providers2: existing models.json is not valid JSON; refusing to overwrite");
      return 1;
    }
    const current = isObject(existing?.providers) ? existing.providers["opencode-go2"] : undefined;
    if (current && current.baseUrl !== snippet.providers["opencode-go2"].baseUrl) {
      console.error("providers2: opencode-go2 already exists in models.json with a different baseUrl; refusing");
      return 1;
    }
    copyFileSync(modelsPath, join(home, "models.json.bak-model-tuning"));
  }
  if (!isObject(existing)) existing = {};
  if (!isObject(existing.providers)) existing.providers = {};
  existing.providers["opencode-go2"] = snippet.providers["opencode-go2"];
  mkdirSync(home, { recursive: true });
  writeFileSync(modelsPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  console.log("providers2: merged opencode-go2 into models.json");
  return 0;
}

// ---------------------------------------------------------------------------
// CLI plumbing
// ---------------------------------------------------------------------------

const USAGE = `usage: model-tune.mjs <command> [options]

commands:
  catalog [--json]
  subscription
  costs --requests-per-day N --input-per-request K --output-per-request K [--days 30]
  roles [--cwd DIR]
  report [--cwd DIR]
  virtual --config <chains.json> --out <ext.ts>
  providers2 [--apply] [--models a,b,c]
  --help`;

function parseOpts(argv) {
  const opts = { _: [] };
  const booleans = new Set(["json", "apply", "help"]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (booleans.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          opts[key] = true;
        } else {
          opts[key] = argv[i + 1];
          i += 1;
        }
      }
    } else {
      opts._.push(a);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return 0;
  }
  const opts = parseOpts(argv.slice(1));
  switch (cmd) {
    case "catalog":
      return cmdCatalog(opts);
    case "subscription":
      return cmdSubscription();
    case "costs":
      return cmdCosts(opts);
    case "roles":
      return cmdRoles(opts);
    case "report":
      return cmdReport(opts);
    case "virtual":
      return cmdVirtual(opts);
    case "providers2":
      return cmdProviders2(opts);
    default:
      console.error(USAGE);
      return 2;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = typeof code === "number" ? code : 0;
    })
    .catch((e) => {
      console.error(`model-tune: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    });
}
