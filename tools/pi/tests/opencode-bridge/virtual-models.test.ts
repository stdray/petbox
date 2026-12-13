/**
 * Virtual models: live-catalog augmentation and physical resolution for the opencode leg.
 *
 * A role pinned to a pi virtual model (`router/worker-auto`, registered at runtime) exists in
 * neither catalog file, and opencode cannot resolve a virtual id at all. These tests pin the
 * two halves: `augmentCatalogWithLiveModels` admits live-only models without overwriting file
 * entries, and `resolveVirtualForOpencode` routes a virtual model through the runtime's
 * `resolveModel` to its physical chain head — or fails with the fix named.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
	augmentCatalogWithLiveModels,
	findModelEntry,
	isModelKnown,
	resolveVirtualForOpencode,
	type ModelCatalog,
} from "../../extensions/opencode-bridge/route.ts";

function emptyCatalog(): ModelCatalog {
	return { known: new Set<string>(), entries: new Map(), sources: [] };
}

const VIRTUAL_LIVE = {
	provider: "router",
	id: "worker-auto",
	api: "pi-virtual",
	reasoning: true,
	thinkingLevels: ["high"],
};

test("a live-only virtual model is added with its thinking levels", () => {
	const catalog = augmentCatalogWithLiveModels(emptyCatalog(), [VIRTUAL_LIVE]);
	assert.equal(isModelKnown(catalog, "router", "worker-auto"), true);
	const entry = findModelEntry(catalog, "router", "worker-auto");
	assert.equal(entry?.provider, "router");
	assert.equal(entry?.model, "worker-auto");
	assert.equal(entry?.reasoning, true);
	assert.deepEqual(entry?.thinkingLevelMap, { high: "high" });
});

test("a live entry's thinkingLevelMap (the shape pi builds) is copied", () => {
	const catalog = augmentCatalogWithLiveModels(emptyCatalog(), [
		{
			provider: "router",
			id: "worker-auto",
			api: "pi-virtual",
			reasoning: true,
			thinkingLevels: undefined,
			thinkingLevelMap: { off: null, high: "high" },
		},
	]);
	assert.deepEqual(findModelEntry(catalog, "router", "worker-auto")?.thinkingLevelMap, {
		off: null,
		high: "high",
	});
});

test("a file entry wins over a live one and is never overwritten", () => {
	const catalog = emptyCatalog();
	catalog.known.add("router/worker-auto");
	catalog.entries.set("router/worker-auto", {
		provider: "router",
		model: "worker-auto",
		reasoning: false,
		thinkingLevelMap: { off: null },
	});
	augmentCatalogWithLiveModels(catalog, [VIRTUAL_LIVE]);
	const entry = findModelEntry(catalog, "router", "worker-auto");
	assert.equal(entry?.reasoning, false);
	assert.deepEqual(entry?.thinkingLevelMap, { off: null });
});

test("malformed live entries are ignored, not fatal", () => {
	const catalog = augmentCatalogWithLiveModels(emptyCatalog(), [
		null,
		42,
		"router/worker-auto",
		{},
		{ provider: "router" },
		{ provider: "", id: "worker-auto" },
		{ provider: "router", id: 7 },
		{ provider: "router", id: "" },
	]);
	assert.equal(catalog.entries.size, 0);
	assert.equal(augmentCatalogWithLiveModels(catalog, undefined as unknown as unknown[]), catalog);
});

/** A fake registry: `find` returns the live model, `runtime.resolveModel` routes it. */
function fakeRegistry(live: unknown, resolveModel?: (model: unknown, messages: unknown, options: unknown) => unknown) {
	return {
		find: (_provider: string, _modelId: string) => live,
		...(resolveModel ? { runtime: { resolveModel } } : {}),
	};
}

test("a physical model passes through unchanged", async () => {
	const registry = fakeRegistry({ provider: "opencode", id: "hy4-flash-free", api: "openai" });
	assert.equal(
		await resolveVirtualForOpencode("opencode/hy4-flash-free", "low", registry),
		"opencode/hy4-flash-free",
	);
});

test("an unknown model, a bare id and a missing registry pass through unchanged", async () => {
	assert.equal(await resolveVirtualForOpencode("nosuch/thing", "low", fakeRegistry(undefined)), "nosuch/thing");
	assert.equal(await resolveVirtualForOpencode("bare-id", "low", fakeRegistry(VIRTUAL_LIVE)), "bare-id");
	assert.equal(await resolveVirtualForOpencode("router/worker-auto", "high", undefined), "router/worker-auto");
});

test("a virtual model resolves via the runtime to its physical head", async () => {
	let seen: { model: unknown; messages: unknown; options: { reason?: unknown; thinkingLevel?: unknown } } | undefined;
	const registry = fakeRegistry(VIRTUAL_LIVE, async (model, messages, options) => {
		seen = { model, messages, options: options as { reason?: unknown; thinkingLevel?: unknown } };
		return { model: { provider: "opencode-go", id: "muse-ember-1.1-free" }, thinkingLevel: "high" };
	});
	const resolved = await resolveVirtualForOpencode("router/worker-auto", "high", registry);
	assert.equal(resolved, "opencode-go/muse-ember-1.1-free");
	assert.equal(seen?.model, VIRTUAL_LIVE);
	assert.deepEqual(seen?.messages, []);
	assert.equal(seen?.options.reason, "user");
	assert.equal(seen?.options.thinkingLevel, "high");
});

test("the thinking level defaults to the virtual model's first declared level", async () => {
	let level: unknown;
	const registry = fakeRegistry(VIRTUAL_LIVE, async (_model, _messages, options) => {
		level = (options as { thinkingLevel?: unknown }).thinkingLevel;
		return { model: { provider: "opencode", id: "deepseek-v4.1-flash-free" }, thinkingLevel: "high" };
	});
	assert.equal(
		await resolveVirtualForOpencode("router/worker-auto", undefined, registry),
		"opencode/deepseek-v4.1-flash-free",
	);
	assert.equal(level, "high");
});

test("a virtual model without live resolution fails with the fix named", async () => {
	await assert.rejects(
		resolveVirtualForOpencode("router/worker-auto", "high", fakeRegistry(VIRTUAL_LIVE)),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match(err.message, /virtual/);
			assert.match(err.message, /physical provider\/model/);
			assert.match(err.message, /router\/worker-auto/);
			return true;
		},
	);
});

test("a failed live resolution is wrapped with its cause", async () => {
	const registry = fakeRegistry(VIRTUAL_LIVE, async () => {
		throw new Error("Virtual model router/worker-auto is not registered.");
	});
	await assert.rejects(
		resolveVirtualForOpencode("router/worker-auto", "high", registry),
		/virtual[\s\S]*not registered/,
	);
});
