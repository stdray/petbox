/**
 * The rule is the third of three texts that describe `block_end`, and the only one no
 * other repo can pin: `tools.ts` and `<blocks>` are tested in petpi, this file was not
 * tested anywhere and drifted — it still denied `until`, still knew only `## Verdict`,
 * and carried a prohibition on spans "holding edits" that the tool no longer has.
 *
 * So the assertions are directional. The rule must state the policy it owns; the
 * mechanics it must NOT state, because the tool description owns them and a second
 * copy is how the contradiction happened. A phrase returning here is the failure.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { strict as assert } from "node:assert";
import { test } from "bun:test";

const rule = readFileSync(join(import.meta.dir, "../../rules/amd-compact-history.md"), "utf8");

const POLICY = [
	"this rule is inert",
	"Marking does not rebuild the prefix",
	"The test is the next step",
	"A checkpoint is a question, not a task",
];

const MECHANICS = [
	"block_end({",
	"## Verdict",
	"## State",
	"collapses nothing",
	"snap to assistant",
	"returns the raw",
	"made the same as",
];

test("the rule states the policy it owns", () => {
	for (const sentence of POLICY) assert.ok(rule.includes(sentence), `missing: ${sentence}`);
});

test("the rule does not restate the mechanics another text owns", () => {
	for (const phrase of MECHANICS) {
		assert.equal(rule.includes(phrase), false, `mechanics leaked into the rule: ${phrase}`);
	}
});

test("the rule weighs bodies, not cache arithmetic", () => {
	// The rule was rewritten around the next-step test; the old "Weigh whether you will
	// want the bodies" wording is gone, but the weighing it named survives as: decide by
	// whether the next step needs the body again, never by timing/costing the rebuild.
	assert.ok(rule.includes("a body you would re-read to decide what to do next"));
	assert.ok(rule.includes("do not try to time the rebuild or calculate its cost"));
	for (const verdict of ["it does not pay near the end", "never pays to collapse"]) {
		assert.equal(rule.includes(verdict), false, `stale cost verdict: ${verdict}`);
	}
});
