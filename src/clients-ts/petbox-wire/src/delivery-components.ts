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
//   protocol — RECURRING injection price, and the two harnesses pay it differently:
//              claude-code's SessionStart hook assembles protocol+canon against the ONE
//              SESSION_BANNER_BUDGET_BYTES budget (pull-memory.ts → assembleSessionBanner),
//              so cc's price is that whole budget ceiling (the budget already CONTAINS the
//              protocol — adding protocol chars on top would double-count it), charged once
//              per session start. opencode's plugin has no banner budget at all: it rebuilds
//              the system prompt per request and pushes buildProtocol's chars each time
//              (opencode-plugin.ts), so oc's price is exactly those chars, per request.
//              Adding the cc budget to oc's chars (the first version of this estimator)
//              priced a budget oc never spends — reviewer P2, fixed.
//   mcp      — chars of the two generated server config entries. The MCP tool SCHEMAS
//              themselves are server-defined and not kit-measurable, so they are not
//              counted; the row says so rather than inventing a number.
//   gitignore— chars of the managed-path entries. Runtime price zero.
//   agents-user — chars of the catalog's user-layer documents (~/.petbox/agents copies).
//              One-time file delivery, runtime token price zero — config, like gitignore.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgentMarkdown } from "./apply-artifacts.ts";
import { agentsUserLayerChars } from "./agents-user-layer.ts";
import { layerDocumentFiles } from "./layer-cascade.ts";
import type { SkillsScope } from "./skill-files.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import { HARNESS_IDS, type HarnessId } from "./harness-capabilities.ts";
import { managedGitignoreEntries } from "./managed-paths.ts";
import { buildProtocol, opencodePetboxTool } from "./protocol.ts";
import { SESSION_BANNER_BUDGET_BYTES } from "./session-budget.ts";
import {
  extractSkillDescription,
  extractSkillTrigger,
  PROJECT_SKILLS,
} from "./skill-files.ts";
import { preloadInlineChars, preloadSkillIds, type PreloadRenderContext } from "./preload-skills.ts";

export type DeliveryComponentId = "roles" | "skills" | "protocol" | "mcp" | "gitignore" | "agents-user";

export type DeliveryComponent = {
  readonly id: DeliveryComponentId;
  /** Human-readable: what this component is and where it lands. */
  readonly description: string;
  /** Harnesses this component applies to (canon: claude-code, opencode, pi — pi WITH caveats, see PI_TARGET_WARNINGS). */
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
      "per-harness agent artifacts (petbox-<role>.md in .claude/agents / .opencode/agent / .pi/agents, " +
      "or the harness user profiles under --roles=user; pi renders in the author's tintinweb format)",
    harnesses: HARNESS_IDS,
    applyDefault: true,
    deliveredBy: "apply (performApply / applyUserRoles)",
  },
  {
    id: "skills",
    description:
      "rendered skill files per surface (generic skills to HOME surfaces under skillsScope=user — " +
      "~/.claude/skills, ~/.config/opencode/skills, ~/.pi/agent/skills — project-scoped {{PROJECT}} skills always project-side)",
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
      ".opencode/opencode.json for opencode, .pi/mcp.json for pi; merged, foreign servers preserved)",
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
  {
    id: "agents-user",
    description:
      "the USER definition layer ~/.petbox/agents (layer.json + petbox-<slug>.{json,md,append.md}) " +
      "materialized from the profile catalog's agents/ directory (atom layers local > overlay > public)",
    harnesses: HARNESS_IDS,
    applyDefault: false,
    deliveredBy: "apply --only agents-user (runApplyAgentsUserComponent, machine-global; wire step 11 does not name it)",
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
  /**
   * Estimated tokens. protocol's is RECURRING (cc: per session-start, oc: per request — see
   * the header); roles/skills/mcp are one-time delivery; gitignore's number is config chars
   * on disk with a runtime price of zero.
   */
  readonly tokens: number;
  /** What the number was measured from — printed next to it so the estimate stays honest. */
  readonly basis: string;
  /** protocol only: per-harness recurring prices, so no reader has to guess which set the headline. */
  readonly perHarnessTokens?: Readonly<Partial<Record<HarnessId, number>>>;
};

/**
 * roles: rendered file chars, summed over every role × every harness copy.
 * Phase 6: the two copies now DIFFER for a role with preloadSkills — claude-code's file
 * carries the `skills:` frontmatter only (the harness injects the bodies at spawn,
 * outside the file); opencode's file carries neither, but the V2 plugin injects the
 * bodies per request (injected by plugin context hook, bodies from skill files), so
 * the opencode side still counts the same bodies from the same templates — the
 * recurring price is unchanged, only the carrier moved. The basis says which is
 * which and how many chars each side is; a body this pricing context cannot render
 * (catalog id without layers, unresolved workspace) is excluded AND named in the basis
 * — doctor/preview never under-price silently. Roles without preloadSkills keep the
 * pre-phase-6 basis/tokens byte-for-byte.
 */
export function rolesPrice(
  definition: AgentDefinition,
  preloadCtx?: PreloadRenderContext,
): ComponentPrice {
  const anyPreload = definition.roles.some((r) => preloadSkillIds(r).length > 0);
  if (!anyPreload) {
    let chars = 0;
    for (const harness of HARNESS_IDS) {
      for (const role of definition.roles) chars += renderAgentMarkdown(role, undefined, { harness }).length;
    }
    return {
      id: "roles",
      tokens: estimateTokens(chars),
      basis:
        `${chars} chars of rendered agent files ` +
        `(${definition.roles.length} role(s) × ${HARNESS_IDS.length} harness copies)`,
    };
  }
  let ccChars = 0;
  let ocChars = 0;
  let piChars = 0;
  const unpriced: string[] = [];
  for (const role of definition.roles) {
    ccChars += renderAgentMarkdown(role).length;
    piChars += renderAgentMarkdown(role, undefined, { harness: "pi", preloadCtx }).length;
    if (preloadSkillIds(role).length === 0) {
      ocChars += renderAgentMarkdown(role, undefined, { harness: "opencode", preloadCtx }).length;
      continue;
    }
    try {
      ocChars +=
        renderAgentMarkdown(role, undefined, { harness: "opencode", preloadCtx }).length +
        preloadInlineChars(role, preloadCtx ?? {});
    } catch (err) {
      ocChars += renderAgentMarkdown(role).length;
      unpriced.push(`${role.slug} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  const chars = ccChars + ocChars + piChars;
  return {
    id: "roles",
    tokens: estimateTokens(chars),
    basis:
      `${chars} chars of rendered agent files (${definition.roles.length} role(s) × ${HARNESS_IDS.length} harness copies): ` +
      `claude-code ${ccChars} chars (preload = skills: frontmatter only; harness injects bodies at spawn, not in the file) + ` +
      `opencode ${ocChars} chars (preloaded skill bodies injected by plugin context hook, bodies from skill files) + ` +
      `pi ${piChars} chars (tintinweb author format; preload = skills: id list only)` +
      (unpriced.length > 0
        ? ` — WARNING ${unpriced.length} role(s)' preloaded bodies NOT counted (unrenderable in this pricing context): ${unpriced.join("; ")}`
        : ""),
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
 * protocol: recurring injection price per harness, honestly split (reviewer P2):
 *   claude-code — the SessionStart banner budget ceiling. pull-memory.ts assembles
 *     protocol + canon against SESSION_BANNER_BUDGET_BYTES and sheds canon legs to fit, so
 *     the budget is the ceiling on what one session start injects — and it already contains
 *     the protocol. Price = estimateTokens(SESSION_BANNER_BUDGET_BYTES), per session start.
 *   opencode — opencode-plugin.ts has no banner budget; it rebuilds the system prompt per
 *     request and pushes buildProtocol's block each time. Price = estimateTokens(chars of
 *     buildProtocol for opencode), per request.
 * The headline `tokens` is the max of the two (the dearer harness sets the number).
 */
export function protocolPrice(definition: AgentDefinition, project: string): ComponentPrice {
  const perHarnessTokens: Partial<Record<HarnessId, number>> = {};
  let opencodeProtocolChars = 0;
  for (const harness of HARNESS_IDS) {
    if (harness === "claude-code") {
      perHarnessTokens[harness] = estimateTokens(SESSION_BANNER_BUDGET_BYTES);
      continue;
    }
    if (harness === "pi") {
      // pi has no wire-installed protocol injection (extensions, not hooks; petbox-pi
      // is the author's own) — honestly zero, never priced as if buildProtocol shipped.
      perHarnessTokens[harness] = 0;
      continue;
    }
    const text = buildProtocol(project, opencodePetboxTool, { harness, definition });
    opencodeProtocolChars = text.length;
    perHarnessTokens[harness] = estimateTokens(text.length);
  }
  const headline = Math.max(...Object.values(perHarnessTokens));
  return {
    id: "protocol",
    tokens: headline,
    basis:
      `claude-code: session-start banner budget ceiling ${SESSION_BANNER_BUDGET_BYTES}B ` +
      `(protocol+canon assembled against it — budget already contains the protocol); ` +
      `opencode: ~${opencodeProtocolChars} chars of protocol per plugin request, no banner budget; pi: 0 — wire installs no pi protocol injection (author's petbox-pi extension, not wire)`,
    perHarnessTokens,
  };
}

/** mcp: chars of the generated server entries (env-var NAME only — never a key). */
export function mcpPrice(envVar: string): ComponentPrice {
  const chars =
    JSON.stringify({ type: "http", url: "https://petbox.3po.su/mcp", headers: { "X-Api-Key": `\${${envVar}}` } }).length +
    JSON.stringify({
      type: "remote",
      url: "https://petbox.3po.su/mcp",
      enabled: true,
      headers: { "X-Api-Key": `{env:${envVar}}` },
    }).length +
    // pi: .pi/mcp.json entry — type http + `${VAR}` ONLY (pi rejects remote/{env:VAR};
    // reviewer P1). Same generated shape as the claude-code entry above.
    JSON.stringify({ type: "http", url: "https://petbox.3po.su/mcp", headers: { "X-Api-Key": `\${${envVar}}` } }).length;
  return {
    id: "mcp",
    tokens: estimateTokens(chars),
    basis: `${chars} chars of generated MCP config entries (tool schemas are server-defined, not counted)`,
  };
}

/**
 * gitignore: chars of the managed entries the block carries on disk. The RUNTIME token
 * price is zero — git never injects this into a prompt — so the dry-run one-time total
 * excludes this component (reviewer P3a); the number here is a config-size footprint.
 */
export function gitignorePrice(skillsScope?: SkillsScope): ComponentPrice {
  const entries = managedGitignoreEntries(skillsScope !== undefined ? { skillsScope } : {});
  const chars = entries.join("\n").length;
  return {
    id: "gitignore",
    tokens: estimateTokens(chars),
    basis: `${chars} chars of managed .gitignore entries (${entries.length} path(s)); runtime token price 0`,
  };
}

/**
 * agents-user: chars of the catalog's user-layer documents — the exact bytes `apply --only
 * agents-user` copies into `~/.petbox/agents`. A CONFIG footprint, not a runtime price (the layer
 * is read at render time by the definition cascade, never injected into a prompt verbatim), so it
 * is excluded from the one-time delivery total the same way gitignore is. No source layer → 0,
 * with the reason on the basis line rather than a guessed number.
 */
export function agentsUserPrice(sourceDir: string | undefined): ComponentPrice {
  const chars = agentsUserLayerChars(sourceDir);
  if (sourceDir === undefined) {
    return {
      id: "agents-user",
      tokens: 0,
      basis: "no user-layer source in any catalog layer (local > overlay > public agents/ dir) — nothing to materialize",
    };
  }
  const files = layerDocumentFiles(sourceDir).length;
  return {
    id: "agents-user",
    tokens: estimateTokens(chars),
    basis:
      `${chars} chars of user-layer documents (${files} file(s) under ${sourceDir}) ` +
      `copied to ~/.petbox/agents; runtime token price 0`,
  };
}

export function componentPrices(ctx: {
  readonly definition: AgentDefinition;
  readonly templatesRoot: string;
  readonly project: string;
  readonly envVar: string;
  /** Phase 6: resolved workspace + catalog layers for honest preload pricing. */
  readonly workspace?: string | undefined;
  readonly preloadLayers?: PreloadRenderContext["layers"];
  readonly preloadBodies?: ReadonlyMap<string, string> | undefined;
  readonly skillsScope?: SkillsScope | undefined;
  /** The user-layer source the agents-user component would materialize (undefined = none found). */
  readonly agentsUserSourceDir?: string | undefined;
}): readonly ComponentPrice[] {
  return [
    rolesPrice(ctx.definition, {
      templatesRoot: ctx.templatesRoot,
      project: ctx.project,
      workspace: ctx.workspace,
      envVar: ctx.envVar,
      layers: ctx.preloadLayers,
      bodies: ctx.preloadBodies,
    }),
    skillsPrice(ctx.templatesRoot),
    protocolPrice(ctx.definition, ctx.project),
    mcpPrice(ctx.envVar),
    gitignorePrice(ctx.skillsScope),
    agentsUserPrice(ctx.agentsUserSourceDir),
  ];
}

/** One registry line: `doctor: component <id> — <desc> [..] ~N tok (<basis>)`. */
export function formatComponentLine(price: ComponentPrice): string {
  const component = deliveryComponent(price.id);
  // protocol's per-harness prices are recurring at DIFFERENT frequencies (cc per session
  // start, oc per request) — label each with its own, never a blanket "/req".
  const perHarness =
    price.perHarnessTokens !== undefined
      ? ` [${Object.entries(price.perHarnessTokens)
          .map(([h, t]) => `${h} ~${t}${h === "claude-code" ? " tok/session-start" : " tok/request"}`)
          .join(", ")}]`
      : "";
  return (
    `component ${price.id} — ${component.description} ` +
    `[harnesses: ${component.harnesses.join(", ")}; apply: ${component.applyDefault ? "default" : "opt-in"}; ` +
    `delivered by ${component.deliveredBy}] ~${price.tokens} tok (${price.basis})${perHarness}`
  );
}
