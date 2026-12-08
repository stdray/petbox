/**
 * The mapping from Strata's GET /v1/models to pi's model fields, pinned case by case.
 *
 * Why each assertion exists: pi gets `contextWindow` and `maxTokens` from this mapping instead of
 * from models.json, so a wrong pick is not cosmetic — too small compacts a conversation the model
 * could still hold, too large asks the server for a prompt it refuses with 400. The payloads below
 * are the ones the local server actually returns; the extra cases pin the fallback order.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import {
	MAX_OUTPUT_CAP,
	THINKING_LEVELS,
	contextWindowOf,
	inputOf,
	maxTokensOf,
	toPiModel,
} from "../../extensions/strata-models.ts";

/** The real response of `strata serve` with --max-context 262144, trimmed to what the mapping reads. */
const LOADED_262K = {
	id: "qwen4-35b-a3b-gsq-rco-iq3_xxs",
	object: "model",
	status: { value: "loaded" },
	max_model_len: 262144,
	context_length: 262144,
	max_context_length: 262144,
	limit: { context: 262144, output: 262136 },
	meta: { n_ctx: 262144, llamaswap: { max_output_tokens: 262136 } },
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
};

test("the running profile's ceiling becomes pi's context window", () => {
	assert.equal(contextWindowOf(LOADED_262K), 262144);
	assert.equal(toPiModel(LOADED_262K).contextWindow, 262144);
});

test("meta.n_ctx wins over the other fields — it is what the engine actually allocated", () => {
	assert.equal(contextWindowOf({ meta: { n_ctx: 1048576 }, context_length: 262144 }), 1048576);
});

test("the fallback order holds when meta is absent (a sleeping or older server)", () => {
	assert.equal(contextWindowOf({ context_length: 524288 }), 524288);
	assert.equal(contextWindowOf({ max_model_len: 720896 }), 720896);
	assert.equal(contextWindowOf({ limit: { context: 131072 } }), 131072);
	// Nothing usable: keep pi's own default rather than sending 0 or NaN downstream.
	assert.equal(contextWindowOf({}), 131072);
	assert.equal(contextWindowOf({ context_length: 0 }), 131072);
});

test("output tokens never exceed the cap nor the window", () => {
	// The server offers context-minus-8; asking for 262136 output tokens is not a useful request.
	assert.equal(maxTokensOf(LOADED_262K, 262144), MAX_OUTPUT_CAP);
	// A tiny window must clamp the cap, or pi would request more output than the model holds.
	assert.equal(maxTokensOf({ limit: { output: 8192 } }, 4096), 4096);
	assert.equal(maxTokensOf({}, 1000), 1000);
	assert.equal(maxTokensOf({}, 262144), MAX_OUTPUT_CAP);
});

test("images are advertised only when the server reports the modality", () => {
	assert.deepEqual(inputOf(LOADED_262K), ["text"]);
	assert.deepEqual(inputOf({ architecture: { input_modalities: ["text", "image"] } }), ["text", "image"]);
	assert.deepEqual(inputOf({}), ["text"]);
	assert.deepEqual(inputOf({ architecture: {} }), ["text"]);
});

test("a local model is free, thinking-capable, and mapped to the effort values Strata accepts", () => {
	const model = toPiModel(LOADED_262K);
	assert.equal(model.id, "qwen4-35b-a3b-gsq-rco-iq3_xxs");
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.deepEqual(model.thinkingLevelMap, THINKING_LEVELS);
	for (const value of Object.values(THINKING_LEVELS)) {
		assert.ok(["off", "low", "medium", "high", "xhigh"].includes(value), `${value} is not a Strata effort`);
	}
});
