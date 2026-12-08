/**
 * The arithmetic of coverage: a ledger that names a file is not a file that was opened. `total` is
 * the in-scope count, `reviewed` counts in-scope `reviewed` lines only, and a skip is present but
 * not reviewed — the numbers a reviewer's "I covered everything" claim has to survive.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import { crossCheck, parseLedger, type ExcludedEntry, type Scope } from "../../extensions/review-scope/scope.ts";

function scopeOf(paths: readonly string[], excluded: readonly ExcludedEntry[] = []): Scope {
	return {
		base: "deadbeef",
		in_scope: paths.map((path) => ({ path, status: "M" })),
		excluded,
		counts: { changed: paths.length + excluded.length, in_scope: paths.length, excluded: excluded.length },
	};
}

function report(paths: readonly string[], ledger: string, excluded: readonly ExcludedEntry[] = []) {
	return crossCheck(scopeOf(paths, excluded), parseLedger(ledger));
}

test("reviewed/total counts only in-scope reviewed lines", () => {
	const result = report(["src/a.ts", "src/b.md", "tests/c.test.ts"], "src/a.ts: reviewed\nsrc/b.md: reviewed");
	assert.equal(result.coverage, "2/3");
	assert.equal(result.reviewed, 2);
	assert.equal(result.total, 3);
	assert.deepEqual(result.missing, ["tests/c.test.ts"]);
});

test("a skipped in-scope file is present but not reviewed", () => {
	const result = report(["src/a.ts", "src/b.md"], "src/a.ts: reviewed\nsrc/b.md: skipped(vendored)");
	assert.deepEqual(result.missing, []);
	assert.equal(result.coverage, "1/2");
	assert.deepEqual(result.bad_reason, []);
});

test("an in-scope file with no ledger line at all is missing", () => {
	const result = report(["src/a.ts", "src/b.ts"], "src/a.ts: reviewed");
	assert.deepEqual(result.missing, ["src/b.ts"]);
});

test("a ledger line naming a file outside the diff is unknown", () => {
	const result = report(["src/a.ts"], "src/a.ts: reviewed\nsrc/ghost.ts: reviewed");
	assert.deepEqual(result.unknown, ["src/ghost.ts"]);
	assert.equal(result.coverage, "1/1");
});

test("an excluded file may be skipped in the ledger without being missing or unknown", () => {
	const excluded = [{ path: "data/petbox.db", reason: "out-of-policy: runtime volume" }];
	const result = report(["src/a.ts"], "src/a.ts: reviewed\ndata/petbox.db: skipped(out-of-policy)", excluded);
	assert.deepEqual(result.missing, []);
	assert.deepEqual(result.unknown, []);
	assert.equal(result.coverage, "1/1");
});

test("a skip whose reason is not an accepted token is bad_reason, in scope or not", () => {
	const result = report(
		["src/a.ts", "src/b.ts"],
		"src/a.ts: reviewed\nsrc/b.ts: skipped(did not feel like it)\ndata/x.db: skipped(tired)",
		[{ path: "data/x.db", reason: "out-of-policy: runtime volume" }],
	);
	assert.deepEqual(result.bad_reason, [
		{ path: "src/b.ts", reason: "did not feel like it" },
		{ path: "data/x.db", reason: "tired" },
	]);
});

test("an accepted reason is accepted case-insensitively", () => {
	const result = report(["src/a.ts"], "src/a.ts: skipped(Generated)");
	assert.deepEqual(result.bad_reason, []);
	assert.equal(result.coverage, "0/1");
});

test("malformed ledger lines are problems, and the file they meant is still missing", () => {
	const result = report(["src/a.ts"], "src/a.ts reviewed");
	assert.deepEqual(result.missing, ["src/a.ts"]);
	assert.equal(result.coverage, "0/1");
	assert.equal(result.problems.length, 1);
});

test("problems from the parse are carried into the report", () => {
	const result = report(["src/a.ts"], "src/a.ts: skipped\nsrc/a.ts: reviewed\nsrc/a.ts: reviewed");
	assert.equal(result.coverage, "1/1");
	assert.equal(result.problems.length, 2);
});

test("an empty diff is 0/0, not a division by zero", () => {
	const result = report([], "");
	assert.equal(result.coverage, "0/0");
	assert.equal(result.total, 0);
	assert.deepEqual(result.missing, []);
});

test("a ledger of pure garbage returns a report instead of throwing", () => {
	const result = report(["src/a.ts"], "\u0000\n(()))\n::: reviewed");
	assert.equal(typeof result.coverage, "string");
	assert.deepEqual(result.missing, ["src/a.ts"]);
});

test("old names of renames count as inside the diff when the caller supplies them", () => {
	const known = new Set(["src/new-name.ts", "src/old-name.ts"]);
	const result = crossCheck(scopeOf(["src/new-name.ts"]), parseLedger("src/old-name.ts: reviewed"), known);
	assert.deepEqual(result.unknown, []);
});
