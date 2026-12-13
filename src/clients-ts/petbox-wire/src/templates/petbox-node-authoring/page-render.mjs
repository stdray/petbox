// petbox: managed
// page-render.mjs — thin standalone-page renderer: a markdown draft with YAML
// frontmatter in, one self-contained HTML page out. Zero dependencies, deterministic
// (no timestamps, no nondeterministic ids), no external assets.
//
// Usage: node page-render.mjs <draft.md> [-o out.html]
//   Without -o the HTML goes to stdout. Missing argument/file is usage + exit 2.
//
// Input (standalone-page draft):
//   ---
//   doc: algo | sysdesign | generic      (required; missing/unknown -> exit 1)
//   title: ...                            (optional; else first `# ` heading, else filename)
//   lang: ...                             (optional; else ru when the body has Cyrillic, else en)
//   ---
//   <markdown subset body>
//
// Markdown subset: ATX headings #..###, paragraphs, -/* and 1. lists, fenced code
// (escaped, <pre><code>), GFM tables, blockquotes, GFM alerts ([!NOTE] etc.),
// thematic breaks. Inline: `code`, **bold**, *italic*, [text](url).
// Raw HTML passes through verbatim ONLY for <svg>...</svg> and <figure>...</figure>
// blocks (author diagrams in the sanitized subset); every other raw HTML block is
// escaped as text.
//
// QA gates — hard fail (exit 1, no output written) BEFORE anything is emitted:
//   1. Unresolved double-brace placeholders anywhere in the draft text outside fenced
//      code (a published page once shipped a literal double-brace graph placeholder).
//   2. Dark text fills inside <svg>: an explicit fill (attribute or style) on
//      <text>/<tspan> whose relative luminance is < ~0.25 (black, #000/#111/#222,
//      rgb(0,0,0)-style, dark named colours). Such text vanishes on a dark theme;
//      the author must use currentColor. This is a documented heuristic over
//      plain colour values, not a contrast engine: currentColor, var(--...),
//      inherit, none and unparseable values pass.

import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE =
  "Usage: node page-render.mjs <draft.md> [-o out.html]\n" +
  "Renders a standalone-page markdown draft (YAML frontmatter with doc:) to a self-contained HTML page.\n";

export class PageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 1;
  }
}

// ---------------------------------------------------------------- escaping

export function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text) {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------- frontmatter

const DOC_KINDS = new Set(["algo", "sysdesign", "generic"]);

function unquote(value) {
  const v = value.trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/** Parse the leading `---` YAML block. Returns { fm, body } (body = text after the fence). */
export function parseFrontmatter(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!lines[0] || lines[0].trim() !== "---") {
    throw new PageError(
      "error: missing YAML frontmatter (a leading `---` block with `doc:` is required)",
    );
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    throw new PageError("error: unterminated YAML frontmatter (no closing `---`)");
  }
  const fm = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (m) fm[m[1].toLowerCase()] = unquote(m[2]);
  }
  if (!fm.doc) {
    throw new PageError("error: frontmatter is missing required `doc:` (algo|sysdesign|generic)");
  }
  if (!DOC_KINDS.has(fm.doc)) {
    throw new PageError(
      `error: unknown doc kind "${fm.doc}" in frontmatter (expected algo|sysdesign|generic)`,
    );
  }
  return { fm, body: lines.slice(end + 1).join("\n") };
}

// ---------------------------------------------------------------- QA gates

const FENCE_RE = /^\s*(```|~~~)/;

/** Body text with fenced code blocks removed (their content is literal code, not draft prose). */
function outsideFences(body) {
  const kept = [];
  let inFence = false;
  for (const line of body.split("\n")) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join("\n");
}

const PLACEHOLDER_RE = /\{\{\s*[A-Za-z0-9_][\w.-]*\s*\}\}/g;

export function assertNoPlaceholders(body) {
  const found = [...outsideFences(body).matchAll(PLACEHOLDER_RE)].map((m) => m[0]);
  if (found.length > 0) {
    const list = [...new Set(found)].join(", ");
    throw new PageError(
      `error: unresolved placeholder(s) in draft: ${list}\n` +
        "Replace them with real content (or move them inside a fenced code block if they are literal).",
    );
  }
}

// Relative luminance (WCAG coefficients on linearised sRGB) — used only as the
// documented ~0.25 dark-colour heuristic for gate 2.
function relativeLuminance(r, g, b) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const NAMED = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0],
  blue: [0, 0, 255], navy: [0, 0, 128], gray: [128, 128, 128], grey: [128, 128, 128],
  silver: [192, 192, 192], maroon: [128, 0, 0], purple: [128, 0, 128],
  fuchsia: [255, 0, 255], magenta: [255, 0, 255], lime: [0, 255, 0], olive: [128, 128, 0],
  yellow: [255, 255, 0], aqua: [0, 255, 255], cyan: [0, 255, 255], teal: [0, 128, 128],
  darkred: [139, 0, 0], darkgreen: [0, 100, 0], darkblue: [0, 0, 139],
  darkgray: [169, 169, 169], darkgrey: [169, 169, 169], dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105], darkcyan: [0, 139, 139], darkmagenta: [139, 0, 139],
};

/** [r,g,b] for a plain colour value, or null when it must pass the gate unchecked. */
function parsePlainColor(raw) {
  const v = raw.trim().toLowerCase().replace(/!important\s*$/, "").trim();
  if (
    v === "" || v === "none" || v === "transparent" || v === "inherit" ||
    v === "currentcolor" || v.startsWith("var(") || v.startsWith("url(")
  ) {
    return null;
  }
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) {
    let hex = m[1];
    if (hex.length === 3) hex = [...hex].map((c) => c + c).join("");
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+\s*)?\)$/.exec(v);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return NAMED[v] ?? null;
}

function tagFillValues(tag) {
  const values = [];
  const attr = /\bfill\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  if (attr) values.push(attr[1] ?? attr[2]);
  const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  if (style) {
    for (const decl of (style[1] ?? style[2]).split(";")) {
      const m = /^\s*fill\s*:\s*(.+)$/i.exec(decl);
      if (m) values.push(m[1]);
    }
  }
  return values;
}

export function assertNoDarkSvgTextFills(body) {
  const text = outsideFences(body);
  const offenders = [];
  for (const svg of text.matchAll(/<svg\b[\s\S]*?<\/svg\s*>/gi)) {
    for (const tag of svg[0].matchAll(/<(?:text|tspan)\b[^>]*>/gi)) {
      for (const value of tagFillValues(tag[0])) {
        const rgb = parsePlainColor(value);
        if (rgb && relativeLuminance(rgb[0], rgb[1], rgb[2]) < 0.25) {
          offenders.push(`fill="${value.trim()}" on ${tag[0].slice(0, 80)}`);
        }
      }
    }
  }
  if (offenders.length > 0) {
    throw new PageError(
      `error: dark SVG text fill(s) will vanish on a dark theme: ${offenders.join("; ")}\n` +
        "Use fill=\"currentColor\" for <text>/<tspan> so diagram labels follow the page theme.",
    );
  }
}

// ---------------------------------------------------------------- inline

function formatEmphasis(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+?)\*/g, "<em>$1</em>");
}

/** Inline markdown -> HTML. Code spans are lifted out first so their contents stay literal. */
export function renderInline(text) {
  const codeSpans = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  out = escapeHtml(out);
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) => {
    return `<a href="${escapeAttr(url)}">${formatEmphasis(label)}</a>`;
  });
  out = formatEmphasis(out);
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)]);
}

/** Plain heading text for slugs/TOC (inline syntax stripped, no HTML). */
function plainText(markdown) {
  return markdown
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();
}

function slugify(text, seen) {
  let slug =
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "section";
  const base = slug;
  let n = 2;
  while (seen.has(slug)) slug = `${base}-${n++}`;
  seen.add(slug);
  return slug;
}

// ---------------------------------------------------------------- blocks

const HEADING_RE = /^(#{1,3})\s+(.*?)\s*#*\s*$/;
const UL_ITEM_RE = /^\s*[-*]\s+(.*)$/;
const OL_ITEM_RE = /^\s*\d+[.)]\s+(.*)$/;
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEP_CELL_RE = /^\s*:?-{3,}:?\s*$/;
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length || !lines[i].includes("|")) return false;
  const sep = splitTableRow(lines[i + 1]);
  return sep.length > 0 && sep.every((c) => TABLE_SEP_CELL_RE.test(c));
}

function paragraphs(lines) {
  const groups = [];
  let cur = [];
  for (const line of lines) {
    if (line.trim() === "") {
      if (cur.length) groups.push(cur.join("\n"));
      cur = [];
    } else {
      cur.push(line.trim());
    }
  }
  if (cur.length) groups.push(cur.join("\n"));
  return groups;
}

function isBlockStart(lines, i) {
  const line = lines[i];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    UL_ITEM_RE.test(line) ||
    OL_ITEM_RE.test(line) ||
    /^>\s?/.test(line) ||
    isTableStart(lines, i) ||
    /^\s*<(svg|figure)\b/i.test(line) ||
    /^\s*</.test(line)
  );
}

/**
 * Parse the markdown body into blocks:
 * { kind: "html", html } | { kind: "heading", level, text, id?, html }
 */
export function parseBlocks(body) {
  const lines = body.split("\n");
  const blocks = [];
  const seenSlugs = new Set();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code (escaped; language becomes a class only).
    const fence = /^\s*(```+|~~~+)\s*([^\s`~]*)/.exec(line);
    if (fence) {
      const marker = fence[1][0].repeat(3);
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(marker)) {
        code.push(lines[i]);
        i++;
      }
      i++; // closing fence (or EOF)
      const lang = fence[2] ? ` class="language-${escapeAttr(fence[2])}"` : "";
      const content = escapeHtml(code.join("\n") + (code.length ? "\n" : ""));
      blocks.push({ kind: "html", html: `<pre><code${lang}>${content}</code></pre>` });
      continue;
    }

    // Raw passthrough: <svg>...</svg> / <figure>...</figure> blocks, verbatim.
    const rawStart = /^\s*<(svg|figure)\b/i.exec(line);
    if (rawStart) {
      const tag = rawStart[1].toLowerCase();
      const close = `</${tag}>`;
      const raw = [];
      while (i < lines.length) {
        raw.push(lines[i]);
        const done = lines[i].toLowerCase().includes(close);
        i++;
        if (done) break;
      }
      blocks.push({ kind: "html", html: raw.join("\n") });
      continue;
    }

    // Any other raw HTML block: escaped as text until the blank line.
    if (/^\s*</.test(line)) {
      const raw = [];
      while (i < lines.length && lines[i].trim() !== "") {
        raw.push(lines[i].trim());
        i++;
      }
      blocks.push({ kind: "html", html: `<p>${escapeHtml(raw.join(" "))}</p>` });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2];
      const id = level === 2 ? slugify(plainText(text), seenSlugs) : null;
      const idAttr = id ? ` id="${id}"` : "";
      blocks.push({
        kind: "heading",
        level,
        text: plainText(text),
        id,
        html: `<h${level}${idAttr}>${renderInline(text)}</h${level}>`,
      });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ kind: "html", html: "<hr>" });
      i++;
      continue;
    }

    // GFM table.
    if (isTableStart(lines, i)) {
      const head = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = head.map((c) => `<th>${renderInline(c)}</th>`).join("");
      const tbody = rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
        .join("\n");
      blocks.push({
        kind: "html",
        html: `<table>\n<thead><tr>${thead}</tr></thead>\n<tbody>\n${tbody}\n</tbody>\n</table>`,
      });
      continue;
    }

    // Blockquote / GFM alert.
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      const alert = quote.length ? ALERT_RE.exec(quote[0].trim()) : null;
      if (alert) {
        const kind = alert[1].toLowerCase();
        const label = kind[0].toUpperCase() + kind.slice(1);
        const rest = [alert[2], ...quote.slice(1)].filter((l) => l.trim() !== "" || alert[2] !== "");
        const inner = paragraphs(rest)
          .map((p) => `<p>${renderInline(p)}</p>`)
          .join("\n");
        blocks.push({
          kind: "html",
          html:
            `<div class="alert alert-${kind}">\n` +
            `<p class="alert-title">${label}</p>\n${inner}\n</div>`,
        });
      } else {
        const inner = paragraphs(quote)
          .map((p) => `<p>${renderInline(p)}</p>`)
          .join("\n");
        blocks.push({ kind: "html", html: `<blockquote>\n${inner}\n</blockquote>` });
      }
      continue;
    }

    // Lists (flat; consecutive items of the same kind).
    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
      const ordered = OL_ITEM_RE.test(line);
      const itemRe = ordered ? OL_ITEM_RE : UL_ITEM_RE;
      const items = [];
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]);
        if (!m) break;
        items.push(m[1].trim());
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      const lis = items.map((t) => `<li>${renderInline(t)}</li>`).join("\n");
      blocks.push({ kind: "html", html: `<${tag}>\n${lis}\n</${tag}>` });
      continue;
    }

    // Paragraph: consecutive lines that do not start another block.
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    blocks.push({ kind: "html", html: `<p>${renderInline(para.join(" "))}</p>` });
  }
  return blocks;
}

// ---------------------------------------------------------------- page chrome

const CSS = `:root {
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --border: #d1d9e0;
  --accent: #0969da;
  --code-bg: #f6f8fa;
  --quote-fg: #59636e;
  --alert-note-bg: #ddf4ff;
  --alert-tip-bg: #dafbe1;
  --alert-important-bg: #fbefff;
  --alert-warning-bg: #fff8c5;
  --alert-caution-bg: #ffebe9;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #9198a1;
    --border: #3d444d;
    --accent: #4493f8;
    --code-bg: #161b22;
    --quote-fg: #9198a1;
    --alert-note-bg: #12283d;
    --alert-tip-bg: #12331d;
    --alert-important-bg: #2b1636;
    --alert-warning-bg: #3a2f0b;
    --alert-caution-bg: #3d1411;
  }
}
html[data-theme="dark"] {
  --bg: #0d1117;
  --fg: #e6edf3;
  --muted: #9198a1;
  --border: #3d444d;
  --accent: #4493f8;
  --code-bg: #161b22;
  --quote-fg: #9198a1;
  --alert-note-bg: #12283d;
  --alert-tip-bg: #12331d;
  --alert-important-bg: #2b1636;
  --alert-warning-bg: #3a2f0b;
  --alert-caution-bg: #3d1411;
}
html[data-theme="light"] {
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --border: #d1d9e0;
  --accent: #0969da;
  --code-bg: #f6f8fa;
  --quote-fg: #59636e;
  --alert-note-bg: #ddf4ff;
  --alert-tip-bg: #dafbe1;
  --alert-important-bg: #fbefff;
  --alert-warning-bg: #fff8c5;
  --alert-caution-bg: #ffebe9;
}
* { box-sizing: border-box; }
body {
  margin: 0 auto;
  max-width: 52rem;
  padding: 1.5rem 1.25rem 3rem;
  background: var(--bg);
  color: var(--fg);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  line-height: 1.6;
}
header h1 { line-height: 1.25; }
a { color: var(--accent); }
.toc {
  position: sticky;
  top: 0;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  padding: 0.5rem 0;
  margin-bottom: 1rem;
  z-index: 1;
}
.toc ul {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 1rem;
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-x: auto;
}
section { margin-top: 2rem; }
section > h2 { border-bottom: 1px solid var(--border); padding-bottom: 0.3rem; }
code { background: var(--code-bg); padding: 0.15em 0.35em; border-radius: 4px; }
pre { background: var(--code-bg); padding: 1rem; overflow-x: auto; border-radius: 6px; }
pre code { background: transparent; padding: 0; }
blockquote {
  margin: 1rem 0;
  padding: 0.25rem 1rem;
  border-left: 4px solid var(--border);
  color: var(--quote-fg);
}
table { border-collapse: collapse; margin: 1rem 0; }
th, td { border: 1px solid var(--border); padding: 0.4rem 0.7rem; text-align: left; }
.alert {
  border: 1px solid var(--border);
  border-left: 4px solid var(--accent);
  border-radius: 6px;
  padding: 0.5rem 1rem;
  margin: 1rem 0;
}
.alert-title { font-weight: 700; margin: 0.25rem 0; }
.alert-note { background: var(--alert-note-bg); }
.alert-tip { background: var(--alert-tip-bg); }
.alert-important { background: var(--alert-important-bg); }
.alert-warning { background: var(--alert-warning-bg); }
.alert-caution { background: var(--alert-caution-bg); }
hr { border: none; border-top: 1px solid var(--border); margin: 2rem 0; }
svg { max-width: 100%; height: auto; }`;

/** Render a standalone-page draft to a full HTML page. Throws PageError on any gate/frontmatter failure. */
export function renderPage(text, filename = "draft.md") {
  const { fm, body } = parseFrontmatter(text);
  assertNoPlaceholders(body);
  assertNoDarkSvgTextFills(body);

  const blocks = parseBlocks(body);
  const h1 = blocks.find((b) => b.kind === "heading" && b.level === 1);
  const h2s = blocks.filter((b) => b.kind === "heading" && b.level === 2);

  const title = fm.title || (h1 ? h1.text : "") || basename(filename).replace(/\.[^.]*$/, "");
  const lang =
    fm.lang || (/[\u0400-\u04FF]/.test(body) ? "ru" : "en");

  // Header: the first `# ` heading if there is one, else the frontmatter title.
  let header = "";
  let headerUsed = false;
  if (h1) {
    header = `<header>\n<h1>${renderInline(h1.text)}</h1>\n</header>`;
    headerUsed = true;
  } else if (fm.title) {
    header = `<header>\n<h1>${escapeHtml(fm.title)}</h1>\n</header>`;
    headerUsed = true;
  }

  // TOC strip only when there is enough structure to be worth navigating.
  let toc = "";
  if (h2s.length >= 4) {
    const items = h2s
      .map((h) => `<li><a href="#${h.id}">${escapeHtml(h.text)}</a></li>`)
      .join("");
    toc = `<nav class="toc" aria-label="Table of contents"><ul>${items}</ul></nav>`;
  }

  // Main flow: content under each h2 wrapped in a <section>.
  const flow = [];
  let sectionOpen = false;
  for (const block of blocks) {
    if (block.kind === "heading" && block.level === 1 && headerUsed && block === h1) {
      continue;
    }
    if (block.kind === "heading" && block.level === 2) {
      if (sectionOpen) flow.push("</section>");
      flow.push(`<section id="${block.id}">\n${block.html}`);
      sectionOpen = true;
      continue;
    }
    flow.push(block.html);
  }
  if (sectionOpen) flow.push("</section>");

  const parts = [
    "<!DOCTYPE html>",
    `<html lang="${escapeAttr(lang)}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>\n${CSS}\n</style>`,
    "</head>",
    "<body>",
  ];
  if (header) parts.push(header);
  if (toc) parts.push(toc);
  parts.push("<main>", flow.join("\n"), "</main>", "</body>", "</html>", "");
  return parts.join("\n");
}

// ---------------------------------------------------------------- CLI

export function main(argv = process.argv.slice(2)) {
  let input = null;
  let output = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-o") {
      if (i + 1 >= argv.length) {
        process.stderr.write(USAGE);
        return 2;
      }
      output = argv[++i];
    } else if (arg === "-h" || arg === "--help") {
      process.stderr.write(USAGE);
      return 0;
    } else if (arg.startsWith("-") || input !== null) {
      process.stderr.write(USAGE);
      return 2;
    } else {
      input = arg;
    }
  }
  if (input === null) {
    process.stderr.write(USAGE);
    return 2;
  }

  let text;
  try {
    text = readFileSync(input, "utf8");
  } catch (err) {
    process.stderr.write(`error: cannot read ${input}: ${err.message}\n${USAGE}`);
    return 2;
  }

  let html;
  try {
    html = renderPage(text, basename(input));
  } catch (err) {
    if (err instanceof PageError) {
      process.stderr.write(`${err.message}\n`);
      return err.exitCode;
    }
    throw err;
  }

  // Gates passed above, before any output exists — a failure never truncates -o.
  if (output !== null) {
    try {
      writeFileSync(output, html);
    } catch (err) {
      process.stderr.write(`error: cannot write ${output}: ${err.message}\n`);
      return 1;
    }
  } else {
    process.stdout.write(html);
  }
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main();
}
