/**
 * The rule sections belong to the MAIN session only, and the only thing a child
 * carries that the main session does not is its role tag — pi-subagents writes
 * `<active_agent name="…"/>` at the top of the preamble it substitutes in. So
 * `isSubagentPrompt` is the whole guard, and it is asserted here rather than
 * eyeballed: a false negative puts 24 521 + 3 992 chars of main-session rules
 * into every child, a false positive strips the main session of them.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import { isSubagentPrompt } from "../../extensions/agent-rules.ts";

test("a child preamble that opens with the role tag is a subagent", () => {
	assert.equal(isSubagentPrompt('<active_agent name="scout"/>\n\nYou are scout.'), true);
});

test("the tag is found mid-string, not only at the start", () => {
	assert.equal(isSubagentPrompt('preamble\n<active_agent name="worker"/>'), true);
});

test("a main-session preamble is not a subagent", () => {
	assert.equal(isSubagentPrompt("You are pi, a coding agent. Project rules follow."), false);
});

test("nothing to inspect is not a subagent", () => {
	assert.equal(isSubagentPrompt(undefined), false);
	assert.equal(isSubagentPrompt(null), false);
	assert.equal(isSubagentPrompt(""), false);
	assert.equal(isSubagentPrompt(42), false);
});
