/**
 * Derive an opencode config from a pi role file.
 *
 * The point of this module: a delegated child should keep the ROLE's identity and exactly
 * the capabilities the role declares, instead of the fixed read-only policy of a roleless
 * call. Everything it emits is measured against opencode 2.3.2's published schema
 * (https://opencode.ai/config.json) and verified live:
 *
 * - `agents.<name>.system` REPLACES the provider base prompt. Measured: a role body whose
 *   first line demands `SCOUT-INTRO-OK` produces exactly that first line, with none of
 *   opencode's own "I am a coding agent" preamble. Instruction layers still stack — which
 *   is why `instructions` is emitted empty below.
 * - `agents.<name>.permissions` is an ARRAY of `{action, resource, effect}` rules. The
 *   object form (`{"*": "deny"}`) is the deprecated top-level `permission` shape and is
 *   IGNORED when placed on an agent — measured: an agent carrying the object form still got
 *   `write` and `shell` and wrote a file. The catch-all rule must come FIRST; later rules
 *   override it (that ordering is what makes the default safe).
 * - `providers.<provider>.models.<id>.variants[].id` is what `-m provider/model#id` selects.
 *
 * Nothing here reads or writes a secret: the PetBox MCP server (url + headers) is taken
 * from the caller, written into a temp file that is deleted after the run, and never logged.
 */

import { existsSync, readFileSync } from "node:fs";
import { findModelEntry, readModelCatalog, type ModelCatalog, type ModelEntry } from "./route.ts";
import { homedir } from "node:os";
import * as path from "node:path";

/** A parsed role file: `~/.pi/agent/agents/<name>.md`. */
export interface RoleDefinition {
	name: string;
	description?: string;
	model?: string;
	/** Raw frontmatter line, quoted back when the model is malformed. */
	modelLine?: string;
	thinking?: string;
	tools: string[];
	disallowedTools: string[];
	/** `allowed_subagents`: the subagent roster this role declares. Empty = it declares none. */
	allowedSubagents: string[];
	skills: string[];
	/** The markdown body — the role's system prompt. */
	system: string;
	sourcePath: string;
}

/** Where role files are looked up, in order. */
export function roleDirectories(cwd: string = process.cwd()): string[] {
	const agentHome = process.env.PI_AGENT_DIR || path.join(homedir(), ".pi", "agent");
	return [path.join(agentHome, "agents"), path.join(cwd, ".pi", "agents")];
}

/** A role name becomes a config key and an argv value, so it has to be boring. */
const ROLE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseScalar(raw: string): string {
	const value = raw.trim();
	if (value.length >= 2) {
		const first = value[0];
		const last = value[value.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1);
	}
	return value;
}

function parseList(raw: string): string[] {
	const value = raw.trim();
	const inner = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
	return inner
		.split(",")
		.map((entry) => parseScalar(entry))
		.filter((entry) => entry.length > 0);
}

/**
 * Parse a role file. Frontmatter is a flat `key: value` map — the shape every role in
 * `tools/pi/agents/` uses; unknown keys are ignored rather than fatal so a new pi key does
 * not break delegation.
 */
export function parseRoleFile(text: string, sourcePath: string): RoleDefinition {
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") {
		throw new Error(`${sourcePath}: not a role file (no YAML frontmatter)`);
	}
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end < 0) throw new Error(`${sourcePath}: frontmatter is not closed with '---'`);

	const fields = new Map<string, string>();
	const rawLines = new Map<string, string>();
	for (const line of lines.slice(1, end)) {
		const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (match) {
			fields.set(match[1], match[2]);
			rawLines.set(match[1], line.trim());
		}
	}

	const name = parseScalar(fields.get("name") ?? "");
	if (!name) throw new Error(`${sourcePath}: frontmatter has no 'name'`);

	const body = lines
		.slice(end + 1)
		.join("\n")
		.replace(/^\s*\n+/, "")
		.trim();
	// `agents.<name>.system` REPLACES opencode's base prompt, so an empty body would leave the
	// child with no instructions at all while the tool still reported the role as active.
	if (body.length === 0) {
		throw new Error(
			`${sourcePath}: role ${JSON.stringify(name)} has an empty body — the markdown after the ` +
				"frontmatter is the child's system prompt, and an empty one replaces opencode's base " +
				"prompt with nothing",
		);
	}

	const role: RoleDefinition = {
		name,
		tools: parseList(fields.get("tools") ?? ""),
		disallowedTools: parseList(fields.get("disallowed_tools") ?? ""),
		allowedSubagents: parseList(fields.get("allowed_subagents") ?? ""),
		skills: parseList(fields.get("skills") ?? ""),
		system: body,
		sourcePath,
	};
	const description = parseScalar(fields.get("description") ?? "");
	if (description) role.description = description;
	const model = parseScalar(fields.get("model") ?? "");
	if (model) {
		role.model = model;
		role.modelLine = rawLines.get("model") ?? `model: ${model}`;
	}
	const thinking = parseScalar(fields.get("thinking") ?? "");
	if (thinking) role.thinking = thinking;
	return role;
}

/** Read `<agents dir>/<name>.md`; a miss names every directory that was searched. */
export function loadRole(name: string, options: { cwd?: string } = {}): RoleDefinition {
	if (!ROLE_NAME_PATTERN.test(name)) {
		throw new Error(`opencode_delegate: invalid role name ${JSON.stringify(name)}`);
	}
	const dirs = roleDirectories(options.cwd);
	const tried: string[] = [];
	for (const dir of dirs) {
		const candidate = path.join(dir, `${name}.md`);
		tried.push(candidate);
		if (!existsSync(candidate)) continue;
		return parseRoleFile(readFileSync(candidate, "utf8"), candidate);
	}
	throw new Error(
		`opencode_delegate: role ${JSON.stringify(name)} not found. Searched:\n` +
			tried.map((candidate) => `  - ${candidate}`).join("\n"),
	);
}

/** pi's canonical thinking levels, in pi's own order (`pi-ai`, EXTENDED_THINKING_LEVELS). */
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/**
 * What a model actually supports — pi's rule, mirrored (`pi-ai/dist/models.js`,
 * `getSupportedThinkingLevels`): a non-reasoning model supports only `off`; a level mapped to
 * `null` is unsupported; `xhigh`/`max` are supported only when the map mentions them at all.
 */
export function supportedThinkingLevels(entry: ModelEntry | undefined): PiThinkingLevel[] {
	if (!entry?.reasoning && entry?.reasoning !== undefined) return ["off"];
	const map = entry?.thinkingLevelMap;
	return PI_THINKING_LEVELS.filter((level) => {
		const mapped = map?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export interface EffortResolution {
	/** The level pi would settle on, which is what the caller is told ran. */
	level: PiThinkingLevel;
	/** The raw value to send (`reasoningEffort`); `null` means "send nothing". */
	raw: string | null;
	/** True when the request had to move. */
	changed: boolean;
}

/**
 * Clamp a requested level to what the model supports and give the raw value to send.
 *
 * pi walks UP from the requested level first, then DOWN, then falls back to the model's first
 * supported level (`clampThinkingLevel`). `off` sends nothing — the same "delete the option"
 * semantics the viewer's config writer uses for a `null` mapping.
 */
export function resolveEffort(requested: string | undefined, entry: ModelEntry | undefined): EffortResolution | undefined {
	if (!requested) return undefined;
	const key = requested.trim().toLowerCase();
	if (!key) return undefined;
	if (!PI_THINKING_LEVELS.includes(key as PiThinkingLevel)) {
		throw new Error(
			`opencode_delegate: unknown thinking level ${JSON.stringify(requested)}; ` +
				`expected one of ${PI_THINKING_LEVELS.join(", ")}`,
		);
	}
	const request = key as PiThinkingLevel;
	const available = supportedThinkingLevels(entry);
	let level: PiThinkingLevel;
	if (available.includes(request)) {
		level = request;
	} else {
		const from = PI_THINKING_LEVELS.indexOf(request);
		let picked: PiThinkingLevel | undefined;
		for (let i = from; i < PI_THINKING_LEVELS.length && !picked; i += 1) {
			if (available.includes(PI_THINKING_LEVELS[i])) picked = PI_THINKING_LEVELS[i];
		}
		for (let i = from - 1; i >= 0 && !picked; i -= 1) {
			if (available.includes(PI_THINKING_LEVELS[i])) picked = PI_THINKING_LEVELS[i];
		}
		level = picked ?? available[0] ?? "off";
	}
	const mapped = entry?.thinkingLevelMap?.[level];
	const raw = level === "off" ? null : typeof mapped === "string" ? mapped : level;
	return { level, raw, changed: level !== request };
}

/** The catalog entry for a `provider/model` id. */
export function modelEntryFor(model: string, catalog: ModelCatalog): ModelEntry | undefined {
	const [provider, ...rest] = model.split("/");
	return findModelEntry(catalog, provider, rest.join("/"));
}

/** The level a run actually settles on, for a model id; unknown models pass the request through. */
export function settledEffort(
	model: string | undefined,
	thinking: string | undefined,
	catalog: ModelCatalog,
): string | undefined {
	if (!thinking) return undefined;
	if (!model) return thinking;
	const resolution = resolveEffort(thinking, modelEntryFor(model, catalog));
	return resolution?.level;
}

/**
 * Clamp EVERY leg's effort against its OWN model.
 *
 * THE BUG THIS FIXES (measured): the pi leg was clamped and the opencode leg kept the role's raw
 * thinking, so `role: scout` (thinking `low`) on `opencode/hy4-flash-free` (whose map has
 * `low: null`) declared a `low` variant that model does not have, and the child died with
 * `error: Variant unavailable for opencode/hy4-flash-free: low`. Each leg is a different model,
 * so each needs its own resolution — and the level printed, the variant declared and the model
 * string must all come from that one per-leg resolution.
 */
export function clampLegEfforts(legs: RouteLeg[], catalog: ModelCatalog): RouteLeg[] {
	return legs.map((leg) => {
		if (!leg.effort) return leg;
		const settled = settledEffort(`${leg.provider}/${leg.model}`, leg.effort, catalog);
		return settled && settled !== leg.effort ? { ...leg, effort: settled } : leg;
	});
}

/**
 * The opencode variant for a settled effort: only when there is a raw value to send.
 *
 * `off` (and any mapping to `null`) emits NO variant and therefore no `#suffix` — a suffix
 * against an undeclared variant is a guaranteed `provider.no-route`.
 *
 * The `opencode-go` gateway is excluded entirely (measured 2026-12-13, `opencode_delegate`
 * role=scout, child exit 1): a declared `{reasoningEffort}` variant is rejected there with
 * `unknown parameter reasoningEffort` (muse-ember-1.1-free) and `reasoningEffort: requires a
 * native Responses target; portable routing requires the full conversation in input`
 * (deepseek-v4.1-flash) — the gateway speaks chat-completions transport (pi catalog
 * `api: "openai-completions"`), which has no such field. So no variant is declared and no
 * `#suffix` appended for `opencode-go`; the effort falls back to the provider default. The
 * settled level is still reported on the plan (`plan.thinking`) — only the variant
 * declaration is dropped. No other provider is gated: `opencode` has no such evidence (its
 * deepseek control failed on availability, not on the variant).
 */
export function variantForEffort(
	resolution: EffortResolution | undefined,
	providerId?: string,
): { id: string; effort: string } | undefined {
	if (providerId === "opencode-go") return undefined;
	if (!resolution || resolution.raw === null) return undefined;
	return { id: resolution.raw, effort: resolution.raw };
}

/**
 * The `#variant` a run may append — only one its generated child config DECLARES.
 *
 * `planRoleRun` is the only path that writes `providers.<provider>.models.<id>.variants`, and it
 * also puts that id on the plan; `buildChildConfig` (the roleless leg) declares nothing at all.
 * So a caller takes the suffix from here, never from the effort level it asked for: `low` on a
 * model whose map says `low: null` has a settled level and NO variant, and `#low` against an
 * undeclared variant is the same guaranteed `provider.no-route` — which is what the routing
 * `delegate` tool used to hit by appending `decision.effort` on the roleless leg.
 */
export function declaredRunVariant(plan: RoleRunPlan | undefined): string | undefined {
	return plan?.variant;
}

/** Permission rule as opencode's `Permission.Rule` expects it. */
export interface PermissionRule {
	action: string;
	resource: string;
	effect: "allow" | "deny";
}

/**
 * The name the bridge writes for the PetBox server in `mcp.servers`.
 *
 * It is also the prefix of every permission ACTION the server's tools become, so the config key
 * and the ruleset cannot drift apart.
 */
export const PETBOX_MCP_SERVER_NAME = "petbox";

/**
 * The one rule that grants the PetBox server's whole tool surface: `petbox_*`.
 *
 * MEASURED LIVE (opencode 2.4.2, `live-mcp.test.ts`): the ACTION position of a rule is glob
 * matched exactly like the resource — a rule `{action: "petbox_*", resource: "*", effect:
 * "allow"}` makes the tool `petbox_whoami` reachable and callable, with the catch-all `*` deny
 * still first in the ruleset. So one rule covers the server without widening to an action `*`,
 * which would hand the child everything opencode can express. Verified, not assumed: the
 * explicit-enumeration fallback was not needed.
 */
export const PETBOX_MCP_ACTION = `${PETBOX_MCP_SERVER_NAME}_*`;

/** A role's `disallowed_tools` read as a veto over the PetBox MCP space. */
export interface McpVeto {
	/** True when the role vetoes the whole server, so no grant is emitted at all. */
	space: boolean;
	/** Individual tools the role vetoes, by their bare MCP name (`whoami`). */
	tools: string[];
}

/** The spellings a role can use to veto the server as a whole. */
const MCP_SPACE_VETOES: ReadonlySet<string> = new Set([
	PETBOX_MCP_SERVER_NAME,
	PETBOX_MCP_ACTION,
	`mcp__${PETBOX_MCP_SERVER_NAME}`,
	`mcp__${PETBOX_MCP_SERVER_NAME}__*`,
]);

/**
 * Read `disallowed_tools` as a veto over the PetBox MCP grant — the role stays the ceiling.
 *
 * Two granularities, because a role file can only name what pi itself could name:
 * - the whole server (`petbox`, `petbox_*`, `mcp__petbox`, `mcp__petbox__*`) — no grant at all;
 * - one tool (`mcp__petbox__whoami`, `petbox_whoami`) — the grant is emitted, then that tool's
 *   action is denied AFTER it, so the later rule wins (measured ordering: last match wins).
 */
export function petboxMcpVeto(role: RoleDefinition): McpVeto {
	const veto: McpVeto = { space: false, tools: [] };
	for (const raw of role.disallowedTools) {
		const tool = raw.trim().toLowerCase();
		if (!tool) continue;
		if (MCP_SPACE_VETOES.has(tool)) {
			veto.space = true;
			continue;
		}
		const bare = tool.startsWith(`mcp__${PETBOX_MCP_SERVER_NAME}__`)
			? tool.slice(`mcp__${PETBOX_MCP_SERVER_NAME}__`.length)
			: tool.startsWith(`${PETBOX_MCP_SERVER_NAME}_`)
				? tool.slice(PETBOX_MCP_SERVER_NAME.length + 1)
				: undefined;
		if (bare) veto.tools.push(bare);
	}
	return veto;
}

/** One `.mcp.json` header value after translation, and the variables it needs. */
export interface HeaderExpansion {
	/** The value to write into the child config — opencode `{env:VAR}` references, never a secret. */
	value: string;
	/** Names of the referenced variables this process does not define, in order of appearance. */
	missing: string[];
}

/** `${VAR}` as `.mcp.json` spells an environment reference. */
const MCP_ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** opencode's own reference syntax — the one it substitutes (`ConfigVariable.substitute`). */
const OPENCODE_ENV_REFERENCE = /\{env:[^}]+\}/;

/**
 * Translate a `.mcp.json` header value into the form the CHILD can expand.
 *
 * THE DEFECT THIS FIXES (measured): opencode does not expand `${VAR}` in MCP config values — a
 * child sent `X-Api-Key: ${PETBOX_API_KEY}` verbatim and the server answered 401. It DOES expand
 * `{env:VAR}` (`ConfigVariable.substitute` replaces `\{env:([^}]+)\}` with the child's own
 * environment value, `""` when unset). So the bridge rewrites the reference and never reads or
 * writes the secret: it stays in the environment, where the child can reach it and a config file
 * on disk cannot leak it.
 *
 * Nothing is embedded, because nothing needs to be: every `${VAR}` becomes a reference. A value
 * that carries no placeholder is passed through untouched.
 */
export function expandHeaderValue(
	value: string,
	env: Record<string, string | undefined> = process.env,
): HeaderExpansion {
	const missing: string[] = [];
	if (OPENCODE_ENV_REFERENCE.test(value)) return { value, missing };
	const translated = value.replace(MCP_ENV_PLACEHOLDER, (_match, name: string) => {
		const defined = env[name];
		if (defined === undefined || defined === "") missing.push(name);
		return `{env:${name}}`;
	});
	return { value: translated, missing: [...new Set(missing)] };
}

/**
 * WHAT AN OPENCODE CHILD CAN EXPRESS — the single source of truth for tool parity.
 *
 * Keys are pi tool names as role files spell them; values name the opencode permission ACTION
 * they become (opencode's own `Permission.Rule` action strings, measured against its config
 * schema and verified live) or why there is no equivalent at all.
 *
 * Three honest notes, because the silences are what hurt:
 * - `find`/`ls` both collapse to opencode's `glob`: opencode has no separate list tool.
 * - web tools (`websearch`, `fetch_content`, …) become `websearch` + `webfetch`, and the
 *   `websearch.provider` block is only emitted when the role declares one of them.
 * - MCP tool names and pi extension tools have NO action: an opencode child reaches MCP only
 *   through `mcp: true` (the whole PetBox server), never per-tool.
 */
export const EXPRESSIBLE_TOOLS: Readonly<
	Record<string, { action?: string | string[]; note?: string }>
> = {
	read: { action: "read" },
	grep: { action: "grep" },
	find: { action: "glob" },
	ls: { action: "glob" },
	glob: { action: "glob" },
	edit: { action: "edit" },
	write: { action: "edit", note: "opencode normalises write to edit" },
	notebook_edit: { action: "edit" },
	bash: { action: "shell" },
	powershell: { action: "shell" },
	shell: { action: "shell" },
	websearch: { action: ["websearch", "webfetch"] },
	web_search: { action: ["websearch", "webfetch"] },
	webfetch: { action: ["websearch", "webfetch"] },
	web_fetch: { action: ["websearch", "webfetch"] },
	fetch: { action: ["websearch", "webfetch"] },
	fetch_content: { action: ["websearch", "webfetch"] },
	web_enable: { action: ["websearch", "webfetch"] },
	subagent: { action: "subagent" },
	task: { action: "subagent" },
};

/** A declared capability the child cannot have, and why. */
export interface ParityLoss {
	tool: string;
	reason: string;
	/** `warn` = the role loses a capability; `block` = the child would have nothing left. */
	severity: "warn" | "block";
}

/** Why a tool has no opencode equivalent. Anything not listed here is reported generically. */
const UNEXPRESSIBLE_REASONS: Readonly<Record<string, string>> = {
	codemode:
		"codemode is a pi-side tool surface (it can call MCP tools); opencode has no equivalent, so the child loses " +
		"MCP access it had on the pi side — pass mcp: true to give it the PetBox server instead",
	pwsh: "pwsh is the pi extension that re-registers the PowerShell tool; opencode exposes one shell, declared as `powershell`",
};

/**
 * Declared tools minus expressible ones.
 *
 * WARN, never refuse, for `codemode` and the other pi-only surfaces: every vendored role
 * declares `codemode`, so refusing would make delegation impossible for all of them — and the
 * capability it stands in for (MCP reach) is recoverable at call time with `mcp: true`. The one
 * case that IS a block is a role whose entire tool list is unexpressible: the child would start
 * with no tools at all and the caller would read its "I cannot do that" as a task failure.
 */
export function analyzeToolParity(role: RoleDefinition): ParityLoss[] {
	const denied = new Set(role.disallowedTools.map((tool) => tool.trim().toLowerCase()));
	const declared = role.tools.map((tool) => tool.trim().toLowerCase()).filter((tool) => tool.length > 0 && !denied.has(tool));
	if (declared.length === 0) return [];

	const losses: ParityLoss[] = [];
	let expressible = 0;
	for (const tool of declared) {
		if (EXPRESSIBLE_TOOLS[tool]) {
			expressible += 1;
			continue;
		}
		losses.push({
			tool,
			reason:
				UNEXPRESSIBLE_REASONS[tool] ??
				(tool.startsWith("mcp__")
					? "per-tool MCP access is not expressible; the child reaches MCP only as the whole PetBox server (mcp: true)"
					: "no opencode permission action corresponds to this tool (pi extension, skill tool, or an MCP tool name)"),
			severity: "warn",
		});
	}

	if (expressible === 0 && losses.length > 0) {
		for (const loss of losses) loss.severity = "block";
	}
	return losses;
}

/** One line per loss, for the tool result — the silent-degradation antidote. */
export function describeParityLosses(losses: ParityLoss[]): string[] {
	return losses.map(
		(loss) => `${loss.severity === "block" ? "BLOCK" : "parity"}: ${loss.tool} — ${loss.reason}`,
	);
}

/** pi tool names that write files. */
const WRITE_TOOLS = new Set(["edit", "write", "notebook_edit"]);
/** pi tool names that run shell commands. */
const SHELL_TOOLS = new Set(["bash", "powershell", "pwsh", "shell"]);
/** pi tool names that reach the web. */
const WEB_TOOLS = new Set(["websearch", "web_search", "webfetch", "web_fetch", "fetch", "fetch_content", "web_enable"]);

export interface RoleConfigOptions {
	/** Resolved model (`provider/model`); a caller's override already won over the role's. */
	model: string;
	/** Resolved pi thinking level; the role's value unless the caller overrode it. */
	thinking?: string;
	allowWrite?: boolean;
	allowShell?: boolean;
	/** Lift the subagent deny. Off by default: a delegated child must not spawn its own. */
	allowSubagent?: boolean;
	/** The production PetBox MCP server — included ONLY when the caller opted in. */
	mcpServer?: { url: string; headers?: Record<string, string> };
	/** pi's model catalog; read from disk when omitted (tests pass a fake one). */
	catalog?: ModelCatalog;
}

/**
 * The permission ruleset for a role: catch-all deny first, then exactly the role's declared
 * capabilities. A capability the role does NOT declare stays denied whatever the caller asks
 * for, and one it declares but the caller forbids (write/shell/subagent) stays denied too —
 * the role is a ceiling, the flags are the caller's consent.
 */
export function rulesForRole(role: RoleDefinition, options: RoleConfigOptions): PermissionRule[] {
	const denied = new Set(role.disallowedTools.map((tool) => tool.trim().toLowerCase()));
	const tools = new Set(role.tools.map((tool) => tool.trim().toLowerCase()));
	const allowed = (tool: string) => tools.has(tool) && !denied.has(tool);

	const rules: PermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }];
	const allow = (action: string) => rules.push({ action, resource: "*", effect: "allow" });
	const deny = (action: string) => rules.push({ action, resource: "*", effect: "deny" });

	// Each opencode action is derived from the pi tools that need it, so a `disallowed_tools`
	// veto removes exactly the capability it names instead of the whole read surface.
	const readSurface: Array<[string, boolean]> = [
		["read", allowed("read")],
		["glob", ["find", "ls", "glob"].some(allowed)],
		["grep", allowed("grep")],
	];
	for (const [action, can] of readSurface) {
		if (can) allow(action);
		else deny(action);
	}

	// `edit` covers writing too: measured, an agent denied `edit` reports no write tool.
	if ([...WRITE_TOOLS].some(allowed) && options.allowWrite) allow("edit");
	else deny("edit");

	if ([...SHELL_TOOLS].some(allowed) && options.allowShell) allow("shell");
	else deny("shell");

	// Subagent has TWO declaration forms in a pi role: the `subagent`/`task` tool in `tools:`,
	// and an `allowed_subagents` roster (worker and oracle declare `scout` and name no subagent
	// tool). Either declares it; `disallowed_tools` still vetoes it, and the caller's flag is
	// consent, never a grant — the same ceiling write/shell get.
	const declaresSubagent =
		allowed("subagent") || allowed("task") || (role.allowedSubagents.length > 0 && !denied.has("subagent"));
	if (declaresSubagent && options.allowSubagent) allow("subagent");
	else deny("subagent");

	if (isWebRole(role)) {
		allow("websearch");
		allow("webfetch");
	} else {
		deny("websearch");
		deny("webfetch");
	}

	// The PetBox MCP surface — ONLY when the caller asked for it (`mcp: true`). The action is
	// `<server>_<tool>` and the action position is glob matched (see PETBOX_MCP_ACTION), so this
	// one rule grants the server and nothing else; it is appended after the catch-all deny like
	// every other allow, and the role's `disallowed_tools` still vetoes it.
	if (options.mcpServer) {
		const veto = petboxMcpVeto(role);
		if (!veto.space) {
			allow(PETBOX_MCP_ACTION);
			// After the grant, so the role's veto wins: measured ordering is last-match-wins.
			for (const tool of veto.tools) deny(`${PETBOX_MCP_SERVER_NAME}_${tool}`);
		}
	}
	return rules;
}

/** True when the role declares any tool that reaches the web. */
export function isWebRole(role: RoleDefinition): boolean {
	const denied = new Set(role.disallowedTools.map((tool) => tool.trim().toLowerCase()));
	return role.tools.some((tool) => WEB_TOOLS.has(tool.trim().toLowerCase()) && !denied.has(tool.trim().toLowerCase()));
}

/**
 * Providers the standalone CLI cannot authenticate.
 *
 * Measured: `opencode-go/hy4-flash-free` is a pi-side subscription pin; the CLI's own credential
 * store does not hold it, so a child started with that model dies during the handshake with
 * `Header 'Authorization' has invalid value` — 0 tokens, exit 1, no useful explanation. A role
 * file pinning such a provider is therefore a trap for a caller who passed no `model`.
 */
export const UNAUTHENTICATED_PROVIDERS: ReadonlySet<string> = new Set(["opencode-go"]);

/** The model used when neither the caller nor the role names one. */
const FALLBACK_MODEL = "opencode/deepseek-v4.1-flash-free";

/**
 * Which model a role run uses, and a clear failure when the role's own pin is unusable.
 *
 * A caller's `model` always wins — it is the escape hatch and it is honest: nothing here tries
 * to authenticate or to substitute a provider silently.
 */
export function resolveRoleModel(
	role: RoleDefinition,
	explicitModel?: string,
	defaultModel: string = FALLBACK_MODEL,
): string {
	const explicit = explicitModel?.trim();
	if (explicit) return explicit;
	const fromRole = role.model?.trim();
	if (!fromRole) return defaultModel;
	const provider = fromRole.split("/")[0];
	if (UNAUTHENTICATED_PROVIDERS.has(provider)) {
		throw new Error(
			`opencode_delegate: role ${JSON.stringify(role.name)} pins model ${JSON.stringify(fromRole)}, but that ` +
				`provider (${provider}) cannot be authenticated by the standalone opencode CLI — its credential ` +
				"store does not hold that key, so the run dies with `Header 'Authorization' has invalid value` " +
				"and 0 tokens. Pass an explicit model the CLI can use, e.g. " +
				'model: "opencode/hy4-flash-free".',
		);
	}
	return fromRole;
}

/** What a role run resolves to: the child agent name, model, variant and config. */
export interface RoleRunPlan {
	/** Declared capabilities the child cannot have (see `analyzeToolParity`). */
	parity: ParityLoss[];
	/** ALWAYS the role name — `index.ts` passes this as `runOpencode`'s `agent` (`--agent <name>`). */
	agent: string;
	model: string;
	thinking?: string;
	variant?: string;
	config: Record<string, unknown>;
}

export interface RoleRunOptions {
	model?: string;
	thinking?: string;
	allowWrite?: boolean;
	allowShell?: boolean;
	allowSubagent?: boolean;
	mcpServer?: { url: string; headers?: Record<string, string> };
	defaultModel?: string;
	/** pi's model catalog; read from disk when omitted. Callers pass the live-augmented one. */
	catalog?: ModelCatalog;
}

/**
 * Resolve a role run in one place, so the config, the model and `--agent` cannot disagree.
 *
 * The per-agent permissions are only reachable through `--agent <role>`; without that flag the
 * child would fall back to opencode's default `build` agent, which is allow-all. The top-level
 * backstop in `buildRoleConfig` is what makes that fallback refuse writes and shell instead of
 * silently granting everything.
 */
export function planRoleRun(role: RoleDefinition, options: RoleRunOptions = {}): RoleRunPlan {
	const model = resolveRoleModel(role, options.model, options.defaultModel);
	const catalog = options.catalog ?? readModelCatalog();
	// The level pi would SETTLE on is what the caller is told ran; the request may be unsupported.
	const resolution = resolveEffort(options.thinking ?? role.thinking, modelEntryFor(model, catalog));
	const thinking = resolution?.level;
	// Provider from the resolved model string. `model` is validated `provider/model` by
	// buildRoleConfig below, which re-derives the variant with the parsed providerId.
	const variant = variantForEffort(resolution, model.split("/")[0])?.id;
	const config = buildRoleConfig(role, {
		model,
		thinking,
		catalog,
		allowWrite: options.allowWrite,
		allowShell: options.allowShell,
		allowSubagent: options.allowSubagent,
		mcpServer: options.mcpServer,
	});
	const plan: RoleRunPlan = { agent: role.name, model, config, parity: analyzeToolParity(role) };
	if (thinking !== undefined) plan.thinking = thinking;
	if (variant !== undefined) plan.variant = variant;
	return plan;
}

/**
 * The object-form mirror of a ruleset, for the TOP-LEVEL `permission` key.
 *
 * Same rules, different shape: opencode's top-level `permission` is the deprecated-but-working
 * object form (measured: global `{"*":"deny", read/glob/grep:"allow"}` with an agent allow list
 * still read `ALPHA-42` and still refused a write), while `agents.<name>.permissions` is the
 * ruleset array. Key order is preserved, so the catch-all deny stays first.
 */
export function permissionBackstop(
	rules: PermissionRule[],
	omit: readonly string[] = [],
): Record<string, "allow" | "deny"> {
	const backstop: Record<string, "allow" | "deny"> = {};
	for (const rule of rules) {
		if (omit.includes(rule.action)) continue;
		backstop[rule.action] = rule.effect;
	}
	return backstop;
}

/**
 * Guard the `role` / `agent` parameter pair before anything is spawned.
 *
 * The trap this exists for: `agent: "scout"` instead of `role: "scout"`. The no-role config
 * defines no `agents` block, so `--agent scout` reaches a CLI that has never heard of it and
 * the run dies with `Agent not found: "scout"` — 0 tokens, exit 1 — and the calling model
 * then INVENTED an explanation ("opencode's registry has no scout role") because nothing in
 * the message pointed at the parameter it got wrong.
 *
 * Two rules, both explicit:
 * - with `role`, `agent` must be absent or equal to the role name (the role IS the agent);
 * - without `role`, `agent` must name an agent the generated config actually defines — which
 *   it never does, so in practice: use `role`.
 * An installed role file is deliberately NOT auto-upgraded to a role: guessing what the caller
 * meant is how a read-only role call becomes a silent write-capable one.
 */
export function assertAgentParameters(
	roleName: string | undefined,
	agent: string | undefined,
	config: Record<string, unknown>,
): void {
	if (roleName !== undefined && agent !== undefined && agent !== roleName) {
		throw new Error(
			`opencode_delegate: role ${JSON.stringify(roleName)} and agent ${JSON.stringify(agent)} disagree. ` +
				"A role run selects --agent <role> and derives that agent's system prompt and permissions from " +
				"the role file, so the two must match. Pass only role (the usual case) or make agent equal it.",
		);
	}
	if (agent === undefined) return;

	const agents = config.agents;
	const defined = agents && typeof agents === "object" && !Array.isArray(agents) && Object.prototype.hasOwnProperty.call(agents, agent);
	if (defined) return;

	throw new Error(
		`opencode_delegate: agent ${JSON.stringify(agent)} is not defined in the generated child config, so the ` +
			`run would fail with \`Agent not found: "${agent}"\` (0 tokens, exit 1). The \`agent\` parameter ` +
			"selects an agent the config defines; to delegate as a pi role, use " +
			`role: "${agent}" — it is derived from ~/.pi/agent/agents/${agent}.md — instead of agent.`,
	);
}

/**
 * Parameters that only mean something alongside `role`.
 *
 * `mcp` and `allowSubagent` shape the ROLE-derived config (`agents.<role>.permissions`, the
 * PetBox server block). Without a role there is no agent to grant them to, and the earlier
 * code simply dropped them — the child ran disconnected and the caller's answer quietly lacked
 * board access. Silently ignoring a permission-shaped flag is the failure mode this forbids.
 *
 * `variant` is the same class of mistake with a worse symptom: a `#variant` suffix is only
 * resolvable against a `providers.<provider>.models.<id>.variants` declaration, and ONLY the
 * role path writes one (derived from the role's thinking level — see `variantForEffort`). The
 * no-role config declares none, so appending the suffix there dies inside the provider's model
 * resolution with `provider.no-route`, naming the PROVIDER instead of the parameter that was
 * wrong. Rejected here, where the parameter and its fix can be named.
 *
 * An EMPTY STRING is rejected too. It used to pass through as "nothing to append", but the
 * schema says `variant` is always rejected, and a parameter that is silently dropped for one
 * spelling and refused for the next is exactly the guessing this guard exists to stop.
 */
export function assertRoleOnlyFlags(
	roleName: string | undefined,
	flags: { mcp?: boolean; allowSubagent?: boolean; variant?: string },
): void {
	if (roleName !== undefined) return;
	if (flags.variant !== undefined) {
		throw new Error(
			`opencode_delegate: \`variant: ${JSON.stringify(flags.variant)}\` needs a role that declares it. ` +
				"A `#variant` suffix is only selectable when the child config declares " +
				"\`providers.<provider>.models.<id>.variants\`, and only the role path writes that block — " +
				"from the role's thinking level. Without `role` nothing is declared, so the run would die in " +
				"model resolution with `provider.no-route`, naming the provider instead of this parameter. " +
				"Pass `role` (and `thinking` to choose the level) or drop `variant`.",
		);
	}
	const misused: string[] = [];
	if (flags.mcp === true) misused.push("mcp");
	if (flags.allowSubagent === true) misused.push("allowSubagent");
	if (misused.length === 0) return;
	throw new Error(
		`opencode_delegate: ${misused.map((flag) => `\`${flag}: true\``).join(" and ")} only applies together with ` +
			"`role` — these flags shape a role-derived config (an agent's permissions and the PetBox " +
			"server block), and without a role there is no agent to apply them to. Pass `role` as well, " +
			"or drop the flag.",
	);
}

/**
 * The role config for one delegated role.
 *
 * `instructions` is deliberately empty: the role body replaces the prompt (measured), and
 * ambient instruction files would re-introduce exactly the project context the role was
 * written to narrow down.
 */
export function buildRoleConfig(role: RoleDefinition, options: RoleConfigOptions): Record<string, unknown> {
	// The `#variant` suffix and the `providers…variants` declaration have to agree: a suffix
	// with nothing declared against it is a guaranteed `provider.no-route`. Both therefore hang
	// off a well-formed `provider/model`, and a malformed pin (a frontmatter `model:
	// hy4-flash-free`) is rejected HERE, where the role file and its offending line are known.
	const modelMatch = /^([^/#]+)\/([^#]+)$/.exec(options.model);
	if (!modelMatch) {
		const origin =
			options.model === role.model && role.modelLine
				? ` from ${role.sourcePath} (${role.modelLine})`
				: " (passed as the model parameter)";
		throw new Error(
			`opencode_delegate: model ${JSON.stringify(options.model)}${origin} is not "provider/model", ` +
				"so no variant can be declared or selected for it — use e.g. " +
				'"opencode/hy4-flash-free".',
		);
	}
	const [, providerId, modelId] = modelMatch;
	const catalog = options.catalog ?? readModelCatalog();
	const entry = findModelEntry(catalog, providerId, modelId);
	if (!entry) {
		// Same message shape as the pi-leg gate, so one defect reads the same wherever it is hit.
		throw new Error(
			`opencode_delegate: model ${JSON.stringify(options.model)} is not in pi's model catalog (` +
				`${catalog.sources.join(", ") || "no catalog file readable"}) — its thinking levels are unknown, ` +
				"so no effort can be derived or clamped for it.",
		);
	}
	const variant = variantForEffort(resolveEffort(options.thinking, entry), providerId);
	const permissions = rulesForRole(role, options);
	const config: Record<string, unknown> = {
		$schema: "https://opencode.ai/config.json",
		model: variant ? `${options.model}#${variant.id}` : options.model,
		// Backstop for the one thing the per-agent ruleset cannot cover: if `--agent <role>` is
		// ever missing from the argv, the child falls back to opencode's default `build` agent,
		// which is allow-all. This top-level deny-all is what keeps that fallback read-only — which
		// is why the MCP grant is deliberately NOT mirrored into it: in that fallback the board
		// tools must stay behind the deny-all, not ride the caller's consent into an agent whose
		// identity the role was never consulted for.
		permission: permissionBackstop(permissions, [PETBOX_MCP_ACTION]),
		instructions: [],
		agents: {
			[role.name]: {
				description: role.description ?? `pi role ${role.name}`,
				system: role.system,
				permissions,
			},
		},
	};

	if (variant) {
		// Only the level actually used is declared — a catalogue of unused levels is config
		// nobody reads, and opencode resolves `#id` against this list.
		config.providers = {
			[providerId]: {
				models: {
					[modelId]: {
						variants: [{ id: variant.id, body: { reasoningEffort: variant.effort } }],
					},
				},
			},
		};
	}

	if (isWebRole(role)) config.websearch = { provider: "exa" };

	if (options.mcpServer) {
		const server: Record<string, unknown> = { type: "remote", url: options.mcpServer.url };
		if (options.mcpServer.headers && Object.keys(options.mcpServer.headers).length > 0) {
			server.headers = expandMcpHeaders(options.mcpServer.headers);
		}
		config.mcp = { servers: { [PETBOX_MCP_SERVER_NAME]: server } };
	}

	return config;
}

/**
 * Every header of the copied server, translated to opencode's `{env:VAR}` form.
 *
 * A variable the environment does not define is a WARNING, never a failure and never a value:
 * opencode substitutes `{env:VAR}` with an empty string, so the child authenticates with nothing
 * and the server answers 401 — the caller needs to know which variable to set, and nothing here
 * may print a secret. A `${...}` this cannot translate (an expression, not a variable name) is
 * named by header only, since opencode would otherwise send it literally.
 */
export function expandMcpHeaders(headers: Record<string, string>): Record<string, string> {
	const expanded: Record<string, string> = {};
	for (const [name, raw] of Object.entries(headers)) {
		const { value, missing } = expandHeaderValue(raw);
		expanded[name] = value;
		for (const variable of missing) {
			console.warn(
				`opencode_delegate: mcp: true — header ${name} of ${PETBOX_MCP_SERVER_NAME} references ${variable}, ` +
					`which is not set in this environment. opencode expands {env:${variable}} to an empty string, so ` +
					`the server will answer 401. Set ${variable} and retry (its value is never written to the child config).`,
			);
		}
		if (value.includes("${")) {
			console.warn(
				`opencode_delegate: mcp: true — header ${name} of ${PETBOX_MCP_SERVER_NAME} still contains a ` +
					"`${`-expression after translation, which opencode does not expand: it will be sent literally and " +
					"the server will answer 401. Write a plain ${VARIABLE} reference in .mcp.json instead.",
			);
		}
	}
	return expanded;
}

/**
 * The production PetBox MCP server, read from the project's `.mcp.json`.
 *
 * Only a caller that asks for it (`mcp: true`) gets this; the default stays disconnected so
 * a delegated child cannot touch the live task boards. The headers usually carry a token and
 * are never logged. They are returned as `.mcp.json` spells them (`${VAR}`); the translation to
 * the form the child expands happens in `buildRoleConfig`, at the point of writing the config.
 */
export function loadPetboxMcpServer(cwd: string): { url: string; headers?: Record<string, string> } {
	const configPath = path.join(cwd, ".mcp.json");
	if (!existsSync(configPath)) {
		throw new Error(`opencode_delegate: mcp: true needs ${configPath}, which does not exist`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (err) {
		throw new Error(`opencode_delegate: ${configPath} is not valid JSON: ${(err as Error).message}`);
	}
	const servers = (parsed as { mcpServers?: Record<string, unknown> } | null)?.mcpServers;
	const petbox = servers?.petbox as { url?: unknown; headers?: unknown } | undefined;
	if (typeof petbox?.url !== "string") {
		throw new Error(`opencode_delegate: ${configPath} has no mcpServers.petbox.url`);
	}
	const headers: Record<string, string> = {};
	if (petbox.headers && typeof petbox.headers === "object") {
		for (const [key, value] of Object.entries(petbox.headers as Record<string, unknown>)) {
			if (typeof value === "string") headers[key] = value;
		}
	}
	return Object.keys(headers).length > 0 ? { url: petbox.url, headers } : { url: petbox.url };
}
