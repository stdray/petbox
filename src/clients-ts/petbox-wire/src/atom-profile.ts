// Atom-profile manifests (work: wire-atoms-profiles, phase 4).
//
// A profile is a named, saveable SELECTION of atoms — the owner's answer to "deliver this
// kit, minus that role, with those bindings in mind". On disk: ~/.petbox/profiles/<name>.json
// (with overlay, then public-catalog, profiles/ fallback — see loadAtomProfile). Shape:
//
//   {
//     "name": "laptop-conservative",
//     "version": "1",
//     "atoms": {
//       "roles":    ["scout", "worker"],          // absent = no filter (all); [] = none
//       "skills":   ["petbox-methodology"],       // absent = no filter; [] = none
//       "chains":   [],                           // phase 7 runtime; data/resolution only here
//       "protocol": "full",                       // full | pointer-only | off  (see below)
//       "delivery": ["roles", "skills", "gitignore"],
//       "mcp":      ["mcp"]
//     },
//     "overrides": { "role:worker": { "tier": "worker" } },   // registry-level payload patches
//     "bindings":  { "worker@claude-code": "opus", "scout@opencode": "chain:fast" }
//   }
//
// PROTOCOL MODES. `full` = the phase-3 protocol component is delivered (opt-in via apply as
// today). `off` = never. `pointer-only` is RESERVED in phase 4: the existing injection paths
// (cc SessionStart banner, opencode plugin system prompt) have no cheap pointer-only mode —
// building one means changing pull-memory/opencode-plugin assembly, which is not phase 4's
// scope. Rather than IMITATE pointer-only by silently delivering full injection, a profile
// declaring it behaves exactly like `off` for delivery and says so loudly in every report
// (the mode stays recorded in the manifest as intent). If a future phase implements the
// pointer path, manifests already carrying the mode light up with no format change.
//
// BINDINGS ARE PREFERENCES, NOT TRUTH. ~/.petbox/roles.json remains the one source of truth
// for machine model bindings (roles.ts; its own profile concept — activeProfile — is the
// MODEL-binding profiles concept and is NOT this module's profiles). An atom profile's
// `bindings` map records what the owner PREFERS (`<role>@<harness>` → model id, or
// `chain:<id>` for a phase-7 chain). `apply --profile` NEVER writes roles.json from these:
// it reports each divergence with the exact `model set` command that would adopt it, and the
// run proceeds on roles.json's bindings. Silent overwrite of the machine truth from a
// portable manifest is precisely the failure this phase refuses. `profile save` snapshots the
// CURRENT roles.json bindings into a new profile as preferences (both canon harnesses).
//
// NAME COLLISION, DELIBERATE (fork vs the brief's first sketch, stated here and in the phase
// report): `petbox-wire profile use <name>` already exists — it sets roles.json's
// activeProfile (model-binding profile). Breaking it to mean "activate atom profile" would
// break a shipped contract and its tests. So the atom-profile verb set is
// list/show/save/export/apply, and ACTIVATION is `apply --profile <name>` (equivalently
// `profile apply <name>`). `profile use` keeps its roles.json meaning untouched.
//
// PRESENT-BUT-BROKEN IS LOUD, like the definition cascade: a profile file that exists but is
// unparseable or malformed throws AtomProfileError naming the path; a catalog layer that is
// present but broken throws atoms.ts's AtomSourceError from loadCatalogAtoms before this
// module resolves anything. An absent profiles DIRECTORY is no opinion (list = []), while a
// NAMED profile that does not exist is an operator error (loadAtomProfile throws).

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ATOM_KINDS,
  atomProfilesDir,
  formatAtomResolution,
  isAtomKind,
  resolveAtomRequests,
  type AtomLayer,
  type AtomRequest,
  type AtomResolution,
} from "./atoms.ts";
import {
  APPLY_DEFAULT_COMPONENTS,
  DELIVERY_COMPONENT_IDS,
  isDeliveryComponentId,
  type DeliveryComponentId,
} from "./delivery-components.ts";
import { HARNESS_IDS } from "./harness-capabilities.ts";
import { petboxDir } from "./petbox-dir.ts";
import { resolveAgentRoles, type RolesFile } from "./roles.ts";
import { parseChainRef } from "./chains.ts";
import { PROJECT_SKILLS, isSkillsScope, DEFAULT_SKILLS_SCOPE, type SkillsScope } from "./skill-files.ts";

export type { SkillsScope } from "./skill-files.ts";
export { SKILLS_SCOPES } from "./skill-files.ts";

const KIT_SKILL_IDS = new Set(PROJECT_SKILLS.map((s) => s.dir));

export type ProtocolMode = "full" | "pointer-only" | "off";
export const PROTOCOL_MODES: readonly ProtocolMode[] = ["full", "pointer-only", "off"] as const;

export type AtomManifestAtoms = {
  /** Absent = deliver the whole kind (no filter). Present (incl. []) = exactly these ids. */
  readonly roles?: readonly string[];
  readonly skills?: readonly string[];
  readonly chains?: readonly string[];
  readonly protocol: ProtocolMode;
  readonly delivery?: readonly string[];
  readonly mcp?: readonly string[];
  /** WHERE generic skills land: "user" (HOME surfaces) | "project" | "both". Absent =
   * the kit default "user" for generic skills. Project-scoped ({{PROJECT}}-bearing)
   * skills ignore this and always stay project-side — reported, never silent. Per-run
   * override: `apply --skills-scope`. */
  readonly skillsScope?: SkillsScope;
};

export type AtomProfile = {
  readonly name: string;
  readonly version: string;
  readonly atoms: AtomManifestAtoms;
  readonly overrides: Readonly<Record<string, unknown>>;
  /** `<role>@<harness>` → model id | `chain:<id>` — PREFERENCES only (see header). */
  readonly bindings: Readonly<Record<string, string>>;
};

export class AtomProfileError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "AtomProfileError";
    this.path = path;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Profile names are file names — one conservative grammar, no separators, no traversal. */
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function assertAtomProfileName(name: string, pathForError: string): string {
  if (!PROFILE_NAME_RE.test(name) || name.includes("..")) {
    throw new AtomProfileError(
      pathForError,
      `invalid atom profile name '${name}' — use [A-Za-z0-9][A-Za-z0-9._-]* with no ".." ` +
        `(the name becomes ~/.petbox/profiles/<name>.json)`,
    );
  }
  return name;
}

function stringListField(raw: Record<string, unknown>, field: string, path: string): string[] | undefined {
  const v = raw[field];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
    throw new AtomProfileError(path, `${path}: atoms.${field} must be an array of non-empty strings when present`);
  }
  return [...new Set((v as string[]).map((s) => s.trim()))];
}

/** Validate a parsed manifest. Loud on every malformed field (path named in each message). */
export function validateAtomProfile(raw: unknown, path: string): AtomProfile {
  if (!isPlainObject(raw)) throw new AtomProfileError(path, `${path}: atom profile must be a JSON object`);
  const name = raw["name"];
  if (typeof name !== "string" || !name.trim()) {
    throw new AtomProfileError(path, `${path}: name is required (non-empty string)`);
  }
  assertAtomProfileName(name.trim(), path);
  const version = raw["version"];
  if (typeof version !== "string" || !version.trim()) {
    throw new AtomProfileError(path, `${path}: version is required (non-empty string)`);
  }
  const atomsRaw = raw["atoms"];
  if (!isPlainObject(atomsRaw)) {
    throw new AtomProfileError(path, `${path}: atoms is required (object with roles/skills/chains/protocol/delivery/mcp)`);
  }
  const protocolRaw = atomsRaw["protocol"] ?? "full";
  if (typeof protocolRaw !== "string" || !(PROTOCOL_MODES as readonly string[]).includes(protocolRaw)) {
    throw new AtomProfileError(
      path,
      `${path}: atoms.protocol must be one of ${PROTOCOL_MODES.join(", ")} (got ${JSON.stringify(protocolRaw)})`,
    );
  }
  const delivery = stringListField(atomsRaw, "delivery", path);
  if (delivery !== undefined) {
    const unknown = delivery.filter((d) => !isDeliveryComponentId(d));
    if (unknown.length > 0) {
      throw new AtomProfileError(
        path,
        `${path}: atoms.delivery names unknown component(s): ${unknown.map((d) => `'${d}'`).join(", ")} ` +
          `(valid components: ${DELIVERY_COMPONENT_IDS.join(", ")})`,
      );
    }
  }
  const overridesRaw = raw["overrides"] ?? {};
  if (!isPlainObject(overridesRaw)) {
    throw new AtomProfileError(path, `${path}: overrides must be an object when present`);
  }
  // Override keys are `<kind>:<id>` against the atom registry (resolveAtomRequests). A key with
  // an unknown/absent kind would silently patch nothing — the owner would see the manifest carry
  // an override and the resolution report ignore it. Loud here instead (reviewer nit c).
  const malformedOverrideKeys = Object.keys(overridesRaw).filter((key) => {
    const sep = key.indexOf(":");
    if (sep <= 0 || sep === key.length - 1) return true;
    return !isAtomKind(key.slice(0, sep));
  });
  if (malformedOverrideKeys.length > 0) {
    throw new AtomProfileError(
      path,
      `${path}: overrides key(s) must be <kind>:<id> with kind one of ${ATOM_KINDS.join(", ")} — ` +
        `malformed: ${malformedOverrideKeys.map((k) => `'${k}'`).join(", ")}`,
    );
  }
  const bindingsRaw = raw["bindings"] ?? {};
  if (!isPlainObject(bindingsRaw)) {
    throw new AtomProfileError(path, `${path}: bindings must be an object when present`);
  }
  const bindings: Record<string, string> = {};
  for (const [key, value] of Object.entries(bindingsRaw)) {
    const at = key.lastIndexOf("@");
    const role = at > 0 ? key.slice(0, at) : "";
    const harness = at > 0 ? key.slice(at + 1) : "";
    if (!role || !(HARNESS_IDS as readonly string[]).includes(harness)) {
      throw new AtomProfileError(
        path,
        `${path}: bindings key '${key}' must be <role>@<harness> with harness one of ${HARNESS_IDS.join(", ")}`,
      );
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new AtomProfileError(path, `${path}: bindings['${key}'] must be a non-empty string (a model id or chain:<id>)`);
    }
    // Phase 7: a chain preference must be a well-formed reference — `chain:` with an
    // empty/illegal id would resolve against nothing and report as a quiet
    // missing-optional forever instead of failing at the manifest that named it.
    if (value.trim().startsWith("chain:") && parseChainRef(value) === null) {
      throw new AtomProfileError(
        path,
        `${path}: bindings['${key}'] '${value.trim()}' is not a well-formed chain reference — use chain:<id> with id matching [A-Za-z0-9][A-Za-z0-9._-]*`,
      );
    }
    bindings[key] = value.trim();
  }
  const roles = stringListField(atomsRaw, "roles", path);
  const skills = stringListField(atomsRaw, "skills", path);
  const chains = stringListField(atomsRaw, "chains", path);
  const mcp = stringListField(atomsRaw, "mcp", path);
  const skillsScopeRaw = atomsRaw["skillsScope"];
  if (skillsScopeRaw !== undefined && (typeof skillsScopeRaw !== "string" || !isSkillsScope(skillsScopeRaw))) {
    throw new AtomProfileError(
      path,
      `${path}: atoms.skillsScope must be one of user, project, both (got ${JSON.stringify(skillsScopeRaw)})`,
    );
  }
  return {
    name: name.trim(),
    version: version.trim(),
    atoms: {
      protocol: protocolRaw as ProtocolMode,
      ...(roles !== undefined ? { roles } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(chains !== undefined ? { chains } : {}),
      ...(delivery !== undefined ? { delivery } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
      ...(skillsScopeRaw !== undefined ? { skillsScope: skillsScopeRaw as SkillsScope } : {}),
    },
    overrides: overridesRaw,
    bindings,
  };
}

/** The overlay profiles fallback directory (only when an overlay dir is in play). */
export function overlayProfilesDir(overlayDir: string): string {
  return join(overlayDir, "profiles");
}

/** The public-catalog profiles directory (only when a public catalog dir is in play) —
 * catalogs ship example profiles at `<catalog>/profiles/<name>.json` (e.g. petbox-atoms'
 * `full`/`minimal`); they are read-only examples, loaded through the same fallback chain. */
export function publicProfilesDir(publicDir: string): string {
  return join(publicDir, "profiles");
}

function readAtomProfileFile(path: string): AtomProfile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new AtomProfileError(path, `atom profile: cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new AtomProfileError(
      path,
      `atom profile: ${path} is not valid JSON — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const profile = validateAtomProfile(parsed, path);
  // Filename is the identity the operator typed; a mismatched `name` field is a broken
  // manifest (cascade E5's slug-mismatch discipline), not a silent rename.
  const fileBase = path.split(/[\\/]/).pop()?.replace(/\.json$/, "");
  if (fileBase !== undefined && fileBase !== profile.name) {
    throw new AtomProfileError(
      path,
      `atom profile: ${path} declares name '${profile.name}' but lives at <${fileBase}>.json — rename the file or fix the name field`,
    );
  }
  return profile;
}

/** Which fallback directories a profile load/list consults beyond the local one. */
export type AtomProfileSearchDirs = {
  readonly overlayDir?: string | undefined;
  /** Public catalog dir (`atomLayerDirs().publicDir`); its `profiles/` subdirectory holds
   * catalog example profiles — the lowest-precedence fallback, below the overlay. */
  readonly publicDir?: string | undefined;
};

/**
 * Load a named atom profile: ~/.petbox/profiles/<name>.json first, then (when configured)
 * <overlay>/profiles/<name>.json, then <public-catalog>/profiles/<name>.json — the same
 * precedence atom layers use (local > overlay > public). Missing everywhere = AtomProfileError
 * naming every checked path; present-but-broken in the winning location = loud, never a
 * fallthrough to another location (a broken local profile must not quietly become the overlay's).
 */
export function loadAtomProfile(
  name: string,
  homeDir: string = homedir(),
  opts: AtomProfileSearchDirs = {},
): AtomProfile {
  const localPath = join(atomProfilesDir(homeDir), `${name}.json`);
  assertAtomProfileName(name, localPath);
  if (existsSync(localPath)) return readAtomProfileFile(localPath);
  const checked = [localPath];
  if (opts.overlayDir !== undefined) {
    const overlayPath = join(overlayProfilesDir(opts.overlayDir), `${name}.json`);
    checked.push(overlayPath);
    if (existsSync(overlayPath)) return readAtomProfileFile(overlayPath);
  }
  if (opts.publicDir !== undefined) {
    const publicPath = join(publicProfilesDir(opts.publicDir), `${name}.json`);
    checked.push(publicPath);
    if (existsSync(publicPath)) return readAtomProfileFile(publicPath);
  }
  throw new AtomProfileError(
    localPath,
    checked.length > 1
      ? `atom profile '${name}' not found — checked ${checked.join(" and ")}`
      : `atom profile '${name}' not found at ${localPath} (save one with: petbox-wire profile save ${name})`,
  );
}

/** Every atom profile visible locally (overlay, then public catalog, merged when given;
 * local wins name ties, overlay beats public — loadAtomProfile's precedence). */
export function listAtomProfiles(
  homeDir: string = homedir(),
  opts: AtomProfileSearchDirs = {},
): Array<{ name: string; path: string; source: "local" | "overlay" | "public" }> {
  const scan = (dir: string, source: "local" | "overlay" | "public") => {
    let names: string[] = [];
    try {
      names = readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .map((n) => n.slice(0, -".json".length));
    } catch {
      names = []; // absent profiles dir = no opinion
    }
    return names
      .filter((n) => PROFILE_NAME_RE.test(n))
      .sort()
      .map((name) => ({ name, path: join(dir, `${name}.json`), source }));
  };
  const local = scan(atomProfilesDir(homeDir), "local");
  const seen = new Set(local.map((p) => p.name));
  const merged = [...local];
  if (opts.overlayDir !== undefined) {
    for (const p of scan(overlayProfilesDir(opts.overlayDir), "overlay")) {
      if (!seen.has(p.name)) { seen.add(p.name); merged.push(p); }
    }
  }
  if (opts.publicDir !== undefined) {
    for (const p of scan(publicProfilesDir(opts.publicDir), "public")) {
      if (!seen.has(p.name)) { seen.add(p.name); merged.push(p); }
    }
  }
  return merged;
}

/** Write a profile to ~/.petbox/profiles/<name>.json (mkdir -p; overwrite is the point of save). */
export function saveAtomProfile(profile: AtomProfile, homeDir: string = homedir()): string {
  const dir = atomProfilesDir(homeDir);
  const path = join(dir, `${assertAtomProfileName(profile.name, join(dir, `${profile.name}.json`))}.json`);
  // Re-validate the exact bytes we are about to persist — save must never write a manifest
  // loadAtomProfile would refuse on the next read.
  validateAtomProfile(JSON.parse(JSON.stringify(profile)) as unknown, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return path;
}

/** Snapshot of roles.json's ACTIVE bindings as profile preferences — both canon harnesses,
 * only cells that actually have a binding (absence is not a preference). */
export function bindingPreferencesFromRoles(roles: RolesFile): Record<string, string> {
  const bindings: Record<string, string> = {};
  for (const harness of HARNESS_IDS) {
    for (const [role, model] of Object.entries(resolveAgentRoles(roles, harness))) {
      bindings[`${role}@${harness}`] = model;
    }
  }
  return bindings;
}

/**
 * The default profile `profile save <name>` writes when no subset flags are given: every kit
 * role/skill, protocol full, the apply-default delivery components, the mcp atom, and (unless
 * told otherwise) a snapshot of the current roles.json bindings as preferences.
 */
export function defaultAtomProfile(
  name: string,
  opts: {
    readonly kitRoleIds: readonly string[];
    readonly kitSkillIds: readonly string[];
    readonly roles?: RolesFile | undefined;
    readonly includeBindings?: boolean;
    readonly rolesSubset?: readonly string[] | undefined;
    readonly skillsSubset?: readonly string[] | undefined;
    readonly chains?: readonly string[] | undefined;
    readonly protocol?: ProtocolMode | undefined;
    readonly delivery?: readonly string[] | undefined;
    readonly mcp?: readonly string[] | undefined;
    readonly skillsScope?: SkillsScope | undefined;
  },
): AtomProfile {
  return {
    name,
    version: "1",
    atoms: {
      roles: opts.rolesSubset ? [...opts.rolesSubset] : [...opts.kitRoleIds],
      skills: opts.skillsSubset ? [...opts.skillsSubset] : [...opts.kitSkillIds],
      chains: opts.chains ? [...opts.chains] : [],
      protocol: opts.protocol ?? "full",
      delivery: opts.delivery ? [...opts.delivery] : [...APPLY_DEFAULT_COMPONENTS],
      mcp: opts.mcp ? [...opts.mcp] : ["mcp"],
      skillsScope: opts.skillsScope ?? DEFAULT_SKILLS_SCOPE,
    },
    overrides: {},
    bindings:
      opts.includeBindings === false || opts.roles === undefined
        ? {}
        : bindingPreferencesFromRoles(opts.roles),
  };
}

// ---- resolution ------------------------------------------------------------------------------

export function profileAtomRequests(profile: AtomProfile): AtomRequest[] {
  const requests: AtomRequest[] = [];
  for (const id of profile.atoms.roles ?? []) requests.push({ kind: "role", id, required: true });
  for (const id of profile.atoms.skills ?? []) requests.push({ kind: "skill", id, required: true });
  for (const id of profile.atoms.chains ?? []) requests.push({ kind: "chain", id, required: true });
  for (const id of profile.atoms.delivery ?? []) requests.push({ kind: "delivery", id, required: true });
  for (const id of profile.atoms.mcp ?? []) requests.push({ kind: "mcp", id, required: true });
  if (profile.atoms.protocol === "full") {
    requests.push({ kind: "protocol", id: "protocol", required: true });
  } else if (profile.atoms.protocol === "pointer-only") {
    // Reserved mode (header): requested optionally so the report can show the atom exists
    // in the kit while delivery stays off — never a missing-required refusal for a mode
    // the operator recorded as intent.
    requests.push({ kind: "protocol", id: "protocol", required: false });
  }
  for (const value of Object.values(profile.bindings)) {
    if (value.startsWith("chain:")) {
      requests.push({ kind: "chain", id: value.slice("chain:".length), required: false });
    }
  }
  return requests;
}

export type AtomProfileResolution = {
  readonly resolutions: readonly AtomResolution[];
  readonly missingRequired: readonly AtomResolution[];
  readonly missingOptional: readonly AtomResolution[];
};

/**
 * Resolve a profile against precedence-ordered layers. When `renderable` sets are given, a
 * role/skill that resolves ONLY from a non-kit layer (absent from the kit definition /
 * PROJECT_SKILLS — i.e. phase-4 delivery cannot render it) is downgraded to
 * missing-required with an explicit note: the refusal is honest, the catalog data is real.
 */
export function resolveAtomProfile(
  profile: AtomProfile,
  layers: readonly AtomLayer[],
  renderable?: { readonly roles: ReadonlySet<string>; readonly skills: ReadonlySet<string> },
): AtomProfileResolution {
  const raw = resolveAtomRequests(layers, profileAtomRequests(profile), profile.overrides);
  // Phase 7: a chain named by a binding PREFERENCE is graded like a binding on it in
  // roles.json — missing from every layer = missing-required (apply --profile refuses),
  // not the optional grade profileAtomRequests assigns binding references. A chain the
  // profile ALSO lists under atoms.chains is already required and untouched here.
  const preferenceChainIds = new Set<string>();
  for (const value of Object.values(profile.bindings)) {
    const id = parseChainRef(value);
    if (id !== null) preferenceChainIds.add(id);
  }
  const graded = raw.map((res) =>
    res.kind === "chain" &&
    res.status === "missing-optional" &&
    preferenceChainIds.has(res.id) &&
    !(profile.atoms.chains ?? []).includes(res.id)
      ? {
          ...res,
          status: "missing-required" as const,
          required: true,
          note: `chain '${res.id}' is named by a binding preference (${Object.entries(profile.bindings).filter(([, v]) => parseChainRef(v) === res.id).map(([k]) => k).join(", ")}) but present in no layer — missing-required for that binding`,
        }
      : res,
  );
  const resolutions = graded.map((res) => {
    if (renderable === undefined) return res;
    if (res.status !== "resolved" && res.status !== "substituted") return res;
    if (res.kind === "role" && !renderable.roles.has(res.id)) {
      return {
        ...res,
        status: "missing-required" as const,
        required: true,
        note: `resolved from ${res.source} but absent from the kit definition — phase-4 delivery renders only definition roles; refusing rather than pretending it was delivered`,
      };
    }
    if (res.kind === "skill" && !renderable.skills.has(res.id)) {
      return {
        ...res,
        status: "missing-required" as const,
        required: true,
        note: `resolved from ${res.source} but absent from the kit skill templates — phase-4 delivery renders only PROJECT_SKILLS templates; refusing rather than pretending it was delivered`,
      };
    }
    // Phase 5: a skill the caller marked renderable while its winner is a NON-KIT layer is a
    // catalog skill delivery materializes from the catalog payload (catalog-skills.ts) — the
    // registry-level note from atoms.ts ("catalog payload not rendered in phase 4") would be a
    // lie for it, so it is replaced here, keeping any profile-override note that followed it.
    // Kit-renderable check above already excluded the only other substituted-skill case that
    // keeps the phase-4 note (a catalog atom for a KIT skill id: source != kit but id in
    // PROJECT_SKILLS — those stay substituted-not-rendered, delivery renders the kit template).
    if (res.kind === "skill" && res.source !== undefined && res.source !== "kit" && !KIT_SKILL_IDS.has(res.id)) {
      const overrideNote = res.note !== undefined && res.note.includes("profile override")
        ? res.note.slice(res.note.indexOf("profile override"))
        : undefined;
      return {
        ...res,
        note:
          `catalog skill materialized from the ${res.source} payload (phase 5) — ${res.provenance ?? "catalog atoms.json"}` +
          (overrideNote !== undefined ? `; ${overrideNote}` : ""),
      };
    }
    return res;
  });
  return {
    resolutions,
    missingRequired: resolutions.filter((r) => r.status === "missing-required"),
    missingOptional: resolutions.filter((r) => r.status === "missing-optional"),
  };
}

export function formatAtomProfileReport(profile: AtomProfile, resolution: AtomProfileResolution): string[] {
  const lines: string[] = [
    `atom profile "${profile.name}" v${profile.version} — resolution report:`,
    ...resolution.resolutions.map((r) => `  ${formatAtomResolution(r)}`),
  ];
  lines.push(
    `  skillsScope: ${profile.atoms.skillsScope ?? DEFAULT_SKILLS_SCOPE} (generic skills; project-scoped {{PROJECT}} skills always stay project-side — see doctor skill surfaces)`,
  );
  if (profile.atoms.protocol === "pointer-only") {
    lines.push(
      `  protocol mode pointer-only is RESERVED in phase 4 — recorded as intent, delivered as ` +
        `not-delivered (identical to off today); see atom-profile.ts header`,
    );
  }
  lines.push(
    `  summary: ${resolution.resolutions.filter((r) => r.status === "resolved").length} resolved, ` +
      `${resolution.resolutions.filter((r) => r.status === "substituted").length} substituted, ` +
      `${resolution.missingOptional.length} missing-optional, ${resolution.missingRequired.length} missing-required`,
  );
  return lines;
}

// ---- component gate + binding preferences -----------------------------------------------------

export type ProfileComponentGate = {
  readonly selected: ReadonlySet<DeliveryComponentId>;
  readonly notes: readonly string[];
};

/**
 * Intersect a CLI component selection with what the profile allows. Selectors, in order:
 *   delivery[] (when present) is the base set; protocol mode then adds/removes `protocol`
 *   (full adds, off removes, pointer-only removes + reserved note); the mcp list adds `mcp`
 *   when non-empty and removes it when explicitly empty. Absent delivery/mcp fields leave
 *   the corresponding CLI choice untouched. The CLI --only/--except result always wins the
 *   intersection — a profile can only NARROW a run, never widen it past what flags asked.
 */
export function applyProfileComponentGate(
  profile: AtomProfile,
  cliSelected: ReadonlySet<DeliveryComponentId>,
): ProfileComponentGate {
  const notes: string[] = [];
  let allowed: Set<DeliveryComponentId>;
  if (profile.atoms.delivery !== undefined) {
    allowed = new Set(profile.atoms.delivery.filter(isDeliveryComponentId) as DeliveryComponentId[]);
  } else {
    allowed = new Set(DELIVERY_COMPONENT_IDS);
  }
  if (profile.atoms.protocol === "full") {
    allowed.add("protocol");
  } else if (profile.atoms.protocol === "off") {
    allowed.delete("protocol");
    notes.push(`profile "${profile.name}": protocol mode off — protocol component excluded`);
  } else {
    allowed.delete("protocol");
    notes.push(
      `profile "${profile.name}": protocol mode pointer-only is reserved in phase 4 — protocol ` +
        `component NOT delivered (recorded intent, no imitation); use mode "full" for the injection path`,
    );
  }
  if (profile.atoms.mcp !== undefined) {
    if (profile.atoms.mcp.length > 0) allowed.add("mcp");
    else {
      allowed.delete("mcp");
      notes.push(`profile "${profile.name}": atoms.mcp is empty — mcp component excluded`);
    }
  }
  const selected = new Set([...cliSelected].filter((id) => allowed.has(id)));
  return { selected, notes };
}

export type BindingPreferenceDiff = {
  readonly key: string;
  readonly role: string;
  readonly harness: string;
  /** The profile's preference: a model id, or `chain:<id>`. */
  readonly preference: string;
  /** roles.json's current binding for the cell — null when the cell is unbound. */
  readonly current: string | null;
  readonly kind: "model" | "chain";
};

/**
 * Where profile binding PREFERENCES diverge from roles.json (the machine truth). A matching
 * model preference is not a diff. `chain:` preferences are always reported as diffs
 * (apply never writes roles.json from preferences — adopting one is the operator's
 * `model set`, which phase 7 accepts chain:<id> natively). Callers print these and STOP —
 * adopting a preference is the existing `model set` path, run by the operator, never by
 * apply implicitly.
 */
export function bindingPreferenceDiffs(profile: AtomProfile, roles: RolesFile): BindingPreferenceDiff[] {
  const diffs: BindingPreferenceDiff[] = [];
  for (const [key, preference] of Object.entries(profile.bindings)) {
    const at = key.lastIndexOf("@");
    const role = key.slice(0, at);
    const harness = key.slice(at + 1);
    const current = resolveAgentRoles(roles, harness)[role] ?? null;
    if (preference.startsWith("chain:")) {
      diffs.push({ key, role, harness, preference, current, kind: "chain" });
    } else if (current !== preference) {
      diffs.push({ key, role, harness, preference, current, kind: "model" });
    }
  }
  return diffs;
}

/** The exact operator command that WOULD adopt a model preference — printed, never run. */
export function modelSetHint(diff: BindingPreferenceDiff): string {
  return `petbox-wire model set ${diff.role} ${diff.preference} --agent ${diff.harness}`;
}

/** Where profiles live when an overlay dir is configured, for `profile list` labeling. */
export function profilesDirLabel(homeDir: string = homedir()): string {
  return petboxDir(homeDir);
}
