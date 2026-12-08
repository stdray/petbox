/**
 * `worker-local` exists because pi-subagents resolves a role's model as
 * `agentConfig?.model ?? params.model` — a role that names a model cannot be
 * overridden per call, so "the same worker, on the local 260k model" needs its
 * own file. Its body is adapted on purpose (no scout: the local server serves one
 * stream), but its TOOLS and SKILLS must not drift: a worker without `block_end`
 * in `tools:` or without `amd-compact-history` in `skills:` silently loses the
 * context-compression mechanism, which is the whole reason the local tier exists.
 *
 * Prose is therefore exempt and the two capability lists are not. Adding a tool or
 * a rule to one worker without the other reddens this test.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { strict as assert } from "node:assert";
import { test } from "bun:test";

const dir = join(import.meta.dir, "../../agents");

function field(file: string, name: string): string {
	const text = readFileSync(join(dir, file), "utf8");
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match?.[1]) throw new Error(`no frontmatter in ${file}`);
	const line = match[1].split(/\r?\n/).find((l) => l.startsWith(`${name}:`));
	if (!line) throw new Error(`${file} has no "${name}:"`);
	return line.slice(name.length + 1).trim();
}

function listed(file: string, name: string): string[] {
	return field(file, name)
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.sort();
}

test("worker-local carries the same tools as worker", () => {
	assert.deepEqual(listed("worker-local.md", "tools"), listed("worker.md", "tools"));
});

test("worker-local carries the same rules as worker", () => {
	assert.deepEqual(listed("worker-local.md", "skills"), listed("worker.md", "skills"));
});

test("the collapse tools and their rule are in both", () => {
	for (const file of ["worker.md", "worker-local.md"]) {
		assert.ok(listed(file, "tools").includes("block_end"), `${file} lacks block_end`);
		assert.ok(listed(file, "skills").includes("amd-compact-history"), `${file} lacks the rule`);
	}
});

test("the local tier does not spawn, because the server serves one stream", () => {
	const text = readFileSync(join(dir, "worker-local.md"), "utf8");
	assert.equal(/^allowed_subagents:/m.test(text), false);
});
