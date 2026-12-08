/**
 * The git half: smoke assertions against this repository itself — no temp repos, no fixtures.
 *
 * The fixed base is `origin/main`, as a real review would use. On a branch that has not committed
 * yet HEAD *is* origin/main, so the smoke falls back exactly one commit to keep the non-empty
 * assertion meaningful; after the branch's own commit it runs against `origin/main` proper.
 */

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "bun:test";

import {
	ACCEPTED_SKIP_REASONS,
	computeScope,
	defaultBase,
	parseNameStatus,
	parseNumstat,
} from "../../extensions/review-scope/scope.ts";

const ROOT = resolve(import.meta.dir, "../../../..");
const NUL = "\u0000";

function rev(ref: string): string | undefined {
	try {
		return execFileSync("git", ["rev-parse", ref], { cwd: ROOT, encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
}

test("the default base is a commit: git merge-base origin/main HEAD", () => {
	const resolved = defaultBase(ROOT);
	assert.equal(resolved.ok, true);
	if (!resolved.ok) return;
	assert.match(resolved.base, /^[0-9a-f]{40}$/);
});

test("against the repo itself, origin/main yields a non-empty in-scope scope", () => {
	const head = rev("HEAD");
	const origin = rev("origin/main");
	assert.ok(head && origin, "this smoke test needs a git checkout with origin/main");
	const base = head === origin ? "origin/main~1" : "origin/main";

	const result = computeScope({ base, cwd: ROOT });
	assert.equal(result.ok, true, result.ok ? "" : result.error);
	if (!result.ok) return;

	const scope = result.scope;
	assert.equal(scope.base, rev(base), "the scope echoes the resolved base");
	assert.ok(scope.in_scope.length > 0, `no in-scope files against ${base}`);
	assert.equal(scope.counts.in_scope, scope.in_scope.length);
	assert.equal(scope.counts.changed, scope.in_scope.length + scope.excluded.length);

	for (const entry of scope.in_scope) {
		assert.ok(entry.path.length > 0);
		assert.match(entry.status, /^[A-Z]/);
		assert.ok(!entry.path.includes("\\"), `${entry.path} must be a git path`);
	}
	for (const entry of scope.excluded) {
		const token = entry.reason.split(":")[0] ?? "";
		assert.ok(
			(ACCEPTED_SKIP_REASONS as readonly string[]).includes(token),
			`${entry.path}: ${entry.reason} does not start with an accepted token`,
		);
	}
});

test("an unknown base is data, not a throw", () => {
	const result = computeScope({ base: "no-such-ref-xyzzy", cwd: ROOT });
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.ok(result.error.length > 0);
});

test("a range with no changes is an empty scope, not an error", () => {
	const head = rev("HEAD");
	assert.ok(head);
	if (!head) return;
	const result = computeScope({ base: head, cwd: ROOT });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.scope.in_scope, []);
	assert.deepEqual(result.scope.excluded, []);
	assert.equal(result.scope.counts.changed, 0);
});

test("name-status -z parses a modification and a rename, new path kept", () => {
	const changes = parseNameStatus(`M${NUL}src/a.ts${NUL}R099${NUL}src/old.ts${NUL}src/new.ts${NUL}D${NUL}src/gone.ts${NUL}`);
	assert.deepEqual(changes, [
		{ status: "M", path: "src/a.ts" },
		{ status: "R099", path: "src/new.ts", from: "src/old.ts" },
		{ status: "D", path: "src/gone.ts" },
	]);
});

test("numstat -z keeps the counts, including across a rename, and leaves binaries count-less", () => {
	const stats = parseNumstat(
		`12\t3\tsrc/a.ts${NUL}-\t-\tlogo.png${NUL}7\t1\t${NUL}src/old.ts${NUL}src/new.ts${NUL}`,
	);
	assert.deepEqual(stats.get("src/a.ts"), { additions: 12, deletions: 3 });
	assert.equal(stats.has("logo.png"), false);
	assert.deepEqual(stats.get("src/new.ts"), { additions: 7, deletions: 1 });
});
