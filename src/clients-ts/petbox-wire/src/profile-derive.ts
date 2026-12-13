// `petbox-wire profile derive <source> <new-name> --harness <harness> [--extend-chains]`
// (card wire-adoption-guidance-gaps): derive a LOCAL atom-profile manifest for another
// harness from an existing one — typically a catalog example profile (`profiles/full.json`
// in a pulled catalog) or a local profile, retargeted at one harness (e.g. a claude-code
// profile re-derived as `…-opencode`).
//
// WHAT DERIVE DOES (and does not) DO:
//   - Load: the caller loads the source through loadAtomProfile (local > overlay >
//     public-catalog `profiles/`), so a catalog example is a first-class source.
//   - Bindings: the derived manifest carries ONLY `<role>@<target-harness>` preferences.
//     Per role (in source-binding order): (1) a roles.json binding for the target harness
//     wins — the machine truth is the preferred preference; (2) else the source's own
//     preference for the role is kept only when classifyModel(target, model) accepts it
//     (not the blocking "foreign" tier; chain:<id> refs are known to every harness);
//     (3) else that preference is DROPPED, with a report line — never silently. Every
//     source binding that is not carried over also gets a line (superseded/dropped), so
//     the report is a complete audit of where each old preference went. Derive NEVER
//     writes roles.json (bindings stay preferences, as everywhere in atom-profile.ts).
//   - Chains: by default the chain candidate lists are UNCHANGED; the report instead
//     proposes extensions — aliases marked available ONLY for the target harness
//     (model-aliases.json `harnesses: [<target>]`, with a target mapping) that are absent
//     from a referenced chain. With --extend-chains those candidates are APPENDED to the
//     chain's candidate list (thinking copied from the same alias's candidate in any
//     chain atom in the layers, else omitted = harness default), and candidates marked
//     for other harnesses only (candidate-level or alias-level `harnesses` not containing
//     the target) are DROPPED. The extended list is recorded in the manifest as
//     `overrides["chain:<id>"] = {candidates: [...]}` — the only manifest-local place a
//     candidate list can live without writing a catalog — and resolveChainBindings'
//     `overrides` parameter (fed the active profile's overrides by doctor/apply) is what
//     makes that list effective at render. A referenced chain with no atom in any layer
//     cannot be extended: reported, left unchanged, never invented.
//   - Save: LOCAL only (~/.petbox/profiles/<new>.json via saveAtomProfile). Derive never
//     writes the overlay or a public catalog. An existing local file at the destination
//     is a REFUSAL (assertDeriveDestinationFree) — re-deriving over a profile the owner
//     may have edited by hand must be an explicit delete-then-derive, never a silent
//     overwrite. (Deriving to the source's own name is allowed only when the source came
//     from a catalog/overlay and no local file shadows it yet.)
//
// Plain TS for native node type-stripping: zero deps beyond sibling kit modules.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AtomProfileError,
  assertAtomProfileName,
  validateAtomProfile,
  type AtomProfile,
} from "./atom-profile.ts";
import { atomProfilesDir, type AtomLayer } from "./atoms.ts";
import {
  chainPayloadOf,
  findChainAtom,
  harnessMarkIsOnlyFor,
  validateChainPayload,
  parseChainRef,
  type ChainCandidateInput,
  type ModelAliases,
} from "./chains.ts";
import { HARNESS_IDS } from "./harness-capabilities.ts";
import { classifyModel } from "./harness-models.ts";
import { resolveAgentRoles, type RolesFile } from "./roles.ts";

export type DeriveOptions = {
  readonly targetHarness: string;
  readonly roles: RolesFile;
  readonly aliases: ModelAliases;
  readonly layers: readonly AtomLayer[];
  readonly extendChains?: boolean;
};

export type DeriveResult = {
  readonly profile: AtomProfile;
  readonly lines: readonly string[];
};

/** The local path a derive would write — the ONLY place derive ever writes. */
export function deriveDestinationPath(newName: string, homeDir: string = homedir()): string {
  return join(atomProfilesDir(homeDir), `${newName}.json`);
}

/** Refuse when a local profile file already occupies the derived name. */
export function assertDeriveDestinationFree(newName: string, homeDir: string = homedir()): string {
  const path = deriveDestinationPath(newName, homeDir);
  assertAtomProfileName(newName, path);
  if (existsSync(path)) {
    throw new AtomProfileError(
      path,
      `profile derive: '${newName}' already exists at ${path} — derive refuses to overwrite an existing local profile; ` +
        `choose another name, or remove that file yourself and re-run`,
    );
  }
  return path;
}

type SourceBinding = { readonly key: string; readonly harness: string; readonly value: string };

/** Thinking for an appended alias: the same alias's candidate in any chain atom in the
 * layers (first hit in layer order), else undefined (the harness default applies). */
function thinkingForAlias(layers: readonly AtomLayer[], alias: string) {
  for (const layer of layers) {
    for (const atom of layer.atoms) {
      if (atom.kind !== "chain") continue;
      const payload = chainPayloadOf(atom);
      const hit = payload?.candidates.find((c) => c.alias === alias);
      if (hit?.thinking !== undefined) return hit.thinking;
    }
  }
  return undefined;
}

/**
 * Pure derive over already-loaded inputs (source profile, roles.json, alias catalog,
 * atom layers) — the wire command owns all fs (load source, collision gate, save).
 * Throws AtomProfileError on an invalid new name / unknown target harness / a result
 * that would not re-validate as a manifest.
 */
export function deriveAtomProfile(source: AtomProfile, newName: string, opts: DeriveOptions): DeriveResult {
  const target = opts.targetHarness;
  if (!(HARNESS_IDS as readonly string[]).includes(target)) {
    throw new AtomProfileError(
      deriveDestinationPath(newName),
      `profile derive: unknown harness '${target}' — valid harnesses: ${HARNESS_IDS.join(", ")}`,
    );
  }
  assertAtomProfileName(newName, deriveDestinationPath(newName));
  const lines: string[] = [];
  lines.push(
    `profile derive: '${source.name}' -> '${newName}' for harness '${target}'` +
      (opts.extendChains ? " (with --extend-chains)" : ""),
  );

  // ---- bindings: rewrite onto the target harness -------------------------------------
  const byRole = new Map<string, SourceBinding[]>();
  for (const [key, value] of Object.entries(source.bindings)) {
    const at = key.lastIndexOf("@");
    const role = key.slice(0, at);
    const harness = key.slice(at + 1);
    const list = byRole.get(role) ?? [];
    list.push({ key, harness, value });
    byRole.set(role, list);
  }
  const rolesTarget = resolveAgentRoles(opts.roles, target);
  const bindings: Record<string, string> = {};
  for (const [role, prefs] of byRole) {
    const newKey = `${role}@${target}`;
    const fromRoles = rolesTarget[role];
    if (fromRoles !== undefined) {
      bindings[newKey] = fromRoles;
      lines.push(`binding ${newKey}: rewritten from roles.json ('${fromRoles}')`);
      for (const p of prefs) {
        lines.push(`binding ${p.key}: superseded by ${newKey} from roles.json (dropped)`);
      }
      continue;
    }
    // No machine binding for the target cell: keep the best previous preference that
    // classifyModel accepts for the target (its own target-cell preference first, then
    // the others in source order). Reported either way.
    const ordered = [
      ...prefs.filter((p) => p.harness === target),
      ...prefs.filter((p) => p.harness !== target),
    ];
    const chosen = ordered.find((p) => classifyModel(target, p.value) !== "foreign");
    if (chosen !== undefined) {
      bindings[newKey] = chosen.value;
      lines.push(
        `binding ${chosen.key} -> ${newKey}: kept ('${chosen.value}' is valid for '${target}'; no roles.json ${newKey} binding)`,
      );
    }
    for (const p of prefs) {
      if (p === chosen) continue;
      if (chosen !== undefined) {
        lines.push(`binding ${p.key}: dropped (superseded by ${newKey} = '${chosen.value}')`);
      } else {
        lines.push(
          `binding ${p.key}: DROPPED — '${p.value}' is not valid for harness '${target}' ` +
            `(classifyModel: foreign) and roles.json has no ${newKey} binding`,
        );
      }
    }
    if (chosen === undefined) {
      lines.push(`binding ${newKey}: no binding carried over (see DROPPED lines above)`);
    }
  }

  // ---- chains: report proposals, optionally extend ------------------------------------
  const chainIds: string[] = [];
  const addChainId = (id: string | null) => {
    if (id !== null && !chainIds.includes(id)) chainIds.push(id);
  };
  for (const id of source.atoms.chains ?? []) addChainId(id);
  for (const b of [...Object.values(source.bindings), ...Object.values(bindings)]) addChainId(parseChainRef(b));

  const overrides: Record<string, unknown> = { ...source.overrides };
  const targetOnlyAliases = Object.entries(opts.aliases)
    .filter(([, entry]) => harnessMarkIsOnlyFor(entry.harnesses, target) && (target === "opencode" ? entry.opencode : entry["claude-code"]) !== undefined)
    .map(([alias]) => alias);

  for (const chainId of chainIds) {
    const atom = findChainAtom(opts.layers, chainId);
    const payload = atom !== undefined ? chainPayloadOf(atom) : null;
    if (atom === undefined || payload === null) {
      lines.push(
        `chain ${chainId}: no chain atom in any layer — candidates unchanged` +
          (opts.extendChains ? " (cannot extend a chain that does not exist)" : ""),
      );
      continue;
    }
    // Effective base list: a pre-existing source override for this chain, when valid,
    // is what the source profile already meant; else the catalog atom's candidates.
    let base: readonly ChainCandidateInput[] = payload.candidates;
    const existingOverride = source.overrides[`chain:${chainId}`];
    if (
      typeof existingOverride === "object" &&
      existingOverride !== null &&
      !Array.isArray(existingOverride) &&
      Array.isArray((existingOverride as Record<string, unknown>)["candidates"])
    ) {
      try {
        base = validateChainPayload(
          { candidates: (existingOverride as Record<string, unknown>)["candidates"] },
          chainId,
        ).candidates;
      } catch {
        lines.push(`chain ${chainId}: existing override candidates are invalid — falling back to the catalog atom's candidates`);
      }
    }
    const proposals = targetOnlyAliases.filter((a) => !base.some((c) => c.alias === a));
    const onlyOther = (c: ChainCandidateInput): string | null => {
      if (c.harnesses !== undefined && !c.harnesses.includes(target)) {
        return `candidate harnesses [${c.harnesses.join(", ")}] do not include '${target}'`;
      }
      const aliasHarnesses = opts.aliases[c.alias]?.harnesses;
      if (aliasHarnesses !== undefined && !aliasHarnesses.includes(target)) {
        return `alias harnesses [${aliasHarnesses.join(", ")}] do not include '${target}'`;
      }
      return null;
    };

    if (!opts.extendChains) {
      lines.push(`chain ${chainId}: unchanged (${base.length} candidate(s))`);
      for (const c of base) {
        const why = onlyOther(c);
        if (why !== null) {
          lines.push(`chain ${chainId}: candidate '${c.alias}' kept unchanged but ${why} — --extend-chains would drop it`);
        }
      }
      for (const alias of proposals) {
        const free = opts.aliases[alias]?.free === true ? " (free)" : "";
        lines.push(
          `chain ${chainId}: extension candidate '${alias}'${free} — alias marked harnesses=[${target}] only and absent from the chain; ` +
            `re-run with --extend-chains to append it`,
        );
      }
      continue;
    }

    const kept: ChainCandidateInput[] = [];
    let dropped = 0;
    for (const c of base) {
      const why = onlyOther(c);
      if (why !== null) {
        lines.push(`chain ${chainId}: candidate '${c.alias}' DROPPED — ${why}`);
        dropped++;
      } else {
        kept.push({ ...c });
      }
    }
    let appended = 0;
    for (const alias of proposals) {
      if (kept.some((c) => c.alias === alias)) continue;
      const thinking = thinkingForAlias(opts.layers, alias);
      kept.push({ alias, ...(thinking !== undefined ? { thinking } : {}) });
      lines.push(
        `chain ${chainId}: candidate '${alias}' APPENDED` +
          (thinking !== undefined ? ` (thinking '${thinking}' from the same alias in another chain)` : " (no thinking — harness default)"),
      );
      appended++;
    }
    if (dropped > 0 || appended > 0) {
      // Validate the exact list the manifest will carry (same gate as a catalog atom).
      validateChainPayload({ candidates: kept, triggers: payload.triggers }, chainId);
      overrides[`chain:${chainId}`] = { candidates: kept };
      lines.push(
        `chain ${chainId}: candidates recorded in overrides["chain:${chainId}"] (${kept.length} candidate(s): ` +
          `${appended} appended, ${dropped} dropped) — effective when this profile is active (doctor/apply pass it to chain resolution)`,
      );
    } else {
      lines.push(`chain ${chainId}: unchanged (${kept.length} candidate(s)) — no target-only aliases to append, nothing other-harness-only to drop`);
    }
  }

  const profile: AtomProfile = {
    name: newName,
    version: source.version,
    atoms: { ...source.atoms },
    overrides,
    bindings,
  };
  // The derived manifest must re-validate exactly as saveAtomProfile will persist it.
  validateAtomProfile(JSON.parse(JSON.stringify(profile)) as unknown, deriveDestinationPath(newName));
  lines.push(
    `profile derive: atoms selection carried over unchanged from '${source.name}' ` +
      `(${profile.atoms.roles?.length ?? "all"} role(s), ${profile.atoms.skills?.length ?? "all"} skill(s), ` +
      `${chainIds.length} chain(s) referenced); bindings are preferences only — roles.json was not changed`,
  );
  return { profile, lines };
}
