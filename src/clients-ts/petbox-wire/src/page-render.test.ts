// Behaviour tests for petbox-node-authoring's standalone-page renderer
// (`templates/petbox-node-authoring/page-render.mjs`), pinned case by case: the
// markdown subset it renders, the TOC strip rule, the two QA gates, and the exit
// codes. Fixtures are inline strings only — drafts land in a temp dir so the real
// CLI (exit codes, stdout vs `-o` file, no output on failure) is what is tested.
//
// Run: node --test src/page-render.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "templates", "petbox-node-authoring", "page-render.mjs");

function runCli(draft: string, name = "draft.md") {
	const dir = mkdtempSync(join(tmpdir(), "page-render-"));
	try {
		const input = join(dir, name);
		writeFileSync(input, draft);
		const out = join(dir, "out.html");
		const res = spawnSync(process.execPath, [SCRIPT, input], { encoding: "utf8" });
		return {
			status: res.status,
			stdout: res.stdout ?? "",
			stderr: res.stderr ?? "",
			outExists: existsSync(out),
			out: existsSync(out) ? readFileSync(out, "utf8") : "",
			dir,
			outPath: out,
			input,
		};
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}
}

function cleanup(r: ReturnType<typeof runCli>) {
	rmSync(r.dir, { recursive: true, force: true });
}

const ALGO = `---
doc: algo
title: Graph Traversal
---
# Graph Traversal

Intro with **bold**, *italic*, \`code\`, and a [link](https://example.com/?a=1&b=2).

## BFS

Breadth-first search visits level by level.

\`\`\`html
<script>alert("x")</script>
\`\`\`

## DFS

Depth-first search dives deep.

> [!NOTE]
> Order matters here.

| Node | Visited |
| ---- | ------- |
| **A** | yes |

## Dijkstra

Shortest paths from one source.

## Union-Find

Disjoint set union with path compression.

## Summary

Wrap up.
`;

test("algo sample renders semantic sections and a TOC strip with anchors (>=4 h2)", () => {
	const r = runCli(ALGO);
	try {
		assert.equal(r.status, 0, r.stderr);
		const html = r.stdout;
		assert.match(html, /<html lang="en">/);
		assert.match(html, /<title>Graph Traversal<\/title>/);
		assert.match(html, /<section id="bfs">/);
		assert.match(html, /<section id="dfs">/);
		assert.match(html, /<nav class="toc"/);
		assert.match(html, /<a href="#bfs">BFS<\/a>/);
		assert.match(html, /<a href="#union-find">Union-Find<\/a>/);
		assert.match(html, /position: sticky/);
		assert.match(html, /@media \(prefers-color-scheme: dark\)/);
		assert.match(html, /\[data-theme="dark"\]/);
		assert.match(html, /\[data-theme="light"\]/);
	} finally {
		cleanup(r);
	}
});

test("fewer than 4 h2 sections renders no TOC", () => {
	const r = runCli(`---
doc: generic
---

# Small

Intro.

## One

First.

## Two

Second.
`);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stdout, /class="toc"/);
		assert.match(r.stdout, /<section id="one">/);
	} finally {
		cleanup(r);
	}
});

test("unresolved {{placeholder}} fails with exit 1 and writes no output", () => {
	const r = runCli(`---
doc: algo
---

# BFS

See the diagram: {{graph}}.
`);
	try {
		assert.equal(r.status, 1);
		assert.equal(r.stdout, "");
		assert.match(r.stderr, /\{\{graph\}\}/);
	} finally {
		cleanup(r);
	}

	// With -o: the output file must not be created on gate failure.
	const dir = mkdtempSync(join(tmpdir(), "page-render-"));
	try {
		const input = join(dir, "draft.md");
		const out = join(dir, "out.html");
		writeFileSync(input, "---\ndoc: algo\n---\n\n# T\n\n{{graph}}\n");
		const res = spawnSync(process.execPath, [SCRIPT, input, "-o", out], { encoding: "utf8" });
		assert.equal(res.status, 1);
		assert.equal(res.stdout, "");
		assert.equal(existsSync(out), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a placeholder inside fenced code is literal and passes", () => {
	const r = runCli(`---
doc: generic
---

# T

\`\`\`
{{not_a_placeholder}}
\`\`\`
`);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /\{\{not_a_placeholder\}\}/);
	} finally {
		cleanup(r);
	}
});

test("dark SVG text fill fails (black / hex / rgb), currentColor passes", () => {
	const dark = (fill: string) =>
		`---
doc: sysdesign
---

# Diagram

<svg viewBox="0 0 100 20"><text x="0" y="10" fill="${fill}">label</text></svg>
`;
	for (const fill of ["black", "#000", "#111", "#222", "rgb(0,0,0)"]) {
		const r = runCli(dark(fill));
		try {
			assert.equal(r.status, 1, `fill=${fill} should fail: ${r.stdout}`);
			assert.match(r.stderr, /currentColor/);
			assert.equal(r.stdout, "");
		} finally {
			cleanup(r);
		}
	}

	const styled = runCli(`---
doc: sysdesign
---

# Diagram

<svg viewBox="0 0 100 20"><text x="0" y="10" style="fill:#000">label</text></svg>
`);
	try {
		assert.equal(styled.status, 1);
		assert.match(styled.stderr, /currentColor/);
	} finally {
		cleanup(styled);
	}

	for (const fill of ["currentColor", "var(--fg)", "inherit", "#ffffff", "#eeeeee"]) {
		const r = runCli(dark(fill));
		try {
			assert.equal(r.status, 0, `fill=${fill} should pass: ${r.stderr}`);
			assert.match(r.stdout, /<svg/);
		} finally {
			cleanup(r);
		}
	}
});

test("GFM alert renders with its kind class and a visible label", () => {
	const r = runCli(`---
doc: generic
---

# T

> [!WARNING]
> Careful, this can loop forever.
`);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /<div class="alert alert-warning">/);
		assert.match(r.stdout, /Warning/);
		assert.match(r.stdout, /Careful, this can loop forever\./);
	} finally {
		cleanup(r);
	}
});

test("GFM table renders header and inline-formatted cells", () => {
	const r = runCli(ALGO);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /<table>/);
		assert.match(r.stdout, /<th>Node<\/th>/);
		assert.match(r.stdout, /<td><strong>A<\/strong><\/td>/);
	} finally {
		cleanup(r);
	}
});

test("fenced code is escaped: a <script> inside stays text", () => {
	const r = runCli(ALGO);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /&lt;script&gt;/);
		assert.doesNotMatch(r.stdout, /<script>/);
		assert.match(r.stdout, /<pre><code class="language-html">/);
	} finally {
		cleanup(r);
	}
});

test("missing or unknown doc: fails with exit 1", () => {
	for (const draft of [
		"# No frontmatter at all\n",
		"---\ntitle: No doc here\n---\n\n# T\n\nBody.\n",
		"---\ndoc: banana\n---\n\n# T\n\nBody.\n",
	]) {
		const r = runCli(draft);
		try {
			assert.equal(r.status, 1);
			assert.equal(r.stdout, "");
			assert.match(r.stderr, /doc/);
		} finally {
			cleanup(r);
		}
	}
});

test("lang is auto-detected as ru from a Cyrillic body", () => {
	const r = runCli(`---
doc: generic
---

# Обход в ширину

Текст про граф и его вершины.
`);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /<html lang="ru">/);
	} finally {
		cleanup(r);
	}
});

test("frontmatter lang wins, and -o writes the page to the file", () => {
	const dir = mkdtempSync(join(tmpdir(), "page-render-"));
	try {
		const input = join(dir, "draft.md");
		const out = join(dir, "out.html");
		writeFileSync(input, "---\ndoc: generic\nlang: en\n---\n\n# Заголовок\n\nТекст.\n");
		const res = spawnSync(process.execPath, [SCRIPT, input, "-o", out], { encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout, "");
		const html = readFileSync(out, "utf8");
		assert.match(html, /<html lang="en">/);
		assert.match(html, /<title>Заголовок<\/title>/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing argument is usage + exit 2", () => {
	const res = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
	assert.equal(res.status, 2);
	assert.match(res.stderr, /Usage:/);
	assert.equal(res.stdout, "");
});

test("raw HTML other than svg/figure is escaped as text", () => {
	const r = runCli(`---
doc: generic
---

# T

<div class="x">raw</div>
`);
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /&lt;div class="x"&gt;raw&lt;\/div&gt;/);
		assert.doesNotMatch(r.stdout, /<div class="x">/);
	} finally {
		cleanup(r);
	}
});
