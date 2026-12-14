// Atom registry + layered resolution (work: wire-atoms-profiles, phase 4).
//
// An ATOM is the unit of delivery a profile selects among:
//
//   { id, kind, version, payload, cost, depends_on, provenance }
//
// Kinds: role | skill | chain | binding | protocol | delivery | mcp.
//
// The registry is BUILT from the kit's existing sources — nothing here is a second copy of
// them, and the phase-3 delivery-component registry (delivery-components.ts) stays the one
// list of delivery components; atoms of kind delivery/protocol/mcp are DERIVED from it
// (ids, applyDefault, deliveredBy, token prices), never re-declared:
//
//   role     — the resolved agent definition (definition-source.ts cascade), one atom per
//              role slug; payload carries tier/capabilities/spawn/escalation.
//   skill    — PROJECT_SKILLS (skill-files.ts), one per template dir; cost is the template
//              body's chars/4 estimate (the bodies load lazily — this is a size estimate,
//              not a per-session price; the salience-index price stays delivery-components').
//   chain    — NO kit atoms; catalogs supply chain atoms as data (payload shape +
//              validation in chains.ts — candidates/triggers/thinking enum). Phase 7:
//              a binding on a chain renders its first resolved candidate, and the
//              opencode runtime file (chains.ts) carries the fallback list.
//   binding  — the machine's LOCAL model bindings from roles.json's ACTIVE profile
//              (roles.ts), one per `<role>@<harness>` cell that has a binding. roles.json
//              stays the source of truth for machine bindings; a binding atom is a read
//              model of it, never a second store.
//   protocol — the single protocol component (delivery-components.ts `protocol`), cost =
//              its honest per-harness price (max of the two harnesses, per that module).
//   delivery — one atom per DELIVERY_COMPONENTS row, cost from componentPrices().
//   mcp      — the mcp component (delivery-components.ts `mcp`), cost likewise.
//
// SOURCES, lowest precedence first — kit (bundled, always present) < public catalog <
// overlay < local. There is NO server source in phase 4 (that is phase 5); adding one means
// inserting a layer above `local`'s neighbors here, not redesigning the resolver.
//
//   kit     — buildKitAtoms() below, from the in-package definition/templates/roles.
//   public  — a catalog DIRECTORY (default ~/.petbox/catalogs/public, override
//             $PETBOX_CATALOG_DIR) holding atoms.json: {"atoms": [ <atom>, ... ]}.
//   overlay — a catalog directory (default ~/.petbox/overlay, override $PETBOX_OVERLAY_DIR),
//             same atoms.json shape. A private catalog the owner curates.
//   local   — $PETBOX_ATOMS_DIR or ~/.petbox/atoms (atoms.json), PLUS binding atoms read
//             from ~/.petbox/roles.json — the machine's own truth sits at the top.
//
// ABSENT vs BROKEN, mirroring the definition layer cascade (definition-source.ts): a layer
// directory that does not exist has NO OPINION — skipped silently, never an error (a fresh
// machine has no catalogs and must resolve purely from the kit). A directory that EXISTS is
// a promise: it must carry a readable, valid atoms.json, and anything else — missing file,
// unparseable JSON, a malformed atom, a duplicate id+kind — throws AtomSourceError naming
// the path and the parser's own complaint. Silently treating a present-but-broken local
// catalog as absent would deliver the kit's atom where the owner believes their override
// landed (the exact silent-downgrade the cascade's D15 forbids).
//
// RESOLUTION (resolveAtomRequests): the first layer in precedence order (local > roles.json
// bindings > overlay > public > kit) holding kind+id wins.
//   resolved          — the kit's own atom won.
//   substituted       — a non-kit layer's atom won (it replaces, or supplies beyond, the
//                       kit atom — the report always names source + version + provenance
//                       path either way, so "substituted" is visible, never silent).
//   missing-required  — a DIRECTLY requested atom (named by a profile) exists in no layer.
//                       Apply refuses on this (atom-profile gate in wire.ts).
//   missing-optional  — a TRANSITIVE dependency (depends_on of a resolved atom, or a
//                       `chain:` binding preference) exists in no layer. Warning only: the
//                       dependent atom still resolves and delivery continues.
// depends_on entries are "<kind>:<id>" canonically; a bare "<id>" matches any kind.
//
// PAYLOAD HONESTY (phase 4 boundary): a catalog atom's payload is recorded in the registry
// and may be overridden via a profile's `overrides` at the registry level, but phase-4
// DELIVERY still renders from the kit's own sources (definition roles, skill templates).
// A profile-selected role/skill id that resolves only from a catalog (absent from the kit
// definition/templates) is therefore reported missing-required with a "not renderable by
// phase-4 delivery" note by atom-profile.ts — refusing loudly beats pretending a payload
// was rendered. Rendering catalog payloads belongs to the phase that consumes them.
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { renderAgentMarkdown } from "./apply-artifacts.ts";
import { KIT_VERSION, type AgentDefinition } from "./agent-definition.ts";
import {
  componentPrices,
  DELIVERY_COMPONENTS,
  estimateTokens,
  type DeliveryComponentId,
} from "./delivery-components.ts";
import { HARNESS_IDS } from "./harness-capabilities.ts";
import { petboxDir } from "./petbox-dir.ts";
import { resolveAgentRoles, type RolesFile } from "./roles.ts";
// PROJECT_SKILLS is the one skill registry; importing it (not re-listing dirs) is what keeps
// the atom registry from drifting off the templates the kit actually delivers.
import { PROJECT_SKILLS } from "./skill-files.ts";
import { preloadInlineChars, preloadSkillIds, type PreloadRenderContext } from "./preload-skills.ts";
import { isChainId, parseChainRef, validateChainPayload } from "./chains.ts";

export type AtomKind = "role" | "skill" | "chain" | "binding" | "protocol" | "delivery" | "mcp";

export const ATOM_KINDS: readonly AtomKind[] = [
  "role",
  "skill",
  "chain",
  "binding",
  "protocol",
  "delivery",
  "mcp",
] as const;

export function isAtomKind(value: string): value is AtomKind {
  return (ATOM_KINDS as readonly string[]).includes(value);
}

/** Where an atom came from — the layer identity, short form. `provenance` carries the long
 * form (the actual path); `source` is the machine-readable layer for status decisions. */
export type AtomSourceId = "kit" | "public" | "overlay" | "local" | "roles.json";

export type Atom = {
  readonly id: string;
  readonly kind: AtomKind;
  readonly version: string;
  readonly payload: unknown;
  /** Estimated tokens, chars/4 by the one ruler delivery-components.ts pins; 0 = unmeasured. */
  readonly cost: number;
  readonly depends_on: readonly string[];
  /** `<source>:<where>` — e.g. `kit:default-agents.json`, `overlay:<abs dir>/atoms.json`. */
  readonly provenance: string;
  readonly source: AtomSourceId;
};

/** A present-but-broken catalog layer. Thrown, never collected — same loud-first contract
 * as definition-source.ts's LayerSourceError: the file that broke and the parser's own
 * position are in the message, and the caller (apply/doctor/build) refuses before writing. */
export class AtomSourceError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "AtomSourceError";
    this.path = path;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate one raw catalog atom into an Atom stamped with the layer it was loaded from.
 * `path` is the atoms.json it came from — every failure names it. The file's own
 * `provenance`/`source` fields, if any, are IGNORED: provenance is where the atom was
 * actually read from, and a file asserting its own origin would defeat the report. */
function parseCatalogAtom(raw: unknown, path: string, source: AtomSourceId, index: number): Atom {
  const at = `${path} atoms[${index}]`;
  if (!isPlainObject(raw)) throw new AtomSourceError(path, `${at}: atom must be a JSON object`);
  const id = raw["id"];
  if (typeof id !== "string" || !id.trim()) {
    throw new AtomSourceError(path, `${at}: id is required (non-empty string)`);
  }
  const kind = raw["kind"];
  if (typeof kind !== "string" || !isAtomKind(kind)) {
    throw new AtomSourceError(
      path,
      `${at} (id '${id}'): kind must be one of ${ATOM_KINDS.join(", ")} (got ${JSON.stringify(kind)})`,
    );
  }
  const version = raw["version"];
  if (typeof version !== "string" || !version.trim()) {
    throw new AtomSourceError(path, `${at} (id '${id}'): version is required (non-empty string)`);
  }
  const cost = raw["cost"];
  if (cost !== undefined && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) {
    throw new AtomSourceError(path, `${at} (id '${id}'): cost must be a non-negative number when present`);
  }
  const dependsRaw = raw["depends_on"];
  if (
    dependsRaw !== undefined &&
    (!Array.isArray(dependsRaw) || dependsRaw.some((d) => typeof d !== "string" || !d.trim()))
  ) {
    throw new AtomSourceError(path, `${at} (id '${id}'): depends_on must be an array of non-empty strings`);
  }
  // Chain atoms carry a VALIDATED payload (phase 7, chains.ts): the id shares the
  // binding-reference grammar (`chain:<id>` must parse unambiguously everywhere it is
  // read), and the stored payload is the normalized {candidates, triggers} shape — a
  // catalog file's extra fields never reach resolution as silent opinions.
  let payload: unknown = "payload" in raw ? raw["payload"] : null;
  if (kind === "chain") {
    if (!isChainId(id.trim())) {
      throw new AtomSourceError(
        path,
        `${at} (id '${id}'): chain id must match [A-Za-z0-9][A-Za-z0-9._-]* with no ".." (it is referenced as chain:<id>)`,
      );
    }
    try {
      payload = validateChainPayload(payload, id.trim());
    } catch (err) {
      throw new AtomSourceError(path, `${at} (id '${id}'): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    id: id.trim(),
    kind,
    version: version.trim(),
    payload,
    cost: cost ?? 0,
    depends_on: dependsRaw ?? [],
    provenance: `${source}:${path}`,
    source,
  };
}

/**
 * Read one catalog layer directory's atoms.json.
 *   - directory absent            → [] (no opinion; never an error)
 *   - directory present           → atoms.json MUST exist, parse, and validate; any failure
 *                                   throws AtomSourceError (loud, like a broken def layer)
 *   - atoms.json with no `atoms`  → loud (the file is ours to interpret; a missing key is a
 *     array                         broken catalog, not an empty one — write {"atoms": []})
 */
export function loadCatalogAtoms(dir: string, source: AtomSourceId): Atom[] {
  if (!existsSync(dir)) return [];
  const path = join(dir, "atoms.json");
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch (err) {
    throw new AtomSourceError(
      path,
      `atom catalog: cannot read ${path} — the directory ${dir} exists, so it is a present layer ` +
        `and must carry atoms.json (remove the directory to make the layer have no opinion). ` +
        `Cause: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new AtomSourceError(
      path,
      `atom catalog: ${path} is not valid JSON — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed["atoms"])) {
    throw new AtomSourceError(path, `atom catalog: ${path} must be a JSON object with an "atoms" array`);
  }
  const atoms: Atom[] = [];
  const seen = new Set<string>();
  (parsed["atoms"] as unknown[]).forEach((entry, i) => {
    const atom = parseCatalogAtom(entry, path, source, i);
    const key = `${atom.kind}:${atom.id}`;
    if (seen.has(key)) {
      throw new AtomSourceError(path, `atom catalog: ${path} atoms[${i}]: duplicate atom ${key} in one catalog file`);
    }
    seen.add(key);
    atoms.push(atom);
  });
  return atoms;
}

// ---- layer directories -----------------------------------------------------------------------

export type AtomLayerDirs = {
  readonly publicDir: string;
  readonly overlayDir: string;
  readonly localDir: string;
};

/**
 * The three catalog directories, env-overridable, defaulting under ~/.petbox. Env names are
 * part of the phase-4 surface (documented in the phase report): PETBOX_CATALOG_DIR (public),
 * PETBOX_OVERLAY_DIR, PETBOX_ATOMS_DIR (local file layer). An env var set to whitespace is
 * treated as unset — an empty opinion, never a relative-path accident.
 */
export function atomLayerDirs(homeDir: string = homedir(), env: NodeJS.ProcessEnv = process.env): AtomLayerDirs {
  const fromEnv = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const base = petboxDir(homeDir);
  return {
    publicDir: fromEnv("PETBOX_CATALOG_DIR") ?? join(base, "catalogs", "public"),
    overlayDir: fromEnv("PETBOX_OVERLAY_DIR") ?? join(base, "overlay"),
    localDir: fromEnv("PETBOX_ATOMS_DIR") ?? join(base, "atoms"),
  };
}

/** The profiles directory — atom-profile manifests live at ~/.petbox/profiles/<name>.json. */
export function atomProfilesDir(homeDir: string = homedir()): string {
  return join(petboxDir(homeDir), "profiles");
}

// ---- kit registry ----------------------------------------------------------------------------

export type KitAtomContext = {
  readonly definition: AgentDefinition;
  readonly templatesRoot: string;
  /** roles.json content for binding atoms; omit → the binding kind simply has no kit atoms
   * (binding atoms are built from roles.json by buildBindingAtoms, layered above overlay —
   * they are part of the LOCAL layer, not the kit layer, so they never travel with ctx here). */
  readonly project?: string;
  readonly envVar?: string;
  readonly kitVersion?: string;
  /** Resolved workspace for preload-body substitution in role costs (phase 6); undefined = unresolved. */
  readonly workspace?: string;
  /** Atom layers for catalog preload bodies in role costs (phase 6). */
  readonly preloadLayers?: readonly AtomLayer[];
  /** Raw preload bodies by skill id, overriding file sources in role costs (phase 6). */
  readonly preloadBodies?: ReadonlyMap<string, string>;
};

/**
 * Binding atoms from roles.json's ACTIVE profile: one per `<role>@<harness>` cell that has a
 * binding, for the canon harnesses only (withdrawn harness ids never reach a binding atom —
 * roles.ts already drops them at load). A role with no binding on a harness has no atom for
 * that cell — absence is the fact, not an error (the role inherits / is gated downstream).
 */
export function buildBindingAtoms(roles: RolesFile): Atom[] {
  const atoms: Atom[] = [];
  for (const harness of HARNESS_IDS) {
    const bound = resolveAgentRoles(roles, harness);
    const profile = roles.profiles[roles.activeProfile];
    for (const [role, model] of Object.entries(bound)) {
      const binding = profile?.agents[harness]?.roles[role];
      // Phase 7: a `chain:<id>` binding DEPENDS on its chain atom — resolution below
      // grades a missing chain dependency of a binding as missing-required (a binding
      // on an absent chain cannot render anything), unlike other transitive deps.
      const chainId = parseChainRef(model);
      atoms.push({
        id: `${role}@${harness}`,
        kind: "binding",
        version: String(roles.formatVersion),
        payload: {
          model,
          provider: binding?.provider ?? null,
          origin: binding?.origin ?? null,
          rolesProfile: roles.activeProfile,
        },
        cost: 0,
        depends_on: chainId !== null ? [`chain:${chainId}`] : [],
        provenance: `roles.json:${roles.activeProfile}`,
        source: "roles.json",
      });
    }
  }
  return atoms;
}

/**
 * The kit (bundled) atom registry — the ALWAYS-present bottom layer. Derived entirely from
 * delivery-components.ts + the definition + PROJECT_SKILLS, so this module holds no second
 * list of components or skills to drift. `chain` intentionally contributes zero atoms.
 */
export function buildKitAtoms(ctx: KitAtomContext): Atom[] {
  const version = ctx.kitVersion ?? KIT_VERSION;
  const atoms: Atom[] = [];

  for (const role of ctx.definition.roles) {
    const preloadIds = preloadSkillIds(role);
    const ccChars = renderAgentMarkdown(role).length;
    // Phase 6 cost honesty (carrier changed by card opencode-preload-context-hook):
    // the SINGLE role-atom cost is the opencode side when the role preloads — the
    // opencode role FILE no longer carries the bodies, but the V2 plugin injects them
    // into every request's system prompt (injected by plugin context hook, bodies
    // from skill files), so the recurring price is the same text the phase-6 inline
    // render carried, counted from the same templates (preloadInlineChars). The
    // claude-code file carries only the `skills:` frontmatter list; the harness
    // injects the bodies at spawn, outside the file, so they are NOT in the cc char
    // count. `costBasis` in the payload says exactly that, per role — an Atom has no
    // basis field of its own.
    // A preload body this context cannot render (catalog id without layers, unresolved
    // workspace) is EXCLUDED from the cost but named in the basis + flagged, never
    // silently dropped.
    let cost = estimateTokens(ccChars);
    let costBasis: string | undefined;
    let preloadCostIncomplete = false;
    if (preloadIds.length > 0) {
      const preloadCtx: PreloadRenderContext = {
        templatesRoot: ctx.templatesRoot,
        project: ctx.project ?? ctx.definition.name,
        workspace: ctx.workspace,
        envVar: ctx.envVar ?? "PETBOX_API_KEY",
        layers: ctx.preloadLayers,
        bodies: ctx.preloadBodies,
      };
      try {
        const ocChars =
          renderAgentMarkdown(role, undefined, { harness: "opencode", preloadCtx }).length +
          preloadInlineChars(role, preloadCtx);
        cost = estimateTokens(ocChars);
        costBasis =
          `opencode: ${preloadIds.length} preloaded skill bod(ies) injected by plugin context hook, bodies from skill files (${ocChars} chars incl. bodies — counted from the templates as the former inline render carried them) — atom cost is this figure; ` +
          `claude-code file is ${ccChars} chars (skills: frontmatter only, harness injects bodies at spawn — not counted in the cc file)`;
      } catch (err) {
        preloadCostIncomplete = true;
        costBasis =
          `preload bodies NOT counted — opencode preload bodies could not be rendered in this atom context (${err instanceof Error ? err.message : String(err)}); ` +
          `cost is the claude-code file only (${ccChars} chars, skills: frontmatter only)`;
      }
    }
    atoms.push({
      id: role.slug,
      kind: "role",
      version,
      payload: {
        tier: role.tier,
        requiredCapabilities: [...role.requiredCapabilities],
        ...(role.spawn !== undefined ? { spawn: role.spawn } : {}),
        ...(role.escalation !== undefined ? { escalation: role.escalation } : {}),
        ...(role.notes !== undefined ? { notes: role.notes } : {}),
        ...(role.preloadSkills !== undefined ? { preloadSkills: [...role.preloadSkills] } : {}),
        ...(costBasis !== undefined ? { costBasis } : {}),
        ...(preloadCostIncomplete ? { preloadCostIncomplete: true } : {}),
      },
      cost,
      depends_on: preloadIds.map((id) => `skill:${id}`),
      provenance: "kit:default-agents.json (definition cascade)",
      source: "kit",
    });
  }

  for (const spec of PROJECT_SKILLS) {
    let cost = 0;
    try {
      cost = estimateTokens(readFileSync(join(ctx.templatesRoot, spec.dir, "SKILL.md"), "utf8").length);
    } catch {
      cost = 0; // unreadable template — the registry still lists the skill; delivery will fail loudly there
    }
    atoms.push({
      id: spec.dir,
      kind: "skill",
      version,
      payload: { digestMode: spec.digestMode, needsWorkspace: spec.needsWorkspace },
      cost,
      depends_on: [],
      provenance: "kit:templates",
      source: "kit",
    });
  }

  // delivery/protocol/mcp atoms: prices from the ONE estimator set (delivery-components.ts),
  // computed once — protocol/mcp atoms reuse their component row's price verbatim.
  const prices = new Map(
    componentPrices({
      definition: ctx.definition,
      templatesRoot: ctx.templatesRoot,
      project: ctx.project ?? ctx.definition.name,
      envVar: ctx.envVar ?? "PETBOX_API_KEY",
    }).map((p) => [p.id, p] as const),
  );
  for (const component of DELIVERY_COMPONENTS) {
    const price = prices.get(component.id);
    const atom: Atom = {
      id: component.id,
      kind: component.id === "protocol" ? "protocol" : component.id === "mcp" ? "mcp" : "delivery",
      version,
      payload: {
        component: component.id,
        applyDefault: component.applyDefault,
        deliveredBy: component.deliveredBy,
        harnesses: [...component.harnesses],
        ...(price?.perHarnessTokens !== undefined ? { perHarnessTokens: price.perHarnessTokens } : {}),
      },
      cost: price?.tokens ?? 0,
      depends_on: [],
      provenance: "kit:delivery-components",
      source: "kit",
    };
    atoms.push(atom);
  }

  return atoms;
}

export type AtomLayer = {
  readonly source: AtomSourceId;
  readonly atoms: readonly Atom[];
};

/**
 * All layers in RESOLUTION precedence order (first hit wins): local file atoms → roles.json
 * binding atoms → overlay → public → kit. Loads the three catalog directories (absent =
 * no opinion; broken = AtomSourceError). `roles` omitted → no binding layer (not "empty
 * bindings" — the layer simply does not participate).
 */
export function buildAtomLayers(
  ctx: KitAtomContext & {
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly roles?: RolesFile;
    readonly dirs?: AtomLayerDirs;
  },
): AtomLayer[] {
  const dirs = ctx.dirs ?? atomLayerDirs(ctx.homeDir, ctx.env);
  const layers: AtomLayer[] = [
    { source: "local", atoms: loadCatalogAtoms(dirs.localDir, "local") },
  ];
  if (ctx.roles !== undefined) {
    layers.push({ source: "roles.json", atoms: buildBindingAtoms(ctx.roles) });
  }
  layers.push(
    { source: "overlay", atoms: loadCatalogAtoms(dirs.overlayDir, "overlay") },
    { source: "public", atoms: loadCatalogAtoms(dirs.publicDir, "public") },
    { source: "kit", atoms: buildKitAtoms(ctx) },
  );
  return layers;
}

// ---- resolution ------------------------------------------------------------------------------

export type AtomRequest = {
  readonly kind: AtomKind;
  readonly id: string;
  readonly required: boolean;
};

export type AtomResolutionStatus = "resolved" | "substituted" | "missing-required" | "missing-optional";

export type AtomResolution = {
  readonly kind: AtomKind;
  readonly id: string;
  readonly status: AtomResolutionStatus;
  readonly required: boolean;
  /** Present iff resolved/substituted. */
  readonly source?: AtomSourceId;
  readonly version?: string;
  readonly provenance?: string;
  /** The winning atom, with any profile override merged into its payload. */
  readonly atom?: Atom;
  readonly note?: string;
};

/** First layer (precedence order) holding kind+id. */
function findAtom(layers: readonly AtomLayer[], kind: AtomKind, id: string): Atom | undefined {
  for (const layer of layers) {
    const hit = layer.atoms.find((a) => a.kind === kind && a.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** First layer holding ANY kind with this id (bare depends_on entries). */
function findAtomById(layers: readonly AtomLayer[], id: string): Atom | undefined {
  for (const layer of layers) {
    const hit = layer.atoms.find((a) => a.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Resolve direct requests against the precedence-ordered layers, then walk each winner's
 * depends_on: a dependency found nowhere becomes a missing-optional entry (never required —
 * the dependent may still be delivered; the operator sees the gap in the report).
 * `overrides` maps "<kind>:<id>" → payload patch; a plain-object patch over a plain-object
 * payload merges shallowly INTO THE RETURNED ATOM (registry level — delivery rendering is
 * unaffected in phase 4, and the resolution note says so when a patch lands).
 */
export function resolveAtomRequests(
  layers: readonly AtomLayer[],
  requests: readonly AtomRequest[],
  overrides: Readonly<Record<string, unknown>> = {},
): AtomResolution[] {
  const out: AtomResolution[] = [];
  const reported = new Set<string>();

  const applyOverride = (atom: Atom): { atom: Atom; note?: string } => {
    const key = `${atom.kind}:${atom.id}`;
    if (!(key in overrides)) return { atom };
    const patch = overrides[key];
    if (isPlainObject(patch) && isPlainObject(atom.payload)) {
      return {
        atom: { ...atom, payload: { ...atom.payload, ...patch } },
        note: "profile override applied at registry level (delivery rendering unchanged in phase 4)",
      };
    }
    return { atom, note: `profile override for ${key} recorded but not merged (payload/patch not both objects)` };
  };

  // What phase-4 delivery actually RENDERS for a substituted atom, named per kind so the
  // substitution note is checkable against the code path it describes: roles come from the
  // resolved definition document, skills from the kit's SKILL.md templates, delivery components
  // from delivery-components.ts's own delivery steps. A catalog atom is visible as DATA here and
  // still delivered from the kit (`substituted` never means "the catalog payload shipped").
  const renderSourceFor = (kind: AtomKind): string => {
    switch (kind) {
      case "role":
        return "kit definition role roster";
      case "skill":
        return "kit SKILL.md templates (PROJECT_SKILLS)";
      case "delivery":
      case "protocol":
      case "mcp":
        return "kit delivery-components step";
      case "binding":
        return "roles.json binding";
      case "chain":
        return "the first resolved candidate (apply render) + the opencode chain runtime file (phase 7)";
    }
  };

  for (const req of requests) {
    const key = `${req.kind}:${req.id}`;
    if (reported.has(key)) continue;
    reported.add(key);
    const winner = findAtom(layers, req.kind, req.id);
    if (!winner) {
      out.push({
        kind: req.kind,
        id: req.id,
        status: req.required ? "missing-required" : "missing-optional",
        required: req.required,
        note: req.required
          ? "requested by the profile; present in no layer (kit/public/overlay/local)"
          : "requested optionally; present in no layer",
      });
      continue;
    }
    const { atom, note } = applyOverride(winner);
    // Honesty of the report (reviewer P2-2): a non-kit winner is `substituted` — the layer won
    // as DATA, and that is all it means. Phase-4 delivery still renders the kit's own payload,
    // so every substituted atom says so per atom, alongside whatever the override noted.
    const substitutionNote =
      winner.source === "kit"
        ? undefined
        : `catalog payload not rendered in phase 4 — delivery still renders the ${renderSourceFor(winner.kind)}; ` +
          `the ${winner.source} atom supplies id/version/provenance/data only`;
    const notes = [substitutionNote, note].filter((n): n is string => n !== undefined);
    out.push({
      kind: req.kind,
      id: req.id,
      status: winner.source === "kit" ? "resolved" : "substituted",
      required: req.required,
      source: winner.source,
      version: winner.version,
      provenance: winner.provenance,
      atom,
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    });
  }

  // Transitive dependencies of the winners (missing → missing-optional, deduped).
  for (const res of [...out]) {
    if (!res.atom) continue;
    for (const dep of res.atom.depends_on) {
      const sep = dep.indexOf(":");
      const depKind = sep > 0 ? dep.slice(0, sep) : undefined;
      const depId = sep > 0 ? dep.slice(sep + 1) : dep;
      if (depKind !== undefined && !isAtomKind(depKind)) {
        const key = `?:${dep}`;
        if (reported.has(key)) continue;
        reported.add(key);
        out.push({
          kind: "chain", // placeholder kind is never surfaced for invalid entries — see note
          id: dep,
          status: "missing-optional",
          required: false,
          note: `dependency '${dep}' of ${res.kind}:${res.id} names an unknown atom kind`,
        });
        continue;
      }
      const kind = depKind as AtomKind | undefined;
      const key = `${kind ?? "*"}:${depId}`;
      if (reported.has(key)) continue;
      const found = kind !== undefined ? findAtom(layers, kind, depId) : findAtomById(layers, depId);
      if (found) continue; // satisfied — resolvable deps are not report lines of their own
      reported.add(key);
      // Phase 7: a BINDING on a missing chain is missing-REQUIRED, not optional — the
      // binding renders nothing without its chain (its first candidate is the render),
      // so apply must refuse exactly like a directly-requested atom. Every other
      // transitive dependency keeps the phase-4 missing-optional grade.
      const bindingChainMissing = res.kind === "binding" && kind === "chain";
      out.push({
        // A bare depends_on id carries no kind; when it is missing everywhere the kind is
        // unknowable — "chain" is the placeholder and the note names the dependent atom.
        kind: kind ?? "chain",
        id: depId,
        status: bindingChainMissing ? "missing-required" : "missing-optional",
        required: bindingChainMissing,
        note: bindingChainMissing
          ? `dependency of ${res.kind}:${res.id} — chain '${depId}' present in no layer; the binding cannot render (missing-required)`
          : `dependency of ${res.kind}:${res.id} — present in no layer; the dependent atom still resolves`,
      });
    }
  }

  return out;
}

/** One report line: `atom <kind>:<id> — <status> (<source> v<version>, <provenance>)`. */
export function formatAtomResolution(res: AtomResolution): string {
  const head = `atom ${res.kind}:${res.id} — ${res.status}`;
  const where =
    res.source !== undefined
      ? ` (${res.source}${res.version !== undefined ? ` v${res.version}` : ""}${res.provenance !== undefined ? `, ${res.provenance}` : ""})`
      : "";
  return `${head}${where}${res.note !== undefined ? ` — ${res.note}` : ""}`;
}

/** Delivery component ids an atom resolution set may still gate (helper for wire.ts). */
export function atomKindForComponent(id: DeliveryComponentId): AtomKind {
  return id === "protocol" ? "protocol" : id === "mcp" ? "mcp" : "delivery";
}
