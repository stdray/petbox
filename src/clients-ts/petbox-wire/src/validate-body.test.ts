// Behaviour tests for petbox-node-authoring's validate-body.mjs — the WARNING level
// (work: node-authoring-why-and-term-definitions) and the opt-in `--page` structural checks
// by doc type (work: unified-format-validator-structural). The validator's structural checks (SVG
// allowlist, pseudo-headings, ...) are pinned against MarkdownRenderer by the .NET drift guard
// (NodeAuthoringSkillSvgDriftTests.cs); this file covers the softer, non-mechanical norm added on
// top of that: a long body should lead with a `## Why` / `## Зачем` section, and a violation of
// that norm is a WARNING (stdout, exit 0) — never a hard failure like the checks above it.
//
// Run: node --test src/validate-body.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALIDATOR = join(HERE, "templates", "petbox-node-authoring", "validate-body.mjs");

function runValidator(
  draft: string,
  args: readonly string[] = [],
): { stdout: string; stderr: string; status: number | null } {
  const dir = mkdtempSync(join(tmpdir(), "petbox-validate-body-"));
  const draftPath = join(dir, "draft.md");
  try {
    writeFileSync(draftPath, draft, "utf8");
    const res = spawnSync(process.execPath, [VALIDATOR, ...args, draftPath], { encoding: "utf8" });
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", status: res.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 12 non-empty lines, first heading is not Why/Зачем — must cross the >10 threshold.
const LONG_BODY_NO_WHY = [
  "## Mechanism",
  "",
  ...Array.from({ length: 11 }, (_, i) => `Detail line ${i + 1} about the implementation.`),
].join("\n");

const LONG_BODY_WITH_WHY = [
  "## Why",
  "",
  "This breaks onboarding for a reader with no session context.",
  "",
  "## Mechanism",
  "",
  ...Array.from({ length: 11 }, (_, i) => `Detail line ${i + 1} about the implementation.`),
].join("\n");

const LONG_BODY_WITH_ZACHEM = [
  "## Зачем",
  "",
  "Без этого правило не проверяется механически.",
  "",
  "## Механизм",
  "",
  ...Array.from({ length: 11 }, (_, i) => `Строка деталей ${i + 1}.`),
].join("\n");

const SHORT_BODY_NO_WHY = "## Mechanism\n\nOne short paragraph, well under the line threshold.";

const pageDraft = (frontmatter: readonly string[], body: readonly string[]): string =>
  ["---", ...frontmatter, "---", "", ...body].join("\n");

// A complete doc=algo page: Условие states the expected output (нужно/вернуть), Ловушки has
// two items, Схема present. Exactly 10 non-empty lines, so the unrelated Why warning stays out.
const ALGO_OK = pageDraft(["doc: algo"], [
  "## Условие",
  "",
  "Нужно вернуть сумму двух чисел.",
  "",
  "## Ловушки",
  "",
  "- Граница пустого входа.",
  "- Переполнение на больших значениях.",
  "",
  "## Схема",
  "",
  "Вход -> сумма.",
]);

const ALGO_NO_TRAPS = pageDraft(["doc: algo"], [
  "## Условие",
  "",
  "Нужно вернуть сумму двух чисел.",
  "",
  "## Схема",
  "",
  "Вход -> сумма.",
]);

test("validate-body.mjs: long body without a Why/Зачем lead warns on stdout, exit 0", () => {
  const { stdout, status } = runValidator(LONG_BODY_NO_WHY);
  assert.equal(status, 0, "a missing Why lead is a warning, not a violation — exit must stay 0");
  assert.match(stdout, /warning:.*Why.*Зачем/s, "stdout must carry the warning naming both headings");
});

test("validate-body.mjs: long body leading with '## Why' is silent on the norm", () => {
  const { stdout, status } = runValidator(LONG_BODY_WITH_WHY);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /warning:/, "a body that already leads with Why must not warn");
});

test("validate-body.mjs: long body leading with '## Зачем' (Russian-language project) is silent too", () => {
  const { stdout, status } = runValidator(LONG_BODY_WITH_ZACHEM);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /warning:/);
});

test("validate-body.mjs: a short body under the line threshold never warns, Why or not", () => {
  const { stdout, status } = runValidator(SHORT_BODY_NO_WHY);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /warning:/, "the norm only applies past the line threshold");
});

test("validate-body.mjs: a real violation still exits 1 even when the Why warning also fires", () => {
  // Same shape as LONG_BODY_NO_WHY, plus a pseudo-heading violation the validator already checks.
  const draft = LONG_BODY_NO_WHY + "\n\n==fake heading==\n";
  const { stdout, stderr, status } = runValidator(draft);
  assert.equal(status, 1, "a real violation must still fail the gate");
  assert.match(stderr, /pseudo-heading/, "the violation itself is reported on stderr as before");
  assert.match(stdout, /warning:/, "the warning is independent and still prints alongside the violation");
});

test("validate-body.mjs --page: missing frontmatter is a violation", () => {
  const body = ALGO_OK.slice(ALGO_OK.indexOf("## Условие"));
  const { stderr, status } = runValidator(body, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /--page requires leading YAML frontmatter/);
});

test("validate-body.mjs --page: frontmatter without doc: is a violation", () => {
  const draft = pageDraft(["title: Без типа"], ["## Условие", "", "Нужно вернуть сумму."]);
  const { stderr, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /missing a `doc:` value/);
});

test("validate-body.mjs --page: an unknown doc value is a violation", () => {
  const draft = pageDraft(["doc: essay"], ["## Условие", "", "Нужно вернуть сумму."]);
  const { stderr, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /line 2: --page unknown doc value "essay"/);
});

test("validate-body.mjs --page doc=algo: a missing Ловушки section is a violation", () => {
  const { stderr, status } = runValidator(ALGO_NO_TRAPS, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /missing required `## Ловушки` section/);
});

test("validate-body.mjs --page doc=algo: Ловушки with only one list item is a violation", () => {
  const draft = pageDraft(["doc: algo"], [
    "## Условие",
    "",
    "Нужно вернуть сумму двух чисел.",
    "",
    "## Ловушки",
    "",
    "- Только одна ловушка.",
    "",
    "## Схема",
    "",
    "Вход -> сумма.",
  ]);
  const { stderr, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /`## Ловушки` section has fewer than 2 list items \(found 1\)/);
});

test("validate-body.mjs --page doc=algo: list items inside a code fence do not count toward Ловушки", () => {
  const draft = pageDraft(["doc: algo"], [
    "## Условие",
    "",
    "Нужно вернуть сумму двух чисел.",
    "",
    "## Ловушки",
    "",
    "- Только одна настоящая ловушка.",
    "",
    "```md",
    "- Фейковая ловушка в коде.",
    "- Вторая фейковая.",
    "```",
    "",
    "## Схема",
    "",
    "Вход -> сумма.",
  ]);
  const { stderr, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /fewer than 2 list items \(found 1\)/, "fenced items are blanked before counting");
});

test("validate-body.mjs --page doc=algo: a complete page is clean", () => {
  const { stdout, stderr, status } = runValidator(ALGO_OK, ["--page"]);
  assert.equal(status, 0);
  assert.doesNotMatch(stderr, /violation/);
  assert.match(stdout, /OK — no author-facing violations/);
});

test("validate-body.mjs --page doc=algo: Условие without an expected-output verb warns but keeps exit 0", () => {
  const draft = pageDraft(["doc: algo"], [
    "## Условие",
    "",
    "Даны два числа a и b.",
    "",
    "## Ловушки",
    "",
    "- Граница пустого входа.",
    "- Переполнение на больших значениях.",
    "",
    "## Схема",
    "",
    "Вход -> сумма.",
  ]);
  const { stdout, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 0, "the Условие wording check is a warning, not a violation");
  assert.match(stdout, /warning: --page doc=algo: `## Условие` does not say what to return/);
});

test("validate-body.mjs --page doc=sysdesign: a missing Как отвечать section is a violation", () => {
  const draft = pageDraft(["doc: sysdesign"], ["## Что спросят", "", "Как спроектировать короткий URL."]);
  const { stderr, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 1);
  assert.match(stderr, /missing required `## Как отвечать` section/);
});

test("validate-body.mjs --page doc=generic: no section requirements", () => {
  const draft = pageDraft(["doc: generic"], ["## Заметки", "", "Одна секция — и этого достаточно."]);
  const { stdout, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 0);
  assert.match(stdout, /OK — no author-facing violations/);
});

test("validate-body.mjs without --page: structural page requirements do not apply", () => {
  const { stdout, status } = runValidator(ALGO_NO_TRAPS);
  assert.equal(status, 0, "the same draft that fails --page must pass in node-body mode unchanged");
  assert.match(stdout, /OK — no author-facing violations/);
});

test("validate-body.mjs --page doc=algo: a compliant long page gets no Why warning (page mode leads with Условие)", () => {
  const draft = pageDraft(["doc: algo"], [
    "## Условие",
    "",
    "Нужно вернуть сумму двух чисел.",
    "Даны числа a и b, каждое на отдельной строке ввода.",
    "Формат строки: первое число, пробел, второе число.",
    "",
    "## Ловушки",
    "",
    "- Граница пустого входа.",
    "- Переполнение на больших значениях.",
    "",
    "## Схема",
    "",
    "Вход -> сумма.",
  ]);
  const { stdout, status } = runValidator(draft, ["--page"]);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /does not lead with a/, "the Why nudge is node-body mode only — a page draft must not warn");
  assert.match(stdout, /OK — no author-facing violations/);
});

// --- diagram-discipline warnings (SKILL.md section (c)): stdout only, exit never changes ---

const CLEAN_DIAGRAM = [
  "<figure>",
  '<svg viewBox="0 0 200 100" role="img" aria-labelledby="bridge-title bridge-desc"><title id="bridge-title">The bridge is struck through.</title><desc id="bridge-desc">The bridge is struck through.</desc>',
  '<rect x="10" y="10" width="40" height="20"/><path d="M50 20 H90" stroke="currentColor"/><text x="10" y="50">A</text>',
  "</svg>",
  "<figcaption>The bridge is struck through.</figcaption>",
  "</figure>",
].join("\n");

const diagramOf = (inner: string): string =>
  [`<svg viewBox="0 0 400 200" role="img">${inner}</svg>`, "<figcaption>The claim.</figcaption>"].join("\n");

test("validate-body.mjs: a clean small diagram emits no diagram warnings", () => {
  const { stdout, status } = runValidator(CLEAN_DIAGRAM);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /warning:/);
  assert.match(stdout, /OK — no author-facing violations/);
});

test("validate-body.mjs: more than 9 labeled nodes warns (budget 9), exit 0", () => {
  const texts = Array.from({ length: 10 }, (_, i) => `<text x="${i * 10}" y="20">N${i + 1}</text>`).join("");
  const { stdout, status } = runValidator(diagramOf(`<title>Ten labels.</title>${texts}`));
  assert.equal(status, 0, "diagram discipline is a warning, not a violation");
  assert.match(stdout, /warning:.*diagram complexity: 10 <text> elements \(budget 9 labeled nodes\)/s);
});

test("validate-body.mjs: more than 12 connectors warns, exit 0", () => {
  const paths = Array.from({ length: 13 }, (_, i) => `<path d="M${i * 10} 0 H${i * 10 + 5}"/>`).join("");
  const { stdout, status } = runValidator(diagramOf(`<title>Many connectors.</title>${paths}`));
  assert.equal(status, 0);
  assert.match(stdout, /warning:.*diagram complexity: 13 connector elements \(path\/line\/polyline, budget 12\)/s);
});

test("validate-body.mjs: <title> after <defs> warns (title must be the first child of <svg>)", () => {
  const { stdout, status } = runValidator(
    diagramOf('<defs><marker id="a"/></defs><title>Late title.</title><rect x="0" y="0" width="10" height="10"/>'),
  );
  assert.equal(status, 0);
  assert.match(stdout, /warning:.*<title> is present but is not the first child of <svg>/s);
});

test("validate-body.mjs: id'd <title> without aria-labelledby warns", () => {
  const { stdout, status } = runValidator(
    diagramOf('<title id="claim-title">Idded title, no aria.</title><rect x="0" y="0" width="10" height="10"/>'),
  );
  assert.equal(status, 0);
  assert.match(stdout, /warning:.*has no aria-labelledby/s);
});

test("validate-body.mjs: aria-labelledby not referencing the id'd <title> warns (and does not double-warn)", () => {
  const draft = [
    '<svg viewBox="0 0 400 200" role="img" aria-labelledby="other-title"><title id="claim-title">Wrong ref.</title><rect x="0" y="0" width="10" height="10"/></svg>',
    "<figcaption>The claim.</figcaption>",
  ].join("\n");
  const { stdout, status } = runValidator(draft);
  assert.equal(status, 0);
  assert.match(stdout, /warning:.*aria-labelledby does not reference title id "claim-title"/s);
  assert.doesNotMatch(stdout, /has no aria-labelledby/, "the attribute is present, so the absent-attribute warning must not also fire");
});

test("validate-body.mjs: writing-mode vertical text warns", () => {
  const { stdout, status } = runValidator(
    diagramOf('<title>Vertical label.</title><text writing-mode="vertical-rl" x="0" y="0">Side</text>'),
  );
  assert.equal(status, 0);
  assert.match(stdout, /warning:.*writing-mode/s);
});

test("validate-body.mjs: an svg inside a code fence does not warn", () => {
  const texts = Array.from({ length: 10 }, (_, i) => `<text x="${i * 10}" y="20">N${i + 1}</text>`).join("");
  const draft = ["```svg", `<svg role="img"><defs/><title>Fenced.</title>${texts}</svg>`, "```"].join("\n");
  const { stdout, status } = runValidator(draft);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /warning:/, "fenced examples are blanked before every check");
});
