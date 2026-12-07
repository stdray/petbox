/**
 * The session-origin injection rule.
 *
 * What is actually being defended here is not "the field gets filled" but the two ways a
 * provenance field can go WRONG, both worse than staying empty: overwriting a value the caller
 * passed on purpose, and stamping the calling session onto a verb whose `sessionId` means the
 * SUBJECT session (`session_get`/`session_append` read or write somebody else's blob). A wrong
 * origin is read as fact and, being write-once, cannot be retracted.
 *
 * Run: bun test tools/pi/tests/
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CALLER_SESSION_TOOLS, injectOriginSession } from "../../extensions/session-origin/origin.ts";

const SID = "01a25068-0a6d-733b-bd34-c57481adcb86";

test("fills sessionId on a caller-session verb when the caller omitted it", () => {
	const input: Record<string, unknown> = { board: "work", nodes: [{ key: "x" }] };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), true);
	assert.equal(input.sessionId, SID);
});

test("fills sessionId on tasks_observation_promote too (same contract on the server)", () => {
	const input: Record<string, unknown> = { observation: "obs-1", targetBoard: "work", type: "bug" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_observation_promote", input, SID), true);
	assert.equal(input.sessionId, SID);
});

test("an explicit non-empty sessionId is never overwritten", () => {
	const input: Record<string, unknown> = { sessionId: "caller-chosen" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), false);
	assert.equal(input.sessionId, "caller-chosen");
});

test("an explicit id padded with whitespace still wins — presence, not tidiness, is the signal", () => {
	const input: Record<string, unknown> = { sessionId: "  caller-chosen  " };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), false);
	assert.equal(input.sessionId, "  caller-chosen  ");
});

test("a blank or null sessionId is treated as omitted and filled", () => {
	const blank: Record<string, unknown> = { sessionId: "" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", blank, SID), true);
	assert.equal(blank.sessionId, SID);

	const nulled: Record<string, unknown> = { sessionId: null };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", nulled, SID), true);
	assert.equal(nulled.sessionId, SID);
});

test("a non-string sessionId is replaced rather than trusted", () => {
	const input: Record<string, unknown> = { sessionId: 42 };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), true);
	assert.equal(input.sessionId, SID);
});

test("session_* verbs are untouched: there `sessionId` is the SUBJECT, not the caller", () => {
	const input: Record<string, unknown> = { sessionId: "someone-elses-session" };
	assert.equal(injectOriginSession("mcp__petbox__session_get", input, SID), false);
	assert.equal(input.sessionId, "someone-elses-session");
});

test("the whitelist carries no session_* verb at all", () => {
	for (const tool of CALLER_SESSION_TOOLS)
		assert.equal(tool.startsWith("mcp__petbox__session_"), false, `${tool} must not be injected`);
});

test("other servers and other petbox verbs are untouched", () => {
	const foreign: Record<string, unknown> = { sessionId: "x" };
	assert.equal(injectOriginSession("mcp__other__tasks_upsert", foreign, SID), false);
	assert.equal(foreign.sessionId, "x");

	const read: Record<string, unknown> = { board: "work" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_search", read, SID), false);
	assert.equal("sessionId" in read, false);
});

test("an empty calling session id writes nothing", () => {
	const input: Record<string, unknown> = { board: "work" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, ""), false);
	assert.equal("sessionId" in input, false);
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, "   "), false);
	assert.equal("sessionId" in input, false);
});

test("the injected id is trimmed", () => {
	const input: Record<string, unknown> = {};
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, `  ${SID}  `), true);
	assert.equal(input.sessionId, SID);
});

test("a non-object input is left alone instead of throwing", () => {
	for (const input of [null, undefined, "sessionId=1", 7, ["sessionId"]])
		assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), false);
});
