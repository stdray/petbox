/**
 * model-tune.mjs pure helpers: meters conversion/formatting (with id-field
 * leakage pinned), decideRoute routing, role tier resolution, cost estimates
 * vs Go caps, the opencode-go2 snippet, and frontmatter parsing.
 */

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

import {
	buildProviders2Snippet,
	buildVirtualExtension,
	capForModel,
	decideRoute,
	estimateMonthlyUsd,
	formatActivity,
	formatMeters,
	formatTopModels,
	microToUsd,
	parseFrontmatter,
	resolveRoles,
} from "../skills/model-tuning/model-tune.mjs";

// --- microToUsd / formatMeters ---------------------------------------------

test("microToUsd converts microCents strings via /1e8", () => {
	assert.equal(microToUsd("150000000"), 1.5);
	assert.equal(microToUsd("5000000"), 0.05);
	assert.equal(microToUsd(200000000), 2);
	assert.equal(microToUsd("not-a-number"), 0);
});

const STATUS_FIXTURE = {
	subscriberUserId: "user_SECRETLIKE123",
	paymentMethodId: "pm_SECRETLIKE456",
	workspaceId: "wrk_SECRETLIKE789",
	termEndsAt: "2027-01-01T00:00:00.000Z",
	access: {
		meters: {
			fiveHour: {
				limitMicroCents: "1200000000",
				usedMicroCents: "600000000",
				resetsAt: "2026-12-12T18:00:00.000Z",
			},
			week: {
				limitMicroCents: "6000000000",
				usedMicroCents: "1500000000",
				resetsAt: "2026-12-15T00:00:00.000Z",
			},
			month: {
				limitMicroCents: "24000000000",
				usedMicroCents: "2400000000",
				resetsAt: "2027-01-01T00:00:00.000Z",
			},
		},
	},
};

test("formatMeters reports limit/used/%/resetsAt per window and termEndsAt", () => {
	const out = formatMeters(STATUS_FIXTURE);
	assert.ok(out.includes("fiveHour: limit $12.00 used $6.00 (50.0%)"), out);
	assert.ok(out.includes("week: limit $60.00 used $15.00 (25.0%)"), out);
	assert.ok(out.includes("month: limit $240.00 used $24.00 (10.0%)"), out);
	assert.ok(out.includes("termEndsAt: 2027-01-01"), out);
});

test("formatMeters never leaks id values or id-shaped substrings", () => {
	const out = formatMeters(STATUS_FIXTURE);
	for (const forbidden of ["SECRETLIKE", "user_", "acc_", "org_", "wrk_"]) {
		assert.ok(!out.includes(forbidden), `output must not contain ${forbidden}: ${out}`);
	}
});

test("formatMeters tolerates a missing/partial payload", () => {
	assert.equal(formatMeters({}), "");
	assert.equal(formatMeters(undefined), "");
	assert.ok(formatMeters({ meters: { week: { limitMicroCents: "100000000", usedMicroCents: "100000000" } } }).includes("week:"));
});

// --- decideRoute ------------------------------------------------------------

const CHAIN = [
	{ model: "opencode-go/glm-5.3", thinkingLevel: "high" },
	{ model: "opencode-go/kimi-k3.1-pro", thinkingLevel: "medium" },
	{ model: "opencode-go/hy4", thinkingLevel: "low" },
];

test("decideRoute: user traffic starts at chain[0]", () => {
	assert.equal(decideRoute(CHAIN, { reason: "user", previous: null, failed: null }), CHAIN[0]);
	assert.equal(decideRoute(CHAIN, { reason: "user", previous: { model: "opencode-go/hy4" }, failed: null }), CHAIN[0]);
});

test("decideRoute: continuation sticks to the previous model", () => {
	assert.equal(
		decideRoute(CHAIN, { reason: "continuation", previous: { model: "opencode-go/kimi-k3.1-pro" }, failed: null }),
		CHAIN[1],
	);
	// Bare model id (no provider prefix) still matches.
	assert.equal(decideRoute(CHAIN, { reason: "continuation", previous: { model: "hy4" }, failed: null }), CHAIN[2]);
	// Unknown previous falls back to chain[0].
	assert.equal(
		decideRoute(CHAIN, { reason: "continuation", previous: { model: "opencode-go/nope" }, failed: null }),
		CHAIN[0],
	);
});

test("decideRoute: retry advances past the failed model", () => {
	assert.equal(
		decideRoute(CHAIN, { reason: "retry", previous: { model: "opencode-go/glm-5.3" }, failed: { model: "opencode-go/glm-5.3" } }),
		CHAIN[1],
	);
});

test("decideRoute: retry at the last item stays at the last item", () => {
	assert.equal(
		decideRoute(CHAIN, { reason: "retry", previous: { model: "opencode-go/hy4" }, failed: { model: "opencode-go/hy4" } }),
		CHAIN[2],
	);
});

test("decideRoute: retry without failed advances past previous", () => {
	assert.equal(
		decideRoute(CHAIN, { reason: "retry", previous: { model: "opencode-go/glm-5.3" }, failed: null }),
		CHAIN[1],
	);
});

test("decideRoute: direct falls back to previous match else chain[0]", () => {
	assert.equal(decideRoute(CHAIN, { reason: "direct", previous: { model: "opencode-go/kimi-k3.1-pro" }, failed: null }), CHAIN[1]);
	assert.equal(decideRoute(CHAIN, { reason: "direct", previous: null, failed: null }), CHAIN[0]);
});

test("decideRoute: empty chain throws", () => {
	assert.throws(() => decideRoute([], { reason: "user", previous: null, failed: null }), /empty/);
});

// --- parseFrontmatter -------------------------------------------------------

test("parseFrontmatter unwraps quoted values and stops at the closing fence", () => {
	const text = [
		"---",
		'name: "worker"',
		"model: 'opencode-go/glm-5.3'",
		"thinking: high",
		"---",
		"model: body-line-must-not-win",
		"",
		"# worker",
	].join("\n");
	const fm = parseFrontmatter(text);
	assert.equal(fm.name, "worker");
	assert.equal(fm.model, "opencode-go/glm-5.3");
	assert.equal(fm.thinking, "high");
});

test("parseFrontmatter returns {} without a leading fence", () => {
	assert.deepEqual(parseFrontmatter("# no frontmatter\nmodel: x\n"), {});
});

// --- resolveRoles -----------------------------------------------------------

function writeRole(dir: string, name: string, body: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), body, "utf8");
}

test("resolveRoles: project tier wins whole-file, shadowed listed, thinking inherits when unknown", () => {
	const root = mkdtempSync(join(tmpdir(), "model-tuning-"));
	try {
		const cwd = join(root, "proj");
		const home = join(root, "home");
		writeRole(join(cwd, ".pi", "agents"), "worker", "---\nmodel: opencode-go/glm-5.3\nthinking: high\n---\nproj worker\n");
		writeRole(join(cwd, ".agents", "agents"), "worker", "---\nmodel: opencode-go/hy4\n---\nws worker\n");
		writeRole(join(home, "agents"), "worker", "---\nmodel: opencode-go/step-5\nthinking: low\n---\nglobal worker\n");
		writeRole(join(home, "agents"), "scout", "---\nmodel: opencode-go/hy4\nthinking: bogus-level\n---\nglobal scout\n");
		writeRole(join(cwd, ".agents", "agents"), "reviewer", "---\nmodel: \"opencode-go/kimi-k3.1-pro\"\n---\nws reviewer\n");
		mkdirSync(join(home), { recursive: true });
		writeFileSync(join(home, "settings.json"), JSON.stringify({ defaultProvider: "opencode-go", defaultModel: "hy4", defaultThinkingLevel: "medium" }), "utf8");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({ subagents: { agentOverrides: { worker: { model: "opencode-go/step-5" }, scout: {} } } }),
			"utf8",
		);

		const res = resolveRoles({ cwd, piHome: home });
		const byRole = new Map(res.roles.map((r: any) => [r.role, r]));
		assert.equal(byRole.get("worker")?.tier, "project");
		assert.equal(byRole.get("worker")?.model, "opencode-go/glm-5.3");
		assert.equal(byRole.get("worker")?.thinking, "high");
		// Unknown thinking level -> inherit.
		assert.equal(byRole.get("scout")?.thinking, "inherit");
		// Missing thinking -> inherit; quoted model unwrapped.
		assert.equal(byRole.get("reviewer")?.thinking, "inherit");
		assert.equal(byRole.get("reviewer")?.model, "opencode-go/kimi-k3.1-pro");
		// Lower tiers of worker are shadowed.
		assert.deepEqual(
			res.shadowed.map((s: any) => `${s.role}:${s.tier}`).sort(),
			["worker:global", "worker:workspace"],
		);
		// Dead overrides reported with the model when it is a string.
		assert.deepEqual(res.deadOverrides, [
			{ role: "scout", model: null },
			{ role: "worker", model: "opencode-go/step-5" },
		]);
		// Session default from the global settings.
		assert.equal(res.sessionDefault.provider, "opencode-go");
		assert.equal(res.sessionDefault.model, "hy4");
		assert.equal(res.sessionDefault.thinking, "medium");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// --- estimateMonthlyUsd + caps ----------------------------------------------

test("estimateMonthlyUsd math: days*req*(in*pin + out*pout)/1e6", () => {
	// 30 days * 100 req * (1000 tok in @ $1.40/M + 500 tok out @ $4.40/M)
	// = 3000 * (1400 + 2200) / 1e6 = 3000 * 3600 / 1e6 = 10.8
	const est = estimateMonthlyUsd({
		requestsPerDay: 100,
		inputPerRequest: 1000,
		outputPerRequest: 500,
		costInput: 1.4,
		costOutput: 4.4,
		days: 30,
	});
	assert.ok(Math.abs(est - 10.8) < 1e-9, `est=${est}`);
	// Positional form agrees, and days defaults to 30.
	const est2 = estimateMonthlyUsd(100, 1000, 500, 1.4, 4.4);
	assert.ok(Math.abs(est2 - 10.8) < 1e-9, `est2=${est2}`);
});

test("Go caps: default 15, documented overrides, >80% flag boundary", () => {
	assert.equal(capForModel("deepseek-v4-pro"), 15);
	assert.equal(capForModel("glm-5.3"), 200);
	assert.equal(capForModel("kimi-k3.1-pro"), 60);
	assert.equal(capForModel("step-5"), 60);
	assert.equal(capForModel("hy4"), 60);
	// 80% of the default cap is 12: 10.8 is under, a bigger run flags.
	const under = estimateMonthlyUsd({ requestsPerDay: 100, inputPerRequest: 1000, outputPerRequest: 500, costInput: 1.4, costOutput: 4.4 });
	assert.ok(under <= 0.8 * capForModel("glm-5.3"));
	const over = estimateMonthlyUsd({ requestsPerDay: 1000, inputPerRequest: 1000, outputPerRequest: 500, costInput: 1.4, costOutput: 4.4 });
	assert.ok(over > 0.8 * capForModel("deepseek-v4-pro"));
});

// --- buildProviders2Snippet -------------------------------------------------

test("buildProviders2Snippet: env-ref apiKey only, correct baseUrl, pi model fields", () => {
	const snippet = buildProviders2Snippet([
		{
			id: "glm-5.3",
			name: "GLM-5.3",
			reasoning: true,
			input: ["text"],
			contextWindow: 1000000,
			cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
		},
		{ id: "hy4", reasoning: false, input: [], contextWindow: null, cost: { input: 0, output: 0 } },
	]);
	const provider = (snippet as any).providers["opencode-go2"];
	assert.equal(provider.baseUrl, "https://opencode.ai/inference/go/openai/v1");
	assert.equal(provider.api, "openai-completions");
	assert.equal(provider.apiKey, "$OPENCODE_GO2_KEY");
	assert.equal(provider.models.length, 2);
	assert.deepEqual(provider.models[0], {
		id: "glm-5.3",
		name: "GLM-5.3",
		reasoning: true,
		input: ["text"],
		contextWindow: 1000000,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	});
	// Missing input defaults to ["text"]; null context window is omitted, not null.
	assert.deepEqual(provider.models[1].input, ["text"]);
	assert.ok(!("contextWindow" in provider.models[1]));
	// Nothing key-like anywhere in the snippet.
	const serialized = JSON.stringify(snippet);
	assert.ok(!/sk-|Bearer\s+\S{8,}/.test(serialized), serialized);
});

// --- buildVirtualExtension --------------------------------------------------

// Real /api/activity/go shapes (measured live): numeric fields are STRINGS,
// daily rows carry "totalRequests", model rows carry NO cost field.
const ACTIVITY_FIXTURE = {
	daily: [{ date: "2026-12-09", totalCostMicroCents: "351085670", totalTokens: "132880112", totalRequests: "688" }],
	models: [{ provider: "opencode-go", model: "deepseek-v4.1-flash", totalRequests: "4367" }],
};

test("formatActivity parses string totalRequests from the real daily shape", () => {
	const out = formatActivity(ACTIVITY_FIXTURE);
	assert.ok(out.includes("2026-12-09:"), out);
	assert.ok(out.includes("tokens 132880112"), out);
	assert.ok(out.includes("requests 688"), out);
	assert.ok(!out.includes("requests 0"), out);
});

test("formatTopModels parses totalRequests and omits cost when the row has no cost field", () => {
	const out = formatTopModels(ACTIVITY_FIXTURE);
	assert.ok(out.includes("deepseek-v4.1-flash: 4367 requests"), out);
	assert.ok(!out.includes("cost $0.00"), out);
	assert.ok(!out.includes("cost"), out);
});

test("formatTopModels still prints cost when a cost field is present", () => {
	const out = formatTopModels({ models: [{ model: "some-model", totalRequests: "10", totalCostMicroCents: "100000000" }] });
	assert.ok(out.includes("cost $1.00"), out);
});

test("buildVirtualExtension embeds decideRoute source and registers each role", () => {
	const src = buildVirtualExtension({
		roles: {
			worker: {
				provider: "virtual",
				id: "worker-auto",
				levels: ["off", "low", "high"],
				chain: [
					{ model: "opencode-go/glm-5.3", thinkingLevel: "high" },
					{ model: "opencode-go/hy4", thinkingLevel: "low" },
				],
			},
		},
	} as any);
	assert.ok(src.includes("function decideRoute(chain, request)"), src.slice(0, 400));
	assert.ok(src.includes("registerVirtualModel"), src);
	assert.ok(src.includes('"worker-auto"'), src);
	assert.ok(src.includes('"opencode-go/glm-5.3"'), src);
	assert.ok(src.includes("modelRegistry.find"), src);
	assert.ok(src.includes('throw new Error("model-tuning: model not found: "'), src);
});
