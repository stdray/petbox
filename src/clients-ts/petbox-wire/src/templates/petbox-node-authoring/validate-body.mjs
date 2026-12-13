// petbox: managed
// validate-body.mjs — author-side self-check for a PetBox node/comment body draft.
//
// Zero dependencies, no PetBox sources needed. Usage:  node validate-body.mjs [--page] <draft.md>
// Exit: 0 = clean, 1 = violations listed below, 2 = bad usage.
// A WARNING (missing Why/Зачем lead on a long body, SKILL.md section (e); over-budget or
// inaccessible diagrams, section (c)) is a separate,
// softer class: it prints to stdout but never changes the exit code, even alone.
// With --page the draft must also carry leading YAML frontmatter with a `doc:` value
// (algo | sysdesign | generic) and satisfy that doc type's structural section requirements
// (see the --page block below); without --page only the checks that were always here run.
//
// Shipped as a REAL FILE next to SKILL.md (skill-files.ts's `extraFiles`), materialized by
// `petbox-wire apply`/`wire` on every skill surface (.claude/skills/petbox-node-authoring/,
// .factory/skills/petbox-node-authoring/) — never pasted from a fenced code block in SKILL.md.
// That used to be the delivery path (save the block below as validate-body.mjs) and it broke on
// at least one shell/tool pipeline that collapses backslash pairs on write (observation
// bash-quoting-collapses-backslashes-not-just-echo): a re-typed copy of this file's own
// `/\\n/g` regex silently became `/\n/g`, and the validator it produced flagged every real
// newline as a fake violation. Running THIS file — the one the kit actually wrote to disk, byte
// for byte — removes the re-typing step that failure mode depends on.
//
// The first line above is the origin marker (origin-marker.ts's comment-marker contract,
// mirroring the `# petbox: managed` comment the markdown templates carry in their frontmatter):
// it is what lets `petbox-wire apply` tell "our render, safe to refresh" apart from a file the
// project edited by hand, the same clobber-safety writeArtifact already gives every other
// managed file.
//
// The two constants below are parsed by a drift-guard test in the PetBox repo (which owns the
// real sanitizer: NodeAuthoringSkillSvgDriftTests.cs, reading THIS file, not SKILL.md's prose) —
// keep them machine-parseable: single line, double-quoted, this exact shape.

import { readFileSync } from "node:fs";

const ALLOWED_TAGS = "svg g path rect circle ellipse line polyline polygon text tspan marker defs title desc use";
const FORBIDDEN_TAGS = "script style foreignObject image";

const allowed = new Set(ALLOWED_TAGS.split(" "));
const forbidden = new Set(FORBIDDEN_TAGS.split(" "));
const urlFnAttrs = ["fill", "stroke", "marker-start", "marker-mid", "marker-end"];

const argv = process.argv.slice(2);
const pageMode = argv.includes("--page");
const file = argv.find((a) => a !== "--page");
if (!file) {
  console.error("usage: node validate-body.mjs [--page] <draft.md>");
  process.exit(2);
}
const raw = readFileSync(file, "utf8");

// Code never reaches the sanitizer, so it is excluded from every check below. Fenced blocks and
// inline code spans are blanked WITHOUT deleting their newlines, so reported line numbers stay true.
const blank = (m) => m.replace(/[^\n]/g, " ");
const text = raw
  .replace(/^(```|~~~).*?^\1.*$/gms, blank)
  .replace(/`[^`\n]+`/g, blank);

const problems = [];
const lineAt = (idx) => raw.slice(0, idx).split("\n").length;
const flag = (idx, msg) => problems.push("line " + lineAt(idx) + ": " + msg);

// A literal backslash-n in prose renders as the letter n glued to whatever came before it —
// use a real blank line for a paragraph break (fenced code blocks are excluded above).
for (const m of text.matchAll(/\\n/g))
  flag(m.index, 'a literal backslash-n in prose renders as mush — use a real blank line ("\\n" is not a line break)');

// ==highlight== / --pseudo-heading-- : the renderer has no such syntax; the markers survive
// literally or the line mangles. Use a ## heading.
for (const m of text.matchAll(/^(==[^=\n]+==|--[^-\n]+--)\s*$/gm))
  flag(m.index, '"' + m[1] + '" is a pseudo-heading — the renderer has no such syntax; use a ## heading');

// Forbidden tags are stripped — WITH their contents — wherever they appear, inside or outside <svg>.
for (const m of text.matchAll(/<(script|style|foreignObject|image)[\s/>]/gi))
  flag(m.index, "<" + m[1] + "> is forbidden — the renderer strips it and its contents outright");

// Walk the tags inside <svg>...</svg> regions and check each against the allowlist and the
// local-only reference rules. Tags outside <svg> are ordinary (sanitized) HTML, not diagram rules.
const tagRx = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
let svgDepth = 0;
for (const m of text.matchAll(tagRx)) {
  const [whole, slash, name, attrs] = m;
  const tag = name.toLowerCase();
  if (slash) {
    if (tag === "svg") svgDepth = Math.max(0, svgDepth - 1);
    continue;
  }
  const insideSvg = svgDepth > 0;
  if (tag === "svg" && !whole.endsWith("/>")) svgDepth++;
  if (!insideSvg || forbidden.has(tag)) continue; // forbidden is reported by the whole-text scan

  if (!allowed.has(tag))
    flag(m.index, "<" + name + "> is not in the SVG allowlist — it is stripped at render time. Allowed: " + ALLOWED_TAGS);

  // href / xlink:href on an SVG element must be a fragment IN THIS DOCUMENT (an external SVG
  // reference is a real attack class; the sanitizer nulls anything not starting with #).
  for (const h of attrs.matchAll(/((?:xlink:)?href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const value = h[2] ?? h[3];
    if (value !== "" && !value.startsWith("#"))
      flag(m.index, h[1] + '="' + value + '" on <' + name + "> is an external reference — only a local #fragment survives");
  }

  // fill/stroke/marker-* may carry ONLY an exactly-local url(#id); anything else loses the whole
  // attribute. No paint-server element (gradient/pattern/filter) is on the allowlist, so there is
  // nothing else for a url() to legitimately point at.
  for (const attr of urlFnAttrs) {
    const v = new RegExp(attr + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', "i").exec(attrs);
    const value = v && (v[1] ?? v[2]);
    if (value && /url\(/i.test(value) && !/^url\(#[A-Za-z][\w:.-]*\)$/.test(value.trim()))
      flag(m.index, attr + '="' + value + '" carries a non-local url(...) — the whole attribute is stripped unless it is exactly url(#id)');
  }
}

// --- --page: structural checks by document type (doc: frontmatter) ---
// Opt-in via --page; without the flag none of this runs and behavior above is unchanged.
// Sections are split on `## ` headings in the fence-blanked `text`, so a heading or a list
// item inside a code fence never counts — the same exclusion every check above relies on.
if (pageMode) {
  const rawLines = raw.split(/\r?\n/);
  let doc = null;
  let docLine = 1;
  let frontmatterClosed = false;
  const hasFrontmatter = rawLines[0] != null && rawLines[0].replace(/^\uFEFF/, "").trim() === "---";
  if (hasFrontmatter) {
    for (let i = 1; i < rawLines.length; i++) {
      if (rawLines[i].trim() === "---") {
        frontmatterClosed = true;
        break;
      }
      const m = /^\s*doc\s*:\s*(.*?)\s*$/.exec(rawLines[i]);
      if (m && doc === null) {
        doc = m[1].replace(/^["']|["']$/g, "");
        docLine = i + 1;
      }
    }
  }

  const sectionByName = new Map();
  let current = null;
  text.split("\n").forEach((line, i) => {
    const h = /^##[ \t]+(.*)$/.exec(line);
    if (h) {
      const name = h[1].trim();
      current = sectionByName.get(name) ?? { name, line: i + 1, lines: [] };
      if (!sectionByName.has(name)) sectionByName.set(name, current);
    } else if (current) {
      current.lines.push(line);
    }
  });
  const requireSection = (name) => {
    if (!sectionByName.has(name))
      problems.push("line 1: --page doc=" + doc + ": missing required `## " + name + "` section");
  };

  if (!hasFrontmatter || !frontmatterClosed) {
    problems.push("line 1: --page requires leading YAML frontmatter (`---` ... `---`) with a `doc:` value");
  } else if (!doc) {
    problems.push("line 1: --page frontmatter is missing a `doc:` value (allowed: algo, sysdesign, generic)");
  } else if (doc !== "algo" && doc !== "sysdesign" && doc !== "generic") {
    problems.push('line ' + docLine + ': --page unknown doc value "' + doc + '" (allowed: algo, sysdesign, generic)');
  } else if (doc === "algo") {
    requireSection("Условие");
    requireSection("Ловушки");
    const traps = sectionByName.get("Ловушки");
    if (traps) {
      const items = traps.lines.filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length;
      if (items < 2)
        problems.push(
          "line " + traps.line + ": --page doc=algo: `## Ловушки` section has fewer than 2 list items (found " + items + ")",
        );
    }
    if (!sectionByName.has("Схема") && !sectionByName.has("Шаги"))
      problems.push("line 1: --page doc=algo: missing required `## Схема` or `## Шаги` section");
    const condition = sectionByName.get("Условие");
    if (condition && !/вернуть|нужно|найти|посчитать|требуется/i.test(condition.lines.join("\n")))
      console.log(
        "warning: --page doc=algo: `## Условие` does not say what to return, find or compute " +
        "(none of вернуть|нужно|найти|посчитать|требуется) — the reader should not have to guess the expected output",
      );
  } else if (doc === "sysdesign") {
    requireSection("Что спросят");
    requireSection("Как отвечать");
  }
  // doc=generic: no section requirements beyond the frontmatter/`doc:` checks above.
}

// --- warning: diagram discipline (SKILL.md section (c)) ---
// Soft norms only, like the Why warning below: each prints to stdout, never joins `problems`,
// never changes the exit code. Operates on the fence-blanked `text`, one <svg>...</svg> block at
// a time, so a fenced example never counts.
for (const m of text.matchAll(/(<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)<\/svg\s*>/gi)) {
  const [, openTag, inner] = m;
  const at = "line " + lineAt(m.index) + ": ";
  const warn = (msg) => console.log("warning: " + at + msg);

  const textCount = (inner.match(/<text\b/gi) ?? []).length;
  if (textCount > 9)
    warn(
      "diagram complexity: " + textCount + " <text> elements (budget 9 labeled nodes) — split into overview + detail diagrams (SKILL.md section (c))"
    );

  const connectorCount = (inner.match(/<(?:path|line|polyline)\b/gi) ?? []).length;
  if (connectorCount > 12)
    warn(
      "diagram complexity: " + connectorCount + " connector elements (path/line/polyline, budget 12) — split into overview + detail diagrams (SKILL.md section (c))"
    );

  if (/<title\b/i.test(inner)) {
    const firstTag = /^\s*(?:<!--[\s\S]*?-->\s*)*<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(inner)?.[1]?.toLowerCase();
    if (firstTag !== "title")
      warn(
        "<title> is present but is not the first child of <svg> — move <title> before <defs> and any other elements (SKILL.md section (c))",
      );
  }

  const titledIds = [
    ...inner.matchAll(/<(title|desc)\b[^>]*\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/gi),
  ].map((m) => ({ kind: m[1].toLowerCase(), id: m[2] ?? m[3] }));
  if (titledIds.length > 0) {
    const labelledBy = /\baria-labelledby\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openTag);
    if (!labelledBy)
      warn(
        "<title>/<desc> carries an id but <svg> has no aria-labelledby — add aria-labelledby naming the prefixed <slug>-title / <slug>-desc ids (SKILL.md section (c))",
      );
    else {
      const tokens = (labelledBy[1] ?? labelledBy[2] ?? "").split(/\s+/).filter(Boolean);
      for (const { kind, id } of titledIds)
        if (!tokens.includes(id))
          warn(
            `aria-labelledby does not reference ${kind} id "${id}" — reference every id'd <title>/<desc> (SKILL.md section (c))`,
          );
    }
  }

  if (/writing-mode/i.test(inner))
    warn(
      "writing-mode (vertical text) in a diagram — set the label horizontal; vertical text is hard to read at diagram size (SKILL.md section (c))",
    );
}

// --- warning: a long body should lead with a Why/Зачем section (SKILL.md section (e)) ---
// Soft norm, not a render-time rule — nothing here is enforced by the server, so this never
// joins `problems` and never changes the exit code, even standing alone.
const WHY_LINE_THRESHOLD = 10;
const nonEmptyLines = raw.split("\n").filter((line) => line.trim() !== "").length;
// (pageMode drafts lead with their doc-kind sections — Условие etc. — never a Why heading,
// so the Why nudge would false-positive on every compliant page; it is node-body mode only.)
if (!pageMode && nonEmptyLines > WHY_LINE_THRESHOLD) {
  const firstHeading = text.match(/^##[ \t]+(.*)$/m);
  // (?=\s|$) instead of \b: \b is ASCII-\w-based and does not fire after a Cyrillic letter
  // ("Зачем" has no trailing word boundary under plain \b), which would silently break the
  // Russian-language spelling this check exists to accept.
  const leadsWithWhy = firstHeading != null && /^(Why|Зачем)(?=\s|$)/i.test(firstHeading[1].trim());
  if (!leadsWithWhy)
    console.log(
      "warning: " + nonEmptyLines + " non-empty lines but the body does not lead with a " +
      "`## Why` / `## Зачем` section — a reader with no session context may not follow what " +
      "this solves or what the terms mean (SKILL.md section (e))",
    );
}

if (problems.length === 0) {
  console.log("OK — no author-facing violations in " + file);
  process.exit(0);
}
console.error(problems.length + " violation(s) in " + file + ":");
for (const p of problems) console.error("  " + p);
process.exit(1);
