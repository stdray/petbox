/**
 * The classification policy, pinned case by case. This is the half of the review gate that used to
 * be a reviewer's judgement: a test file skipped as "just tests", or a generated JSON opened as if
 * it were source. Each assertion below is a file that actually appears in this repo's diffs.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import {
	ACCEPTED_SKIP_REASONS,
	classifyPath,
	isMarkdownPath,
	isTestPath,
} from "../../extensions/review-scope/scope.ts";

test("a test file is IN scope — that is where a regression gets caught", () => {
	for (const path of [
		"tests/PetBox.Tests/Tasks/ObservationKindAndDedupTests.cs",
		"tools/pi/tests/review-scope/coverage.test.ts",
		"src/PetBox.Web/ts/board.test.ts",
		"src/clients-ts/petbox-client/test/data.test.ts",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, true, `${path} must be reviewed`);
		assert.equal(verdict.inScope && verdict.kind, "test");
	}
});

test("markdown is IN scope — docs and role/rule files are reviewed prose", () => {
	for (const path of [
		"AGENTS.md",
		"doc/agent-wiring.md",
		"tools/pi/rules/amd-review-method.md",
		".claude/skills/analysis-workspace/SKILL.md",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, true, `${path} must be reviewed`);
		assert.equal(verdict.inScope && verdict.kind, "markdown");
	}
});

test("ordinary source and config are IN scope", () => {
	for (const path of [
		"src/PetBox.Web/Tasks/ObservationDedupService.cs",
		"build.cs",
		".gitignore",
		"src/PetBox.Web/appsettings.json",
		"src/PetBox.Web/wwwroot/favicon.svg",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, true, `${path} must be reviewed`);
		assert.equal(verdict.inScope && verdict.kind, "source");
	}
});

test("data/ is out of scope as the runtime volume, not source", () => {
	const verdict = classifyPath("data/petbox.db-wal");
	assert.equal(verdict.inScope, false);
	assert.equal(verdict.inScope === false && verdict.reason, "out-of-policy");
	assert.match(verdict.inScope === false ? verdict.why : "", /runtime volume/);
});

test("generated artefacts are out: doc/api, the wire's default-agents copy, build output", () => {
	for (const path of [
		"doc/api/PetBox.Web.json",
		"doc/api/PetBox.Mcp.json",
		"src/clients-ts/petbox-wire/src/default-agents.json",
		"src/PetBox.Core/obj/Debug/net10.0/Foo.g.cs",
		"src/PetBox.Web/bin/Release/app.dll",
		"artifacts/coverage.xml",
		"src/PetBox.Web/wwwroot/app.min.js",
		"src/PetBox.Web/wwwroot/app.js.map",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "generated", `${path} reason`);
	}
});

test("a tracked bin/ file is IN scope — bin/ is build output only in the .NET layout", () => {
	// The defect this pins: `bin` was a blanket excluded SEGMENT, so the wire's handwritten CLI
	// launcher dropped out of every review scope as "build output, not tracked source" — a reason
	// that was false, since this file is tracked and hand-edited.
	for (const path of ["src/clients-ts/petbox-wire/bin/petbox-wire.js", "src/clients-ts/petbox-wire/bin/petbox-wire.ts"]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, true, `${path} is tracked source and must be reviewed`);
		assert.equal(verdict.inScope && verdict.kind, "source");
	}

	// Still excluded where it really is build output.
	for (const path of [
		"src/PetBox.Web/bin/Debug/net10.0/PetBox.Web.dll",
		"src/PetBox.Web/bin/Debug/net10.0/PetBox.Web.deps.json",
		"tools/x/bin/Release/thing",
		"src/PetBox.Core/obj/Debug/net10.0/PetBox.Core.dll",
		"artifacts/coverage.xml",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "generated", `${path} reason`);
	}
	// A directory merely NAMED bin with no configuration under it is not output either.
	assert.equal(classifyPath("tools/pi/bin/helper.mjs").inScope, true);
});

test("a research 02-snapshot.md is OUT — a dated measurement table, not prose to review", () => {
	// The real files, as they are tracked today.
	for (const path of [
		"research/agent-behaviour/02-snapshot.md",
		"research/backup-harness/02-snapshot.md",
		"research/task-process/02-snapshot.md",
		"research/flow-control/02-snapshot-2026-08-27.md",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "snapshot", `${path} reason`);
	}

	// The analysis chapters beside it are reviewed prose, and stay IN — the snapshot rule is not
	// "anything under research/ is excluded".
	for (const path of [
		"research/agent-behaviour/10-proza-kanon-byudzhety.md",
		"research/agent-behaviour/00-INDEX.md",
		"research/spec-plan-convention.md",
		"research/flow-control/03-industry-patterns.md",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, true, `${path} must be reviewed`);
		assert.equal(verdict.inScope && verdict.kind, "markdown");
	}
	// Only the `02-snapshot` shape is the recorded measurement — `02-` anything else is not.
	assert.equal(classifyPath("research/agent-behaviour/02-notes.md").inScope, true);
});

test("snapshots are out, including playwright's *-snapshots directories", () => {
	for (const path of [
		"tests/PetBox.E2ETests/__snapshots__/home.snap",
		"src/PetBox.Web/ts/__snapshots__/board.snap.txt",
		"tests/PetBox.E2ETests/HomeTests.cs-snapshots/home-win32.png",
		"tests/PetBox.E2ETests/Home.expected.approved.txt",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "snapshot", `${path} reason`);
	}
});

test("lockfiles are out — the package manager owns the resolution", () => {
	for (const path of ["src/PetBox.Web/bun.lock", "bun.lockb", "src/clients-ts/package-lock.json", "pnpm-lock.yaml"]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "lockfile", `${path} reason`);
	}
});

test("vendored copies are out", () => {
	for (const path of [
		"node_modules/typebox/build/index.d.ts",
		"vendor/libfoo/foo.c",
		"src/PetBox.Web/third_party/thing.js",
		"ExternalAnnotations/ModelContextProtocol.Core/annotations.xml",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false, `${path} must be excluded`);
		assert.equal(verdict.inScope === false && verdict.reason, "vendored", `${path} reason`);
	}
});

test("a binary blob is out — the repo ships one native DLL", () => {
	const verdict = classifyPath("src/PetBox.Log.Core/native/sqlean-regexp/win-x64/regexp.dll");
	assert.equal(verdict.inScope, false);
	assert.equal(verdict.inScope === false && verdict.reason, "binary");
	assert.equal(classifyPath("src/PetBox.Web/wwwroot/logo.png").inScope, false);
});

test("SQL files and text assets stay in scope, so the binary rule is not a blanket size test", () => {
	for (const path of ["src/PetBox.Core/Migrations/M001_Init.sql", "README.md", "deploy/RESTORE.md"]) {
		assert.equal(classifyPath(path).inScope, true, `${path} must be reviewed`);
	}
});

test("windows separators and a ./ prefix are normalised, not misclassified", () => {
	const verdict = classifyPath(".\\src\\PetBox.Web\\Tasks\\ObservationDedupService.cs");
	assert.equal(verdict.inScope, true);
	assert.equal(verdict.inScope && verdict.kind, "source");
	assert.equal(classifyPath("./data/x.db").inScope, false);
	assert.equal(isTestPath("./tests/Foo/Bar.cs"), true);
	assert.equal(isMarkdownPath("./AGENTS.md"), true);
});

test("every exclusion reason starts with an accepted ledger token", () => {
	for (const path of [
		"data/x.db",
		"doc/api/PetBox.Web.json",
		"node_modules/x/index.js",
		"bun.lock",
		"a/b.snap",
		"logo.png",
	]) {
		const verdict = classifyPath(path);
		assert.equal(verdict.inScope, false);
		if (verdict.inScope) continue;
		assert.ok(
			(ACCEPTED_SKIP_REASONS as readonly string[]).includes(verdict.reason),
			`${path}: ${verdict.reason} is not an accepted token`,
		);
	}
});
