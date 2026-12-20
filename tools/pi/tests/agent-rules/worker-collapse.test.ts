/**
 * A worker without `block_end` in `tools:` or without `amd-compact-history` in
 * `skills:` silently loses the context-compression mechanism. Pin both on
 * `worker.md` — the only worker role since the local-model pair was removed
 * (its `strata/…` model pin pointed at a provider that no longer exists).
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

test("the collapse tools and their rule are in worker", () => {
	assert.ok(listed("worker.md", "tools").includes("block_end"), "worker.md lacks block_end");
	assert.ok(
		listed("worker.md", "skills").includes("amd-compact-history"),
		"worker.md lacks the rule",
	);
});
