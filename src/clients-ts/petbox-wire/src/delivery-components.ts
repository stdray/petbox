// Delivery-component registry — the ONE explicit list of what the kit delivers, at what
// token price, to which harnesses (work: wire-apply-granularity, phase 3; the foundation
// phase 4's atoms/profiles build on).
//
// Why a registry and not a comment: `apply` used to be all-or-nothing — roles + skills +
// the managed .gitignore block, every time, no way to ask for one slice. The kit also
// delivers two things `apply` never did (MCP registration in wire's step 7, the global
// hooks/opencode-plugin injection path in step 8), and before this module those lived
// only as step numbers in wire.ts's header. Now every delivery kind is a row here, with
// the three facts a selector needs: where it is delivered, whether a plain `apply`
// includes it, and what it costs.
//
// THE FORK THIS SETTLES (stated, not silent): protocol and mcp are NOT part of a plain
// `apply` today — apply never wrote them, and making them default-on would break the
// "no flags = today's apply, byte for byte" contract this phase pins with a parity test.
// So they are opt-in components of `apply`: named explicitly via `--only mcp` /
// `--only protocol` they are delivered by reusing the exact wire steps as-is
// (writeProjectMcpFiles / copyKitToStable + installGlobalHooks); un-named, apply behaves
// exactly as before. `deliveredBy` records the canonical home of each component so no
// reader has to rediscover it.
//
// Token prices are ESTIMATES with a stated ruler, never a tokenizer: ceil(chars / 4).
// What each price measures differs per component and is said on its row:
//   roles    — chars of the rendered agent files, summed over harnesses × roles
//              (what lands on disk; each harness reads its own copy per spawn).
//   skills   — INDEX price: the salience-index lines for `petbox-digest: auto` skills
//              (header + one trigger line each, derived from the templates' own
//              descriptions — the same derivation skill-files.ts's buildAutoSkillsIndex
//              performs on materialized files). Skill BODIES are not in this price:
//              they load lazily on an explicit skill call, per harness design.
//   protocol — per-request ceiling: chars of buildProtocol(...) for the harness, plus
//              the canon allowance SESSION_BANNER_BUDGET_BYTES, over 4. The banner is
//              re-sent every request, so this is a per-request price, not one-time.
//   mcp      — chars of the two generated server config entries. The MCP tool SCHEMAS
//              themselves are server-defined and not kit-measurable, so they are not
//              counted; the row says so rather than inventing a number.
//   gitignore— chars of the managed-path entries. Runtime price zero.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgentMarkdown } from "./apply-artifacts.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import { HARNESS_IDS, type HarnessId } from "./harness-capabilities.ts";
import { managedGitignoreEntries } from "./managed-paths.ts";
import { buildProtocol, mcpPetboxTool, opencodePetboxTool } from "./protocol.ts";
import { SESSION_BANNER_BUDGET_BYTES } from "./session-budget.ts";
import {
  extractSkillDescription,
  extractSkillTrigger,
  PROJECT_SKILLS,
} from "./skill-files.ts";

export type DeliveryComponentId = "roles" | "skills" | "protocol" | "mcp" | "gitignore";

export type DeliveryComponent = {
  readonly id: DeliveryComponentId;
  /** Human-readable: what this component is and where it lands. */
  readonly description: string;
  /** Harnesses this component applies to (canon: claude-code, opencode — pi is not wired here). */
  readonly harnesses: readonly HarnessId[];
  /**
   * Whether a plain `apply` (no --only/--except) delivers it. roles/skills/gitignore:
   * yes — that IS today's apply. protocol/mcp: no — they are wire steps 7/8, reachable
   * from apply only by naming them explicitly. This flag is what makes the no-flags
   * parity contract true by construction.
   */
  readonly applyDefault: boolean;
  /** Canonical delivery home, in words a user can act on. */
  readonly deliveredBy: string;
};

export const DELIVERY_COMPONENTS: readonly DeliveryComponent[] = [
  {
    id: "roles",
    description:
      "per-harness agent artifacts (petbox-<role>.md in .claude/agents / .opencode/agent, " +
      "or the harness user profiles under --roles=user)",
    harnesses: HARNESS_IDS,
    applyDefault: true,
    deliveredBy: "apply (performApply / applyUserRoles)",
  },
  {
    id: "skills",
    description:
      "rendered skill files per surface (.claude/skills/<skill>/SKILL.md + sibling assets; " +
      "opencode discovers them through the same Claude-compatible surface)",
    harnesses: HARNESS_IDS,
    applyDefault: true,
    deliveredBy: "apply (performApply skills step; also wire step 7)",
  },
  {
    id: "protocol",
    description:
      "global injection path: Claude Code SessionStart/Stop/PreToolUse hooks + the global " +
      "opencode plugin shim, pointing at the stable kit copy (the hooks render protocol.ts's " +
      "banner and the opencode salience index at session start)",
    harnesses: HARNESS_IDS,
    applyDefault: false,
    deliveredBy: "wire step 8 (installGlobalHooks); opt-in in apply --only protocol",
  },
  {
    id: "mcp",
    description:
      "petbox MCP server registration in the project (.mcp.json for claude-code, " +
      ".opencode/opencode.json for opencode; merged, foreign servers preserved)",
    harnesses: HARNESS_IDS,
    applyDefault: false,
    deliveredBy: "wire step 7 (writeProjectMcpFiles); opt-in in apply --only mcp",
  },
  {
    id: "gitignore",
    description:
      "the kit's managed-paths block in the project's .gitignore (skill dirs only)",
    harnesses: HARNESS_IDS,
    applyDefault: true,
    deliveredBy: "apply (performApply gitignore step)",
  },
] as const;

export const DELIVERY_COMPONENT_IDS: readonly DeliveryComponentId[] = DELIVERY_COMPONENTS.map(
  (c) => c.id,
);

/** The selection a flag-less `apply` runs — today's apply, by construction. */
export const APPLY_DEFAULT_COMPONENTS: readonly DeliveryComponentId[] = DELIVERY_COMPONENTS.filter(
  (c) => c.applyDefault,
).map((c) => c.id);

export function isDeliveryComponentId(value: string): value is DeliveryComponentId {
  return (DELIVERY_COMPONENT_IDS as readonly string[]).includes(value);
}

export function deliveryComponent(id: DeliveryComponentId): DeliveryComponent {
  const found = DELIVERY_COMPONENTS.find((c) => c.id === id);
  // Unreachable: the union type is closed over DELIVERY_COMPONENTS' own ids.
  if (!found) throw new Error(`unknown delivery component: ${id}`);
  return found;
}

/**
 * Parse a `--only`/`--except` value ("roles,skills"): comma-separated, whitespace-tolerant,
 * de-duplicated. An empty token (`--only ""`, a trailing comma) is an error, never a
 * silently-dropped component.
 */
export type ComponentListParse =
  | { readonly ok: true; readonly ids: readonly DeliveryComponentId[] }
  | { readonly ok: false; readonly unknown: readonly string[]; readonly message: string };

export function parseComponentList(raw: string): ComponentListParse {
  const tokens = raw.split(",").map((t) => t.trim());
  const unknown = tokens.filter((t) => !isDeliveryComponentId(t));
  if (unknown.length > 0) {
    return {
      ok: false,
      unknown,
      message:
        `unknown delivery component(s): ${unknown.map((t) => `'${t}'`).join(", ")} ` +
        `(valid components: ${DELIVERY_COMPONENT_IDS.join(", ")})`,
    };
  }
  return { ok: true, ids: [...new Set(tokens as DeliveryComponentId[])] };
}

/**
 * Resolve `--only`/`--except` to the ordered selected set (registry order, so output is
 * stable). Base = the `--only` list when given, else the apply defaults; `--except`
 * subtracts. Naming a non-default component (protocol/mcp) in `--only` is how it is
 * opted into apply; in `--except` it simply stays out. An empty result is a usage
 * error — an apply that would deliver nothing must say so, not exit 0 looking busy.
 */
export type ComponentSelection =
  | { readonly ok: true; readonly selected: readonly DeliveryComponentId[] }
  | { readonly ok: false; readonly message: string };

export function resolveComponentSelection(opts: {
  readonly only?: readonly DeliveryComponentId[] | undefined;
  readonly except?: readonly DeliveryComponentId[] | undefined;
}): ComponentSelection {
  const base = opts.only ?? APPLY_DEFAULT_COMPONENTS;
  const excluded = new Set(opts.except ?? []);
  const selected = DELIVERY_COMPONENT_IDS.filter((id) => base.includes(id) && !excluded.has(id));
  if (selected.length === 0) {
    return {
      ok: false,
      message:
        `component selection is empty (only=[${(opts.only ?? []).join(",")}] ` +
        `except=[${(opts.except ?? []).join(",")}]) — nothing would be delivered; ` +
        `valid components: ${DELIVERY_COMPONENT_IDS.join(", ")}`,
    };
  }
  return { ok: true, selected };
}

// ---- token price estimates (chars/4, stated per component above) ---------------------------

/** The one ruler every price below uses. Exported so tests pin the same convention. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export type ComponentPrice = {
  readonly id: DeliveryComponentId;
  /** Estimated tokens. protocol's is PER REQUEST (see header); all others are one-time. */
  readonly tokens: number;
  /** What the number was measured from — printed next to it so the estimate stays honest. */
  readonly basis: string;
  /** protocol only: the per-request ceiling is the headline, so say which harness set it. */
  readonly perHarnessTokens?: Readonly<Partial<Record<HarnessId, number>>>;
};

/** roles: rendered file chars, summed over every role × every harness copy. */
export function rolesPrice(definition: AgentDefinition): ComponentPrice {
  let chars = 0;
  for (const harness of HARNESS_IDS) {
    void harness; // render is harness-independent today (apply-artifacts.ts) — counted per copy anyway
    for (const role of definition.roles) chars += renderAgentMarkdown(role).length;
  }
  return {
    id: "roles",
    tokens: estimateTokens(chars),
    basis:
      `${chars} chars of rendered agent files ` +
      `(${definition.roles.length} role(s) × ${HARNESS_IDS.length} harness copies)`,
  };
}

/**
 * The salience-index text for the templates' auto skills, built with the SAME derivation
 * skill-files.ts applies to materialized files (header + `- <trigger> → \`<name>\`` per
 * auto skill) — from the template descriptions, so the price is computable before (or
 * without) anything being written. Null when no auto skill carries a description.
 */
export function skillsIndexText(templatesRoot: string): string | null {
  const lines: string[] = [];
  for (const spec of PROJECT_SKILLS) {
    if (spec.digestMode !== "auto") continue;
    let raw: string;
    try {
      raw = readFileSync(join(templatesRoot, spec.dir, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const description = extractSkillDescription(raw);
    if (!description) continue;
    lines.push(`- ${extractSkillTrigger(description)} → \`${spec.dir}\``);
  }
  if (lines.length === 0) return null;
  return ["## PetBox skills — call `skill(name)` on match, don't browse first", "", ...lines].join("\n");
}

/** skills: the index price (what every session pays), not the lazily-loaded bodies. */
export function skillsPrice(templatesRoot: string): ComponentPrice {
  const text = skillsIndexText(templatesRoot);
  const autoCount = PROJECT_SKILLS.filter((s) => s.digestMode === "auto").length;
  if (text === null) {
    return { id: "skills", tokens: 0, basis: `no auto-skill index readable under ${templatesRoot}` };
  }
  return {
    id: "skills",
    tokens: estimateTokens(text.length),
    basis:
      `${text.length} chars of salience index for ${autoCount} auto skill(s) ` +
      `(bodies load lazily and are not counted)`,
  };
}

/**
 * protocol: per-request ceiling per harness — buildProtocol chars for that harness plus
 * the canon allowance (SESSION_BANNER_BUDGET_BYTES), over the chars/4 ruler. The banner
 * total is what a session-start injection may cost each request; canon beyond the
 * budget is shed by session-budget.ts, which is exactly why the budget is the right
 * allowance to add rather than however large canon currently is.
 */
export function protocolPrice(definition: AgentDefinition, project: string): ComponentPrice {
  const perHarnessTokens: Partial<Record<HarnessId, number>> = {};
  let protocolChars = 0;
  for (const harness of HARNESS_IDS) {
    const tool = harness === "opencode" ? opencodePetboxTool : mcpPetboxTool;
    const text = buildProtocol(project, tool, { harness, definition });
    perHarnessTokens[harness] = estimateTokens(text.length + SESSION_BANNER_BUDGET_BYTES);
    protocolChars = Math.max(protocolChars, text.length);
  }
  const headline = Math.max(...Object.values(perHarnessTokens));
  return {
    id: "protocol",
    tokens: headline,
    basis:
      `per request: ~${protocolChars} chars of protocol (${HARNESS_IDS.join("/")}, max) + ` +
      `${SESSION_BANNER_BUDGET_BYTES}B canon budget allowance`,
    perHarnessTokens,
  };
}

/** mcp: chars of the two generated server entries (env-var NAME only — never a key). */
export function mcpPrice(envVar: string): ComponentPrice {
  const chars =
    JSON.stringify({ type: "http", url: "https://petbox.3po.su/mcp", headers: { "X-Api-Key": `\${${envVar}}` } }).length +
    JSON.stringify({
      type: "remote",
      url: "https://petbox.3po.su/mcp",
      enabled: true,
      headers: { "X-Api-Key": `{env:${envVar}}` },
    }).length;
  return {
    id: "mcp",
    tokens: estimateTokens(chars),
    basis: `${chars} chars of generated MCP config entries (tool schemas are server-defined, not counted)`,
  };
}

/** gitignore: chars of the managed entries the block carries. */
export function gitignorePrice(): ComponentPrice {
  const entries = managedGitignoreEntries();
  const chars = entries.join("\n").length;
  return {
    id: "gitignore",
    tokens: estimateTokens(chars),
    basis: `${chars} chars of managed .gitignore entries (${entries.length} path(s))`,
  };
}

export function componentPrices(ctx: {
  readonly definition: AgentDefinition;
  readonly templatesRoot: string;
  readonly project: string;
  readonly envVar: string;
}): readonly ComponentPrice[] {
  return [
    rolesPrice(ctx.definition),
    skillsPrice(ctx.templatesRoot),
    protocolPrice(ctx.definition, ctx.project),
    mcpPrice(ctx.envVar),
    gitignorePrice(),
  ];
}

/** One registry line: `doctor: component <id> — <desc> [..] ~N tok (<basis>)`. */
export function formatComponentLine(price: ComponentPrice): string {
  const component = deliveryComponent(price.id);
  const perHarness =
    price.perHarnessTokens !== undefined
      ? ` [${Object.entries(price.perHarnessTokens)
          .map(([h, t]) => `${h} ~${t}/req`)
          .join(", ")}]`
      : "";
  return (
    `component ${price.id} — ${component.description} ` +
    `[harnesses: ${component.harnesses.join(", ")}; apply: ${component.applyDefault ? "default" : "opt-in"}; ` +
    `delivered by ${component.deliveredBy}] ~${price.tokens} tok (${price.basis})${perHarness}`
  );
}
