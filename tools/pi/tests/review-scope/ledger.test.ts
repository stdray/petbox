/**
 * Ledger parsing. The reviewer writes this text by hand, so it arrives with bullets, backticks, a
 * heading and — the case that matters — lines that look like a ledger but are not one. A parser
 * that throws or silently drops them is exactly the hole the coverage check exists to close.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import { isAcceptedSkipReason, parseLedger } from "../../extensions/review-scope/scope.ts";

test("the plain shape parses: reviewed and skipped(reason)", () => {
	const parsed = parseLedger("src/a.ts: reviewed\nsrc/b.md: skipped(generated)");
	assert.deepEqual(parsed.entries, [
		{ path: "src/a.ts", verdict: "reviewed" },
		{ path: "src/b.md", verdict: "skipped", reason: "generated" },
	]);
	assert.deepEqual(parsed.problems, []);
});

test("markdown bullets, backticks, a/ b/ prefixes and CRLF are tolerated", () => {
	const parsed = parseLedger(
		["## Coverage", "- `src/a.ts`: reviewed", "* b/src/b.md: skipped(snapshot)", "+ tests/c.test.ts: reviewed"].join("\r\n"),
	);
	assert.deepEqual(parsed.entries.map((entry) => entry.path), ["src/a.ts", "src/b.md", "tests/c.test.ts"]);
	assert.deepEqual(parsed.problems, []);
});

test("a line that mentions reviewed but is not a ledger line is a problem, not an entry", () => {
	const parsed = parseLedger("src/a.ts reviewed");
	assert.deepEqual(parsed.entries, []);
	assert.equal(parsed.problems.length, 1);
	assert.match(parsed.problems[0] ?? "", /not a ledger line/);
});

test("skipped without a (reason) is malformed — a skip nobody can justify is not a skip", () => {
	const parsed = parseLedger("src/a.ts: skipped");
	assert.deepEqual(parsed.entries, []);
	assert.match(parsed.problems[0] ?? "", /\(reason\)/);
});

test("skipped with an empty reason is malformed too", () => {
	const parsed = parseLedger("src/a.ts: skipped()");
	assert.deepEqual(parsed.entries, []);
	assert.match(parsed.problems[0] ?? "", /empty reason/);
});

test("extra prose after reviewed is malformed rather than silently accepted", () => {
	const parsed = parseLedger("src/a.ts: reviewed with nits");
	assert.deepEqual(parsed.entries, []);
	assert.match(parsed.problems[0] ?? "", /unexpected text/);
});

test("prose and headings are ignored, not reported", () => {
	const parsed = parseLedger("# Coverage\nAll files below were opened.\n\nsrc/a.ts: reviewed");
	assert.deepEqual(parsed.entries, [{ path: "src/a.ts", verdict: "reviewed" }]);
	assert.deepEqual(parsed.problems, []);
});

test("a duplicated path keeps the later line and says so", () => {
	const parsed = parseLedger("src/a.ts: skipped(generated)\nsrc/a.ts: reviewed");
	assert.deepEqual(parsed.entries, [{ path: "src/a.ts", verdict: "reviewed" }]);
	assert.equal(parsed.problems.length, 1);
	assert.match(parsed.problems[0] ?? "", /duplicate/);
});

test("garbage input never throws", () => {
	for (const text of ["", "\n\n", "::::", "skipped", "()", "a: skipped(", "\u0000\u0001"]) {
		const parsed = parseLedger(text);
		assert.ok(Array.isArray(parsed.entries));
		assert.ok(Array.isArray(parsed.problems));
	}
});

test("the accepted reason tokens are the small allowlist, case-insensitively", () => {
	for (const reason of ["generated", "snapshot", "lockfile", "vendored", "binary", "out-of-policy", "Generated"]) {
		assert.equal(isAcceptedSkipReason(reason), true, reason);
	}
	for (const reason of ["no-time", "not-relevant", "generated artefact", "", "skip"]) {
		assert.equal(isAcceptedSkipReason(reason), false, reason);
	}
});
