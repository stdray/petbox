/**
 * Role → opencode config.
 *
 * Two kinds of fixture here, deliberately:
 * - the real installed role files (`~/.pi/agent/agents/*.md`) prove the parser reads what pi
 *   actually ships, and are skipped (loudly) when this machine has none;
 * - the repo's own copies (`tools/pi/agents/*.md`) are deterministic, so the tool→permission
 *   mapping is tested without depending on a deploy having happened.
 *
 * Measured against opencode 2.3.2, which is why the shapes asserted here are the ones they
 * are: `agents.<name>.system` replaces the base prompt, `agents.<name>.permissions` is an
 * ARRAY of rules (the object form is silently ignored on an agent), and the catch-all rule
 * has to come first.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
	analyzeToolParity,
	assertAgentParameters,
	describeParityLosses,
	EXPRESSIBLE_TOOLS,
	assertRoleOnlyFlags,
	buildRoleConfig,
	clampLegEfforts,
	declaredRunVariant,
	expandHeaderValue,
	loadPetboxMcpServer,
	loadRole,
	parseRoleFile,
	permissionBackstop,
	PETBOX_MCP_ACTION,
	petboxMcpVeto,
	planRoleRun,
	resolveRoleModel,
	roleDirectories,
	rulesForRole,
	PI_THINKING_LEVELS,
	resolveEffort,
	settledEffort,
	supportedThinkingLevels,
	variantForEffort,
	type RoleDefinition,
} from "../../extensions/opencode-bridge/role-config.ts";
import { buildChildConfig, buildInvocation, modelArgument } from "../../extensions/opencode-bridge/delegate.ts";
import { findModelEntry, readModelCatalog, type ModelCatalog } from "../../extensions/opencode-bridge/route.ts";

const REPO_AGENTS = path.resolve(import.meta.dirname, "../../agents");

function repoRole(name: string): RoleDefinition {
	const file = path.join(REPO_AGENTS, `${name}.md`);
	return parseRoleFile(readFileSync(file, "utf8"), file);
}

function installedRole(name: string): RoleDefinition | undefined {
	try {
		return loadRole(name);
	} catch {
		return undefined;
	}
}


/** A fake pi catalog: the models these tests name, with the level maps that matter. */
function testCatalog(): ModelCatalog {
	const entries = [
		{ provider: "opencode", model: "hy4-flash-free", reasoning: true, thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high" } },
		{ provider: "opencode-go", model: "hy4-flash-free", reasoning: true, thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high" } },
		{ provider: "opencode-go", model: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high" } },
		{ provider: "p", model: "x", reasoning: true },
		{ provider: "opencode", model: "deepseek-flash", reasoning: true, thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" } },
		{ provider: "opencode", model: "stops-at-high", reasoning: true, thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } },
		{ provider: "opencode", model: "all-null", reasoning: true, thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } },
		{ provider: "opencode", model: "no-reasoning", reasoning: false },
		// The real hy4 map: only `off` and `high` exist — this is what killed
		// `delegate(role=scout, model=opencode/hy4-flash-free)` with "Variant unavailable … low".
		{ provider: "opencode", model: "hy4-quota-free", reasoning: true, thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high" } },
	];
	return {
		known: new Set(entries.map((e) => `${e.provider}/${e.model}`.toLowerCase())),
		entries: new Map(entries.map((e) => [`${e.provider}/${e.model}`.toLowerCase(), e])),
		sources: ["<test catalog>"],
	};
}

const CATALOG = testCatalog();

interface RoleConfig {
	model: string;
	permission?: Record<string, string>;
	instructions: string[];
	agents: Record<string, { system: string; description?: string; permissions: Array<{ action: string; resource: string; effect: string }> }>;
	providers?: Record<string, { models: Record<string, { variants: Array<{ id: string; body?: Record<string, unknown> }> }> }>;
	websearch?: { provider: string };
	mcp?: { servers: Record<string, { type: string; url: string; headers?: Record<string, string> }> };
}

function asConfig(value: Record<string, unknown>): RoleConfig {
	return value as unknown as RoleConfig;
}

function effectOf(config: RoleConfig, agent: string, action: string): string | undefined {
	return config.agents[agent]?.permissions?.find((rule) => rule.action === action)?.effect;
}

test("parses a real installed role file into a config", () => {
	const role = installedRole("scout");
	if (!role) {
		console.log(`[role] no installed scout.md; searched ${roleDirectories().join(", ")}`);
		return;
	}
	assert.equal(role.name, "scout");
	assert.match(role.system, /^You are `scout`/, "the body is the system prompt");
	assert.ok(role.tools.includes("read"));
	assert.ok(role.tools.includes("bash"));
	assert.ok(role.tools.length > 5, "comma-separated tool list parsed");
	assert.ok(role.thinking, "thinking level parsed");
	assert.equal(role.skills.length > 0, true);
	assert.equal("prompt_mode" in role, false, "unknown frontmatter keys are ignored");

	const config = asConfig(buildRoleConfig(role, { catalog: CATALOG, model: "opencode/hy4-flash-free", thinking: role.thinking }));
	assert.equal(config.agents.scout.system, role.system);
	assert.equal(
		config.model,
		`opencode/hy4-flash-free#${role.thinking}`,
		"the role's thinking level becomes the model variant",
	);
	assert.deepEqual(config.instructions, [], "instructions stay empty: the role body replaces the prompt");
});

test("a read-only role gets read tools and nothing else", () => {
	const scout = repoRole("scout");
	const config = asConfig(buildRoleConfig(scout, { catalog: CATALOG, model: "opencode/hy4-flash-free" }));
	const rules = config.agents.scout.permissions;

	assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" }, "the catch-all must come first");
	for (const action of ["read", "glob", "grep"]) assert.equal(effectOf(config, "scout", action), "allow");
	for (const action of ["edit", "shell", "subagent", "websearch"]) {
		assert.equal(effectOf(config, "scout", action), "deny", `${action} must stay denied`);
	}
	// scout declares bash/powershell, but the caller did not pass allowShell.
	assert.equal(scout.tools.includes("bash"), true);
});

test("a writer role only writes when the caller allows it", () => {
	const worker = repoRole("worker");
	assert.ok(worker.tools.includes("edit") && worker.tools.includes("write"));

	const denied = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "opencode/hy4-flash-free" }));
	assert.equal(effectOf(denied, "worker", "edit"), "deny", "the role is a ceiling, not a grant");
	assert.equal(effectOf(denied, "worker", "shell"), "deny");

	const allowed = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "opencode/hy4-flash-free", allowWrite: true }));
	assert.equal(effectOf(allowed, "worker", "edit"), "allow");
	assert.equal(effectOf(allowed, "worker", "shell"), "deny", "allowing writes must not allow shell");

	const shell = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "opencode/hy4-flash-free", allowShell: true }));
	assert.equal(effectOf(shell, "worker", "shell"), "allow");
	assert.equal(effectOf(shell, "worker", "edit"), "deny");

	assert.equal(effectOf(allowed, "worker", "subagent"), "deny", "subagents need their own flag");
	const withSub = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "p/x", allowSubagent: true }));
	assert.equal(effectOf(withSub, "worker", "subagent"), "allow");
});

test("subagent is the role's ceiling: the caller's flag cannot cancel a role that denies it", () => {
	// The bug this pins: `allowSubagent` alone granted the action, and `allowed_subagents` — the
	// key worker/oracle use to declare a roster — was parsed nowhere.
	const reviewer = repoRole("reviewer");
	assert.equal(reviewer.allowedSubagents.length, 0, "reviewer declares no subagents");
	const reviewerAsked = asConfig(buildRoleConfig(reviewer, { catalog: CATALOG, model: "p/x", allowSubagent: true }));
	assert.equal(effectOf(reviewerAsked, "reviewer", "subagent"), "deny", "a flag is consent, never a grant");

	const worker = repoRole("worker");
	assert.deepEqual(worker.allowedSubagents, ["scout"], "allowed_subagents is parsed, not dead");
	const workerSilent = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "p/x" }));
	assert.equal(effectOf(workerSilent, "worker", "subagent"), "deny", "consent is still required");
	const workerAsked = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "p/x", allowSubagent: true }));
	assert.equal(effectOf(workerAsked, "worker", "subagent"), "allow");
	assert.equal(workerAsked.permission!.subagent, "allow", "the top-level backstop agrees");

	// A `disallowed_tools: subagent` veto beats both the roster and the caller's flag.
	const vetoed: RoleDefinition = { ...worker, disallowedTools: ["subagent"] };
	const vetoedAsked = asConfig(buildRoleConfig(vetoed, { catalog: CATALOG, model: "p/x", allowSubagent: true }));
	assert.equal(effectOf(vetoedAsked, "worker", "subagent"), "deny");

	// `tools: subagent` is the other declaration form.
	const byTool: RoleDefinition = { ...reviewer, tools: [...reviewer.tools, "subagent"] };
	assert.equal(
		effectOf(asConfig(buildRoleConfig(byTool, { catalog: CATALOG, model: "p/x", allowSubagent: true })), "reviewer", "subagent"),
		"allow",
	);
});

test("effort comes from the catalog, not a fixed table", () => {
	assert.deepEqual([...PI_THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

	const deepseek = findModelEntry(CATALOG, "opencode", "deepseek-flash");
	assert.deepEqual(supportedThinkingLevels(deepseek), ["off", "low", "high", "max"], "nulls are unsupported, xhigh absent");

	// medium is null there: pi walks UP first and settles on high.
	const medium = resolveEffort("medium", deepseek);
	assert.equal(medium?.level, "high", "up-first");
	assert.equal(medium?.raw, "high");
	assert.equal(medium?.changed, true);

	// low is supported as itself; its raw value is the mapped string.
	assert.deepEqual(resolveEffort("low", deepseek), { level: "low", raw: "low", changed: false });

	// off sends nothing at all.
	assert.deepEqual(resolveEffort("off", deepseek), { level: "off", raw: null, changed: false });

	// xhigh on a model whose map stops at high falls DOWN to high.
	const capped = findModelEntry(CATALOG, "opencode", "stops-at-high");
	assert.equal(resolveEffort("xhigh", capped)?.level, "high");
	assert.equal(resolveEffort("max", capped)?.level, "high");

	// Every level null -> off, nothing to send.
	const allNull = findModelEntry(CATALOG, "opencode", "all-null");
	assert.deepEqual(resolveEffort("max", allNull), { level: "off", raw: null, changed: true });
	assert.equal(variantForEffort(resolveEffort("max", allNull)), undefined, "no variant for off");

	// A non-reasoning model supports only off.
	const noReasoning = findModelEntry(CATALOG, "opencode", "no-reasoning");
	assert.deepEqual(supportedThinkingLevels(noReasoning), ["off"]);
	assert.equal(resolveEffort("high", noReasoning)?.level, "off");

	// No variant and no `#suffix` when there is nothing to send.
	const offConfig = asConfig(buildRoleConfig(repoRole("scout"), { catalog: CATALOG, model: "opencode/deepseek-flash", thinking: "off" }));
	assert.equal(offConfig.model, "opencode/deepseek-flash", "no dangling #suffix");
	assert.equal(offConfig.providers, undefined);

	// A supported level declares exactly one variant and suffixes it.
	const highConfig = asConfig(buildRoleConfig(repoRole("scout"), { catalog: CATALOG, model: "opencode/deepseek-flash", thinking: "medium" }));
	assert.equal(highConfig.model, "opencode/deepseek-flash#high", "the settled level, not the request");
	const variants = highConfig.providers?.opencode?.models["deepseek-flash"]?.variants ?? [];
	assert.equal(variants.length, 1);
	assert.equal(variants[0].id, "high");
	assert.equal(variants[0].body?.reasoningEffort, "high");

	// setledEffort is the seam the route line reads.
	assert.equal(settledEffort("opencode/deepseek-flash", "medium", CATALOG), "high");
	assert.equal(settledEffort("opencode/not-in-catalog", "medium", CATALOG), "medium", "unknown models pass the request through");

	// An unknown model is a loud error naming the files searched.
	assert.throws(
		() => buildRoleConfig(repoRole("scout"), { catalog: { known: new Set(), entries: new Map(), sources: ["/a/models-store.json", "/a/models.json"] }, model: "opencode/ghost", thinking: "low" }),
		(err: Error) => {
			assert.match(err.message, /is not in pi's model catalog/);
			assert.match(err.message, /models-store\.json/);
			assert.match(err.message, /thinking levels are unknown/);
			return true;
		},
	);

	// An unknown thinking LEVEL is still a loud error.
	assert.throws(() => resolveEffort("turbo", deepseek), /unknown thinking level/);
});

test("no reasoningEffort variant is declared for the opencode-go gateway", () => {
	// Measured 2026-12-13: the gateway rejects a declared `{reasoningEffort}` variant
	// (chat-completions transport), so opencode-go gets no variant and no `#suffix` —
	// while the settled level is still reported, and other providers are untouched.
	const low = { level: "low", raw: "low", changed: false } as const;
	assert.equal(variantForEffort(low, "opencode-go"), undefined, "opencode-go declares nothing");
	assert.deepEqual(variantForEffort(low, "opencode"), { id: "low", effort: "low" }, "other providers keep their variant");
	assert.deepEqual(variantForEffort(low), { id: "low", effort: "low" }, "providerless callers are unchanged");

	const model = "opencode-go/deepseek-v4.1-flash";
	const plan = planRoleRun(repoRole("scout"), { model, thinking: "low", catalog: CATALOG });
	const config = asConfig(plan.config);
	assert.equal(plan.thinking, "low", "the settled level is still reported — only the declaration is dropped");
	assert.equal(plan.variant, undefined);
	assert.equal(config.model, model, "no dangling #suffix");
	assert.equal(config.providers, undefined, "no variant declaration for the gateway to reject");

	const direct = asConfig(buildRoleConfig(repoRole("scout"), { catalog: CATALOG, model, thinking: "low" }));
	assert.equal(direct.model, model);
	assert.equal(direct.providers, undefined);
});

test("the production MCP server is off unless asked for", () => {
	const scout = repoRole("scout");
	const off = asConfig(buildRoleConfig(scout, { catalog: CATALOG, model: "opencode/hy4-flash-free" }));
	assert.equal(off.mcp, undefined, "the default child must not reach the live boards");

	const on = asConfig(
		buildRoleConfig(scout, { catalog: CATALOG,
			model: "opencode/hy4-flash-free",
			mcpServer: { url: "https://petbox.invalid/mcp", headers: { Authorization: "Bearer x" } },
		}),
	);
	assert.equal(on.mcp?.servers.petbox.type, "remote");
	assert.equal(on.mcp?.servers.petbox.url, "https://petbox.invalid/mcp");
	assert.equal(on.mcp?.servers.petbox.headers?.Authorization, "Bearer x");
});

test("websearch is configured only for a role that declares a web tool", () => {
	const scout = repoRole("scout");
	assert.equal(asConfig(buildRoleConfig(scout, { catalog: CATALOG, model: "p/x" })).websearch, undefined);

	const web: RoleDefinition = {
		...scout,
		name: "researcher",
		tools: [...scout.tools, "web_search"],
	};
	const config = asConfig(buildRoleConfig(web, { catalog: CATALOG, model: "p/x" }));
	assert.deepEqual(config.websearch, { provider: "exa" });
	assert.equal(effectOf(config, "researcher", "websearch"), "allow");
});

test("disallowed_tools removes exactly the capability it names", () => {
	const scout = repoRole("scout");
	const restricted: RoleDefinition = { ...scout, disallowedTools: ["read"] };
	const config = asConfig(buildRoleConfig(restricted, { catalog: CATALOG, model: "p/x" }));
	assert.equal(effectOf(config, "scout", "read"), "deny", "a veto beats the declared tool list");
	assert.equal(effectOf(config, "scout", "grep"), "allow", "the other read tools are untouched");

	const blind: RoleDefinition = { ...scout, tools: ["bash"], disallowedTools: [] };
	const blindConfig = asConfig(buildRoleConfig(blind, { catalog: CATALOG, model: "p/x", allowShell: true }));
	assert.equal(effectOf(blindConfig, "scout", "read"), "deny", "no read tool declared, no read action");
	assert.equal(effectOf(blindConfig, "scout", "glob"), "deny");
	assert.equal(effectOf(blindConfig, "scout", "shell"), "allow");
});

test("a missing role names every directory searched", () => {
	const dirs = roleDirectories("/nonexistent-project");
	assert.throws(
		() => loadRole("definitely-not-a-role", { cwd: "/nonexistent-project" }),
		(err: Error) => {
			assert.match(err.message, /not found/);
			for (const dir of dirs) assert.ok(err.message.includes(dir), `message must name ${dir}`);
			return true;
		},
	);
});

test("a role name cannot escape the agents directory", () => {
	for (const bad of ["../secrets", "a/b", "..", "x y"]) {
		assert.throws(() => loadRole(bad), /invalid role name/, `${bad} must be rejected`);
	}
});

test("mcp: true without a .mcp.json fails with the path it wanted", () => {
	const empty = mkdtempSync(path.join(tmpdir(), "oc-bridge-nomcp-"));
	assert.throws(() => loadPetboxMcpServer(empty), /\.mcp\.json, which does not exist/);

	writeFileSync(path.join(empty, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
	assert.throws(() => loadPetboxMcpServer(empty), /no mcpServers\.petbox\.url/);

	writeFileSync(
		path.join(empty, ".mcp.json"),
		JSON.stringify({ mcpServers: { petbox: { type: "http", url: "https://petbox.invalid/mcp", headers: { A: "b" } } } }),
	);
	const server = loadPetboxMcpServer(empty);
	assert.equal(server.url, "https://petbox.invalid/mcp");
	assert.deepEqual(server.headers, { A: "b" });
});

test("a `.mcp.json` `${VAR}` header becomes opencode's `{env:VAR}` reference", () => {
	// Measured live: opencode does NOT expand `${VAR}` (the child sent the placeholder verbatim and
	// the server answered 401) but DOES expand `{env:VAR}`. So the bridge rewrites the reference and
	// never touches the value: the secret stays in the environment, not in a file on disk.
	assert.deepEqual(expandHeaderValue("${PETBOX_API_KEY}", { PETBOX_API_KEY: "secret-value" }), {
		value: "{env:PETBOX_API_KEY}",
		missing: [],
	});
	assert.deepEqual(expandHeaderValue("Bearer ${TOKEN}", { TOKEN: "t" }), { value: "Bearer {env:TOKEN}", missing: [] });
	assert.deepEqual(expandHeaderValue("plain-value", {}), { value: "plain-value", missing: [] });
	assert.deepEqual(expandHeaderValue("{env:ALREADY}", {}), { value: "{env:ALREADY}", missing: [] });

	// An unset variable is a WARNING that names it, not a crash and not a value.
	const missing = expandHeaderValue("${NOT_SET_HERE}", {});
	assert.equal(missing.value, "{env:NOT_SET_HERE}", "the reference is still written — opencode expands it to empty");
	assert.deepEqual(missing.missing, ["NOT_SET_HERE"]);
	assert.deepEqual(expandHeaderValue("${EMPTY_ONE}", { EMPTY_ONE: "" }).missing, ["EMPTY_ONE"], "an empty value is as unusable as none");

	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (line: string) => void warnings.push(String(line));
	try {
		const scout = repoRole("scout");
		const config = asConfig(
			buildRoleConfig(scout, {
				catalog: CATALOG,
				model: "opencode/hy4-flash-free",
				mcpServer: { url: "https://petbox.invalid/mcp", headers: { "X-Api-Key": "${definitely_unset_var}" } },
			}),
		);
		assert.equal(config.mcp?.servers.petbox.headers?.["X-Api-Key"], "{env:definitely_unset_var}");
	} finally {
		console.warn = originalWarn;
	}
	assert.equal(warnings.length, 1, `exactly one warning, not one per run: ${JSON.stringify(warnings)}`);
	assert.match(warnings[0], /definitely_unset_var/, "the warning names the VARIABLE");
	assert.match(warnings[0], /401/, "and what the caller will observe");
});

test("mcp: true grants the petbox action space and nothing else", () => {
	const scout = repoRole("scout");
	const options = { catalog: CATALOG, model: "opencode/hy4-flash-free" };
	const without = asConfig(buildRoleConfig(scout, options));
	assert.equal(without.agents.scout.permissions.some((rule) => rule.action === PETBOX_MCP_ACTION), false, "no flag, no grant");

	const withMcp = asConfig(buildRoleConfig(scout, { ...options, mcpServer: { url: "https://petbox.invalid/mcp" } }));
	// MEASURED live: the action position is glob matched, so `petbox_*` exposes `petbox_whoami`.
	assert.equal(effectOf(withMcp, "scout", PETBOX_MCP_ACTION), "allow");
	assert.equal(withMcp.agents.scout.permissions[0].action, "*", "the catch-all deny stays first");
	assert.equal(withMcp.agents.scout.permissions[0].effect, "deny");
	assert.equal(
		withMcp.agents.scout.permissions.some((rule) => rule.action === "*" && rule.effect === "allow"),
		false,
		"the grant never widens to an allow-all action",
	);
	// The top-level backstop does NOT mirror it: without `--agent` the child must not inherit boards.
	assert.equal(withMcp.permission?.[PETBOX_MCP_ACTION], undefined, "the MCP grant stays out of the --agent fallback backstop");
	assert.equal(withMcp.permission?.["*"], "deny");
});

test("a role's disallowed_tools still vetoes the petbox grant", () => {
	const scout = repoRole("scout");
	const options = { catalog: CATALOG, model: "opencode/hy4-flash-free", mcpServer: { url: "https://petbox.invalid/mcp" } };

	// Space-level veto: no grant at all, whatever the caller asked for.
	for (const tool of ["petbox", "petbox_*", "mcp__petbox", "mcp__petbox__*"]) {
		const vetoed = asConfig(buildRoleConfig({ ...scout, disallowedTools: [tool] }, options));
		assert.equal(vetoed.agents.scout.permissions.some((rule) => rule.action === PETBOX_MCP_ACTION), false, `${tool} must veto the whole grant`);
	}

	// Per-tool veto: the grant is emitted, then the named tool is denied AFTER it (last match wins).
	const perTool = asConfig(buildRoleConfig({ ...scout, disallowedTools: ["mcp__petbox__tasks_upsert"] }, options));
	assert.equal(effectOf(perTool, "scout", PETBOX_MCP_ACTION), "allow", "the rest of the server is still granted");
	const a = asConfig(buildRoleConfig({ ...scout, disallowedTools: ["mcp__petbox__tasks_search"] }, options));
	assert.equal(effectOf(a, "scout", "petbox_tasks_search"), "deny");
	const order = a.agents.scout.permissions;
	assert.ok(
		order.findIndex((rule) => rule.action === "petbox_tasks_search") > order.findIndex((rule) => rule.action === PETBOX_MCP_ACTION),
		"the veto must come AFTER the grant",
	);
	// The pi spelling without the mcp__ prefix maps the same way.
	assert.equal(effectOf(asConfig(buildRoleConfig({ ...scout, disallowedTools: ["petbox_tasks_upsert"] }, options)), "scout", "petbox_tasks_upsert"), "deny");
	assert.deepEqual(petboxMcpVeto({ ...scout, disallowedTools: ["read", "mcp__petbox__whoami"] }), { space: false, tools: ["whoami"] });
});

test("rulesForRole is a pure function of role + options", () => {
	const scout = repoRole("scout");
	const options = { model: "p/x", allowShell: true };
	assert.deepEqual(rulesForRole(scout, options), rulesForRole(scout, options));
	assert.equal(existsSync(path.join(REPO_AGENTS, "scout.md")), true);
});

test("role mode carries a top-level deny-all backstop", () => {
	const scout = repoRole("scout");
	const worker = repoRole("worker");

	for (const role of [scout, worker]) {
		const config = asConfig(buildRoleConfig(role, { catalog: CATALOG, model: "opencode/hy4-flash-free", allowWrite: true }));
		// Without `--agent <role>` the child falls back to opencode's allow-all `build` agent.
		// The top-level object-form ruleset is the only thing standing in that gap.
		assert.ok(config.permission, "role mode must emit the top-level backstop");
		assert.deepEqual(Object.keys(config.permission!)[0], "*", "the catch-all must be first");
		assert.equal(config.permission!["*"], "deny");
		assert.equal(config.permission!.shell, "deny", "shell stays denied even with allowWrite");
		assert.equal(config.permission!.subagent, "deny");
		for (const action of ["read", "glob", "grep"]) {
			assert.equal(config.permission![action], "allow", `${action} mirrors the agent allow list`);
		}
		// The per-agent array is still emitted alongside it.
		assert.ok(Array.isArray(config.agents[role.name].permissions));
	}

	const capped = asConfig(buildRoleConfig(worker, { catalog: CATALOG, model: "opencode/hy4-flash-free" }));
	assert.equal(capped.permission!.edit, "deny", "no allowWrite, no edit — in both shapes");
	assert.deepEqual(permissionBackstop(rulesForRole(worker, { model: "p/x", allowWrite: true })).edit, "allow");
});

test("a role run always hands runOpencode the role name as agent", () => {
	const scout = repoRole("scout");
	const plan = planRoleRun(scout, { model: "opencode/hy4-flash-free", defaultModel: "opencode/hy4-flash-free", catalog: CATALOG });
	assert.equal(plan.agent, "scout", "the per-agent ruleset is only reachable through --agent");

	// The seam that matters: what buildInvocation does with that plan.
	const invocation = buildInvocation({
		prompt: "p",
		agent: plan.agent,
		model: plan.model,
		variant: plan.variant,
		baseEnv: {},
	});
	assert.equal(invocation.args[invocation.args.indexOf("--agent") + 1], "scout");
	assert.equal(invocation.args[invocation.args.indexOf("-m") + 1], `opencode/hy4-flash-free#${plan.variant}`);
	assert.equal(plan.config.agents[plan.agent].system, scout.system);
});

test("a role model the CLI cannot authenticate fails with the fix, not a header error", () => {
	const scout = repoRole("scout");
	assert.match(scout.model ?? "", /^opencode-go\//, "the repo fixture pins the subscription provider");

	assert.throws(
		() => planRoleRun(scout, { defaultModel: "opencode/hy4-flash-free", catalog: CATALOG }),
		(err: Error) => {
			assert.match(err.message, /cannot be authenticated by the standalone opencode CLI/);
			assert.match(err.message, /Header 'Authorization' has invalid value/);
			assert.match(err.message, /opencode\/hy4-flash-free/, "the message names the fix");
			return true;
		},
	);

	// An explicit model wins: no throw, no silent substitution.
	assert.equal(resolveRoleModel(scout, "opencode/hy4-flash-free"), "opencode/hy4-flash-free");
	assert.equal(planRoleRun(scout, { model: "opencode/hy4-flash-free", catalog: CATALOG }).model, "opencode/hy4-flash-free");
	// A role with no pin falls back to the default, untouched.
	assert.equal(resolveRoleModel({ ...scout, model: undefined }, undefined, "x/y"), "x/y");
});

test("agent without a definition is rejected before the child starts", () => {
	// The trap: `agent: "scout"` instead of `role: "scout"`. A no-role config defines no agents,
	// so the child would die with `Agent not found` and the caller would explain it wrongly.
	const noRoleConfig = buildChildConfig("opencode/hy4-flash-free") as Record<string, unknown>;
	assert.throws(
		() => assertAgentParameters(undefined, "scout", noRoleConfig),
		(err: Error) => {
			assert.match(err.message, /agent "scout" is not defined in the generated child config/);
			assert.match(err.message, /Agent not found/);
			assert.match(err.message, /role: "scout"/, "the message names the fix");
			assert.match(err.message, /~\/\.pi\/agent\/agents\/scout\.md/, "and where the role file comes from");
			return true;
		},
	);

	// Even when ~/.pi/agent/agents/scout.md exists: no silent upgrade to a role.
	assert.equal(existsSync(path.join(roleDirectories()[0], "scout.md")), installedRole("scout") !== undefined);
	assert.throws(() => assertAgentParameters(undefined, "scout", noRoleConfig), /is not defined/);

	// No agent parameter at all is always fine.
	assert.doesNotThrow(() => assertAgentParameters(undefined, undefined, noRoleConfig));
});

test("the role path defines and selects the role agent, and rejects a disagreeing agent", () => {
	const scout = repoRole("scout");
	const plan = planRoleRun(scout, { model: "opencode/hy4-flash-free", catalog: CATALOG });
	assert.ok(plan.config.agents && (plan.config.agents as Record<string, unknown>)[scout.name]);
	assert.doesNotThrow(() => assertAgentParameters(plan.agent, scout.name, plan.config), "agent === role is fine");
	assert.doesNotThrow(() => assertAgentParameters(plan.agent, undefined, plan.config));

	assert.throws(
		() => assertAgentParameters(plan.agent, "worker", plan.config),
		/role "scout" and agent "worker" disagree/,
	);
});

test("mcp / allowSubagent without a role are an error, not a silent drop", () => {
	const scout = repoRole("scout");
	// The bug this pins: the flags were read only inside the role branch, so a caller who forgot
	// `role` silently got no MCP server and no subagents.
	assert.throws(
		() => assertRoleOnlyFlags(undefined, { mcp: true }),
		/mcp.*only applies together with.*role/,
	);
	assert.throws(() => assertRoleOnlyFlags(undefined, { allowSubagent: true }), /allowSubagent/);
	assert.throws(() => assertRoleOnlyFlags(undefined, { mcp: true, allowSubagent: true }), /only applies together with `role`/);
	assert.doesNotThrow(() => assertRoleOnlyFlags(undefined, {}));
	assert.doesNotThrow(() => assertRoleOnlyFlags(undefined, { mcp: false, allowSubagent: false }));
	assert.doesNotThrow(() => assertRoleOnlyFlags(scout.name, { mcp: true, allowSubagent: true }));
});

test("variant without a role is rejected instead of dying as a provider.no-route", () => {
	const scout = repoRole("scout");
	// Why it cannot work: the no-role config declares no `providers…variants`, so a `#id` suffix
	// there has nothing to resolve against.
	const noRole = buildChildConfig("opencode/hy4-flash-free") as Record<string, unknown>;
	assert.equal(noRole.providers, undefined, "the roleless config declares no variants at all");

	assert.throws(
		() => assertRoleOnlyFlags(undefined, { variant: "high" }),
		(err: Error) => {
			assert.match(err.message, /`variant: "high"` needs a role that declares it/);
			assert.match(err.message, /provider\.no-route/, "the message names the failure it prevents");
			assert.match(err.message, /`thinking`/, "and the parameter that does work");
			return true;
		},
	);
	// The role path has its own guard ("pass thinking, not variant"); this one stays out of it.
	assert.doesNotThrow(() => assertRoleOnlyFlags(scout.name, { variant: "high" }));
});

test("an empty-string variant is rejected like any other — the schema says Always rejected", () => {
	// The defect this pins: `variant: ""` was dropped by a `trim() !== ""` guard, so the ONE
	// spelling the schema promises to reject always got through, and the caller was left to
	// believe a variant had been honoured.
	assert.throws(
		() => assertRoleOnlyFlags(undefined, { variant: "" }),
		(err: Error) => {
			assert.match(err.message, /`variant: ""` needs a role that declares it/, "the same error, naming the value it got");
			assert.match(err.message, /provider\.no-route/);
			assert.match(err.message, /Pass `role`/);
			return true;
		},
	);
	// Whitespace is not an exemption either.
	assert.throws(() => assertRoleOnlyFlags(undefined, { variant: "   " }), /needs a role that declares it/);
	// Absent is absent: a caller that never passed the parameter is unaffected.
	assert.doesNotThrow(() => assertRoleOnlyFlags(undefined, { variant: undefined }));
	assert.doesNotThrow(() => assertRoleOnlyFlags(undefined, {}));
});

test("a #variant is appended only for one the child config declares — the roleless delegate leg", () => {
	// The defect this pins: the routing `delegate` tool passed `decision.effort` as
	// `runOpencode`'s variant on the ROLELESS leg too, where `buildChildConfig` declares no
	// `providers…variants` — the same `provider.no-route` class `assertRoleOnlyFlags` refuses
	// for an explicit `variant` argument.
	const target = "opencode/hy4-flash-free";
	const roleless = asConfig(buildChildConfig(target));
	assert.equal(roleless.providers, undefined, "the roleless config declares nothing to select");
	// What the old code emitted, and what it emits now: nothing, because no plan = no declaration.
	assert.equal(modelArgument(target, "high"), `${target}#high`, "the suffix the roleless leg used to append");
	assert.equal(declaredRunVariant(undefined), undefined, "no plan, no variant");
	const rolelessInvocation = buildInvocation({
		prompt: "p",
		model: target,
		variant: declaredRunVariant(undefined),
		executable: "opencode",
		baseEnv: {},
	});
	assert.equal(rolelessInvocation.args[rolelessInvocation.args.indexOf("-m") + 1], target, "no `#suffix` on the roleless leg");

	// The plan's own variant IS the declared one, and it is the only thing that gets suffixed.
	const planned = planRoleRun(repoRole("scout"), { model: target, thinking: "high", catalog: CATALOG });
	const variant = declaredRunVariant(planned);
	assert.equal(variant, planned.variant);
	assert.equal(variant, "high");
	const declared = asConfig(planned.config).providers?.opencode?.models["hy4-flash-free"]?.variants ?? [];
	assert.deepEqual(declared.map((entry) => entry.id), [variant], "exactly the variant the argv will select");
	const roleInvocation = buildInvocation({ prompt: "p", model: target, variant, executable: "opencode", baseEnv: {} });
	assert.equal(roleInvocation.args[roleInvocation.args.indexOf("-m") + 1], `${target}#${variant}`);

	// A settled effort with NO declared variant (`off` → raw null) appends nothing either: the
	// suffix follows the declaration, never the level that was asked for.
	const off = planRoleRun(repoRole("scout"), { model: target, thinking: "off", catalog: CATALOG });
	assert.equal(declaredRunVariant(off), undefined, "off declares nothing, so nothing may be suffixed");
	assert.equal(asConfig(off.config).providers, undefined);
});

test("a role file with an empty body is rejected, naming the file", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "oc-bridge-emptybody-"));
	const file = path.join(dir, "ghost.md");
	writeFileSync(file, "---\nname: ghost\ntools: read\n---\n\n   \n\n");
	assert.throws(
		() => parseRoleFile(readFileSync(file, "utf8"), file),
		(err: Error) => {
			assert.match(err.message, /has an empty body/);
			assert.ok(err.message.includes(file), "the message names the file");
			assert.match(err.message, /replaces opencode's base prompt/);
			return true;
		},
	);
});

test("a model without provider/model is rejected instead of emitting a dangling #variant", () => {
	const scout = repoRole("scout");
	const malformed: RoleDefinition = { ...scout, model: "hy4-flash-free", modelLine: "model: hy4-flash-free" };

	assert.throws(
		() => buildRoleConfig(malformed, { catalog: CATALOG, model: "hy4-flash-free", thinking: "low" }),
		(err: Error) => {
			assert.match(err.message, /is not "provider\/model"/);
			assert.ok(err.message.includes(scout.sourcePath), "names the role file");
			assert.match(err.message, /model: hy4-flash-free/, "quotes the offending line");
			return true;
		},
	);

	// A caller-supplied bad model is attributed to the parameter, not to the role file.
	assert.throws(
		() => buildRoleConfig(scout, { catalog: CATALOG, model: "nope", thinking: "low" }),
		/passed as the model parameter/,
	);

	// Well-formed: the suffix and the declaration arrive together, or neither does.
	const withVariant = asConfig(buildRoleConfig(scout, { catalog: CATALOG, model: "opencode/hy4-flash-free", thinking: "low" }));
	assert.equal(withVariant.model, "opencode/hy4-flash-free#low");
	assert.equal(withVariant.providers?.opencode?.models["hy4-flash-free"]?.variants.length, 1);
	const without = asConfig(buildRoleConfig(scout, { catalog: CATALOG, model: "opencode/hy4-flash-free" }));
	assert.equal(without.model, "opencode/hy4-flash-free");
	assert.equal(without.providers, undefined);
});

test("the clamp applies to EVERY leg, each against its own model", () => {
	// The measured defect: `role: scout` (thinking low) + `model: opencode/hy4-flash-free`, whose
	// map has `low: null`. Only the pi leg was clamped, so the opencode leg declared a `low`
	// variant the model does not have — "Variant unavailable for opencode/hy4-flash-free: low".
	const legs = clampLegEfforts(
		[
			{ target: "pi", provider: "opencode-go", model: "hy4-flash-free", effort: "low" },
			{ target: "opencode", provider: "opencode", model: "hy4-quota-free", effort: "low" },
		],
		CATALOG,
	);
	assert.equal(legs[0].effort, "low", "the pi leg's model supports low");
	assert.equal(legs[1].effort, "high", "the opencode leg's model does not — it settles on high");

	// The variant and the `#suffix` come from that same per-leg resolution.
	const config = asConfig(
		buildRoleConfig(repoRole("scout"), { catalog: CATALOG, model: "opencode/hy4-quota-free", thinking: legs[1].effort }),
	);
	assert.equal(config.model, "opencode/hy4-quota-free#high");
	const variants = config.providers?.opencode?.models["hy4-quota-free"]?.variants ?? [];
	assert.equal(variants.length, 1, "exactly the variant that will be selected");
	assert.equal(variants[0].id, "high");
	assert.equal(variants[0].body?.reasoningEffort, "high");

	// Two legs whose models support different levels: each keeps its own settled level.
	const mixed = clampLegEfforts(
		[
			{ target: "pi", provider: "opencode", model: "deepseek-flash", effort: "medium" },
			{ target: "opencode", provider: "opencode", model: "stops-at-high", effort: "medium" },
		],
		CATALOG,
	);
	assert.deepEqual(mixed.map((leg) => leg.effort), ["high", "medium"], "medium is null on deepseek-flash, supported on stops-at-high");

	// No effort at all stays absent, and unknown models pass the request through untouched.
	assert.deepEqual(clampLegEfforts([{ target: "pi", provider: "a", model: "b" }], CATALOG), [{ target: "pi", provider: "a", model: "b" }]);
	assert.equal(clampLegEfforts([{ target: "pi", provider: "nobody", model: "nothing", effort: "low" }], CATALOG)[0].effort, "low");
});

test("a declared tool opencode cannot express is reported, not silently lost", () => {
	// Both vendored roles declare `codemode` — the pi-side surface that can reach MCP tools.
	const scout = repoRole("scout");
	assert.ok(scout.tools.includes("codemode"));
	const losses = analyzeToolParity(scout);
	const codemode = losses.find((loss) => loss.tool === "codemode");
	assert.ok(codemode, "codemode must be reported");
	assert.equal(codemode?.severity, "warn", "refusing would make every vendored role undelegatable");
	assert.match(String(codemode?.reason), /no equivalent/);
	assert.match(String(codemode?.reason), /mcp: true/, "the recoverable half is named");

	// `codemode` and `pwsh` are the pi-only surfaces; everything else maps to an action.
	assert.equal(EXPRESSIBLE_TOOLS.read.action, "read");
	assert.equal(EXPRESSIBLE_TOOLS.find.action, "glob", "opencode has no separate list tool");
	assert.deepEqual(EXPRESSIBLE_TOOLS.web_search.action, ["websearch", "webfetch"]);
	assert.equal(losses.some((loss) => loss.tool === "read"), false);

	const line = describeParityLosses([codemode!])[0];
	assert.match(line, /^parity: codemode — /, "the result line says exactly what was lost");
});

test("a portable role is silent, and an all-unexpressible role is a block", () => {
	const portable: RoleDefinition = {
		...repoRole("scout"),
		name: "portable",
		tools: ["read", "grep", "find", "ls", "edit", "write", "bash", "web_search"],
	};
	assert.deepEqual(analyzeToolParity(portable), [], "nothing to warn about");

	const hopeless: RoleDefinition = { ...portable, name: "hopeless", tools: ["codemode", "mcp__petbox__tasks_search"] };
	const blocked = analyzeToolParity(hopeless);
	assert.deepEqual(blocked.map((loss) => loss.severity), ["block", "block"], "a child with no tools at all is refused-level");
	assert.match(String(blocked[1].reason), /whole PetBox server/);

	// A role with no tools at all declares no losses either — there is nothing to compare.
	assert.deepEqual(analyzeToolParity({ ...portable, tools: [] }), []);
});
