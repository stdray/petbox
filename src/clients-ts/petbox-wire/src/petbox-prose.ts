// PetBox prose layer — the ONE place role notes are assembled from their generic text plus
// the PetBox-specific blocks (card role-prose-petbox-layer-split).
//
// Model: a definition may carry top-level `petboxBlocks: {<blockSlug>: "<text>"}` where a
// blockSlug is `<roleSlug>-<name>` (e.g. `worker-lane`). In a role's `notes`, a marker line
// `{{petbox:<blockSlug>}}` stands exactly where the PetBox paragraph(s) used to be inline.
// Assembly (assemblePetboxProse) is line-based because the shipped notes are intro + ONE
// numbered block whose items are separated by single `\n` — a marker on its own LINE inside
// that block expands back to the original item bytes (parity: gate ON == the pre-split notes
// byte-for-byte, pinned by petbox-prose-gate.test.ts against a fixture of the old prose).
// A marker that shares a line with other text (layer prose may write one) expands/removes
// inline instead. Gate OFF: a marker line is dropped whole and blank-line runs collapse, so
// no marker, no block text and no leftover gap reaches the rendered artifact. Numbering is
// NOT rewritten when items drop — the remaining items keep their numbers (a gap, never a
// renumber: prose elsewhere cross-references items by number, e.g. protocol.ts "point 2").
//
// The gate itself (harness config declares the petbox MCP server) lives in petbox-gate.ts;
// this module only assembles. Default gate at render call sites that pass none is ON
// (parity / pricing paths — see apply-artifacts.ts RenderAgentOptions).
//
// Plain TS for native node type-stripping: zero deps.

import {
  DEFAULT_AGENT_DEFINITION,
  type AgentDefinition,
  type AgentRole,
} from "./agent-definition.ts";

/** A whole marker token, e.g. `{{petbox:worker-lane}}`. Block slugs are kebab-case. */
export const PETBOX_MARKER_RE = /\{\{petbox:([a-z0-9]+(?:-[a-z0-9]+)*)\}\}/g;

const MARKER_LINE_RE = /^\{\{petbox:([a-z0-9]+(?:-[a-z0-9]+)*)\}\}$/;

/** Every block slug referenced by markers in `text`, in first-appearance order, de-duplicated. */
export function petboxMarkersIn(text: string): string[] {
  const seen: string[] = [];
  for (const m of text.matchAll(PETBOX_MARKER_RE)) {
    const slug = m[1]!;
    if (!seen.includes(slug)) seen.push(slug);
  }
  return seen;
}

function blockText(blocks: Readonly<Record<string, string>>, slug: string): string {
  const text = blocks[slug];
  if (text === undefined) {
    throw new Error(
      `petbox prose: notes reference {{petbox:${slug}}} but the definition's petboxBlocks has no "${slug}" block — ` +
        `marker/block desync (validateAgentDefinition should have caught this at load)`,
    );
  }
  if (text.includes("{{petbox:")) {
    throw new Error(`petbox prose: block "${slug}" itself contains a {{petbox:...}} marker — blocks do not nest`);
  }
  return text;
}

/**
 * Assemble `notes` against `blocks`: gate ON replaces each marker with its block text,
 * gate OFF removes marker lines whole (and inline markers, collapsing the double space a
 * removal can leave) with blank-line runs collapsed to a single blank line.
 */
export function assemblePetboxProse(
  notes: string,
  blocks: Readonly<Record<string, string>> | undefined,
  gateOn: boolean,
): string {
  if (!notes.includes("{{petbox:")) return notes;
  const available = blocks ?? {};
  const out: string[] = [];
  let removedAny = false;
  for (const line of notes.split("\n")) {
    const whole = line.trim().match(MARKER_LINE_RE);
    if (whole) {
      if (gateOn) out.push(blockText(available, whole[1]!));
      else removedAny = true;
      continue;
    }
    if (line.includes("{{petbox:")) {
      let replaced = line.replace(PETBOX_MARKER_RE, (_m, slug: string) =>
        gateOn ? blockText(available, slug) : "",
      );
      if (!gateOn) {
        removedAny = true;
        replaced = replaced.replace(/ {2,}/g, " ").trimEnd();
      }
      out.push(replaced);
      continue;
    }
    out.push(line);
  }
  const joined = out.join("\n");
  return removedAny ? joined.replace(/\n{3,}/g, "\n\n") : joined;
}

/**
 * The blocks a definition assembles with: its own `petboxBlocks`, falling back to the
 * shipped DEFAULT's when a definition (a custom layer resolve, a bare test role) declares
 * none. The fallback exists so the many role-only render call sites (pricing in atoms.ts /
 * delivery-components.ts, direct renders in tests) keep gate-ON parity for the default
 * roster without threading the definition everywhere; planApply always passes the resolved
 * definition's own blocks explicitly.
 */
export function blocksForDefinition(
  definition?: AgentDefinition,
): Readonly<Record<string, string>> {
  return definition?.petboxBlocks ?? DEFAULT_AGENT_DEFINITION.petboxBlocks ?? {};
}

/** A role's notes assembled for one gate state. `gateOn` defaults to ON (parity). */
export function assembledRoleNotes(
  role: AgentRole,
  blocks: Readonly<Record<string, string>> | undefined,
  gateOn = true,
): string {
  if (!role.notes) return "";
  return assemblePetboxProse(role.notes, blocks, gateOn);
}
