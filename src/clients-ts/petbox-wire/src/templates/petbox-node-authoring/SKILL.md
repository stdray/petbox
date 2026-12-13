---
name: petbox-node-authoring
description: >-
  How to structure the BODY of a {{PROJECT}} node or comment so a person reads it, not an agent.
  Use before writing any node/comment body longer than a couple of lines, and before reaching for
  a diagram. The formatting conventions, the callout syntax, and the actual test for whether a
  diagram earns its place all live in the skill body — open it before writing, don't answer from
  this description alone. Ships a zero-dependency validator to self-check a draft body before you
  write it. The same authoring rules also cover a standalone explainer/cheatsheet PAGE rendered to
  one HTML file (see the standalone-page subsection in (f)) — use it when the ask is "make a
  page/explainer/preview" rather than a board artifact.
# petbox: managed
petbox-digest: auto
---

# Body authoring: structure for a reader, not for yourself

## (a) What the renderer already gives you, for free

A node/comment body is rendered as GFM: `##` headings, real paragraph breaks (a blank line — not
a literal `\n`, not `==heading==`), bullet and numbered lists, tables, fenced code blocks, links.
Typography, light/dark theming, line-length measure, and telling prose apart from identifiers are
all the renderer's job — you do not pay for any of it and should not invent your own ASCII
substitute (box-drawing dividers, hand-aligned columns, `**bold**` used as a heading). Write plain
GFM; the renderer does the rest. This skill is FORMAT only — if the body is long or non-ASCII text
you are composing right now, its DELIVERY (write it to a file, then pass `bodyRef` instead of
inlining) is `petbox-write-economy`: open that skill before the write call in that case, not this
checklist alone.

## (b) Callout: GFM alerts, not a fake blockquote

A statement that must read as something OTHER than surrounding prose — a warning, a decision, a
caveat the reader must not skim past — is a GFM alert:

```
> [!NOTE]
> Point worth flagging but not urgent.

> [!WARNING]
> This will break X if skipped.
```

The five kinds are `NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION` — each renders with its own
label and styling; a plain `>` blockquote with no `[!KIND]` line is just a quote, not a callout.
Do not simulate one with bold text or a horizontal rule; the renderer only recognizes this exact
form.

## (c) Diagram: a sanitized inline-SVG subset, not mermaid

A body may contain raw `<svg>...</svg>` markup, sanitized at render time against a pinned tag/
attribute allowlist (`svg g path rect circle ellipse line polyline polygon text tspan marker defs
title desc use`, plus geometry/presentation/marker attributes). There is no mermaid fence and no
other diagram DSL — mermaid was considered and rejected for this feature. `<style>`, `<script>`,
`<foreignObject>` and `<image>` are stripped outright; an external `href`/`url(...)` reference is
rejected and only a local `#id` reference survives. Color it with `fill="currentColor"` /
`stroke="currentColor"` — that alone makes the diagram theme correctly in light and dark for free;
do not hardcode hex colors.

Every diagram is a `<figure>`, and both halves must carry the SAME claim:

```
<figure>
<svg viewBox="0 0 200 100" role="img" aria-labelledby="bridge-title bridge-desc">
<title id="bridge-title">The bridge is struck through; the dashed line addresses a different id space.</title>
<desc id="bridge-desc">The bridge is struck through; the dashed line addresses a different id space.</desc>
... shapes ...
</svg>
<figcaption>The bridge is struck through; the dashed line addresses a different id space.</figcaption>
</figure>
```

- `role="img"` + `<title>` is the drawing's own text alternative — write it as a full sentence
  stating what the picture shows, not a label like "Diagram 1".
- The `<figcaption>` states the same claim in prose, for a reader who does not parse the SVG.
- If you cannot write that one sentence, the diagram does not have a clear point yet — fix the
  diagram's content before worrying about markup.

Diagram discipline adapted from cathrynlavery/diagram-design (MIT).

- **Remove test, per element:** can this node be deleted, or merged with the neighbor it always
  travels with? Can this arrow be deleted (obvious from layout)? Can this label be deleted
  (color/shape already says it)? If yes, delete it.
- **Complexity budget:** aim for at most 9 labeled nodes (the validator counts `<text>`
  elements), 12 connectors (connector elements: `<path>`/`<line>`/`<polyline>`), and 2 focal
  accents per diagram — a starting heuristic (the validator warns past it, it does not error).
  With the `currentColor`-only palette, an "accent" is an emphasis treatment (bold stroke, dash
  variant), not a new color. Above that, consider an overview/detail split if readability suffers.
- **Connectors:** prefer orthogonal elbows over diagonals; a straight line only when both ends
  share x/y; curves reserved for back-edges/cycles. Arrow labels ≤14 chars — sit BESIDE the
  segment with visible whitespace around them (do not draw a background/paper-colored mask behind
  a label: the subset has no paper color to mask with), never vertical text. Attach points on the
  same box edge ≥12px apart. Never route a connector behind a non-endpoint box — reroute it, or
  split it into visible segments. Draw arrows before boxes.
- **Accessibility:** give the `<svg>` `aria-labelledby` naming `<slug>-title` and `<slug>-desc`
  ids (prefixed, never bare `title`/`desc`); `<title>` is the FIRST child of `<svg>`, before
  `<defs>`. The same-claim title/figcaption rule above still applies — this adds ids and order.
- **Anti-patterns:** identical boxes for every node erase hierarchy; a legend inside the diagram
  area; vertical (`writing-mode`) text; box radius >10; hidden-by-default disclosure (hover-only
  facts) — the static captured frame must carry every fact.

The tag list above is enforced by the server at render time; section (f) ships a validator that
checks a draft against it before you write.

## (d) The rule that matters most: if a phrase says it faster, write the phrase

This skill exists to hold back drawing as much as to enable it. A diagram costs the author time to
build and the reader time to parse; prose costs neither when it already says the same thing.
Reach for a diagram only when one of these holds:

- the mechanism has **several distinct kinds of connection or state** that prose would have to
  enumerate one at a time, and the picture shows them at a glance instead;
- there is a genuine **divergence between two states or two paths** that is easier to see
  side-by-side than to describe in sequence;
- it is a flow where the **order of branching** itself is the point (which check happens before
  which).

Do NOT draw when:

- it is a **linear sequence** — "A, then B, then C" is a list, not a picture;
- it is **two boxes and one arrow** — that is a sentence: "A calls B";
- it would be an **"architecture diagram" for its own sake** — solidity is not a reason;
- it would just **redraw what the paragraph above it already said** — a diagram that repeats prose
  instead of adding to it has not earned its place.

When in doubt, write the caption sentence first. If the sentence is complete and clear on its own,
you very likely do not need the picture under it.

## (e) Lead with why; define every coined term

Applies once a body runs past ~10 non-empty lines — a short status update needs none of this.

- **Why comes first.** The first `##` section is `## Why` (or `## Зачем` in a
  Russian-language project — match this project's own language). 2-4 lines on what breaks
  or stays broken if this is never done, in words a reader who saw none of the session
  can follow. Mechanism, code, decisions — everything else — comes after it, not instead
  of it.
- **Every coined term is anchored.** A word this project's `doc/` or spec does not already
  define gets a one-phrase definition, or a link to the node that defines it, at its first
  use. A term invented mid-session either gets that anchor here or is not used — an
  unglossed nickname ("the semantic leg", "the ratchet") reads as noise to a reader who
  was not in the session, not as a name.

`validate-body.mjs` (section (f)) flags a missing `Why`/`Зачем` lead on a long body as a
**warning**, not a violation — it prints, exit stays 0. Coined-term coverage has no
mechanical check: judging whether a word is jargon needs a reader, not a regex.

## (f) Verify before you write

Everything in (c) is enforced only at render time — on the server, after the body is already
written — and a wired project has no PetBox sources to read. So this skill ships its own check as
a REAL FILE, `validate-body.mjs`, materialized right next to this SKILL.md on every surface
(`.claude/skills/petbox-node-authoring/`, `.factory/skills/petbox-node-authoring/`) — run it
BEFORE writing the body, from that same directory: `node validate-body.mjs path/to/draft.md`.
Exit 0 = clean; exit 1 = every author-facing violation, with line numbers. It checks the SVG tag
allowlist, the forbidden tags, the local-only `href`/`url(#id)` reference rules, and the GFM red
flags the renderer mangles (a literal backslash-n in prose, `==highlight==` / `--pseudo--`
headings). It deliberately does NOT replicate the sanitizer's output transforms (id suffixing and
friends) — those are not author-facing rules. Code fences and inline code are excluded from every
check (code never reaches the sanitizer). It also prints, on stdout, a separate **warning** (see
(e)) for a long body whose first heading is not `Why`/`Зачем` — a style nudge, not a violation:
it never changes the exit code. The same warning channel also flags diagram-discipline issues
(section (c)): over-budget labeled nodes/connectors, a `<title>` that is not the first child of
`<svg>`, an id'd `<title>`/`<desc>` without `aria-labelledby`, and `writing-mode` vertical text.

**Render and look:** inspect the rendered page/node where your harness can open it, and record
any material visual defect (clipped/overlapping text, a label away from its connector, a connector
crossing a non-endpoint box, uneven gaps, text too small at real size) — fix by restructuring before
nudging coordinates. If there is none, say so briefly; do not invent a defect or repeat an
irrelevant checklist. A page with no diagram needs only the single opened-page check. If the harness
cannot open rendered output, say you could not look instead of skipping silently.

> [!WARNING]
> Do not re-type or re-save this file from a code block — there is no code block to copy from
> anymore. `petbox-wire apply`/`wire` writes it to disk byte-for-byte; some write pipelines
> (observation `bash-quoting-collapses-backslashes-not-just-echo`) collapse backslash pairs when a
> file is re-created through a shell heredoc, which silently turns this validator's own
> `` /\\n/g `` (double-backslash-n) check into `` /\n/g `` (a bare newline check) and flags every
> real line break as a false violation. Run the file the kit already placed on disk; never
> reconstruct it by hand.

### A standalone page, not a node body

A one-off explainer or cheatsheet-style page — disposable, read once, not filed as a board
artifact — may be authored as a standalone page instead of a node body. Declare its kind in
the draft's frontmatter (`doc: algo|sysdesign|generic`), check it in `--page` mode, then render
one self-contained HTML file. Both scripts ship next to this SKILL.md:

- check: `node validate-body.mjs --page <draft.md>` (structural requirements per doc kind)
- render: `node page-render.mjs <draft.md> -o <page.html>`

**Pipeline (mandatory):** when the ask is a page, THE DELIVERABLE is the rendered HTML page shown
to the user — not a draft, not a markdown code block. In order, every time: (1) write the draft with
`doc:` frontmatter; (2) `node validate-body.mjs --page <draft.md>` — fix every error; for each
warning, fix it or give a specific, content-based reason why it stands (boilerplate acceptance is
not a disposition); (3) `node page-render.mjs <draft.md> -o <page.html>`; (4) render-and-look per
the §(f) paragraph above (both themes where supported), fix by restructuring and re-render;
(5) show the user the result — file path and the opened page/screenshot. Skipping validation or the
look step to save a turn is non-compliance, not a shortcut. The agent owns these steps; do not ask
the user to restate them.

Choose by destination, not by length: content the board must keep, link to, and comment on is
a node body (sections (a)–(e) above); a page is for a self-contained explainer nobody will
file or revisit as an artifact. When in doubt, write the node body. Infer the destination from the
ask's context — never ask the user to name a mode: "update/rewrite the card", "write it into the
task/comment", anything the board must keep → node body; "покажи/превью/схема/страничка/дизайн-док",
a visual explainer, a design doc for analysis or discussion → standalone page via the pipeline above.
Truly ambiguous → node body, and say so in one line; the user can redirect in one word. If the ask
wants BOTH shown and filed, write the node body for the artifact and let a throwaway page serve the
showing. Only when signals contradict, or both artifacts are wanted with neither named authoritative,
ask one question instead of applying the tie-breaker.

**Tool naming:** base verbs are underscore-delimited (`tasks_upsert`); opencode prefixes
`petbox_`, Claude Code prefixes `mcp__petbox__`.
