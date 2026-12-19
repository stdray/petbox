// Bootstrap CLI for the global agent-wiring kit — shipped as the `petbox-wire` npm package
// (`npx petbox-wire <dir> <projectKey> …`), so a project can be wired without cloning the repo.
//
//   npx petbox-wire <dir> <projectKey> [--env VAR] [--key KEY] [--workspace WS] [--cleanup-legacy]
//                                      [--telemetry] [--telemetry-log <name>]
//   npx petbox-wire update
//   (dev, from a checkout: node <pkg>/src/wire.ts <dir> <projectKey> …)
//
// `update` refreshes only the stable kit copy (~/.petbox/wire/) from this package — protocol,
// scripts, kit-owned templates — with the same mirror/orphan cleanup as a full wire. It does
// NOT touch keys, registry entries, the sticky telemetry flag, per-project MCP/skills, or require
// projectKey/key. It DOES run the prompt-RAG hook migration (below), because a refreshed kit no
// longer ships prompt-rag.ts and a leftover hook pointing at it would fail on every prompt.
//
// prompt-RAG (the opt-in UserPromptSubmit context injector) was REMOVED. Its kit files are gone and
// its flags no longer exist; what remains is a one-way MIGRATION that both `wire` and `update` run
// unconditionally and idempotently: prune any hook targeting prompt-rag.ts from ~/.claude/settings.json
// and ~/.factory/settings.json (see hook-prune.ts).
//
// --telemetry (opt-in, off by default) wires Claude Code to export its loop telemetry (OTLP
// metrics + log-events) into the project's petbox named log (default `cc-telemetry`): it ensures
// the log exists and merges the OTEL_* export env into the project's .claude/settings.json.
// CC-only — opencode/droid OTLP exporters can't carry the project/log path in the endpoint.
//
// Idempotently wires a project to PetBox:
//    1. derive the env-var name for the API key
//    2. obtain the key (--key, else env var / ~/.petbox/keys.json)  — minting keys is OUT OF SCOPE
//    3. validate the key against /api/auth/validate
//    4. persist the key everywhere agents look: ~/.petbox/keys.json (kit hooks) + user-scope
//       env on Windows / ~/.petbox/env.sh sourced from login profiles on POSIX (the per-project
//       MCP configs reference ${ENV_VAR}, so a real environment variable must exist)
//    5. copy the kit to a stable location (~/.petbox/wire/) so global hooks survive npx eviction
//    6. upsert the registry entry (prefix → project, envVar)
//    7. (re)generate per-project config files:
//        - .mcp.json                         (Claude Code MCP)
//        - .opencode/opencode.json           (opencode MCP)
//        - .factory/mcp.json                 (Factory Droid MCP — idempotent merge)
//        - .claude/skills/petbox/SKILL.md    (Claude Code skill; opencode reads it via its
//                                             Claude-compatible skills discovery path)
//        - .factory/skills/petbox/SKILL.md   (Factory Droid skill)
//        - .claude/skills/petbox-agent-factory/SKILL.md  (on-demand factory skill)
//        - .factory/skills/petbox-agent-factory/SKILL.md
//        - .claude/skills/petbox-methodology/SKILL.md    (thin pointer at the LIVE methodology
//                                                          this project runs — see skill-files.ts)
//        - .factory/skills/petbox-methodology/SKILL.md
//        - .claude/skills/petbox-write-economy/SKILL.md  (bodyRef/fragment write-cost mechanisms)
//        - .factory/skills/petbox-write-economy/SKILL.md
//        - .claude/skills/petbox-node-authoring/SKILL.md (node/comment BODY structure: GFM
//                                                          callouts, the sanitized-SVG diagram
//                                                          convention, when NOT to diagram)
//        - .factory/skills/petbox-node-authoring/SKILL.md
//    8. install the global Claude + Droid hooks + opencode plugin (merge, never clobber live files);
//       all links point at the stable copy (~/.petbox/wire/), and any dead prompt-RAG hook left by
//       an older kit is pruned. Claude Code additionally gets a PreToolUse hook (subagent-model-
//       gate.ts) blocking a petbox-* subagent spawn that also passes an explicit `model` — droid/
//       opencode are not wired for it (the `model` spawn parameter is Claude-Code-only)
//    9. (--cleanup-legacy) remove the project's old per-project hook/plugin copies
//   10. self-smoke: POST a tiny session and assert the server applied it
//   11. seed a DEFAULT role→model binding on a fresh machine (~/.petbox/roles.json absent —
//       never overwrites an operator's own bindings), then apply: compile per-harness startup
//       artifacts (.claude/agents/*.md, .opencode/agent/*.md, .factory/droids/*.md) from the
//       roster + local binding (fresh-wire-roster-unusable) — without this, a freshly-wired
//       project's roster stays empty even though the injected protocol tells the agent to
//       spawn workers that do not exist on disk. Non-fatal to the overall wire run: a failure
//       here is reported loudly but does not change the run's exit code — re-run
//       `petbox-wire apply` to retry.
//
// Unlike the hooks, this is a CLI: step failures surface loudly (no silent swallow).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readWireLogTail, wireLog, wireLogPath } from "./wire-log.ts";
import {
  DEFAULT_AGENT_DEFINITION_PATH,
  KIT_VERSION,
  validateAgentDefinition,
  type AgentDefinition,
} from "./agent-definition.ts";
import {
  baseLayer,
  definitionLayerCandidates,
  formatDefinitionErrors,
  formatDefinitionLayersLine,
  formatDefinitionProvenance,
  resolveLocalDefinition,
  resolveUserScopeDefinition,
  type LocalDefinition,
} from "./definition-source.ts";
import { formatApplyBlocked, planApply } from "./apply-artifacts.ts";
import { declaresPetboxMcp } from "./petbox-gate.ts";
import { sweepOrphanArtifacts, sweepOrphanArtifactsIn, sweepProjectRoleArtifacts } from "./apply-orphans.ts";
import { createAdoptSet, NO_ADOPT, type AdoptSet } from "./adopt-paths.ts";
import {
  createLedger,
  formatAction,
  formatSummaryLine,
  summarize,
  type ApplyAction,
  type ApplyLedger,
  type ApplySummary,
} from "./apply-ledger.ts";
import { resolveApplyRoot } from "./apply-root.ts";
import {
  APPLY_DEFAULT_COMPONENTS,
  componentPrices,
  DELIVERY_COMPONENT_IDS,
  formatComponentLine,
  parseComponentList,
  resolveComponentSelection,
  rolesPrice,
  type DeliveryComponentId,
} from "./delivery-components.ts";
import {
  atomLayerDirs,
  atomProfilesDir,
  buildAtomLayers,
  type AtomLayer,
} from "./atoms.ts";
import {
  agentsUserDestDir,
  agentsUserSourceCandidates,
  findAgentsUserLayerSource,
  materializeAgentsUserLayer,
} from "./agents-user-layer.ts";
import {
  applyProfileComponentGate,
  assertAtomProfileName,
  bindingPreferenceDiffs,
  defaultAtomProfile,
  formatAtomProfileReport,
  listAtomProfiles,
  loadAtomProfile,
  modelSetHint,
  resolveAtomProfile,
  saveAtomProfile,
  PROTOCOL_MODES,
  type AtomProfile,
  type ProtocolMode,
} from "./atom-profile.ts";
import { assertDeriveDestinationFree, deriveAtomProfile } from "./profile-derive.ts";
import { buildCatalogSkillReports, catalogSkillMaterializations, renderableSkillIds } from "./catalog-skills.ts";
import {
  deliveredPreloadSkillIds,
  diskMaterializedSkillIds,
  diskMaterializedSkillIdsForHarness,
  preloadSkillIds,
  preloadSkillsOfflineDetail,
  type PreloadRenderContext,
} from "./preload-skills.ts";
import { pullCatalog, CatalogPullError } from "./catalog-pull.ts";
import {
  buildChainRuntimeAgents,
  buildChainRuntimeFile,
  canonicalChainRuntime,
  chainRuntimeDir,
  chainRuntimePath,
  formatChainBindingReport,
  loadModelAliases,
  OPENCODE_RETRY_BUDGET,
  parseChainRef,
  resolveChainBindings,
  selectChainRuntimeFile,
  tryLoadChainRuntime,
  USER_CHAIN_RUNTIME_KEY,
  type ChainBindingResolution,
  type ChainRuntimeAgent,
  type ModelAliases,
} from "./chains.ts";
import {
  buildPreloadRuntime,
  canonicalPreloadRuntime,
  droppedProjectScopedPreloadIds,
  preloadRuntimeDir,
  preloadRuntimePath,
  selectPreloadRuntimeFile,
  tryLoadPreloadRuntime,
  USER_PRELOAD_RUNTIME_KEY,
  type PreloadRuntimeScope,
} from "./preloads.ts";
import { userProfileCollision } from "./role-dir-collision.ts";
import { cleanupLegacyArtifact, writeArtifact } from "./apply-write.ts";
import { upsertGitignoreBlock } from "./gitignore-block.ts";
import { managedGitignoreEntries } from "./managed-paths.ts";
import {
  isRoleScope,
  loadWireConfig,
  resolveRoleScope,
  ROLE_SCOPES,
  saveWireConfig,
  userAgentFilesRoot,
  wireConfigPath,
  type RoleScope,
} from "./role-scope.ts";
import { findDanglingTargets, formatDanglingTargets } from "./definition-integrity.ts";
import { HARNESS_IDS, isKnownHarness, type HarnessId } from "./harness-capabilities.ts";
import { PI_TARGET_WARNINGS } from "./apply-artifacts.ts";
import { pruneDeadPromptRagHooks } from "./hook-prune.ts";
import {
  cascadeErrors,
  formatCascadeProvenance,
  formatCascadeReport,
  formatCascadeTrace,
  isLayerDirectory,
  LayerSourceError,
  resolveDefinitionLayers,
  type CascadeResolution,
  type ResolveLayersOptions,
} from "./layer-cascade.ts";
import { persistKeyForAgentsPosix } from "./posix-env.ts";
import { petboxDir, petboxKeysJsonPath, petboxWireMirrorDir } from "./petbox-dir.ts";
import { classifySelfSmokeResponse, finishWireRun } from "./self-smoke.ts";
import {
  buildSkillReports,
  describeSkillSurfaces,
  describeWorkspaceProbeFailure,
  formatSkillFile,
  isSkillsScope,
  PROJECT_SKILLS,
  probeWorkspace,
  projectGenericSkillLeftovers,
  SKILL_SURFACES,
  SKILLS_SCOPES,
  writeSkillFiles,
  type SkillWriteResult,
  type SkillsScope,
  type WorkspaceProbeResult,
} from "./skill-files.ts";
import {
  BANNER_BUDGET_WARN_FRACTION,
  bannerBudgetLegsOrUnreachable,
  bannerBudgetWarnThresholdBytes,
  formatBannerBudgetLeg,
  runRegistryStatus,
  runStatus,
} from "./status.ts";
import { SESSION_BANNER_BUDGET_BYTES } from "./session-budget.ts";
import {
  abortRun,
  classifyApplyExit,
  exitWith,
  RunAbort,
  strongestExitCode,
  WIRE_EXIT,
} from "./wire-exit.ts";
import { deriveEnvVar, resolveWorkspace } from "./wire-identity.ts";
import { checkNpmWireDrift, formatNpmWireDrift } from "./npm-wire-drift.ts";
import {
  DEFAULT_BASE_URL,
  detectKeysStoreDrift,
  formatKeyDrift,
  inspectKeyStoreEntry,
  readRegistry,
  registryPath,
  resolveProject,
  toEnvRef,
  UnresolvedEnvRefError,
  type RegistryEntry,
  type ResolvedProject,
} from "./registry.ts";
import {
  agentLookupKeys,
  CANONICAL_AGENT_IDS,
  canonicalAgentId,
  exportRolesBootstrap,
  findBindingProviderInconsistencies,
  formatResolvedBinding,
  HARNESS_ROLE_MODEL_SEEDS,
  isEmptyRoles,
  loadRoles,
  loadRolesMigrated,
  resetRoleModelSlice,
  resetRoleModelToKitDefault,
  resolveAgentRoles,
  rolesPath,
  ROLES_FORMAT_VERSION,
  rewrittenByMigration,
  saveRoles,
  seedMissingRoleBindings,
  takeDroppedWithdrawnBindings,
  setRoleModel,
  setRoleModelSlice,
  unsetRoleModel,
  unsetRoleModelSlice,
  useProfile,
  type RoleBindingMigration,
  type RoleBindingReattribution,
  type RoleBindingRefresh,
  type RolesFile,
  type SliceCell,
} from "./roles.ts";
import {
  checkModelValidity,
  checkRolesModelValidity,
  createModelSourceCache,
  formatModelValidity,
  listHarnessModels,
  type ModelValidity,
} from "./model-validity.ts";
import { buildTelemetryOtlpEnv } from "./telemetry-settings.ts";
import {
  briefViolationReason,
  checkTruthfulness,
  formatViolations,
  kitDeliveredSkillIds,
} from "./truthfulness.ts";
// DEFAULT_BASE_URL lives in registry.ts (one source, card wire-base-url-param); this module's
// own base-URL resolution — flag > existing registry entry > ~/.petbox/wire.json > default —
// is resolveRunBaseUrl below. The test loopback seam (next section) overrides the NETWORK
// calls and, as before this card, what step 6 records in the registry entry; the MCP configs
// are always built from the resolved CONTENT value (see resolveRunBaseUrl).

// ---- loopback sandbox (petbox-wire's OWN test suite only) ------------------
//
// The full `wire` command's base URL is a constant on purpose: no env var may redirect a real
// wiring run at another host, because that run hands over an API key. But the six exit-code
// regressions this seam exists for (wire-six-remaining-exit-races) live ONLY on the full-wire
// path — validateKey, resolveWorkspace, ensureTelemetryLog — and wire.ts runs main() at import
// time, so its internals cannot be imported by a test (see posix-env.ts / wire-identity.ts on
// why testable logic is extracted instead). A spawn-based test therefore has no other way in,
// and "no way in" is exactly how six live-network exit points went unproven for three fix rounds.
//
// So: honored ONLY when it names an http:// LOOPBACK address. Anything else — a real host, https,
// a DNS name — is ignored with a loud warning, so this can never point a wire at a foreign server.
// It also disables the one machine-GLOBAL write on the path (Windows user-scope env persistence,
// step 4), so running the suite cannot leave junk in the developer's own environment.
const SANDBOX_BASE_URL_ENV = "PETBOX_WIRE_TEST_LOOPBACK_BASE_URL";

function loopbackSandboxBaseUrl(): string | undefined {
  const raw = process.env[SANDBOX_BASE_URL_ENV]?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    console.error(`${SANDBOX_BASE_URL_ENV} is not a URL — ignored; using ${DEFAULT_BASE_URL}.`);
    return undefined;
  }
  const isLoopback =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (!isLoopback) {
    console.error(
      `${SANDBOX_BASE_URL_ENV}=${raw} is not an http:// loopback address — ignored; using ` +
        `${DEFAULT_BASE_URL}. (This seam exists for petbox-wire's own tests and may never point a ` +
        `real wiring run, which hands over an API key, at another host.)`,
    );
    return undefined;
  }
  return raw.replace(/\/+$/, "");
}

// Resolved ONCE, at module load, so the "ignored, not loopback" warning is unconditional: it must
// fire even for an invocation that returns during arg parsing (`--help`), otherwise a mis-set
// override could look accepted. undefined = no override in effect.
const SANDBOX_BASE_URL: string | undefined = loopbackSandboxBaseUrl();

// Where THIS run's kit lives (npx cache or a checkout's src dir).
const HERE = dirname(fileURLToPath(import.meta.url));
// Stable install location: the kit is copied here and every global hook/plugin link points at
// it, so wiring survives npx cache eviction and does not depend on any checkout.
const STABLE = petboxWireMirrorDir();

// ---- arg parsing -----------------------------------------------------------

type Args = {
  dir: string;
  projectKey: string;
  env?: string;
  key?: string;
  workspace?: string;
  cleanupLegacy: boolean;
  telemetry: boolean;
  telemetryLog: string;
  /** `--harness <list>` (card wire-harness-required-pi-force): REQUIRED on `wire` —
   * `--profile` does NOT satisfy it (a profile is not a harness choice; owner addition:
   * command symmetry with apply). Absent exits 2 in parseArgs, before anything is written
   * or fetched. Present = this run's scope: MCP registration AND roles/skills/gitignore
   * delivery only for these harnesses. */
  harness?: readonly HarnessId[];
  /** `--profile <name>` (wire): full delivery of this atom profile, intersected with
   * `--harness`. The profile alone does not choose a harness and never satisfies the
   * --harness requirement — pass both. */
  profile?: string;
  /** `--force`/`-f`: confirm the author pi config is in place, lifting the pi delivery gate
   * (see refusePiDeliveryWithoutForce). Pi acknowledgement ONLY — it bypasses nothing else
   * (not --adopt, not a clobber refusal, not a broken layer). */
  force: boolean;
  /** `--base-url <url>` (card wire-base-url-param): PetBox server base URL for THIS run.
   * Validated in parseArgs (http/https URL, trailing slashes stripped for storage — the same
   * convention resolveProject upholds); invalid → short usage exit 2 before any write or
   * network call. The value is recorded in the registry entry (step 6) and drives the MCP
   * server URLs (step 7), so every later consumer (hooks, plugin, pull-memory) sees it. */
  baseUrl?: string;
  /** `--skills-scope` (bare wire symmetry with apply; profile field otherwise decides). */
  skillsScope?: SkillsScope;
};

/** The `--harness` value format, spelled out in every harness error and help topic:
 * comma-separated or repeat the flag (owner addition). Spaces are separators too —
 * PowerShell turns `--harness pi,opencode` into ONE argument `pi opencode` (the comma
 * is its array operator), which must parse as two harnesses, not an unknown id. */
const HARNESS_FORMAT_HINT =
  'comma-separated or repeat the flag (spaces work too; in PowerShell quote it: --harness "claude-code,opencode")';

/** The canonical `--harness` example closing every harness error (owner addition): a
 * full command line per command, so the fix is copy-pasteable, not just described. */
function harnessExample(flagLabel: string): string {
  return flagLabel === "apply"
    ? "example: petbox-wire apply --harness opencode --profile laptop-opencode"
    : "example: petbox-wire . llama-tooling --harness claude-code,opencode --env PETBOX_LLAMA_TOOLING_API_KEY";
}

/**
 * Parse one `--harness` value (comma/whitespace separated, repeatable flags accumulate
 * at the caller). Split on /[,\s]+/ so `pi opencode` (one argument, e.g. what PowerShell
 * hands a native process for `--harness pi,opencode`) parses as [pi, opencode]. Unknown
 * id → usage exit 2 naming the valid harnesses, the format and an example. Returns the
 * parsed ids or exits; never returns an empty list as success.
 */
function parseHarnessList(value: string | undefined, flagLabel: string): HarnessId[] {
  if (value === undefined || value.trim() === "") {
    usageError(
      `${flagLabel}: --harness requires a harness list (${HARNESS_FORMAT_HINT}; valid harnesses: ${HARNESS_IDS.join(", ")}) — ${harnessExample(flagLabel)}`,
    );
  }
  const tokens = value.split(/[,\s]+/).filter(Boolean);
  const unknown = tokens.filter((t) => !isKnownHarness(t));
  if (tokens.length === 0 || unknown.length > 0) {
    usageError(
      `${flagLabel}: unknown harness(es): ${unknown.map((t) => `'${t}'`).join(", ") || "(empty list)"} ` +
        `(valid harnesses: ${HARNESS_IDS.join(", ")}; ${HARNESS_FORMAT_HINT}) — ${harnessExample(flagLabel)}`,
    );
  }
  return tokens as HarnessId[];
}

/** Parse a `--skills-scope` value; invalid/empty → usage exit 2 naming the valid scopes. */
function parseSkillsScope(value: string | undefined, flagLabel: string): SkillsScope {
  const v = (value ?? "").trim();
  if (!isSkillsScope(v)) {
    usageError(`${flagLabel}: --skills-scope must be one of ${SKILLS_SCOPES.join(", ")} (got '${v || "(missing)"}')`);
  }
  return v;
}

/** Parse a `--base-url` value (card wire-base-url-param): must be an http(s) URL. Invalid or
 * non-http(s) → short usage exit 2 naming what was got — fired from parseArgs, i.e. BEFORE any
 * write, network call or profile load, so a bad value leaves the machine untouched. Stored
 * WITHOUT a trailing slash (resolveProject's convention for registry entries). */
function parseBaseUrlFlagValue(value: string | undefined, flagLabel: string): string {
  const v = (value ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    usageError(`${flagLabel}: --base-url requires an http(s) URL (got '${v || "(missing)"}') — nothing was written`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    usageError(`${flagLabel}: --base-url requires an http(s) URL (got '${v}') — nothing was written`);
  }
  return v.replace(/\/+$/, "");
}

/** The pi caveats as log/error lines (doctor + apply report share this one wording). */
function logPiTargetWarnings(label: string): void {
  for (const w of PI_TARGET_WARNINGS) {
    console.error(`${label}: pi target warning — ${w}.`);
  }
}

/**
 * The pi delivery gate (card wire-harness-required-pi-force; owner decision 2026-12-13).
 * Fires when pi is named EXPLICITLY in `--harness` AND this run actually delivers pi
 * roles/skills: pi works only with the author's correct config — tintinweb pi-subagents;
 * agent-rules with am-* prose (not replicated by wire); petbox-pi for the session
 * banner/canon; skills.mjs deltas wire does not apply; model/thinking belong to the Roles
 * panel merge; router/* models are pi-local and chain runtime is opencode-only. Without
 * `--force`/`-f` (the confirmation that config is present) the run is REFUSED here — exit 2
 * via usageError(), the short refusal path — and the requirements are listed from the one
 * shared PI_TARGET_WARNINGS wording. MCP-only pi registration delivers no roles/skills and
 * is NOT gated (`apply --only mcp --harness pi`); callers invoke this before any
 * write/network step, after the component selection is final.
 */
/** The next-step hint closing every SUCCESSFUL wire/apply summary (owner addition):
 * after a wiring run the operator is pointed at the profile-adoption skill as the way
 * to shape what was delivered. Refusals never print it — a refusal is one short error
 * line (owner addition: `next:` before an error is noise). CLI chrome is English-only. */
const NEXT_PROFILE_ADOPTION_HINT =
  'next: in your harness say "let\'s set up a profile" (skill: petbox-profile-adoption) — it inventories what exists and proposes chains/skills/overlay';

function refusePiDeliveryWithoutForce(label: string): never {
  usageError(
    `${label}: pi delivery REFUSED — pi was named in --harness, but pi works only with the author's correct config:\n` +
      PI_TARGET_WARNINGS.map((w) => `  - ${w}`).join("\n") +
      `\n${label}: re-run with --force/-f to confirm that config is present (MCP-only pi registration is not gated: ` +
      `\`petbox-wire apply --only mcp --harness pi\`). Nothing was written`,
  );
}

/**
 * The compact final summary block for `wire` and `apply` (owner addition to D1): one
 * header line (selected harnesses, components/profile, aggregate role+skill write counts,
 * protocol/gitignore fate) plus one machine-readable line per known harness stating, per
 * component surface, delivered vs skipped and WHY (not selected / component not selected /
 * blocked). It complements the detailed per-file log above it — never replaces it. Facts
 * come from the ApplyRunResult(s) this run already produced (written/partial/blocked
 * harnesses + ledger totals); `components: null` is the wire full run, where every surface
 * is delivered by construction. `mcpDelivered` lets the wire caller state file-existence
 * fact instead of intent.
 */
function logDeliverySummary(
  label: string,
  opts: {
    readonly harnesses: readonly HarnessId[];
    readonly components: ReadonlySet<DeliveryComponentId> | null;
    readonly profileName?: string;
    readonly results: readonly ApplyRunResult[];
    readonly protocolDelivered: boolean;
    readonly gitignoreDelivered: boolean;
    readonly mcpDeliveredHarnesses?: ReadonlySet<HarnessId>;
    /**
     * `agents-user` fate, stated ONLY by callers whose selection includes it (the component is
     * opt-in): the status token is printed when, and only when, the component was selected, so a
     * run that never asked for it says nothing about it. `components: null` (the full `wire` run)
     * does not deliver it at all — it is opt-in in `apply` only — so it never prints there either.
     */
    readonly agentsUserDelivered?: boolean;
  },
): void {
  const has = (c: DeliveryComponentId): boolean => opts.components === null || opts.components.has(c);
  const rolesWritten = opts.results.reduce((n, r) => n + r.summary.roleFilesWritten, 0);
  const skillsWritten = opts.results.reduce((n, r) => n + r.summary.skillFilesWritten, 0);
  const totals = opts.results.length > 0 ? ` rolesWritten=${rolesWritten} skillsWritten=${skillsWritten}` : "";
  const agentsUser =
    opts.components !== null && opts.components.has("agents-user")
      ? ` agents-user=${opts.agentsUserDelivered === true ? "delivered" : "skipped"}`
      : "";
  log(
    `${label}: summary harnesses=[${opts.harnesses.join(",")}] ` +
      `components=[${opts.components === null ? "full" : [...opts.components].join(",")}] ` +
      `profile=${opts.profileName ?? "none"}${totals} ` +
      `protocol=${opts.protocolDelivered ? "delivered" : "skipped"} ` +
      `gitignore=${opts.gitignoreDelivered ? "delivered" : "skipped"}${agentsUser}`,
  );
  for (const harness of HARNESS_IDS) {
    if (!opts.harnesses.includes(harness)) {
      log(`${label}: summary harness=${harness} skipped reason=not-selected`);
      continue;
    }
    const mcp = !has("mcp")
      ? "skipped(reason=component-not-selected)"
      : opts.mcpDeliveredHarnesses !== undefined
        ? opts.mcpDeliveredHarnesses.has(harness)
          ? "delivered"
          : "skipped(reason=no-mcp-file)"
        : "delivered";
    let roles: string;
    if (!has("roles")) {
      roles = "skipped(reason=component-not-selected)";
    } else if (opts.results.some((r) => r.blockedHarnesses.includes(harness))) {
      roles = "skipped(reason=blocked)";
    } else if (opts.results.some((r) => r.partialHarnesses.includes(harness))) {
      roles = "partial";
    } else {
      roles = "delivered";
    }
    const skills = has("skills") ? "delivered" : "skipped(reason=component-not-selected)";
    log(`${label}: summary harness=${harness} mcp=${mcp} roles=${roles} skills=${skills}`);
  }
  log(`${label}: summary ${NEXT_PROFILE_ADOPTION_HINT}`);
}

const DEFAULT_TELEMETRY_LOG = "cc-telemetry";

// Print help and exit. `--help`/`-h`/bare `help` → SHORT command list on stdout, exit 0;
// `help <topic>` / `<command> --help` → that topic's detailed section, exit 0; argument
// errors → the one-line short form on stderr, exit WIRE_EXIT.usage (2) — see usageError.
/**
 * Two-level help (owner addition): `--help`/`-h`/bare `help` prints the SHORT command list
 * (SHORT_HELP_TEXT); `help <command>` and `<command> --help` print the detailed section for
 * that one command only. The detailed sections are SLICED out of the one full text
 * (fullUsageText) at render time — a single source of truth, moved not rewritten, and no
 * section is duplicated across topics. Expected user refusals never print any of this:
 * they use usageError()'s one line.
 */
function fullUsageText(): string {
  return "usage: npx petbox-wire <dir> <projectKey> [--env VAR] [--key KEY] [--workspace WS] [--cleanup-legacy]\n" +
    "                       [--telemetry] [--telemetry-log <name>] [--harness <list>] [--profile <name>] [--force]\n" +
    "                       [--skills-scope user|project|both] [--base-url <url>]\n" +
    "       npx petbox-wire update\n" +
    "       npx petbox-wire apply [--offline] [--all [--dry-run]]\n" +
    "                             [--roles=project|user] [--adopt <abs path>]...\n" +
    "                             [--only <comp[,comp]>] [--except <comp[,comp]>]\n" +
    "                             [--profile <atom-profile-name>] [--harness <list>] [--force]\n" +
    "                             [--skills-scope user|project|both]\n" +
    "       npx petbox-wire status [--offline] [--all]\n" +
    "       npx petbox-wire doctor [--offline] [--profile <atom-profile-name>] [--skills-scope user|project|both]\n" +
    "       npx petbox-wire layers [dir...]\n" +
    "       npx petbox-wire roles\n" +
    "       npx petbox-wire roles --check-models\n" +
    "       npx petbox-wire roles --list-models\n" +
    "       npx petbox-wire roles export\n" +
    "       npx petbox-wire profile use <name> [--force]          (roles.json model-binding profile)\n" +
    "       npx petbox-wire profile list|show <name>|save <name>|export <name>|apply <name>  (atom profiles)\n" +
    "       npx petbox-wire profile derive <source> <new-name> --harness <harness> [--extend-chains]\n" +
    "       npx petbox-wire catalog pull <git-url-or-path> [--overlay]\n" +
    "       npx petbox-wire model set <role|--all-roles> <model> (--agent <id>|--all-agents)\n" +
    "                                 [--profile <name>|--all-profiles] [--allow-unknown-model] [--force]\n" +
    "       npx petbox-wire model unset <role|--all-roles> (--agent <id>|--all-agents)\n" +
    "                                   [--profile <name>|--all-profiles] [--force]\n" +
    "       npx petbox-wire model reset <role|--all-roles> (--agent <id>|--all-agents)\n" +
    "                                   [--profile <name>|--all-profiles] [--force]\n" +
    "       npx petbox-wire --help\n" +
    "\n" +
    "Wire a project to PetBox: global hooks, MCP configs and skills. --harness <list> is REQUIRED on\n" +
    "every delivery-mutating command — `wire`, `apply` and `profile apply` alike (claude-code|opencode|pi;\n" +
    "comma-separated or repeat the flag — spaces work too, so in PowerShell quote it:\n" +
    "--harness \"claude-code,opencode\"), EVEN when --profile is given: a profile is not a harness choice. Missing or unknown\n" +
    "harness exits 2 with the valid list BEFORE anything is written or fetched. The selected harnesses\n" +
    "example: petbox-wire . llama-tooling --harness claude-code,opencode --env PETBOX_LLAMA_TOOLING_API_KEY\n" +
    "are this run's whole scope: MCP registration AND roles/skills/gitignore delivery go only to them;\n" +
    "--profile together with --harness intersects the profile's selection with the harness list, as in\n" +
    "apply. pi is a wire target WITH CAVEATS: naming pi in --harness makes\n" +
    "the run deliver pi roles/skills, which work only with the author's tintinweb pi-subagents +\n" +
    "agent-rules (am-* prose) + petbox-pi config — without --force/-f confirming that config, the run is\n" +
    "refused (exit 2, requirements listed; doctor prints them too). (prompt-RAG was removed; wire and\n" +
    "update now prune any leftover UserPromptSubmit hook that targets the retired prompt-rag.ts.)\n" +
    "\n" +
    "--env VAR    Name of the environment variable holding the project's API key. Default for a fresh\n" +
    "             wire: PETBOX_<PROJECT>_API_KEY (same name the Connect page shows). An already-wired\n" +
    "             directory keeps the name recorded in ~/.petbox/projects.json.\n" +
    "--workspace  Override the workspace the server reports at GET /api/auth/validate (it fills\n" +
    "  WS         {{WORKSPACE}} in the skill template). No hardcoded default: if the server reports\n" +
    "             none and the flag is absent, the wire fails with exit 2 (usage).\n" +
    "--key KEY    The API key, passed directly. Prefer setting the env var (--env / above) instead:\n" +
    "             npm logs the full argv — this key included — to ~/.npm/_logs/*.log in plain text\n" +
    "             with no rotation. --key still works (existing automation keeps running) but every\n" +
    "             use prints a warning pointing here; it never prints the key itself.\n" +
    "\n" +
    "--base-url   PetBox server base URL for this run and this project (default\n" +
    "  URL        https://petbox.3po.su). Recorded in the project's registry entry, so the\n" +
    "             hooks, the opencode plugin and every generated MCP config target it after\n" +
    "             the run. Resolution: --base-url flag > the URL recorded for this directory >\n" +
    "             ~/.petbox/wire.json baseUrl (machine-wide default) > built-in default;\n" +
    "             a re-run without the flag keeps the recorded URL. Must be an http(s) URL\n" +
    "             (stored without a trailing slash) — anything else exits 2 before anything\n" +
    "             is written. Wiring a project against a LAN box:\n" +
    "               petbox-wire . llama-tooling --harness claude-code,opencode --base-url http://192.168.1.10:5000\n" +
    "\n" +
    "update       Refresh ~/.petbox/wire only (protocol/scripts/templates) from this package. Does not\n" +
    "             touch keys, registry, sticky telemetry, or per-project MCP/skills (it does prune the\n" +
    "             retired prompt-rag hook from the global settings files).\n" +
    "             Kit-copy only — does NOT compile per-harness agent artifacts (use apply).\n" +
    "apply        Compile per-harness startup artifacts from a portable agent definition + local\n" +
    "             role→model binding (~/.petbox/roles.json). The definition is built FROM FILES, by\n" +
    "             laying layers over each other in a declared order — base (this package's\n" +
    "             default-agents.json, always present) < user (~/.petbox/agents) < project\n" +
    "             (<root>/.petbox/agents) — and never fetched from anywhere. A layer directory that\n" +
    "             does not exist is a layer with no opinion; a layer that IS there and cannot be\n" +
    "             read/parsed hard-refuses the run, naming the file, having written nothing. Every\n" +
    "             run prints its layers and, per role and field, WHICH layer supplied it. Writes\n" +
    "             under the git worktree\n" +
    "             toplevel for cwd (`git rev-parse --show-toplevel`; falls back to cwd when cwd is not\n" +
    "             inside a git working tree) — NEVER the registry's project prefix, so apply run from a\n" +
    "             worktree targets that worktree, not the primary tree it was branched from. Always\n" +
    "             prints which root it resolved and how (git/cwd). Targets:\n" +
    "             claude-code .claude/agents/, opencode .opencode/agent/.\n" +
    "             Emitted names are namespaced petbox-<role> (frontmatter name: + file basename) —\n" +
    "             role.slug and ~/.petbox/roles.json stay unprefixed; only the render is. Every\n" +
    "             generated file carries a `# petbox: managed` origin marker (a comment line, never\n" +
    "             a frontmatter key); apply REFUSES (loud,\n" +
    "             non-zero exit) to overwrite an existing file that lacks it — never clobbers a real\n" +
    "             user file. An owned pre-rename unprefixed leftover (e.g. worker.md) is removed once\n" +
    "             its petbox-<role>.md replacement is written; a same-named file without our marker is\n" +
    "             left alone.\n" +
    "             model: frontmatter only when bound — never invents\n" +
    "             a concrete model id. Clean roles written; dirty skipped and reported.\n" +
    "             --harness <list> is REQUIRED here too (same rule as wire; --profile does not\n" +
    "             satisfy it): absent or unknown exits 2 before anything is written, naming the\n" +
    "             valid harnesses (comma-separated or repeat the flag — spaces work too, so in\n" +
    "             PowerShell quote it: --harness \"claude-code,opencode\").\n" +
    "             example: petbox-wire apply --harness opencode --profile laptop-opencode. Naming pi in --harness while roles or\n" +
    "             skills are among the selected components gates the run: without --force/-f it is\n" +
    "             refused (exit 2, the author-config requirements listed — tintinweb pi-subagents;\n" +
    "             agent-rules am-* prose; petbox-pi banner/canon; skills.mjs deltas wire does not\n" +
    "             apply; model/thinking belong to the Roles panel; router/* models pi-local, chain\n" +
    "             runtime opencode-only). --only mcp is NOT gated (MCP registration delivers no\n" +
    "             roles/skills). With --force the delivery proceeds as before, pi warnings included.\n" +
    "             Exit codes: 0 full success; 1 hard failure (invalid definition/throw, OR a write was\n" +
    "             refused to avoid clobbering a non-PetBox file); 2 usage/args;\n" +
    "             3 truthfulness partial/block (policy — distinct from usage);\n" +
    "             4 INCOMPLETE — a requested step did not run for a reason you did not ask for (the\n" +
    "             workspace probe failed, so skills were not refreshed). An INTENTIONAL skip stays 0:\n" +
    "             --offline and an unregistered directory are things you asked for. --offline no\n" +
    "             longer has anything to do with the definition (that resolve is file-only and always\n" +
    "             runs); it now skips exactly the network this command still does — the workspace\n" +
    "             probe behind the skill refresh. When 1 or 3 also\n" +
    "             apply they win the code; the skip still shows in the printed summary.\n" +
    "             --all runs apply once per registered project (~/.petbox/projects.json) instead of\n" +
    "             cwd only, with a per-project outcome line (written/unchanged/refused/missing-dir/\n" +
    "             error) and an aggregate exit code (the strongest across every project). A registry\n" +
    "             entry whose directory no longer exists is reported and skipped, never aborts the\n" +
    "             rest of the sweep. --dry-run computes and prints every outcome WITHOUT writing or\n" +
    "             deleting anything — use it before a bare `--all`, which writes into every registered\n" +
    "             project's working directory, including ones with uncommitted changes. Its per-file\n" +
    "             lines and its summary come from ONE ledger, so the preview's counts are the counts\n" +
    "             of the run that would execute (skill writes used to be invisible to the old\n" +
    "             role-only counter, printing a 12-write project as 'unchanged').\n" +
    "             --only <comp[,comp]> / --except <comp[,comp]> select delivery components " +
    "(delivery-components.ts is the registry: roles, skills, protocol, mcp, gitignore, agents-user; `doctor` prints " +
    "each one's price). Without either flag, apply is exactly as before — roles+skills+gitignore, the " +
    "apply defaults; protocol (wire step 8, global hooks/plugin), mcp (wire step 7, per-project MCP " +
    "registration) and agents-user (the ~/.petbox/agents user definition layer, materialized from the " +
    "profile catalog's agents/ dir) join apply ONLY when named in --only, delivered by those same steps " +
    "as-is. --except " +
    "subtracts from the --only list or the defaults. An unknown component is refused (exit 2) naming the " +
    "valid ones; an empty selection is refused too. --dry-run additionally prints a per-component " +
    "preview (file counts per harness + estimated token price, chars/4) and still writes nothing.\n" +
    "             --roles=project|user picks WHERE role artifacts are rendered. project (historical):\n" +
    "             into each project tree. user (default on a fresh machine — no ~/.petbox/wire.json\n" +
    "             yet, since 2026-09-09): ONCE into the three harness profiles —\n" +
    "             ~/.claude/agents, ~/.config/opencode/agents (plural; the singular `agent` is\n" +
    "             opencode legacy) — files instead of 90, and each project's own\n" +
    "             role copies are then swept (marker-gated: a file without `# petbox: managed` is\n" +
    "             reported and kept, never deleted). Skills stay per-project either way — their\n" +
    "             bodies carry {{PROJECT}} substitution. The choice is REMEMBERED in\n" +
    "             ~/.petbox/wire.json, so a later plain `apply`, `wire` step 11 or hook does not\n" +
    "             silently re-create the project copies. --dry-run never persists it.\n" +
    "             Every apply also writes the kit's managed paths into the project's .gitignore, in a\n" +
    "             delimited block that is the only region it ever reads or replaces.\n" +
    "             --adopt <absolute path> (repeatable): treat the file at THAT EXACT PATH as an old\n" +
    "             PetBox render and overwrite it even though it carries no origin marker — the escape\n" +
    "             hatch for the pre-marker `petbox/SKILL.md` copies. There is deliberately no --force\n" +
    "             and no bulk variant FOR THIS: --force/-f exists only as the pi-config confirmation\n" +
    "             (below) and bypasses neither --adopt nor a clobber refusal. A path you did not name\n" +
    "             is still refused and still exits 1, and\n" +
    "             a `# petbox: manual` declaration outranks --adopt. A named path apply never considered\n" +
    "             is reported and exits 1 rather than passing silently.\n" +
    "status       Print FACT, not a verdict: per declared role x harness, the materialized artifact\n" +
    "             path, its bound model, WHERE that model came from (roster = ~/.petbox/roles.json;\n" +
    "             seed = DEFAULT_ROLE_MODEL_SEED preview, roles.json absent, nothing written; none =\n" +
    "             a PROBLEM — no source at all, apply will hard-refuse on a closed-model-space harness\n" +
    "             or warn-and-inherit on an open one), and the command to change it. Plus a four-pillar\n" +
    "             summary: definition layers (which of base/user/project are present, and which layer\n" +
    "             gave each field), roster completeness, memory canon (absent/empty/N of 10k chars),\n" +
    "             and skill files (materialized? byte-identical to the current template?). Reads the\n" +
    "             SAME resolvers apply/doctor use; never gates, never writes. --offline skips the\n" +
    "             canon/skill-template network calls (the definition never needed one). Always exits\n" +
    "             0 unless status itself crashes — it asserts nothing about correctness. Also prints\n" +
    "             whether npm's published 'latest' kit is behind this checkout's local `main` (best-\n" +
    "             effort — skipped outside a git checkout with a resolvable `main` ref).\n" +
    "             --all: one screen across the WHOLE registry instead of cwd only — one row per\n" +
    "             registered project (skill composition vs. the currently installed kit's templates,\n" +
    "             and what's wrong), plus the same npm-wire tag line once at the top. Read-only\n" +
    "             (never writes), safe to run against every project in the registry.\n" +
    "doctor       Resolve the agent definition the same way apply does (the file cascade base < user <\n" +
    "             project), then run the truthfulness gate for every known harness against THAT\n" +
    "             definition, with the harness's local binding fed into the gate — so a roles.json id\n" +
    "             the harness cannot resolve fails here rather than at runtime. Prints OK or each\n" +
    "             violation, plus the layers it resolved and their per-field provenance. Also reports\n" +
    "             skill-file drift against the kit templates, the session-banner\n" +
    "             budget margin, the delivery-component registry with each component's estimated token " +
    "price, and a tail of ~/.petbox/wire.log. Network checks are skipped with an\n" +
    "             explicit reason when the server is unreachable, never silently. --offline skips them\n" +
    "             itself up front: no skill-file drift check, no banner-budget check — the definition\n" +
    "             resolve and the truthfulness gate still run, because neither one touches a network.\n" +
    "             A broken definition layer is a HARD failure here, same as in apply: doctor exists to\n" +
    "             gate the definition apply would compile.\n" +
    "             Exit 0 all OK; 1 hard fail (invalid/unreadable definition layer); 2 usage; 3 truthfulness\n" +
    "             (same taxonomy as apply — policy block is not a hard crash; doctor never reports 4,\n" +
    "             it skips no step of its own).\n" +
    "layers       Diagnose the definition-layer cascade: which layer directories exist on this\n" +
    "             machine, where they physically live, and — by FIELD, never \"the files differ\" —\n" +
    "             what they disagree about. Built on layer-cascade.ts's own resolver, the same one\n" +
    "             apply/doctor/status resolve with. With no <dir> arguments it checks exactly what\n" +
    "             apply would: the kit base (default-agents.json, always the floor) under\n" +
    "             ~/.petbox/agents (user) and <project root>/.petbox/agents (project). Pass explicit\n" +
    "             directories (lowest priority first) to compare an arbitrary set instead — that mode\n" +
    "             takes your list literally and adds no base. A directory that exists but declares\n" +
    "             nothing (empty, or only .DS_Store/Thumbs.db/a README) counts as absent, not broken.\n" +
    "             Never writes; never touches apply's own exit code. Exit 0 clean (the cascade\n" +
    "             resolved, zero cascade errors — including the ordinary fresh-machine case where the\n" +
    "             kit base is the only layer); 1 diverged (a cascade ERROR was found — E0-E5/E1);\n" +
    "             2 usage; 3 COULD NOT CHECK (a present layer's source is broken, or fewer than two\n" +
    "             explicit directories in explicit mode) — never confused with 0 or 1.\n" +
    "roles        Print the local role→model binding for the active profile (~/.petbox/roles.json).\n" +
    "             Offline; empty store exits 0 with a clear message (never invents default models).\n" +
    "roles --list-models\n" +
    "             List the model ids each harness's source can name on THIS machine (opencode:\n" +
    "             the live `opencode models` listing; claude-code: the kit's alias list — concrete\n" +
    "             claude-* ids are deliberately not enumerated). READ-ONLY, always exits 0; a\n" +
    "             source that cannot be consulted is reported as such, never as an empty catalog.\n" +
    "roles --check-models\n" +
    "             Check EVERY binding in roles.json against its harness's LIVE model source and\n" +
    "             print the three-way tally. READ-ONLY: writes nothing, gates nothing, always exits\n" +
    "             0. Costs one `opencode models` spawn, once for\n" +
    "             the whole sweep — which is why it is opt-in rather than part of plain `roles`.\n" +
    "roles export Write a bootstrap copy of roles.json to stdout (no secrets; pipe to a file on a\n" +
    "             new machine). Offline.\n" +
    "profile use  Set activeProfile in ~/.petbox/roles.json (creates an empty profile shell if missing).\n" +
    "             Offline. Re-run apply to rebuild artifacts after changing the active profile.\n" +
    "profile list List ATOM profiles (~/.petbox/profiles/<name>.json, overlay then public-catalog\n" +
    "             profiles/ fallback — catalog examples included, labeled by source) and, separately,\n" +
    "             the roles.json MODEL-binding profiles. Offline.\n" +
    "profile show <name>\n" +
    "             Print an atom profile's resolution report (per atom: resolved/substituted/\n" +
    "             missing-optional/missing-required with source+version). Exit 1 when a required\n" +
    "             atom is missing or a catalog layer is broken. Offline.\n" +
    "profile save <name> [--roles a,b] [--skills x,y] [--protocol full|pointer-only|off]\n" +
    "             Save the current selection (default: every kit role/skill) as an atom profile,\n" +
    "             snapshotting roles.json bindings as PREFERENCES (--no-bindings to skip). Offline.\n" +
    "profile export <name>\n" +
    "             Print the atom profile JSON to stdout. Offline.\n" +
    "profile derive <source> <new-name> --harness <harness> [--extend-chains]\n" +
    "             Save a LOCAL derived copy of an existing atom profile (local/overlay/public-\n" +
    "             catalog profiles/ are all loadable sources) retargeted at one harness:\n" +
    "             bindings rewritten to <role>@<harness> from roles.json, else kept only when\n" +
    "             valid for that harness, else dropped WITH a report line. Chains unchanged by\n" +
    "             default (target-only aliases are reported as extension candidates);\n" +
    "             --extend-chains appends them and drops other-harness-only candidates into\n" +
    "             overrides. Refuses to overwrite an existing local profile. Offline.\n" +
    "profile apply <name> [apply flags]\n" +
    "             Activate an atom profile: exactly `apply --profile <name>` plus any further\n" +
    "             apply flags. (Atom-profile ACTIVATION lives here and in apply --profile;\n" +
    "             `profile use` above keeps its roles.json meaning — see atom-profile.ts.)\n" +
    "apply --profile <name>\n" +
    "             Deliver only the atom profile's selection: roles/skills filtered inside their\n" +
    "             components, protocol mode and delivery/mcp lists gating those components. A\n" +
    "             missing REQUIRED atom refuses the run (exit 1, nothing written by the pass); a\n" +
    "             missing optional one warns and continues. Binding preferences are REPORTED\n" +
    "             against roles.json, never written — adopt one via `model set`. Atom layers:\n" +
    "             kit < $PETBOX_CATALOG_DIR (default ~/.petbox/catalogs/public) < $PETBOX_OVERLAY_DIR\n" +
    "             (default ~/.petbox/overlay) < $PETBOX_ATOMS_DIR (default ~/.petbox/atoms) + roles.json;\n" +
    "             an absent layer has no opinion, a present-but-broken one fails loudly.\n" +
    "doctor --profile <name>\n" +
    "             Also print the atom profile's resolution report; missing-required atoms fail\n" +
    "             doctor with exit 1.\n" +
    "catalog pull <source> [--overlay]\n" +
    "             Clone (or fast-forward update) a git atom catalog into the cache the resolver\n" +
    "             reads: $PETBOX_CATALOG_DIR (default ~/.petbox/catalogs/public), or with\n" +
    "             --overlay $PETBOX_OVERLAY_DIR (default ~/.petbox/overlay). <source> is a git\n" +
    "             URL or a local path. A repeat pull is `git pull --ff-only` INSIDE the cache and\n" +
    "             refuses on a dirty cache tree (never overwrites your edits). The pulled tree\n" +
    "             is validated with the resolver's own atoms.json loader BEFORE it counts as a\n" +
    "             source: a broken catalog refuses loudly and is not activated (a fresh cache\n" +
    "             is not created; an updating cache is rolled back). Exit 1 on any refusal.\n" +
    "             Profile-selected catalog SKILLS (ids absent from the kit) are then materialized\n" +
    "             by `apply --profile` like kit skills; catalog ROLES stay data-only.\n" +
    "model set    Bind one role to a model for --agent (--agent is REQUIRED — no default agent;\n" +
    "             aliases: cc/claude, opencode — or --all-agents for every agent).\n" +
    "             opencode). Validated against harness-models.ts's\n" +
    "             three-tier policy — known/unknown write (unknown warns); a recognizably foreign\n" +
    "             harness id) is refused unless --allow-unknown-model forces it through. For\n" +
    "             claude-code, name a TIER ALIAS (sonnet|opus|haiku|fable|inherit) — the Task tool's\n" +
    "             model parameter is a closed enum of exactly those. A SECOND gate then asks the\n" +
    "             harness's LIVE source whether the identifier is known at all (opencode: `opencode\n" +
    "             models`), with THREE outcomes: valid;\n" +
    "             invalid (warns and writes — that source describes THIS machine, not the model's\n" +
    "             existence); and COULD NOT VERIFY (source unreachable: no key, not on PATH, no\n" +
    "             config yet), which never masquerades as invalid and never blocks. Not offline for\n" +
    "             --all-roles/--all-agents/--all-profiles write the SAME model across\n" +
    "             a SLICE of the matrix instead of one cell — the live gate runs ONCE per distinct\n" +
    "             agent in the slice (shared cache), and the write is all-or-nothing: any agent the\n" +
    "             live gate blocks refuses the WHOLE slice, nothing partial is ever written; a\n" +
    "             non-blocking outcome (invalid-but-warn, unverified) never blocks any of it. Printed\n" +
    "             cell by cell so it is visible what changed. Right after writing, refreshes the\n" +
    "             (when this machine's roleScope is `user`) the\n" +
    "             per-harness role files themselves — no separate `wire`/`apply` needed for that; a\n" +
    "             `project`-scope machine still needs `apply`. Prints `next: petbox-wire apply --harness <list>` as a\n" +
    "             safety net either way.\n" +
    "model unset  Clear one role's binding for --agent (REQUIRED, no default — or --all-agents), or a whole slice with\n" +
    "             --all-roles/--all-agents/--all-profiles. A fair-empty binding a role can hold on\n" +
    "             purpose (e.g. reserve, when the machine lacks access to the tier it would\n" +
    "             otherwise be bound to) — the role then inherits the session model, and apply warns\n" +
    "             about that honestly. No live gate (nothing is being validated). Same post-write\n" +
    "             refresh as `model set`. Offline. Prints `next: petbox-wire apply --harness <list>`.\n" +
    "model reset  Give one role's binding (or a whole slice) back to the kit's own current default —\n" +
    "             stamps origin `kit`, UNCONDITIONALLY overwriting even an `owner` binding (unlike\n" +
    "             the passive reseed on `apply`/`wire`, which only ever refreshes a cell already\n" +
    "             labelled `kit`). A cell the kit has never seeded (e.g. opencode) is reported, never\n" +
    "             invented. No live gate (the value is the kit's own known-good default, not\n" +
    "             user-supplied). Same post-write refresh as `model set`. Offline. Prints `next: petbox-wire apply --harness <list>`.";;
}

const SHORT_HELP_TEXT =
  "usage: petbox-wire <command> [options]\n" +
  "\n" +
  "commands:\n" +
  "  wire     connect a project (requires --harness)\n" +
  "  apply    deliver roles/skills for the selected harnesses\n" +
  "  doctor   gate the agent definition against every harness\n" +
  "  status   print fact: materialized roles/models per harness\n" +
  "  layers   show the definition-layer cascade\n" +
  "  roles    show/export local role->model bindings\n" +
  "  model    set/unset/reset a role->model binding (--agent required)\n" +
  "  profile  atom profiles: use/list/show/save/export/derive/apply\n" +
  "  catalog  pull an atom catalog into the local cache\n" +
  "  update   refresh the stable kit copy only\n" +
  "\n" +
  "global flags:\n" +
  "  --force, -f   confirm the author pi config (pi delivery gate)\n" +
  "\n" +
  "details: petbox-wire help <command>";

const HELP_TOPICS = ["wire", "apply", "doctor", "status", "layers", "roles", "model", "profile", "catalog", "update"] as const;
type HelpTopic = (typeof HELP_TOPICS)[number];

const HELP_USAGE_LINES: Readonly<Record<HelpTopic, string>> = {
  wire: "usage: petbox-wire <dir> <projectKey> --harness <list> [--profile <name>] [--force] [--key KEY] [--env VAR] [--workspace WS] [--cleanup-legacy] [--telemetry] [--telemetry-log <name>] [--skills-scope user|project|both] [--base-url <url>]",
  apply: "usage: petbox-wire apply --harness <list> [--profile <name>] [--force] [--offline] [--all [--dry-run]] [--roles=project|user] [--adopt <abs path>]... [--only <comp[,comp]>] [--except <comp[,comp]>] [--skills-scope user|project|both]",
  doctor: "usage: petbox-wire doctor [--offline] [--profile <atom-profile-name>] [--skills-scope user|project|both]",
  status: "usage: petbox-wire status [--offline] [--all]",
  layers: "usage: petbox-wire layers [dir...]",
  roles: "usage: petbox-wire roles [--check-models|--list-models|export]",
  model: "usage: petbox-wire model set <role|--all-roles> <model> (--agent <id>|--all-agents) [--profile <name>|--all-profiles] [--allow-unknown-model] [--force]  |  model unset/reset <role|--all-roles> (--agent <id>|--all-agents) [--profile <name>|--all-profiles] [--force]",
  profile: "usage: petbox-wire profile use <name> [--force]  |  profile list|show <name>|save <name>|export <name>|apply <name>  |  profile derive <source> <new-name> --harness <harness> [--extend-chains]",
  catalog: "usage: petbox-wire catalog pull <git-url-or-path> [--overlay]",
  update: "usage: petbox-wire update",
};

/** [startMarker, endMarker) slices of the full text, per topic — markers are the rendered
 * section headings, in document order. */
const HELP_SLICES: Readonly<Record<HelpTopic, readonly (readonly [string, string?])[]>> = {
  wire: [["Wire a project to PetBox:", "update       Refresh"]],
  update: [["update       Refresh", "apply        Compile"]],
  apply: [
    ["apply        Compile", "status       Print FACT"],
    ["apply --profile <name>\n             Deliver", "doctor --profile <name>"],
  ],
  status: [["status       Print FACT", "doctor       Resolve"]],
  doctor: [
    ["doctor       Resolve", "layers       Diagnose"],
    ["doctor --profile <name>", "catalog pull <source>"],
  ],
  layers: [["layers       Diagnose", "roles        Print the local"]],
  roles: [["roles        Print the local", "profile use  Set"]],
  profile: [["profile use  Set", "apply --profile <name>\n             Deliver"]],
  catalog: [["catalog pull <source>", "model set    Bind"]],
  model: [["model set    Bind"]],
};

/**
 * Paragraph breaks for detailed help (owner addition): the full usage text runs its
 * paragraphs together on wrapped lines; a detailed section is reflowed so a new paragraph
 * starts after a blank line. Boundary heuristic, meaning untouched: a line begins a new
 * paragraph when the previous line ends a sentence (`.`) and this line starts a new
 * sentence/flag/topic (`Exit codes:`, `--all …`, `model: …`). Occasional mid-paragraph
 * sentence wraps become their own paragraph — text is preserved verbatim either way.
 */
function withParagraphBreaks(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const prev = out[out.length - 1];
    const trimmed = line.trimStart();
    const first = trimmed[0] ?? "";
    if (
      prev !== undefined &&
      prev.trim().length > 0 &&
      /\.$/.test(prev.trimEnd()) &&
      ((first >= "A" && first <= "Z") || (first >= "0" && first <= "9") || first === "`" || trimmed.startsWith("--") || trimmed.startsWith("model:"))
    ) {
      out.push("");
    }
    out.push(line);
  }
  return out.join("\n");
}

function helpTopicText(topic: HelpTopic): string {
  const full = fullUsageText();
  const parts = HELP_SLICES[topic].map(([startMarker, endMarker]) => {
    const start = full.indexOf(startMarker);
    if (start < 0) throw new Error(`help: internal error — usage section '${startMarker}' not found`);
    const end = endMarker !== undefined ? full.indexOf(endMarker) : full.length;
    if (end < start) throw new Error(`help: internal error — usage section '${endMarker ?? ""}' precedes '${startMarker}'`);
    return withParagraphBreaks(full.slice(start, end).trimEnd());
  });
  return `${HELP_USAGE_LINES[topic]}\n\n${parts.join("\n\n")}`;
}


function usage(exitCode: number = WIRE_EXIT.usage, shortMessage?: string, topic?: HelpTopic): never {
  const text =
    shortMessage !== undefined
      ? `error: ${shortMessage} — full help: petbox-wire --help`
      : topic !== undefined
        ? helpTopicText(topic)
        : exitCode === 0
          ? SHORT_HELP_TEXT
          : fullUsageText();
  (exitCode === 0 ? console.log : console.error)(text);
  process.exit(exitCode);
}

/**
 * The short expected-user-error exit (exit 2): one `error: … — full help: petbox-wire
 * --help` line on stderr, LAST line of output, instead of console.error + full usage().
 * Use for every anticipated refusal (missing/invalid flags, pi-without-force, missing
 * --agent); unexpected/programmatic failures never route here.
 */
function usageError(message: string): never {
  usage(WIRE_EXIT.usage, message);
}

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  let env: string | undefined;
  let key: string | undefined;
  let workspace: string | undefined;
  let cleanupLegacy = false;
  let telemetry = false;
  let telemetryLog = DEFAULT_TELEMETRY_LOG;
  let harnessList: HarnessId[] | undefined;
  let profileName: string | undefined;
  let skillsScopeFlag: SkillsScope | undefined;
  let baseUrlFlag: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--force" || a === "-f") force = true;
    else if (a === "--env") env = argv[++i];
    else if (a === "--key") key = argv[++i];
    else if (a === "--workspace") workspace = argv[++i];
    else if (a === "--cleanup-legacy") cleanupLegacy = true;
    else if (a === "--telemetry") telemetry = true;
    // Missing value falls through to "" so the empty-log check below reports it as usage
    // error, same as every other required-value flag here.
    else if (a === "--telemetry-log") telemetryLog = argv[++i] ?? "";
    else if (a === "--harness") harnessList = [...(harnessList ?? []), ...parseHarnessList(argv[++i], "wire")];
    else if (a.startsWith("--harness=")) harnessList = [...(harnessList ?? []), ...parseHarnessList(a.slice("--harness=".length), "wire")];
    else if (a === "--profile") {
      const v = argv[++i];
      if (!v || !v.trim()) { usageError("wire: --profile requires an atom profile name (see: petbox-wire profile list)"); }
      profileName = v.trim();
    } else if (a.startsWith("--profile=")) {
      const v = a.slice("--profile=".length).trim();
      if (!v) { usageError("wire: --profile requires an atom profile name (see: petbox-wire profile list)"); }
      profileName = v;
    } else if (a === "--skills-scope") skillsScopeFlag = parseSkillsScope(argv[++i], "wire");
    else if (a.startsWith("--skills-scope=")) skillsScopeFlag = parseSkillsScope(a.slice("--skills-scope=".length), "wire");
    else if (a === "--base-url") baseUrlFlag = parseBaseUrlFlagValue(argv[++i], "wire");
    else if (a.startsWith("--base-url=")) baseUrlFlag = parseBaseUrlFlagValue(a.slice("--base-url=".length), "wire");
    else if (a.startsWith("--")) {
      usageError(`unknown flag: ${a}`);
    } else positionals.push(a);
  }
  if (!telemetryLog || !telemetryLog.trim()) {
    usageError("--telemetry-log requires a non-empty log name");
  }
  const dir = positionals[0];
  const projectKey = positionals[1];
  if (dir === undefined || projectKey === undefined) {
    usageError("usage: <dir> and <projectKey> are both required");
  }
  // --harness is REQUIRED on wire (card wire-harness-required-pi-force; owner addition:
  // command symmetry — the same requirement binds apply/profile apply): without it →
  // exit 2 HERE, in arg parsing — before the profile load, any network step (key
  // validation is step 3) or any write. --profile does NOT satisfy it (a profile is not a
  // harness choice); combine --profile <name> --harness <list> instead. An unknown harness
  // already exited 2 in parseHarnessList above, on the same terms.
  if (harnessList === undefined) {
    usageError(
      `wire: --harness is required (valid harnesses: ${HARNESS_IDS.join(", ")}) — pass --harness <list> ` +
        `(${HARNESS_FORMAT_HINT}) and optionally --profile <name> alongside it (the profile alone does not choose a harness). ` +
        `Nothing was written — ${harnessExample("wire")}`,
    );
  }
  // Pi gate: a wire run always delivers roles+skills (step 7 + step 11), so pi named in
  // --harness IS pi delivery — refuse before anything else unless --force confirms the
  // author config.
  if (harnessList?.includes("pi") && !force) refusePiDeliveryWithoutForce("wire");
  return {
    dir,
    projectKey,
    ...(env !== undefined ? { env } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    cleanupLegacy,
    telemetry,
    telemetryLog: telemetryLog.trim(),
    ...(harnessList !== undefined ? { harness: [...new Set(harnessList)] } : {}),
    ...(profileName !== undefined ? { profile: profileName } : {}),
    force,
    ...(skillsScopeFlag !== undefined ? { skillsScope: skillsScopeFlag } : {}),
    ...(baseUrlFlag !== undefined ? { baseUrl: baseUrlFlag } : {}),
  };
}

// True when argv is the safe kit-refresh subcommand (no project/key required).
function isUpdateCommand(argv: string[]): boolean {
  return argv[0] === "update";
}

function isDoctorCommand(argv: string[]): boolean {
  return argv[0] === "doctor";
}

function isApplyCommand(argv: string[]): boolean {
  return argv[0] === "apply";
}

function isStatusCommand(argv: string[]): boolean {
  return argv[0] === "status";
}

// Local diagnostic subcommand (offline; no project/key) — see runLayers below.
function isLayersCommand(argv: string[]): boolean {
  return argv[0] === "layers";
}

// Local role/profile subcommands (offline; no project/key).
function isRolesCommand(argv: string[]): boolean {
  return argv[0] === "roles";
}

function isProfileCommand(argv: string[]): boolean {
  return argv[0] === "profile";
}

function isModelCommand(argv: string[]): boolean {
  return argv[0] === "model";
}

// `catalog pull` (phase 5): clone/update a git atom catalog into the resolver's cache dirs.
function isCatalogCommand(argv: string[]): boolean {
  return argv[0] === "catalog";
}

// doctor — truthfulness gate for each known harness vs the SAME definition apply would compile
// (doctor-gates-wrong-definition): the file cascade base < user < project, resolved through the
// one shared resolver (definition-source.ts's resolveLocalDefinition), exactly like apply.
// Exit codes match apply (WIRE_EXIT): 0 OK; 1 hard (invalid/unreadable definition layer);
// 2 usage; 3 truthfulness policy.
//
// The built-in-vs-live definition drift check that used to live here is GONE, and not because it
// was noisy: there is no longer a second document to drift FROM. The kit's baseline stopped being
// "an offline bootstrap minimum that lags the server" and became the base LAYER every resolve is
// built on (card wire-stops-fetching-definition). A check comparing it against itself would
// report "no drift" forever and mean nothing.
//
// The materialized-skill-vs-template drift check (bug builtin-definition-drifts-no-catchup item 3,
// plus skill-files-clobber-and-apply-skips item 3) stays: skills DO still come from the server's
// workspace identity, so it remains informational and network-gated.
/**
 * The petbox-prose gate for one apply render (petbox-gate.ts): the harness config declares
 * petbox or it does not — registry membership is NOT consulted. A broken config file is
 * logged and contributes no declaration (never a hard failure).
 */
function petboxGateForHarness(
  label: string,
  harness: string,
  opts: { readonly projectDir?: string; readonly homeDir: string },
): boolean {
  const gate = declaresPetboxMcp(harness, opts);
  for (const b of gate.broken) {
    log(`${label}: petbox MCP config unreadable (${b.path}: ${b.message}) — that file declares nothing`);
  }
  return gate.declared;
}

/**
 * Doctor's opencode runtime-file freshness check (card opencode-runtime-hardening-pkg2,
 * items #5/#8): compares the chain + preload runtime files the plugin will actually load for
 * THIS project against what a fresh apply would write now, so a catalog/aliases/roles edit
 * that was never re-applied is visible in doctor instead of at turn time. Informational:
 * every finding is printed (the dangerous directions — a stale file whose chain was unbound,
 * a missing file while a chain still resolves — on stderr), and NO branch touches doctor's
 * exit code.
 *
 * Chains are compared against a SET of expectations, not one: a file written by
 * `apply --profile <name>` holds the profile-extended candidates (a profile's chain:<id>
 * overrides), so the expectation set is "no override" + every local atom profile carrying a
 * chain override + an explicit --profile's own overrides. Drift is reported ONLY when none
 * of them matches. user.json is compared only when selectChainRuntimeFile /
 * selectPreloadRuntimeFile actually selects it for this project.
 */
function doctorRuntimeFilesCheck(
  definition: AgentDefinition,
  roles: RolesFile,
  projectKey: string,
  doctorChainOverrides: Readonly<Record<string, unknown>> | undefined,
): void {
  const home = homedir();
  let layers: readonly AtomLayer[];
  let aliases: ModelAliases;
  try {
    layers = buildAtomLayers({
      definition,
      templatesRoot: join(HERE, "templates"),
      roles,
      project: definition.name,
      homeDir: home,
    });
    aliases = loadModelAliases(home);
  } catch (e) {
    // The chain-resolution section above already reported the unreadable source (and folded it
    // into its hard error); this informational check just skips.
    log(
      `doctor: runtime files — check skipped (chain sources unreadable: ${e instanceof Error ? e.message : String(e)})`,
    );
    return;
  }

  // ---- chain runtime -----------------------------------------------------------------------
  const overrideSets: Array<Readonly<Record<string, unknown>> | undefined> = [undefined];
  for (const listed of listAtomProfiles(home, atomLayerDirs(home))) {
    try {
      const profile = loadAtomProfile(listed.name, home, atomLayerDirs(home));
      if (Object.keys(profile.overrides).some((k) => k.startsWith("chain:"))) overrideSets.push(profile.overrides);
    } catch {
      // A broken local profile is reported loudly by `--profile`; it must not sink doctor's
      // runtime check for the projects that have nothing to do with it.
    }
  }
  if (doctorChainOverrides !== undefined) overrideSets.push(doctorChainOverrides);
  const expectationKeys = new Set<string>();
  let anyChainExpected = false;
  for (const overrides of overrideSets) {
    const expected = buildChainRuntimeFile(resolveChainBindings(roles, "opencode", layers, aliases, overrides));
    if (Object.keys(expected.agents).length > 0) anyChainExpected = true;
    expectationKeys.add(canonicalChainRuntime(expected));
  }

  const chainSelection = selectChainRuntimeFile(projectKey, home);
  if (chainSelection.kind === "unsafe") {
    console.error(
      `doctor: chain runtime — project key ${JSON.stringify(projectKey)} cannot name a runtime file (${chainSelection.reason}); check skipped`,
    );
  } else if (chainSelection.kind === "none") {
    if (anyChainExpected) {
      console.error(
        `doctor: chain runtime — MISSING ${chainRuntimePath(projectKey, home)}: opencode chain bindings resolve for this project ` +
          `but no runtime file exists — run petbox-wire apply`,
      );
    } else {
      log("doctor: chain runtime — none (no opencode chain bindings resolve and no runtime file exists)");
    }
  } else {
    const path = chainSelection.path;
    const loaded = tryLoadChainRuntime(path);
    if (!anyChainExpected) {
      console.error(
        `doctor: chain runtime — STALE ${path}: no opencode chain binding resolves anymore, but the file is still there — ` +
          `run petbox-wire apply (apply removes it)`,
      );
    } else if (loaded === null) {
      console.error(
        `doctor: chain runtime — DRIFT ${path}: the runtime file is unreadable or invalid JSON — ` +
          `catalog/aliases/roles changed since the last apply — run petbox-wire apply`,
      );
    } else if (expectationKeys.has(canonicalChainRuntime(loaded))) {
      log(`doctor: chain runtime — MATCHES ${path}`);
    } else {
      console.error(
        `doctor: chain runtime — DRIFT ${path}: catalog/aliases/roles changed since the last apply — run petbox-wire apply`,
      );
    }
  }

  // ---- preload runtime ---------------------------------------------------------------------
  const preloadSelection = selectPreloadRuntimeFile(projectKey, home);
  if (preloadSelection.kind === "unsafe") {
    console.error(
      `doctor: preload runtime — project key ${JSON.stringify(projectKey)} cannot name a runtime file (${preloadSelection.reason}); check skipped`,
    );
    return;
  }
  // The expectation follows the scope whose file the plugin would actually pick: user.json is
  // written with the user-scope filter (project-scoped ids dropped), never the project list.
  const preloadScope: PreloadRuntimeScope = preloadSelection.kind === "user" ? "user" : "project";
  const expectedPreload = buildPreloadRuntime(definition, preloadScope);
  const preloadExpectedKey = canonicalPreloadRuntime(expectedPreload);
  const anyPreloadExpected = Object.keys(expectedPreload.agents).length > 0;
  if (preloadSelection.kind === "none") {
    if (anyPreloadExpected) {
      console.error(
        `doctor: preload runtime — MISSING ${preloadRuntimePath(projectKey, home)}: roles preload skills for this project ` +
          `but no runtime file exists — run petbox-wire apply`,
      );
    } else {
      log("doctor: preload runtime — none (no role preloads skills and no runtime file exists)");
    }
  } else {
    const path = preloadSelection.path;
    const loaded = tryLoadPreloadRuntime(path);
    if (!anyPreloadExpected) {
      console.error(
        `doctor: preload runtime — STALE ${path}: no role preloads skills anymore, but the file is still there — ` +
          `run petbox-wire apply (apply removes it)`,
      );
    } else if (loaded === null) {
      console.error(
        `doctor: preload runtime — DRIFT ${path}: the runtime file is unreadable or invalid JSON — ` +
          `catalog/aliases/roles changed since the last apply — run petbox-wire apply`,
      );
    } else if (canonicalPreloadRuntime(loaded) === preloadExpectedKey) {
      log(`doctor: preload runtime — MATCHES ${path}`);
    } else {
      console.error(
        `doctor: preload runtime — DRIFT ${path}: catalog/aliases/roles changed since the last apply — run petbox-wire apply`,
      );
    }
  }
}

async function runDoctor(argv: string[]): Promise<void> {
  let offline = false;
  let doctorProfileName: string | undefined;
  let doctorSkillsScopeFlag: SkillsScope | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--offline") offline = true;
    else if (a === "--profile") {
      const v = argv[++i];
      if (!v || v.trim() === "") {
        usageError("doctor: --profile requires an atom profile name (see: petbox-wire profile list)");
      }
      doctorProfileName = v.trim();
    } else if (a.startsWith("--profile=")) {
      const v = a.slice("--profile=".length).trim();
      if (!v) {
        usageError("doctor: --profile requires an atom profile name (see: petbox-wire profile list)");
      }
      doctorProfileName = v;
    } else if (a === "--skills-scope") {
      doctorSkillsScopeFlag = parseSkillsScope(argv[++i], "doctor");
    } else if (a.startsWith("--skills-scope=")) {
      doctorSkillsScopeFlag = parseSkillsScope(a.slice("--skills-scope=".length), "doctor");
    } else if (a === "--harness") {
      usageError("doctor: --harness is not a doctor flag (doctor gates every known harness; use apply --harness to filter delivery)");
    } else {
      usageError(`doctor: unexpected argument: ${a}`);
    }
  }

  let definition: AgentDefinition;
  let local: LocalDefinition;
  try {
    local = resolveLocalDefinition({ root: resolveApplyRoot(process.cwd()).root });
    if (local.errors.length > 0) {
      throw new Error(
        `the definition layer cascade reported ${local.errors.length} error(s):\n` +
          formatDefinitionErrors(local.errors) +
          `\nNothing was gated. Fix the layer files named above, or remove them.`,
      );
    }
    definition = local.definition;
    validateAgentDefinition(definition);
    // Same referential-integrity gate apply applies, on the same resolution (doctor exists to
    // gate the definition apply would compile — doctor-gates-wrong-definition). A doctor that
    // says OK while apply hard-fails on the very next command is worse than no doctor.
    const dangling = findDanglingTargets(definition);
    if (dangling.length > 0) {
      throw new Error(
        `definition "${definition.name}" names ${dangling.length} role(s) it does not define:\n` +
          formatDanglingTargets(dangling),
      );
    }
  } catch (e) {
    console.error(`doctor: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    // exitWith + return, never a hard process.exit() — see wire-exit.ts's header for why
    // (doctor does a SECOND live fetch, the workspace probe, and two sequential fetches in one
    // process is exactly what turned this from a latent risk into a reproducible crash).
    exitWith(WIRE_EXIT.hard);
    return;
  }

  const roles = loadRoles();
  const droppedWithdrawn = takeDroppedWithdrawnBindings();
  if (droppedWithdrawn.count > 0) {
    log(
      `doctor: dropped ${droppedWithdrawn.count} binding(s) for withdrawn harness(es) ` +
        `${droppedWithdrawn.harnesses.join(", ")} — droid/codex/qwen were removed from the wire ` +
        `canon (2026-12-13); the next roles.json save writes the file without them.`,
    );
  }
  const bindingNote = isEmptyRoles(roles)
    ? "local binding: (empty — capability gate only; no model ids to check)"
    : `local binding: activeProfile=${roles.activeProfile} (model ids are gated against each harness)`;

  log(`doctor: definition="${definition.name}" (${definition.roles.length} roles)`);
  log(`doctor: ${formatDefinitionLayersLine(local)}`);
  log("doctor: per-field provenance — which layer supplied each field of each resolved role:");
  log(formatDefinitionProvenance(local));
  log(`doctor: ${bindingNote}`);
  // PetBox-layer gate per harness (petbox-gate.ts): does this project's (or home) harness
  // config declare the petbox MCP server? Broken configs are reported, never hard-failed.
  {
    const doctorRoot = resolveApplyRoot(process.cwd()).root;
    for (const harness of HARNESS_IDS) {
      const gate = declaresPetboxMcp(harness, { projectDir: doctorRoot, homeDir: homedir() });
      log(
        gate.declared
          ? `doctor: petbox-connected ${harness}: yes — ${gate.source}`
          : `doctor: petbox-connected ${harness}: no`,
      );
      for (const b of gate.broken) {
        console.error(`doctor: petbox-connected ${harness}: config unreadable — ${b.path}: ${b.message} (declares nothing)`);
      }
    }
  }

  // Skill-template drift check (bugs: skill-files-clobber-and-apply-skips item 3,
  // builtin-definition-drifts-no-catchup item 3 — the one item both cards' verdicts named as the
  // last thing left undone) — informational only, never gating the exit code: doctor's own
  // gate (the truthfulness pass below) is offline by design, and comparing a materialized skill
  // file against its
  // template needs this project's LIVE workspace for the {{WORKSPACE}} placeholder (the registry
  // never stores it — see skill-files.ts's probeWorkspace), so `--offline`, an unregistered
  // directory, or an unreachable server are all a clean skip, never a failure. Reuses the SAME
  // comparison `status` pillar 4 already had (skill-files.ts's buildSkillReports/formatSkillFile)
  // — never a second diff (see that module's header on this consolidation).
  const { root: skillCheckRoot } = resolveApplyRoot(process.cwd());
  // Third keys.json state (card keys-json-supports-env-var-references item 5): resolveProject's
  // own contract (registry.ts) is "never throws, ONE deliberate exception: UnresolvedEnvRefError"
  // — a reference whose target var is unset right now. For `wire`/hooks that must stay a loud
  // crash on the network path (owner's decision, unchanged). For `doctor` it is a DIAGNOSIS to
  // report and keep going on (registry.ts's inspectKeyStoreEntry header: "must always finish and
  // report rather than crash") — doctor exists to explain a broken state, and dying on it before
  // printing even the per-key section or the wire.log tail is the one thing it must never do
  // (observation doctor-crashes-on-unresolved-envref-before-any-key-report). So this is the ONE
  // call site in doctor allowed to catch it, never letting it reach the top-level .catch.
  let resolvedForSkillCheck: ResolvedProject | null;
  let unresolvedEnvRefIncomplete = false;
  try {
    resolvedForSkillCheck = resolveProject(skillCheckRoot);
  } catch (e) {
    if (!(e instanceof UnresolvedEnvRefError)) throw e;
    console.error(`doctor: keys.json — ${e.message}`);
    resolvedForSkillCheck = null;
    unresolvedEnvRefIncomplete = true;
  }
  // The effective PetBox target for this project (card wire-base-url-param): ONE line in the
  // existing report — the same resolveProject every consumer uses, so what doctor names here
  // is what the hooks/plugin/MCP configs actually point at. Unregistered directories get no
  // line (the skill-check section below already says "not a registered project").
  if (resolvedForSkillCheck) {
    log(
      `doctor: petbox target: ${resolvedForSkillCheck.baseUrl} (project=${resolvedForSkillCheck.project})`,
    );
  }
  // Delivery-component registry with prices (work: wire-apply-granularity). Informational
  // only — never gates the exit code, like every other doctor section. Project/envVar come
  // from the same resolveProject the skill check uses (falling back to the definition name
  // and the derived env-var name when this directory is not registered): they only set the
  // length of two interpolated strings in the protocol/mcp estimates.
  log("doctor: delivery components (apply selects among these via --only/--except):");
  for (const price of componentPrices({
    definition,
    templatesRoot: join(HERE, "templates"),
    project: resolvedForSkillCheck?.project ?? definition.name,
    envVar: resolvedForSkillCheck?.envVar ?? "PETBOX_API_KEY",
    ...(doctorSkillsScopeFlag !== undefined ? { skillsScope: doctorSkillsScopeFlag } : {}),
    agentsUserSourceDir: findAgentsUserLayerSource(homedir())?.dir,
  })) {
    log(`doctor: ${formatComponentLine(price)}`);
  }
  // Atom-profile resolution report (phase 4): `doctor --profile <name>` resolves the named
  // profile against the same layers apply uses and prints the per-atom verdict. Unlike the
  // informational sections above, a missing REQUIRED atom gates doctor's exit (hard, 1) —
  // doctor exists to say whether apply would succeed, and apply refuses on exactly this.
  // A present-but-broken catalog layer throws AtomSourceError → hard failure below, same as a
  // broken definition layer; an absent layer is no opinion and never reaches this catch.
  let doctorAtomHardError = false;
  // Phase 6: preload gate set for the truthfulness loop below — set inside the
  // --profile section when a profile is in play, else undefined (= kit set).
  let doctorDeliveredSkillIds: ReadonlySet<string> | undefined;
  // Effective skillsScope for the surface report below: flag > profile > kit default.
  let doctorSkillsScope: SkillsScope = doctorSkillsScopeFlag ?? "user";
  // Active profile's overrides for the chain gate below (a derived profile's extended
  // chain candidates live there — see profile-derive.ts).
  let doctorChainOverrides: Readonly<Record<string, unknown>> | undefined;
  if (doctorProfileName !== undefined) {
    try {
      const { publicDir: doctorPublicDir, overlayDir: doctorOverlayDir } = atomLayerDirs(homedir());
      const atomProfile = loadAtomProfile(doctorProfileName, homedir(), {
        overlayDir: doctorOverlayDir,
        publicDir: doctorPublicDir,
      });
      doctorChainOverrides = atomProfile.overrides;
      if (doctorSkillsScopeFlag === undefined && atomProfile.atoms.skillsScope !== undefined) {
        doctorSkillsScope = atomProfile.atoms.skillsScope;
      }
      const layers = buildAtomLayers({
        definition,
        templatesRoot: join(HERE, "templates"),
        roles,
        project: resolvedForSkillCheck?.project ?? definition.name,
        envVar: resolvedForSkillCheck?.envVar ?? "PETBOX_API_KEY",
        homeDir: homedir(),
      });
      doctorDeliveredSkillIds = profileDeliveredPreloadSkillIds(atomProfile, layers);
      const resolution = resolveAtomProfile(atomProfile, layers, {
        roles: new Set(definition.roles.map((r) => r.slug)),
        skills: renderableSkillIds(layers),
      });
      for (const line of formatAtomProfileReport(atomProfile, resolution)) {
        log(`doctor: ${line}`);
      }
      for (const diff of bindingPreferenceDiffs(atomProfile, roles)) {
        // Models AND chains: a profile binding is a PREFERENCE either way — never written by
        // apply — and the adopt command is the same `model set` (chain:<id> included).
        console.error(
          `doctor: binding preference ${diff.key}: profile wants '${diff.preference}', roles.json has ` +
            `${diff.current !== null ? `'${diff.current}'` : "(unbound)"} — NOT written by apply; adopt with: ${modelSetHint(diff)}`,
        );
      }
      if (resolution.missingRequired.length > 0) {
        doctorAtomHardError = true;
        console.error(
          `doctor: atom profile "${atomProfile.name}" — ${resolution.missingRequired.length} required atom(s) missing; apply --profile would refuse.`,
        );
      }
    } catch (e) {
      console.error(`doctor: hard failure — ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return;
    }
  }
  // Final skill surfaces per skill (addon point 3): where each kit skill lands under the
  // effective scope — project-scoped skills named as staying project-side even under
  // skillsScope=user.
  log(`doctor: skill surfaces (skillsScope=${doctorSkillsScope}):`);
  for (const spec of PROJECT_SKILLS) {
    log(
      `doctor:   ${describeSkillSurfaces(spec, skillCheckRoot, { scope: doctorSkillsScope, homeDir: homedir(), templatesRoot: join(HERE, "templates") })}`,
    );
  }
  const doctorLeftovers = projectGenericSkillLeftovers(skillCheckRoot);
  if (doctorLeftovers.length > 0) {
    log(
      `doctor: skill leftovers (info, not a failure) — ${doctorLeftovers.length} generic skill cop(y/ies) still in the project tree ` +
        `under skillsScope=${doctorSkillsScope}; apply does not sweep them, remove deliberately: ${doctorLeftovers.join(", ")}`,
    );
  }
  if (offline) {
    log("doctor: skill check skipped (--offline).");
  } else if (unresolvedEnvRefIncomplete) {
    log("doctor: skill check skipped (keys.json reference unresolved — see diagnostic above).");
  } else if (!resolvedForSkillCheck) {
    log(`doctor: skill check skipped (${skillCheckRoot} is not a registered project; run \`wire\` here first).`);
  } else {
    const probe = await probeWorkspace(resolvedForSkillCheck.baseUrl, resolvedForSkillCheck.apiKey);
    if (!probe.ok) {
      // Shared taxonomy + wording (skill-files.ts's describeWorkspaceProbeFailure) — same helper
      // apply's skill refresh below uses, so a real HTTP error (bug:
      // probe-collapses-http-errors-into-network) is never called "network/timeout" here either.
      const reasonText = describeWorkspaceProbeFailure(probe);
      log(`doctor: skill check skipped (${reasonText}).`);
    } else {
      const reports = buildSkillReports(
        skillCheckRoot,
        join(HERE, "templates"),
        resolvedForSkillCheck.project,
        probe.workspace,
        resolvedForSkillCheck.envVar,
        { skillsScope: doctorSkillsScope, homeDir: homedir(), baseUrl: resolvedForSkillCheck.baseUrl },
      );
      // Catalog skills (phase 5, reviewer P2-2): buildSkillReports iterates PROJECT_SKILLS, so a
      // materialized CATALOG skill was invisible to this check — doctor said "every materialized
      // copy matches" while a catalog skill sat stale. Same primitives, compared against the
      // catalog payload apply would write today. A present-but-broken catalog layer cannot be
      // compared at all: named loudly here, never folded into the drift/blocked tallies (the
      // atom-profile section owns the hard verdict on a broken layer).
      try {
        reports.push(
          ...buildCatalogSkillReports(
            skillCheckRoot,
            buildAtomLayers({
              definition,
              templatesRoot: join(HERE, "templates"),
              roles,
              project: resolvedForSkillCheck.project,
              envVar: resolvedForSkillCheck.envVar,
              homeDir: homedir(),
            }),
            resolvedForSkillCheck.project,
            probe.workspace,
            resolvedForSkillCheck.envVar,
            { skillsScope: doctorSkillsScope, homeDir: homedir(), baseUrl: resolvedForSkillCheck.baseUrl },
          ),
        );
      } catch (e) {
        console.error(
          `doctor: catalog skill check — a catalog layer could not be read, so catalog skills were not compared: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      // Foreign (BLOCKED) and drifted are different defects with different remedies — name them
      // separately, never fold them into one "mismatch" count (task requirement).
      const blocked = reports.filter((r) => r.state === "foreign");
      const drifted = reports.filter((r) => r.state === "ours" && r.matchesTemplate === false);
      if (blocked.length === 0 && drifted.length === 0) {
        log("doctor: skill files — every materialized copy matches its current template, no foreign files.");
      } else {
        if (blocked.length > 0) {
          console.error(`doctor: skill files — ${blocked.length} foreign (BLOCKED) file(s), not ours to fix:`);
          for (const r of blocked) console.error(`  - ${formatSkillFile(r)}`);
        }
        if (drifted.length > 0) {
          console.error(`doctor: skill files — ${drifted.length} file(s) drifted from the current template (run \`petbox-wire apply --harness <list>\` to refresh):`);
          for (const r of drifted) console.error(`  - ${formatSkillFile(r)}`);
        }
      }
    }
  }

  // npm-wire tag drift (task kit-version-lands-everywhere-and-sweeps item 3): a merge to `main`
  // does NOT publish the kit — only a pushed `npm-wire` tag does (.github/workflows/ci.yml). That
  // gap used to be silent: nothing told an operator main had moved on without the tag following.
  // Best-effort/skip-by-default (npm-wire-drift.ts) — only fires when this cwd is a git checkout
  // with a local `main` ref AND the npm registry answers; every other machine gets a clean skip,
  // never a failure, never touching the exit code (informational, like every other doctor drift
  // check). Never gated on the skill/banner checks' `resolvedForSkillCheck` — this one needs no
  // registered project, only local git + a public network call.
  if (offline) {
    log("doctor: npm-wire tag check skipped (--offline).");
  } else {
    const npmDrift = await checkNpmWireDrift(process.cwd());
    if (npmDrift.status === "ahead" || npmDrift.status === "diverged") {
      console.error(`doctor: ${formatNpmWireDrift(npmDrift)}`);
    } else {
      log(`doctor: ${formatNpmWireDrift(npmDrift)}`);
    }
  }

  // Session-banner budget check (card canon-write-gate-banner-budget) — informational only, same
  // skip taxonomy as the drift checks above (--offline / unregistered project / unreachable
  // server all degrade to a named skip, never a failure, never touching the exit code). Runs the
  // SAME assembly SessionStart actually ships (status.ts's computeBannerBudgetLegs: buildProtocol
  // + fetchCanonBlock + assembleSessionBanner against SESSION_BANNER_BUDGET_BYTES), for both
  // `source` values a real session can start with — never a hardcoded canon-size threshold (see
  // that module's doc comment on why one measurably rejects healthy canon on a bad protocol day).
  if (offline) {
    log("doctor: banner-budget check skipped (--offline).");
  } else if (unresolvedEnvRefIncomplete) {
    log("doctor: banner-budget check skipped (keys.json reference unresolved — see diagnostic above).");
  } else if (!resolvedForSkillCheck) {
    log(
      `doctor: banner-budget check skipped (${skillCheckRoot} is not a registered project; run \`wire\` here first).`,
    );
  } else {
    const bannerResult = await bannerBudgetLegsOrUnreachable(resolvedForSkillCheck, definition);
    if (!bannerResult.ok) {
      log("doctor: banner-budget check skipped (server did not answer GET /api/memory/{project}/canon).");
    } else {
      const warnThresholdBytes = bannerBudgetWarnThresholdBytes();
      const thin = bannerResult.legs.filter((leg) => leg.marginBytes < warnThresholdBytes);
      const warnPercent = Math.round(BANNER_BUDGET_WARN_FRACTION * 100);
      if (thin.length === 0) {
        log(
          `doctor: banner budget — every source keeps at least ${warnPercent}% margin ` +
            `(${warnThresholdBytes}B) against the ${SESSION_BANNER_BUDGET_BYTES}B session banner budget.`,
        );
      } else {
        console.error(
          `doctor: banner budget — ${thin.length} of ${bannerResult.legs.length} source(s) below the ` +
            `${warnPercent}% margin threshold (${warnThresholdBytes}B):`,
        );
        for (const leg of thin) console.error(`  - ${formatBannerBudgetLeg(leg)}`);
      }
    }
  }

  // Class-Б trace tail (bug: wire-silent-failures-invisible) — informational only, never gates
  // the exit code, same spirit as the drift check above: doctor is offline by design, and most
  // machines will NEVER trip a Class-Б event, so an absent/empty wire.log is not a failure, just
  // "nothing has silently broken yet". This is the one place an operator can see the corrupt
  // roles.json / corrupt registry / broken definition layer / scope-refused fetch events that hooks and
  // best-effort code paths were told to log but not necessarily print loudly.
  const wireLogTail = readWireLogTail(10);
  if (wireLogTail.length === 0) {
    log(`doctor: wire.log — no recorded silent-failure traces (${wireLogPath()}).`);
  } else {
    log(`doctor: wire.log — ${wireLogTail.length} most recent trace line(s) (${wireLogPath()}):`);
    for (const line of wireLogTail) log(`  ${line}`);
  }

  // keys.json vs environment drift (card keys-json-doctor-drift-check): local-only, no network —
  // runs unconditionally, --offline included. Bypasses resolveProject's env-first fallback (see
  // registry.ts's comment on detectKeysStoreDrift) so a healthy `doctor` actually proves the FILE
  // is in sync — not just that THIS process's env resolved fine, which is all the old truthfulness
  // loop below ever checked. Silent when nothing has drifted: a positive "in sync" line would be
  // noise on every wired machine on every run, whether or not any project's key ever changed —
  // never gates the exit code, same taxonomy as every other doctor drift check above. Auto-syncs
  // whatever it found stale (requirement: apply AND doctor refresh the file now, not only `wire`),
  // so the same key does not keep re-warning on every later run.
  const keyDrifts = detectKeysStoreDrift();
  if (keyDrifts.length > 0) {
    console.error(
      `doctor: keys.json — ${keyDrifts.length} key(s) were out of sync with the environment ` +
        `(values never printed; comparison is by hash only; now auto-synced from the environment):`,
    );
    for (const d of keyDrifts) console.error(`  - ${formatKeyDrift(d)}`);
    syncKeysStoreFromEnv();
  }

  // pi target caveats (card C): printed BEFORE the truthfulness loop so "pi — OK" can
  // never be read as "pi works out of the box" — without the author config it does not.
  logPiTargetWarnings("doctor");

  let hadTruthfulnessBlock = false;
  for (const harness of HARNESS_IDS) {
    // Same gate apply uses: capabilities + the LOCAL model binding for this harness, so a
    // roles.json holding an id this harness cannot resolve fails here too (not at runtime).
    // Phase 6 P2 (doctor side): doctor diagnoses what is on disk NOW — a preload skill
    // counts as delivered only when its SKILL.md is physically materialized in this
    // project (a previous apply may have put it there), intersected with the
    // deliverable universe (the --profile selection, else the kit). Absent on disk =
    // missing, even though a future online apply could deliver it.
    const violations = checkTruthfulness(
      definition,
      harness,
      resolveAgentRoles(roles, harness),
      diskMaterializedSkillIds(skillCheckRoot, doctorDeliveredSkillIds ?? kitDeliveredSkillIds(), { homeDir: homedir() }),
      {
        preloadMissingDetail:
          "Doctor counts a preload skill as delivered only when its SKILL.md is materialized on " +
          "disk in this project (a previous apply may have delivered it); apply is stricter and " +
          "requires this run's own skills step to deliver it.",
      },
    );
    if (violations.length === 0) {
      log(`doctor: ${harness} — OK`);
    } else {
      hadTruthfulnessBlock = true;
      console.error(`doctor: ${harness} — ${violations.length} violation(s):`);
      console.error(formatViolations(violations));
    }
  }

  // unintendedIncomplete: an unresolved keys.json reference is neither `--offline` nor an
  // unregistered project (the two skips the wire-exit.ts taxonomy names as staying 0) — it
  // stopped the skill/banner-budget checks from running for a reason outside anything the user
  // asked doctor to skip, which is exactly what WIRE_EXIT.incomplete (4) is for. It still ranks
  // below a truthfulness block in classifyApplyExit's priority (hard > truthfulness > incomplete
  // > ok), so a harness violation is never masked by this.
  // Chain bindings (phase 7): every roles.json `chain:<id>` binding must resolve to at
  // least one candidate for its harness (chain atom present in some layer + alias
  // mapped) — else it is missing-required and doctor hard-fails, exactly like a missing
  // required atom above. Partial chains (some aliases unmapped) are reported per skipped
  // candidate and still render their first resolved candidate at apply.
  try {
    const chainLayers = buildAtomLayers({
      definition,
      templatesRoot: join(HERE, "templates"),
      roles,
      project: definition.name,
      homeDir: homedir(),
    });
    const chainAliases = loadModelAliases(homedir());
    for (const harness of HARNESS_IDS) {
      if (harness === "pi") {
        // Chain runtime delivery is opencode-only; a pi chain: binding is pi-local
        // (virtual router models) and assessed by the pi config, not this gate.
        log("doctor: pi — chain bindings not gated here (chain runtime is opencode-only; pi models are pi-local)");
        continue;
      }
      const chainRes = resolveChainBindings(roles, harness, chainLayers, chainAliases, doctorChainOverrides);
      for (const report of chainRes.reports) {
        for (const line of formatChainBindingReport(report)) {
          if (report.status === "resolved" || report.status === "partial") log(`doctor: ${line}`);
          else console.error(`doctor: ${line}`);
        }
      }
      // Retry-budget notice (card opencode-runtime-hardening-pkg2 #8): informational only, and
      // opencode-only — claude-code renders the first candidate and has NO runtime fallback,
      // so opencode's retry budget says nothing about it. The runtime file is NOT truncated to
      // fit the budget; the owner gets the fact and decides. One line per chain id, not per role.
      if (harness === "opencode") {
        const reportedBudgets = new Set<string>();
        for (const report of chainRes.reports) {
          const candidates = report.resolution.resolved.length;
          if (candidates <= OPENCODE_RETRY_BUDGET || reportedBudgets.has(report.chainId)) continue;
          reportedBudgets.add(report.chainId);
          log(
            `doctor: chain '${report.chainId}' has ${candidates} candidates — opencode's per-request retry budget ` +
              `(${OPENCODE_RETRY_BUDGET}, not configurable in 2.5.1) will not reach the tail in one turn; ` +
              `the next user turn restarts at chain[0]`,
          );
        }
      }
      if (chainRes.missingRequired.length > 0) doctorAtomHardError = true;
    }
  } catch (e) {
    doctorAtomHardError = true;
    console.error(
      `doctor: chain resolution — a chain source (atom layer / model-aliases.json) could not be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  // Runtime-file freshness (card opencode-runtime-hardening-pkg2 #5): compares the opencode
  // chain/preload runtime files the plugin loads for THIS project with what a fresh apply would
  // write. Informational — every finding is printed, none of it changes the exit code below.
  // Needs a resolved project key: the runtime files are per project, and without one there is no
  // file this run could honestly hold a project to.
  if (resolvedForSkillCheck) {
    doctorRuntimeFilesCheck(definition, roles, resolvedForSkillCheck.project, doctorChainOverrides);
  } else {
    log(
      `doctor: runtime files — check skipped (${skillCheckRoot} is not a registered project; run \`wire\` here first).`,
    );
  }

  const code = classifyApplyExit({
    hardError: doctorAtomHardError,
    hadTruthfulnessBlock,
    unintendedIncomplete: unresolvedEnvRefIncomplete,
  });
  if (code === WIRE_EXIT.ok) {
    log("doctor: all known harnesses OK.");
    // Exit cleanly instead of tearing the process down mid-close (bug surfaced by this task's
    // skill-drift check): doctor can make TWO sequential live fetches in one run (the definition
    // fetch above, then the workspace probe) — a hard process.exit() right after races Windows'
    // async-handle teardown for whichever socket is still closing
    // (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c` — reproduced on
    // this machine against the real server, not merely a local test fixture: `Connection: close`
    // guarantees no keep-alive socket lingers, but does not make its OS-level teardown
    // instantaneous). exitWith (wire-exit.ts) is the one sanctioned spelling of that fix.
    exitWith(WIRE_EXIT.ok);
    return;
  }
  if (code === WIRE_EXIT.hard) {
    console.error(
      `doctor: FAILED — the atom profile named via --profile does not resolve (a required atom is ` +
        `missing, or a catalog layer is broken — see above) (exit ${WIRE_EXIT.hard}).`,
    );
    exitWith(WIRE_EXIT.hard);
    return;
  }
  if (code === WIRE_EXIT.truthfulness) {
    console.error(
      `doctor: FAILED — a role requires a capability a harness does not declare, or is bound to a ` +
        `model a harness cannot resolve (exit ${WIRE_EXIT.truthfulness}).`,
    );
    exitWith(WIRE_EXIT.truthfulness);
    return;
  }
  console.error(
    `doctor: INCOMPLETE — keys.json holds an unresolved env-var reference, so the skill and ` +
      `banner-budget checks above did not run (exit ${WIRE_EXIT.incomplete}); every other section ` +
      `still finished. Set the missing environment variable named above and rerun.`,
  );
  exitWith(WIRE_EXIT.incomplete);
}

// Result of one apply compile pass — a plain data record so a caller can decide what to do
// with it (exit with the code, or just log and continue — see performApply below).
type ApplyRunResult = {
  readonly code: number;
  /**
   * Every outcome this pass produced, folded from the SAME ledger the log lines were rendered
   * from (apply-ledger.ts). Replaces the old `written` field, which counted ROLE writes only and
   * was read everywhere as "files": a project where apply wrote twelve skill files and no role
   * files reported "unchanged — no changes" (observation apply-all-summary-undercounts-writes).
   * Renamed rather than repaired so no caller can keep the old meaning by accident.
   */
  readonly summary: ApplySummary;
  readonly writtenHarnesses: readonly string[];
  readonly partialHarnesses: readonly string[];
  readonly blockedHarnesses: readonly string[];
  readonly hardError: boolean;
};

// apply's core — compile per-harness artifacts (distinct from update kit-copy). Never calls
// process.exit: the `apply` subcommand (runApply, below) exits with the returned code; full
// wire's step 11 logs the result and keeps going regardless — a compile failure there must not
// abort a wiring run that already validated the key and wrote every other file (see this file's
// top doc comment on step 11 / fresh-wire-roster-unusable).
// Definition source: server fetch when registry resolves cwd; else offline default.
//
// Per role × harness (definition-truthfulness + wiring-startup-symmetry):
//   - dirty roles → skip + report (never silent); clean roles still written
// Result codes (see WIRE_EXIT / classifyApplyExit):
//   0 — full success: every known harness wrote all its roles, no skips
//   1 — hard failure: invalid definition / unexpected throw, or a clobber refusal
//   3 — truthfulness: policy blocked some roles/harnesses (partial write possible)
//   4 — incomplete: a requested step was skipped for a reason the user did not ask for (the
//       workspace probe failed) — an INTENTIONAL skip (--offline, unregistered dir) stays 0
// Best-effort workspace lookup for apply's skill refresh below (bug:
// skill-files-clobber-and-apply-skips). UNLIKE validateKey (the full-wire path, step 3b), a
// failure here must NEVER abort apply — skills are secondary to the agent artifacts apply exists
// to write. probeWorkspace (skill-files.ts) returns a discriminated `ok:false` on ANY failure —
// the caller then skips the skill refresh rather than inventing a workspace apply was never given
// (same "never a hardcoded default" rule as wire-identity.ts) — but distinguishes WHY
// (wire-silent-failures-invisible): a 401/403 (key lacks the scope /api/auth/validate needs) is
// not the same problem as a genuine network/timeout failure, and neither is the same as a 200
// that simply omits `workspace` (older server). doctor's skill-drift check (below) shares this
// SAME probe — moved out of this file so it stopped being a second ~12-line copy alongside
// status.ts's own (see skill-files.ts's header on that dedup).

/**
 * Delivered skill ids for the phase-6 preload gate under an atom profile: exactly the
 * skills THIS apply delivers — the profile's selected kit skills plus its selected
 * materializable catalog skills. A profile with no `atoms.skills` selection delivers
 * the full kit set (and materializes no catalog skills — the skills step above only
 * materializes catalog skills under an explicit selection), so the gate set is the kit.
 */
function profileDeliveredPreloadSkillIds(
  profile: AtomProfile,
  layers: readonly AtomLayer[],
): ReadonlySet<string> {
  const wanted = profile.atoms.skills;
  if (wanted === undefined) return new Set(PROJECT_SKILLS.map((s) => s.dir));
  const wantedSet = new Set(wanted);
  const ids = new Set<string>();
  for (const spec of PROJECT_SKILLS) if (wantedSet.has(spec.dir)) ids.add(spec.dir);
  for (const mat of catalogSkillMaterializations(layers, wantedSet)) ids.add(mat.id);
  return ids;
}

/**
 * Preload render context for one apply pass (phase 6): templates root + substitution
 * values, plus — only under a profile WITH a skills selection — the atom layers (for
 * catalog bodies) and the profile-filtered delivered set. Without a profile the
 * delivered set stays the kit's, which is also what a no-profile apply delivers.
 */
function preloadContextForApply(opts: {
  readonly atomProfile?: AtomProfile | undefined;
  readonly definition: AgentDefinition;
  readonly roles: RolesFile;
  readonly project?: string | undefined;
  readonly workspace?: string | undefined;
  readonly envVar?: string | undefined;
  /** Resolved PetBox base URL for {{BASE_URL}} (card wire-base-url-param); absent = default. */
  readonly baseUrl?: string | undefined;
  readonly skillsStepSkippedReason?: string | undefined;
}): PreloadRenderContext {
  const base: PreloadRenderContext = {
    templatesRoot: join(HERE, "templates"),
    // Unresolved project stays undefined (phase 6 P2) — never "": in the pricing
    // source a body carrying {{PROJECT}} must fail loudly instead of baking in an
    // empty name (review P2 D2: bodies render only for pricing now, never at apply).
    project: opts.project,
    skillsStepSkippedReason: opts.skillsStepSkippedReason,
    workspace: opts.workspace,
    envVar: opts.envVar ?? "PETBOX_API_KEY",
    baseUrl: opts.baseUrl,
  };
  if (opts.atomProfile === undefined || opts.atomProfile.atoms.skills === undefined) return base;
  const layers = buildAtomLayers({
    definition: opts.definition,
    templatesRoot: join(HERE, "templates"),
    roles: opts.roles,
    project: opts.project ?? opts.definition.name,
    envVar: opts.envVar ?? "PETBOX_API_KEY",
    homeDir: homedir(),
  });
  return {
    ...base,
    layers,
    deliveredSkillIds: profileDeliveredPreloadSkillIds(opts.atomProfile, layers),
  };
}

/**
 * Atom-profile gate for one apply pass (work: wire-atoms-profiles, phase 4). Runs INSIDE the
 * caller's resolve try — BEFORE the first artifact is touched — so its throw lands in the same
 * hard-failure catch as a broken definition layer: exit 1, nothing written by this pass.
 * Resolves the profile against the precedence-ordered layers (atoms.ts), prints the per-atom
 * report, warns on missing-optional atoms and on binding-preference divergences (reported with
 * the exact `model set` command, NEVER written — roles.json stays the machine truth), then
 * returns the profile-FILTERED definition. The dangling-target gate runs on the FULL definition
 * before this; a selected role whose spawn/escalation target the profile excluded renders its
 * (now dangling) prose and gets a warning line here — the operator chose that selection.
 * Deselected roles fall out of the orphan sweep too (sweep runs against the returned
 * definition), so a profile apply is a desired-state render for role artifacts; roles.json
 * bindings for deselected roles are untouched either way.
 */
function applyAtomProfileGate(opts: {
  readonly label: string;
  readonly profile: AtomProfile;
  readonly definition: AgentDefinition;
  readonly rolesData: RolesFile;
}): AgentDefinition {
  const layers: AtomLayer[] = buildAtomLayers({
    definition: opts.definition,
    templatesRoot: join(HERE, "templates"),
    roles: opts.rolesData,
    project: opts.definition.name,
    homeDir: homedir(),
  });
  const resolution = resolveAtomProfile(opts.profile, layers, {
    roles: new Set(opts.definition.roles.map((r) => r.slug)),
    skills: renderableSkillIds(layers),
  });
  for (const line of formatAtomProfileReport(opts.profile, resolution)) {
    log(`${opts.label}: ${line}`);
  }
  for (const miss of resolution.missingOptional) {
    console.error(
      `${opts.label}: warn — optional atom ${miss.kind}:${miss.id} is missing (${miss.note ?? "present in no layer"}); continuing.`,
    );
  }
  for (const diff of bindingPreferenceDiffs(opts.profile, opts.rolesData)) {
    if (diff.kind === "chain") {
      // Chain execution exists (opencode chain runtime) — what does NOT happen is apply writing
      // roles.json from a profile preference, chain or model alike: roles.json stays the machine
      // truth and adopting a preference is the operator's `model set` (which takes chain:<id>
      // natively, for the primary agent (`orchestrator@opencode`) exactly like for any worker).
      // Until that runs the preference is RECORDED ONLY, so say so and name the command.
      console.error(
        `${opts.label}: binding preference ${diff.key}: profile wants '${diff.preference}', roles.json has ` +
          `${diff.current !== null ? `'${diff.current}'` : "(unbound)"} — NOT written (roles.json stays the ` +
          `machine truth). Adopt it with: ${modelSetHint(diff)}`,
      );
    } else {
      console.error(
        `${opts.label}: binding preference ${diff.key}: profile wants '${diff.preference}', roles.json has ` +
          `${diff.current !== null ? `'${diff.current}'` : "(unbound)"} — NOT written (roles.json stays the ` +
          `machine truth). Adopt it with: ${modelSetHint(diff)}`,
      );
    }
  }
  if (resolution.missingRequired.length > 0) {
    throw new Error(
      `atom profile "${opts.profile.name}": ${resolution.missingRequired.length} required atom(s) missing:\n` +
        resolution.missingRequired.map((r) => `  - ${r.kind}:${r.id} — ${r.note ?? "missing"}`).join("\n") +
        `\nNothing was written by this pass (${opts.label}). Fix the profile or supply the atom in a catalog layer.`,
    );
  }
  const wanted = opts.profile.atoms.roles;
  if (wanted === undefined) return opts.definition;
  const wantedSet = new Set(wanted);
  for (const role of opts.definition.roles) {
    if (!wantedSet.has(role.slug)) continue;
    const targets = [...(role.spawn?.allowedRoles ?? []), ...(role.escalation?.targets ?? [])];
    const excluded = targets.filter((t) => !wantedSet.has(t));
    if (excluded.length > 0) {
      console.error(
        `${opts.label}: warn — role ${role.slug} references ${excluded.map((t) => `'${t}'`).join(", ")} ` +
          `which profile "${opts.profile.name}" does not select; its rendered prose will name a role this apply does not deliver.`,
      );
    }
  }
  return {
    ...opts.definition,
    roles: opts.definition.roles.filter((r) => wantedSet.has(r.slug)),
  };
}

async function performApply(opts: {
  offline: boolean;
  label: string;
  /** Directory apply resolves/writes against. Defaults to process.cwd() — the single-project
   * `apply`/`wire` path. `apply --all` (runApplyAll below) passes each registry entry's own
   * directory here instead, so a registry sweep never depends on this process's cwd. */
  cwd?: string;
  /** Compute and print every outcome WITHOUT writing/deleting anything (task:
   * kit-version-lands-everywhere-and-sweeps item 2's "show what would be done first" gate for a
   * registry-wide sweep across OTHER people's project directories). Flows into writeArtifact,
   * removeOwnedArtifact/cleanupLegacyArtifact, sweepOrphanArtifacts and writeSkillFiles — the
   * same primitives the real write path uses, so a preview and a real run can never disagree.
   * Defaults to false; every existing single-project caller is unaffected. */
  dryRun?: boolean;
  /**
   * WHERE role artifacts go (card: normalize-all-environments-to-default item 1). "project" is
   * the historical behavior, unchanged. "user" means the roles were already rendered ONCE into
   * the harness profiles by applyUserRoles — so this pass renders NO roles here and instead
   * sweeps the project's own copies, which are now duplicates that can only drift.
   * Skills are unaffected by this axis: their bodies carry {{PROJECT}} substitution, so they are
   * per-project by construction (skill-files.ts).
   */
  roleScope?: RoleScope;
  /** `--adopt` paths. Defaults to the empty set — no path is ever adoptable unless named. */
  adopt?: AdoptSet;
  /**
   * Delivery components this pass delivers (delivery-components.ts). Defaults to
   * APPLY_DEFAULT_COMPONENTS (roles+skills+gitignore) — exactly today's apply, so every
   * existing caller (wire step 11, hooks) is unaffected. `protocol` is NOT delivered here
   * even when selected: it is a machine-global step run once by runApply, never per project.
   */
  components?: ReadonlySet<DeliveryComponentId>;
  /**
   * Atom profile (phase 4, atom-profile.ts). When present, the pass resolves it after the
   * definition load (applyAtomProfileGate): a missing required atom refuses the pass before
   * any write; roles/skills are filtered to the profile's selection inside their components.
   * Absent = today's unfiltered apply, byte-for-byte.
   */
  atomProfile?: AtomProfile;
  /** `--harness` delivery filter: roles/skills/mcp deliver ONLY these harnesses.
   * Absent = every known harness (HARNESS_IDS), the historical apply. */
  harnesses?: readonly HarnessId[];
  /** `--skills-scope` override; absent = the atom profile's skillsScope, else "user". */
  skillsScope?: SkillsScope;
}): Promise<ApplyRunResult> {
  const cwd = opts.cwd ?? process.cwd();
  const dryRun = opts.dryRun ?? false;
  const roleScope = opts.roleScope ?? "project";
  const adopt = opts.adopt ?? NO_ADOPT;
  const effectiveHarnesses: readonly HarnessId[] = opts.harnesses ?? HARNESS_IDS;
  const effectiveSkillsScope: SkillsScope =
    opts.skillsScope ?? opts.atomProfile?.atoms.skillsScope ?? "user";
  const selectedComponents: ReadonlySet<DeliveryComponentId> =
    opts.components ?? new Set(APPLY_DEFAULT_COMPONENTS);
  const ledger = createLedger();
  // Every outcome goes through here: recorded first, THEN rendered from the recorded action.
  // There is deliberately no way to print an outcome line without counting it (apply-ledger.ts).
  const emit = (action: ApplyAction): void => {
    ledger.record(action);
    const rendered = formatAction(opts.label, action, dryRun);
    if (rendered.stderr) console.error(rendered.text);
    else log(rendered.text);
  };
  const { root, via } = resolveApplyRoot(cwd);
  // SCATTER GUARD (card: wire-apply-guard-registered-dir, second scenario). `via === "cwd"` means
  // resolveApplyRoot found NO git working tree and fell back to "wherever this process happened to
  // be started" — it is a fallback, not an answer. Under roleScope=project that fallback is the
  // instruction to render 5 roles × 3 harness layouts into that directory, so a friend who ran
  // `petbox-wire apply` from their home directory (or a downloads folder, or a shell that had not
  // cd'd anywhere) got 15 files scattered where nothing will ever maintain them — and one of the
  // three trees, `~/.opencode/agent`, is not even a path any harness reads any more.
  //
  // The distinction that makes this safe is `via` itself, and it is exactly the right axis:
  //   - via="git" — a real checkout, including a FRESH CLONE that is not registered yet. That
  //     case is documented, intentional and unchanged: root = the clone's top, skills are skipped
  //     with "run `wire` here first", exit 0 (apply-skills-skip.test.ts). Never refused here.
  //   - via="cwd" — there is no project. Refuse rather than guess one.
  // NOT keyed on the registry: HOME could be a registered prefix and the scatter would be just as
  // wrong, so "is this path in ~/.petbox/projects.json" answers a different question entirely.
  //
  // roleScope=user is untouched by this: it renders into the harness profiles and needs no project
  // at all, which is precisely why it is the hint below.
  if (roleScope === "project" && via === "cwd" && selectedComponents.has("roles")) {
    console.error(
      `${opts.label}: REFUSED — ${root} is not a git working tree, so it is not a project; apply ` +
        `fell back to the current directory only because it had nothing better. Rendering ` +
        `roleScope=project here would scatter ${effectiveHarnesses.length} harness layouts of role files ` +
        `into a directory nothing maintains. Nothing was written by this step (${opts.label}).\n` +
        `  To install the roles for this MACHINE (they belong in the harness profiles, not in a ` +
        `directory): petbox-wire apply --roles=user\n` +
        `  To wire a PROJECT: run this from inside its checkout (any directory under its git ` +
        `working tree will do).`,
    );
    return {
      code: WIRE_EXIT.hard,
      summary: summarize(ledger.actions),
      writtenHarnesses: [],
      partialHarnesses: [],
      blockedHarnesses: [],
      hardError: true,
    };
  }
  let definition: AgentDefinition;
  let local: LocalDefinition;
  let rolesData: RolesFile;
  try {
    // The ONE resolve path: base < user < project, from files, no network anywhere on it
    // (definition-source.ts). A PRESENT-but-unreadable layer throws LayerSourceError here — with
    // the absolute path and the parser's own position already in its message — and lands in the
    // catch below BEFORE the first artifact is touched, which is the whole contract of
    // broken-layer-fails-loudly for a BUILD command. A layer directory that is simply absent is
    // not an error and is never mentioned as one.
    local = resolveLocalDefinition({ root });
    if (local.errors.length > 0) {
      throw new Error(
        `the definition layer cascade reported ${local.errors.length} error(s):\n` +
          formatDefinitionErrors(local.errors) +
          `\nNothing was written by this step (${opts.label}). Fix the layer files named above, or remove them.`,
      );
    }
    definition = local.definition;
    validateAgentDefinition(definition);
    // Referential integrity of what we are about to RENDER (bug:
    // artifact-integrity-dangling-and-orphans, spec definition-truthfulness). A role whose
    // artifact names a spawn/escalation target that is not in this definition would ship an
    // instruction to use a `subagent_type` that does not exist on disk. That is a refusal, not
    // a warning: a partially-written set of artifacts where one of them lies is worse than no
    // write at all, so this runs BEFORE the first file is touched.
    const dangling = findDanglingTargets(definition);
    if (dangling.length > 0) {
      throw new Error(
        `definition "${definition.name}" names ${dangling.length} role(s) it does not define:\n` +
          formatDanglingTargets(dangling) +
          `\nNothing was written by this step (${opts.label}). Fix the definition (add the role, or drop the reference).`,
      );
    }
    // strict: a corrupt roles.json must hard-fail apply, not silently compile as "no bindings"
    // (wire-silent-failures-invisible — the 2026-07-12 "worker rides on Opus" incident shape).
    rolesData = loadRoles(homedir(), { strict: true });
    if (opts.atomProfile !== undefined) {
      definition = applyAtomProfileGate({
        label: opts.label,
        profile: opts.atomProfile,
        definition,
        rolesData,
      });
    }
  } catch (e) {
    console.error(`${opts.label}: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    return {
      code: WIRE_EXIT.hard,
      summary: summarize(ledger.actions),
      writtenHarnesses: [],
      partialHarnesses: [],
      blockedHarnesses: [],
      hardError: true,
    };
  }

  log(`${opts.label}: root=${root} (via ${via})`);
  // The grep-able lines naming WHICH layers this run compiled and, per role and field, which one
  // supplied it. D18 makes this load-bearing, not cosmetic: stage 2's confirmation is "apply ran
  // on all three harnesses WITHOUT going to the server for the definition", and that is
  // unprovable unless apply states its own resolution path in its own output. A source= label
  // ("server"/"lkg"/"default") cannot state it — there is no single source any more, only an
  // ordered set of layers, and the interesting fact is which of them won each field.
  log(
    `${opts.label}: definition="${definition.name}" ${formatDefinitionLayersLine(local)}, ` +
      `harnesses=${effectiveHarnesses.join(",")}`,
  );
  log(`${opts.label}: per-field provenance — which layer supplied each field of each resolved role:`);
  log(formatDefinitionProvenance(local));
  log(
    `${opts.label}: components=[${DELIVERY_COMPONENT_IDS.filter((id) => selectedComponents.has(id)).join(",")}]` +
      ` (defaults: ${APPLY_DEFAULT_COMPONENTS.join(",")}; protocol/mcp are opt-in via --only)` +
      ` skillsScope=${effectiveSkillsScope}`,
  );
  if (
    effectiveHarnesses.includes("pi") &&
    (selectedComponents.has("roles") || selectedComponents.has("skills"))
  ) {
    logPiTargetWarnings(opts.label);
  }

  // Orphan sweep (bug: artifact-integrity-dangling-and-orphans) — UNCONDITIONAL, matching the
  // user-scope path (applyUserRoles) that always swept.
  //
  // It used to be gated on `source === "server"`, and that gate was right for what it guarded: a
  // degraded network resolve (an LKG replica, or the kit baseline after a blip or a 404)
  // legitimately holds FEWER roles than the project really has, and sweeping against it would
  // delete live roles' artifacts because a socket hiccuped. There is no such resolve left. The
  // cascade is built from local files that either read or hard-refuse the whole run above, so
  // "this definition might be an accidental subset" is no longer a state the code can be in —
  // and leaving the gate would have silently disabled the sweep forever, since its condition
  // became permanently false the moment the server path went away.

  const writtenHarnesses: string[] = [];
  const partialHarnesses: string[] = [];
  const blockedHarnesses: string[] = [];
  // Per-harness WHY for the `result ...` line (card wire-offline-preload-block): the
  // multi-line formatApplyBlocked report goes to stderr above, but the single result line an
  // operator/automation greps first used to name only the blocked harnesses. Collected from
  // the SAME plan.violations / chain-resolution outcome that blocked the harness, and printed
  // as `blocked-reasons=[<harness>: <reason>; ...]` on that line.
  const blockedReasons = new Map<string, string[]>();
  const addBlockedReason = (harness: string, reason: string): void => {
    const list = blockedReasons.get(harness) ?? [];
    if (!list.includes(reason)) list.push(reason);
    blockedReasons.set(harness, list);
  };
  // Any writeArtifact refusal (bug: apply-clobbers-user-agent-files) — a real file that is not
  // ours sat where we needed to write. Distinct from the truthfulness gate: it can happen even
  // when every role is capability/model-clean, so it needs its own signal into the exit code.
  let clobberBlocked = false;
  // Chain-runtime refusal for a REGISTERED project (unsafe key, or the reserved `user`
  // key on the project path — writeChainRuntimeFile): the run rendered its roles but
  // could not deliver the chain fallback, an UNINTENDED incompleteness that folds into
  // unintendedIncomplete below (exit 4, mcp-skip precedent). The null-key branch (no
  // resolved project) stays an intentional skip and never sets this.
  let chainRuntimeIncomplete = false;
  // Same classification for the preload runtime (card opencode-preload-context-hook):
  // a REGISTERED project's refused key folds into unintendedIncomplete (exit 4) exactly
  // like the chain runtime; the null-key branch stays an intentional skip.
  let preloadRuntimeIncomplete = false;

  // ---- roles --------------------------------------------------------------------------------
  // Under roleScope "user" the roles were already rendered ONCE into the harness profiles
  // (applyUserRoles, called by the caller before this sweep) — so this project gets no role
  // render at all, only the removal of the copies it still holds. See the option's doc comment.
  // Component selection gates the WHOLE step, sweep included: --except roles means "do not
  // touch role artifacts", not "sweep them without rendering".
  // Hoisted from the skills step below: the phase-6 preload render needs the resolved
  // project (its {{PROJECT}}/{{ENV_VAR}} values) BEFORE roles render, and the skills
  // step needs the same resolution — one lookup, both consumers.
  const resolvedForSkills = resolveProject(root);
  let applyPreloadCtx: PreloadRenderContext | undefined;
  let skillsWorkspaceProbe: WorkspaceProbeResult | undefined;
  if (!selectedComponents.has("roles")) {
    log(`${opts.label}: roles — not selected (--only/--except), skipped.`);
  } else if (roleScope === "user") {
    for (const harness of effectiveHarnesses) {
      // COLLISION GUARD (card: wire-apply-guard-registered-dir). When `root` IS the home
      // directory — which is exactly what resolveApplyRoot hands back for an `apply` run from
      // $HOME, since HOME is not a git working tree and the cwd fallback takes over — then
      // `join(root, agentFilesDir(h))` and `userAgentFilesRoot(h)` are the SAME directory for
      // claude-code (~/.claude/agents) and droid (~/.factory/droids). The sweep below would then
      // delete, as "project copies", the very files applyUserRoles rendered moments earlier in
      // this same command: measured 10 of 15, silently, exit 0. Asked per harness because
      // opencode does NOT collide (project `.opencode/agent` vs user `.config/opencode/agents`)
      // and a guard resting on that accident would be no guard at all. See role-dir-collision.ts
      // for why the comparison is not string equality.
      const collision = userProfileCollision(root, harness, homedir());
      if (collision) {
        log(
          `${opts.label}: sweep SKIPPED for ${harness} — the project role directory is the user ` +
            `profile itself (${collision.projectDir}). Nothing here is a project copy: these are ` +
            `the user-scope roles this run just rendered. Root ${root} was resolved from cwd, not ` +
            `from a git working tree.`,
        );
        continue;
      }
      // opencode's project directory is the singular `.opencode/agent`, which the target layout
      // drops entirely (the user-scope name is the plural `agents`) — so its now-empty directory
      // goes too. rmdirSync refuses a non-empty directory, so a project keeping its own files
      // there is never touched.
      for (const swept of sweepProjectRoleArtifacts(root, harness, {
        dryRun,
        pruneEmptyDir: harness === "opencode",
      })) {
        emit(
          swept.outcome === "removed"
            ? {
                kind: "remove",
                subject: "role",
                path: swept.path,
                note: `project copy — roles now render into the ${harness} user profile`,
              }
            : { kind: "kept", subject: "role", path: swept.path },
        );
      }
    }
  } else {
    // Phase 6: preload context + the workspace probe (when any role preloads — P2:
    // the probe also decides whether the skills step can deliver at all), run NOW
    // because the preload GATE below must model this run's delivery before roles
    // render. No apply path renders preload bodies anymore (review P2 D2 — cc/pi
    // carry ids, opencode's plugin injects delivered bodies at request time), so
    // when the probe fails, `workspace` simply stays undefined in the pricing
    // context; roles still write on the delivered-set gate alone, and an
    // unpriceable body is reported by atoms/delivery, never as a blocked role.
    // The probe result is reused by the skills step below (one network call).
    // Phase 6 P2: the preload gate must model what THIS run delivers. If the skills
    // step will not execute in this run — component not selected, or the project is not
    // registered — no skill is delivered by this run, so every preload id is missing
    // (loudly, with this reason attached). A workspace-probe failure below lands in the
    // same bucket: the skills step cannot write without it either.
    // `--offline` is the ONE exception (card wire-offline-preload-block): the skills step
    // still writes nothing, but unlike those skips the SKILL.md bodies a previous apply
    // materialized on a surface THE APPLIED HARNESS READS are STILL there at spawn — so the
    // gate counts those per harness (diskMaterializedSkillIdsForHarness) instead of
    // collapsing to an empty set, and never borrows another harness's surface. Applied
    // right after the context is built below.
    const skillsStepSkipReason = !selectedComponents.has("skills")
      ? "skills component not selected (--only/--except)"
      : !opts.offline && resolvedForSkills === null
        ? `${root} is not a registered project; run \`wire\` here first`
        : undefined;
    applyPreloadCtx = preloadContextForApply({
      atomProfile: opts.atomProfile,
      definition,
      roles: rolesData,
      project: resolvedForSkills?.project ?? undefined,
      envVar: resolvedForSkills?.envVar ?? "PETBOX_API_KEY",
      baseUrl: resolvedForSkills?.baseUrl ?? undefined,
      skillsStepSkippedReason: skillsStepSkipReason,
    });
    // card wire-offline-preload-block: under `--offline` the skills step writes no SKILL.md,
    // so this run delivers nothing new — what the gate may count is what is already ON DISK,
    // PER HARNESS: a skill whose body a previous apply materialized on a surface THIS harness
    // reads at spawn is present for it, so writing the role keeps its promise. The union
    // across surfaces is deliberately NOT used here (review P1): a body sitting only in
    // `.pi/skills/...` does not make a claude-code preload truthful. Intersected with this
    // run's deliverable universe (kit, or the profile selection) — a catalog body that was
    // never materialized is NOT counted (materializing skill bodies offline is card
    // wire-offline-atoms, not the gate's business), and such an id still blocks naming the skill.
    if (opts.offline && selectedComponents.has("skills")) {
      const universe = deliveredPreloadSkillIds(applyPreloadCtx);
      const availableByHarness = new Map<string, ReadonlySet<string>>();
      for (const h of effectiveHarnesses) {
        availableByHarness.set(h, diskMaterializedSkillIdsForHarness(h, root, universe, { homeDir: homedir() }));
      }
      applyPreloadCtx = {
        ...applyPreloadCtx,
        offlineSkills: {
          availableFor: (harness) => availableByHarness.get(harness) ?? new Set<string>(),
          missingDetail: preloadSkillsOfflineDetail(
            "--offline (the skills refresh needs a live workspace probe)",
          ),
        },
      };
    }
    // Probe early whenever a role preloads (not only when a body needs {{WORKSPACE}}):
    // whether the skills step can deliver at all is decided by this probe, and the
    // preload gate above needs that answer BEFORE roles render. The skills step below
    // reuses this same probe result — still exactly one network call.
    if (
      !opts.offline &&
      resolvedForSkills !== null &&
      definition.roles.some((r) => preloadSkillIds(r).length > 0)
    ) {
      skillsWorkspaceProbe = await probeWorkspace(resolvedForSkills.baseUrl, resolvedForSkills.apiKey);
      if (skillsWorkspaceProbe.ok) {
        applyPreloadCtx = { ...applyPreloadCtx, workspace: skillsWorkspaceProbe.workspace };
      } else if (applyPreloadCtx.skillsStepSkippedReason === undefined) {
        applyPreloadCtx = {
          ...applyPreloadCtx,
          skillsStepSkippedReason: `workspace probe for the skills refresh failed: ${describeWorkspaceProbeFailure(skillsWorkspaceProbe)}`,
        };
      }
    }
    for (const harness of effectiveHarnesses) {
      const rawRoleModels = resolveAgentRoles(rolesData, harness);
      // Phase 7 render seam: a `chain:<id>` binding renders its FIRST resolved
      // candidate (chains.ts). A chain that resolves to nothing for this harness
      // blocks the harness's role rendering entirely — writing `model: chain:<id>`
      // into a harness file would hand the harness an unresolvable model.
      let roleModels: Record<string, string> = { ...rawRoleModels };
      try {
        const chainRes = resolveChainsForRender(definition, rolesData, harness, opts.label, opts.atomProfile?.overrides);
        if (chainRes.missingRequired.length > 0) {
          for (const miss of chainRes.missingRequired) {
            addBlockedReason(harness, `role '${miss.role}' chain:${miss.chainId} ${miss.status}`);
          }
          blockedHarnesses.push(harness);
          continue;
        }
        roleModels = { ...rawRoleModels, ...chainRes.effectiveModels };
      } catch (err) {
        console.error(
          `${opts.label}: chain resolution failed for ${harness} — ${err instanceof Error ? err.message : String(err)}; roles for this harness NOT rendered`,
        );
        addBlockedReason(harness, "chain resolution failed");
        blockedHarnesses.push(harness);
        continue;
      }
      const plan = planApply(definition, harness, roleModels, applyPreloadCtx, {
        petboxGate: petboxGateForHarness(opts.label, harness, { projectDir: root, homeDir: homedir() }),
      });

      let writtenThisHarness = 0;
      let clobberedThisHarness = false;
      for (const file of plan.files) {
        const abs = join(root, file.relativePath);
        adopt.consider(abs);
        const outcome = writeArtifact(abs, file.content, { dryRun, adopt: adopt.has(abs) });
        if (outcome.kind === "blocked") {
          clobberBlocked = true;
          clobberedThisHarness = true;
          emit({ kind: "refuse", subject: "role", path: abs });
          continue;
        }
        if (outcome.reason !== "unchanged") {
          emit({
            kind: "write",
            subject: "role",
            path: abs,
            ...(outcome.reason === "own"
              ? { note: "updated in place — ours" }
              : outcome.reason === "adopted"
                ? { note: "ADOPTED — unmarked file overwritten because --adopt named this exact path" }
                : {}),
          });
          writtenThisHarness++;
        } else {
          emit({ kind: "unchanged", subject: "role", path: abs });
        }

        // Namespacing rename cleanup: remove an OWNED pre-rename unprefixed leftover now that its
        // petbox-<role> replacement exists. Only after a successful write — never orphan a role by
        // deleting the old file when the new one could not be written. Never touches a path that
        // lacks our marker (cleanupLegacyArtifact's own contract — see apply-write.ts).
        if (file.legacyRelativePath !== file.relativePath) {
          const legacyAbs = join(root, file.legacyRelativePath);
          const legacyOutcome = cleanupLegacyArtifact(legacyAbs, { dryRun });
          if (legacyOutcome === "removed") {
            emit({
              kind: "remove",
              subject: "legacy",
              path: legacyAbs,
              note: `unprefixed, ours, superseded by ${abs}`,
            });
          } else if (legacyOutcome === "kept-foreign") {
            emit({ kind: "kept", subject: "legacy", path: legacyAbs });
          }
        }
      }

      // Orphan sweep — a role that is GONE from the definition (apply-orphans.ts). Runs per
      // harness, AFTER its writes, and independently of them: a role skipped by the truthfulness
      // gate is still declared and its file is never a candidate. Removal still requires our
      // origin marker, so a user's own file in the petbox-* namespace is reported and kept.
      for (const orphan of sweepOrphanArtifacts(root, harness, definition, { dryRun })) {
        emit(
          orphan.outcome === "removed"
            ? {
                kind: "remove",
                subject: "orphan",
                path: orphan.path,
                note: `its role is no longer in definition "${definition.name}"`,
              }
            : {
                kind: "kept",
                subject: "orphan",
                path: orphan.path,
                note: "no role by that name in the definition",
              },
        );
      }

      for (const w of plan.warnings) {
        console.error(`${opts.label}: warn — ${w}`);
      }

      if (plan.violations.length > 0 || clobberedThisHarness) {
        if (plan.violations.length > 0) {
          for (const v of plan.violations) addBlockedReason(plan.harness, briefViolationReason(v));
          console.error(formatApplyBlocked(plan.violations, plan.harness, plan.skippedRoles));
        }
        if (writtenThisHarness > 0) partialHarnesses.push(plan.harness);
        else blockedHarnesses.push(plan.harness);
      } else if (writtenThisHarness > 0) {
        writtenHarnesses.push(plan.harness);
      }
    }
    // Per-project runtime file (card wire-chains-runtime-per-project): the key is the
    // RESOLVED registry project for this root — never guessed from the directory. A null
    // key (unregistered root) makes writeChainRuntimeFile refuse loudly and touch nothing.
    chainRuntimeIncomplete = writeChainRuntimeFile(
      definition,
      rolesData,
      opts.label,
      dryRun,
      resolvedForSkills?.project ?? null,
      false,
      opts.atomProfile?.overrides,
    );
    // Preload runtime (card opencode-preload-context-hook): same per-project
    // discipline — this project's wire-preloads file is regenerated from the
    // definition's preloadSkills, or removed when no role preloads anymore. Never
    // touches another project's file (nor user.json on the project path).
    preloadRuntimeIncomplete = writePreloadRuntimeFile(
      definition,
      opts.label,
      dryRun,
      resolvedForSkills?.project ?? null,
      false,
    );
  }

  // Skills (bug: skill-files-clobber-and-apply-skips): a full `wire` was the ONLY thing that ever
  // wrote these — `apply` skipped them entirely, so a template edit "drifted" until the next full
  // wire (this is exactly what the owner observed for petbox-methodology). `apply` now refreshes
  // them too, using the SAME origin-marker write guard as the agent files above; a blocked skill
  // path folds into the same clobber-refusal exit path. Best-effort project identity: this is a
  // registered project's directory or it is not — `apply` never re-derives one. `--offline` skips
  // the network probe for workspace, and after stage 2 that probe is the ONLY network call apply
  // still makes: the definition resolve above reads files and runs either way.
  // Skip bookkeeping (bug: probe-collapses-http-errors-into-network / apply's silent-partial
  // side): a skipped skill refresh must never fall out of the final message and structured
  // summary. `intentional` covers the two cases the user asked for themselves — `--offline` and
  // an unregistered project directory — where the prior behavior is correct and untouched. Any
  // other skip (the workspace probe itself failing) is UNINTENTIONAL: the user asked for a full
  // apply and got a partial one, and that must be visible in both the final line and `summary`
  // (WIRE_EXIT is unchanged — this is a visibility fix, not a new exit code, per the card's
  // explicit boundary).
  let skillsSkip: { readonly intentional: boolean; readonly reason: string } | undefined;
  // (resolvedForSkills was resolved before the roles step — see the hoist there.)
  if (!selectedComponents.has("skills")) {
    // Intentional: the operator asked for a selection without skills. Recorded in the
    // summary as an intentional skip so a reader can tell "not selected" from "ran".
    skillsSkip = { intentional: true, reason: "skills component not selected (--only/--except)" };
    log(`${opts.label}: skills — not selected (--only/--except), skipped.`);
  } else if (opts.offline) {
    const reason = "--offline (workspace requires a live /api/auth/validate)";
    skillsSkip = { intentional: true, reason };
    log(`${opts.label}: skills — --offline, skipped (workspace requires a live /api/auth/validate).`);
  } else if (!resolvedForSkills) {
    const reason = `${root} is not a registered project; run \`wire\` here first`;
    skillsSkip = { intentional: true, reason };
    log(`${opts.label}: skills — skipped (${reason}).`);
  } else {
    const probe = skillsWorkspaceProbe ?? (await probeWorkspace(resolvedForSkills.baseUrl, resolvedForSkills.apiKey));
    if (!probe.ok) {
      // Shared taxonomy + wording (skill-files.ts's describeWorkspaceProbeFailure) — same helper
      // doctor's skill-drift check uses, so a real HTTP error is never called "network/timeout"
      // here either, and this bucket is genuinely unintentional: the probe was supposed to
      // succeed and didn't.
      const reasonText = describeWorkspaceProbeFailure(probe);
      skillsSkip = { intentional: false, reason: reasonText };
      log(`${opts.label}: skills — skipped (${reasonText}).`);
      if (probe.reason === "forbidden") {
        wireLog(
          "apply",
          `workspace probe for skills refresh got 401/403 from ${resolvedForSkills.baseUrl} — ` +
            `key likely missing a required scope`,
        );
      }
    } else {
      const wantedSkillsLocal = opts.atomProfile?.atoms.skills;
      const skillSpecs =
        wantedSkillsLocal !== undefined
          ? PROJECT_SKILLS.filter((s) => new Set(wantedSkillsLocal).has(s.dir))
          : PROJECT_SKILLS;
      // Where each selected skill lands (skillsScope × harness filter) — printed so the
      // project-scoped-stays-project override is explicit in every apply report, and so a
      // dry-run preview names the final surfaces per skill (addon point 3).
      for (const spec of skillSpecs) {
        log(
          `${opts.label}: skill surface — ${describeSkillSurfaces(spec, root, { scope: effectiveSkillsScope, harnesses: effectiveHarnesses, homeDir: homedir(), templatesRoot: join(HERE, "templates") })}`,
        );
      }
      const skillOutcomes = writeSkillFiles(
        root,
        join(HERE, "templates"),
        resolvedForSkills.project,
        probe.workspace,
        resolvedForSkills.envVar,
        skillSpecs,
        {
          dryRun,
          adopt: (p: string) => (adopt.consider(p), adopt.has(p)),
          skillsScope: effectiveSkillsScope,
          harnesses: effectiveHarnesses,
          homeDir: homedir(),
          baseUrl: resolvedForSkills.baseUrl,
        },
      );
      if (reportSkillOutcomes(emit, skillOutcomes)) clobberBlocked = true;
      // Phase 5: profile-selected CATALOG skills (ids absent from the kit) materialize from
      // their catalog payload through the same writeSkillFiles pipeline — grouped by catalog
      // (templatesRoot), same substitution, same clobber contract, managed marker guaranteed
      // (catalog-skills.ts). Only under a profile: with no profile the delivered skill set is
      // the kit's, exactly as before. Layers are rebuilt here (the gate already loaded and
      // validated them; this is the same loader over the same dirs, so a broken layer cannot
      // slip past — it threw in the gate first). Catalog ROLES are not touched: still data-only.
      if (wantedSkillsLocal !== undefined) {
        const layers = buildAtomLayers({
          definition,
          templatesRoot: join(HERE, "templates"),
          roles: rolesData,
          project: resolvedForSkills.project,
          homeDir: homedir(),
        });
        const mats = catalogSkillMaterializations(layers, new Set(wantedSkillsLocal));
        const byRoot = new Map<string, typeof mats>();
        for (const m of mats) {
          const arr = byRoot.get(m.templatesRoot) ?? [];
          arr.push(m);
          byRoot.set(m.templatesRoot, arr);
        }
        for (const [templatesRoot, group] of byRoot) {
          for (const m of group) {
            log(
              `${opts.label}: skill surface — ${describeSkillSurfaces(m.spec, root, { scope: effectiveSkillsScope, harnesses: effectiveHarnesses, homeDir: homedir(), templatesRoot })}`,
            );
          }
          const catOutcomes = writeSkillFiles(
            root,
            templatesRoot,
            resolvedForSkills.project,
            probe.workspace,
            resolvedForSkills.envVar,
            group.map((m) => m.spec),
            {
              dryRun,
              adopt: (p: string) => (adopt.consider(p), adopt.has(p)),
              skillsScope: effectiveSkillsScope,
              harnesses: effectiveHarnesses,
              homeDir: homedir(),
              baseUrl: resolvedForSkills.baseUrl,
            },
          );
          if (reportSkillOutcomes(emit, catOutcomes)) clobberBlocked = true;
        }
      }
    }
  }

  // Deselected skills are NOT swept (reviewer P2-low): a profile apply writes and refreshes its
  // selection, it does not delete what an earlier unfiltered apply delivered — sweeping would be
  // a destructive default nobody asked for. So the report NAMES every deselected skill directory
  // still present on disk, and the operator can remove it deliberately. Deliberately OUTSIDE the
  // refresh branch: `--offline` or an unregistered directory skips the WRITE, but the leftover
  // files are still there and the reader still needs to be told about them.
  const wantedSkills = opts.atomProfile?.atoms.skills;
  const wantedSkillSet = wantedSkills !== undefined ? new Set(wantedSkills) : undefined;
  if (selectedComponents.has("skills") && wantedSkillSet !== undefined) {
    const leftBehind: string[] = [];
    for (const spec of PROJECT_SKILLS) {
      if (wantedSkillSet.has(spec.dir)) continue;
      for (const surface of SKILL_SURFACES) {
        const p = join(root, ...surface, spec.dir);
        if (existsSync(p)) leftBehind.push(p);
      }
    }
    if (leftBehind.length > 0) {
      log(
        `${opts.label}: atom profile "${opts.atomProfile?.name}" does not select ${leftBehind.length} ` +
          `still-present skill director(y/ies) — LEFT IN PLACE (a profile apply never sweeps): ` +
          `${leftBehind.join(", ")}`,
      );
    }
  }

  // Generic-skill project leftovers (card D): copies an older kit wrote into
  // <project>/.claude/skills that the user-scope default no longer maintains.
  // INFO only — apply never deletes them silently; doctor reports the same list.
  if (selectedComponents.has("skills") && effectiveSkillsScope === "user") {
    const leftovers = projectGenericSkillLeftovers(root);
    if (leftovers.length > 0) {
      log(
        `${opts.label}: ${leftovers.length} generic skill cop(y/ies) in the project tree are LEFTOVERS ` +
        `under skillsScope=user (the kit now maintains HOME surfaces; these project copies are not ` +
        `refreshed or deleted by apply — remove them deliberately): ${leftovers.join(", ")}`,
      );
    }
  }

  // ---- mcp (opt-in component; wire step 7 as-is) ---------------------------------------------
  // Selected only when named via --only mcp — a plain apply never registers MCP (parity:
  // delivery-components.ts's applyDefault). Delivery reuses step 7's own merge verbatim;
  // under --dry-run nothing is merged and each target config is reported through the ledger
  // as a would-write, same as every other component. An unregistered directory cannot
  // deliver it (the env-var NAME comes from the registry entry): that is an INCOMPLETE run
  // (exit 4), not a silent skip — the operator explicitly asked for this component.
  let mcpSkip: string | undefined;
  if (selectedComponents.has("mcp")) {
    if (!resolvedForSkills) {
      mcpSkip =
        `${root} is not a registered project, so the env-var name for MCP registration ` +
        `is unknown; run \`wire\` here first`;
      console.error(`${opts.label}: mcp — skipped (${mcpSkip}).`);
    } else {
      const mcpPaths = mcpTargetPaths(root, effectiveHarnesses);
      if (!dryRun) writeProjectMcpFiles(root, resolvedForSkills.envVar, effectiveHarnesses, resolvedForSkills.baseUrl);
      for (const p of mcpPaths) {
        emit({
          kind: "write",
          subject: "mcp",
          path: p,
          note: "merged petbox MCP server (foreign servers preserved)",
        });
      }
    }
  }

  // ---- the single git policy for managed paths (card item 5) ---------------------------------
  // Owner decision 2026-09-02: managed paths belong in the PROJECT's `.gitignore`, not in
  // `.git/info/exclude`. Only the kit's own delimited block is ever read or replaced
  // (gitignore-block.ts); every other line in the file is copied through byte for byte. Skipped
  // entirely when the root is not a git working tree — there is nothing for a `.gitignore` to
  // mean there, and writing one into a plain directory would be litter.
  if (!selectedComponents.has("gitignore")) {
    log(`${opts.label}: gitignore — not selected (--only/--except), skipped.`);
  } else if (via === "git") {
    const gitignorePath = join(root, ".gitignore");
    const outcome = upsertGitignoreBlock(gitignorePath, managedGitignoreEntries({ skillsScope: effectiveSkillsScope }), { dryRun });
    emit(
      outcome === "unchanged"
        ? { kind: "unchanged", subject: "gitignore", path: gitignorePath }
        : {
            kind: "write",
            subject: "gitignore",
            path: gitignorePath,
            note:
              outcome === "new"
                ? "created — managed-path block"
                : "managed-path block updated (other lines untouched)",
          },
    );
  }

  // ---- dry-run component preview (work: wire-apply-granularity) ------------------------------
  // Counts come from the SAME ledger the per-file "would write" lines above were rendered
  // from, so the preview cannot disagree with the run it previews; prices come from the
  // registry estimators (delivery-components.ts). protocol is machine-global and handled
  // once by runApply, so this per-project preview only names it.
  if (dryRun) {
    const countBySubject = (subject: string): number =>
      ledger.actions.filter((a) => a.subject === subject).length;
    const harnessSplit = (subject: string): string => {
      const paths = ledger.actions
        .filter((a) => a.subject === subject)
        .map((a) => a.path.replace(/\\/g, "/"));
      const cc = paths.filter((p) => p.includes("/.claude/agents/") || p.includes("/.claude/agents")).length;
      const oc = paths.filter((p) => p.includes("/.opencode/agent/")).length;
      const pi = paths.filter((p) => p.includes("/.pi/agents/")).length;
      const parts: string[] = [];
      if (cc > 0) parts.push(`claude-code=${cc}`);
      if (oc > 0) parts.push(`opencode=${oc}`);
      if (pi > 0) parts.push(`pi=${pi}`);
      return parts.length > 0 ? ` (${parts.join(", ")})` : "";
    };
    const prices = componentPrices({
      definition,
      templatesRoot: join(HERE, "templates"),
      project: resolvedForSkills?.project ?? definition.name,
      envVar: resolvedForSkills?.envVar ?? "PETBOX_API_KEY",
      workspace: applyPreloadCtx?.workspace,
      preloadLayers: applyPreloadCtx?.layers,
      preloadBodies: applyPreloadCtx?.bodies,
      agentsUserSourceDir: findAgentsUserLayerSource(homedir())?.dir,
    });
    // componentPrices returns one price per registry id by construction; the fallback
    // keeps this total (no `!` — naming the miss beats asserting it away).
    const priceOf = (id: DeliveryComponentId) =>
      prices.find((p) => p.id === id) ?? { id, tokens: 0, basis: "unpriced" };
    log(`${opts.label}: component preview (dry run — nothing written):`);
    if (selectedComponents.has("roles"))
      log(
        `  roles: ${countBySubject("role")} file outcome(s)${harnessSplit("role")} ~${priceOf("roles").tokens} tok (${priceOf("roles").basis})`,
      );
    if (selectedComponents.has("skills"))
      log(
        `  skills: ${countBySubject("skill")} file outcome(s) (claude-code+opencode share the .claude/skills surface) ~${priceOf("skills").tokens} tok (${priceOf("skills").basis})`,
      );
    if (selectedComponents.has("mcp"))
      log(
        `  mcp: ${countBySubject("mcp")} config file(s) (claude-code=.mcp.json, opencode=.opencode/opencode.json, pi=.pi/mcp.json) ~${priceOf("mcp").tokens} tok (${priceOf("mcp").basis})`,
      );
    if (selectedComponents.has("gitignore"))
      log(
        `  gitignore: ${countBySubject("gitignore")} file outcome(s) ~${priceOf("gitignore").tokens} tok (${priceOf("gitignore").basis})`,
      );
    if (selectedComponents.has("protocol"))
      log(
        `  protocol: machine-global (claude-code hooks + opencode plugin shim; see the apply [protocol] line) ~${priceOf("protocol").tokens} tok recurring (${priceOf("protocol").basis})`,
      );
    if (selectedComponents.has("agents-user"))
      log(
        `  agents-user: machine-global (~/.petbox/agents from the profile catalog) ~${priceOf("agents-user").tokens} tok config (${priceOf("agents-user").basis})`,
      );
    // The total is ONE-TIME DELIVERY tokens only, and says what it excludes (reviewer P3a):
    // roles+skills+mcp are written once; gitignore is excluded (runtime price 0 — its chars
    // are a config footprint, not prompt tokens); protocol is excluded (recurring, above);
    // agents-user likewise (a config footprint the cascade reads, never prompt text).
    const oneTimeTotal = DELIVERY_COMPONENT_IDS.filter(
      (id) => id !== "protocol" && id !== "gitignore" && id !== "agents-user" && selectedComponents.has(id),
    ).reduce((sum, id) => sum + priceOf(id).tokens, 0);
    log(
      `  total one-time delivery ~${oneTimeTotal} tok (roles+skills+mcp written once, if selected; ` +
        `gitignore excluded — runtime price 0; agents-user excluded — user-layer config files, runtime price 0; ` +
        `protocol excluded — recurring, counted above)`,
    );
  }

  const summaryCounts = summarize(ledger.actions);
  // Structured summary (machine-readable-ish one line + human detail above). skillsSkipped is
  // always present (never silently dropped) so a machine reader can tell "no skip" from "skip
  // information was omitted" — null means the skills step actually ran (skipped nothing).
  const summary = {
    ...summaryCounts,
    roleScope,
    writtenHarnesses,
    partialHarnesses,
    blockedHarnesses,
    skillsSkipped: skillsSkip ?? null,
    mcpSkipped: mcpSkip ?? null,
    components: DELIVERY_COMPONENT_IDS.filter((id) => selectedComponents.has(id)),
  };
  // The counted summary comes from the SAME ledger the per-file lines above were rendered from —
  // that identity is the whole point of the module, and it is what the "would write" counting
  // test asserts (apply-ledger.test.ts / apply-all-registry.test.ts).
  log(formatSummaryLine(opts.label, summaryCounts, dryRun));
  // Why the result line is not just a list of harness names (card wire-offline-preload-block):
  // every partial/blocked harness that HAS a collected reason names it right there — a preload
  // violation names the skill id it is missing.
  const reasonParts: string[] = [];
  for (const harness of [...partialHarnesses, ...blockedHarnesses]) {
    const reasons = blockedReasons.get(harness);
    if (reasons !== undefined && reasons.length > 0) reasonParts.push(`${harness}: ${reasons.join("; ")}`);
  }
  log(
    `${opts.label}: result roleScope=${roleScope} ` +
      `ok=[${writtenHarnesses.join(",")}] ` +
      `partial=[${partialHarnesses.join(",")}] ` +
      `blocked=[${blockedHarnesses.join(",")}]` +
      (reasonParts.length > 0 ? ` blocked-reasons=[${reasonParts.join(" | ")}]` : "") +
      (summaryCounts.refusedPaths.length > 0
        ? ` clobber-refused=[${summaryCounts.refusedPaths.join(",")}]`
        : ""),
  );

  const hadTruthfulnessBlock = partialHarnesses.length > 0 || blockedHarnesses.length > 0;
  const unintendedSkillsSkip = skillsSkip !== undefined && !skillsSkip.intentional;
  const code = classifyApplyExit({
    hardError: clobberBlocked,
    hadTruthfulnessBlock,
    unintendedIncomplete:
      unintendedSkillsSkip || mcpSkip !== undefined || chainRuntimeIncomplete || preloadRuntimeIncomplete,
  });
  if (code === WIRE_EXIT.incomplete) {
    // wire-exit-incomplete-is-invisible-to-automation: honesty used to live only in this text,
    // so a CI step branching on the exit code could not tell a partial run from a complete one.
    // It now also carries a code of its own (4) — see wire-exit.ts. stderr, not stdout: this is
    // a non-zero outcome, and it must land where the other non-zero outcomes land.
    // Only reached when nothing stronger fired: a clobber refusal (1) or a truthfulness block
    // (3) outranks it, and the skip is still reported inside `summary` on those branches.
    const incompleteParts: string[] = [];
    if (unintendedSkillsSkip) incompleteParts.push(`skills were NOT refreshed (${skillsSkip!.reason})`);
    if (mcpSkip !== undefined) incompleteParts.push(`mcp registration did not run (${mcpSkip})`);
    if (chainRuntimeIncomplete) incompleteParts.push("the chain runtime file was NOT written (refused project key — see the chain runtime error above)");
    if (preloadRuntimeIncomplete) incompleteParts.push("the preload runtime file was NOT written (refused project key — see the preload runtime error above)");
    console.error(
      `${opts.label}: done, but INCOMPLETE — every known harness accepted every role, ` +
        `${incompleteParts.join("; ")}. Not a full success (exit ` +
        `${WIRE_EXIT.incomplete}); re-run once resolved. ${JSON.stringify(summary)}`,
    );
  } else if (code === WIRE_EXIT.ok) {
    log(`${opts.label}: done — all known harnesses accepted every role.`);
  } else if (clobberBlocked) {
    console.error(
      `${opts.label}: hard failure — refused to overwrite ${summaryCounts.refused} non-PetBox ` +
        `file(s) (exit ${WIRE_EXIT.hard}). ${JSON.stringify(summary)}`,
    );
  } else {
    console.error(
      `${opts.label}: truthfulness partial — some roles/harnesses blocked (exit ${WIRE_EXIT.truthfulness}). ${JSON.stringify(summary)}`,
    );
  }

  return {
    code,
    summary: summaryCounts,
    writtenHarnesses,
    partialHarnesses,
    blockedHarnesses,
    hardError: clobberBlocked,
  };
}

/**
 * The protocol component, delivered ONCE per `apply` invocation (it is machine-global:
 * ~/.claude/settings.json hooks + the opencode plugin shim both point at the stable kit
 * copy, so running it per project under --all would repeat the same global write N times).
 * Reuses wire's own steps as-is — copyKitToStable (step 5) + installGlobalHooks (step 8) —
 * which is also why a real run refreshes the stable copy first: a shim/hooks pointing at a
 * missing mirror would be a broken injection path, and apply must not create one. Under
 * --dry-run it only names the paths it would touch and writes nothing (no kit copy either).
 */
function runApplyProtocolComponent(selected: ReadonlySet<DeliveryComponentId>, dryRun: boolean): number {
  if (!selected.has("protocol")) return WIRE_EXIT.ok;
  const home = homedir();
  if (dryRun) {
    log(
      `apply [protocol]: would refresh the stable kit copy at ${STABLE} and merged hooks into ` +
        `${join(home, ".claude", "settings.json")} (SessionStart/Stop/PreToolUse) and the opencode ` +
        `plugin shim at ${join(home, ".config", "opencode", "plugins", "petbox.ts")} — dry run, nothing written.`,
    );
    return WIRE_EXIT.ok;
  }
  try {
    copyKitToStable("apply [protocol]:");
    installGlobalHooks(process.cwd());
    log("apply [protocol]: global hooks + opencode plugin shim installed (wire step 8, as-is).");
    return WIRE_EXIT.ok;
  } catch (e) {
    console.error(`apply [protocol]: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    return WIRE_EXIT.hard;
  }
}

/**
 * The `agents-user` delivery component (delivery-components.ts; card wire-profile-declares-roles
 * §23): materialize the USER definition layer `~/.petbox/agents` from the profile catalog's
 * `agents/` directory (atom layers local > overlay > public, agents-user-layer.ts).
 *
 * Machine-global, like protocol: the user layer is a property of the MACHINE, not of a project,
 * so it is delivered once per apply and never inside performApply's per-project passes.
 *
 * Exit codes follow the same taxonomy as every apply step:
 *   - 0: every layer document landed (or was already byte-identical — a second run is a no-op);
 *   - 4 (incomplete): no catalog layer carries an `agents/` source at all, so the requested step
 *     did not run — the log names every path that was checked;
 *   - 1 (hard): the source is present but BROKEN (unparseable JSON, missing/invalid `layer.json`,
 *     an E4/E5 cascade error) — nothing is written, because materializing a broken layer would
 *     brick the definition resolve for every project on the machine.
 */
function runApplyAgentsUserComponent(selected: ReadonlySet<DeliveryComponentId>, dryRun: boolean): number {
  if (!selected.has("agents-user")) return WIRE_EXIT.ok;
  const home = homedir();
  const candidates = agentsUserSourceCandidates(home);
  const source = findAgentsUserLayerSource(home);
  if (source === undefined) {
    console.error(
      `apply [agents-user]: no user-layer source found — nothing materialized. Looked at: ` +
        `${candidates.map((c) => `${c.source}=${c.dir}`).join(", ")} ` +
        `(a source is a layer directory: layer.json + petbox-<slug>.{json,md,append.md})`,
    );
    return WIRE_EXIT.incomplete;
  }
  const dest = agentsUserDestDir(home);
  try {
    const result = materializeAgentsUserLayer({ sourceDir: source.dir, destDir: dest, dryRun });
    const counts = { new: 0, updated: 0, unchanged: 0 };
    for (const f of result.files) {
      counts[f.outcome]++;
      const verb = f.outcome === "unchanged" ? "unchanged" : dryRun ? "would write" : "wrote";
      log(
        `apply [agents-user]: ${verb} ${join(dest, f.file)} (${f.outcome}; source ${source.source}=${source.dir})`,
      );
    }
    for (const file of result.kept) {
      log(
        `apply [agents-user]: kept ${join(dest, file)} — not in the source ` +
          `(a profile delivery never deletes a user-layer document)`,
      );
    }
    log(
      `apply [agents-user]: user layer ${dest} — ${counts.new} new, ${counts.updated} updated, ` +
        `${counts.unchanged} unchanged, ${result.kept.length} kept; source ${source.source}=${source.dir}` +
        (dryRun ? " (dry run — nothing written)" : ""),
    );
    return WIRE_EXIT.ok;
  } catch (e) {
    console.error(`apply [agents-user]: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    return WIRE_EXIT.hard;
  }
}

/** The components delivered ONCE per `apply`, outside the per-project passes (see
 * runApplyProtocolComponent and runApplyAgentsUserComponent). */
const MACHINE_GLOBAL_COMPONENTS: readonly DeliveryComponentId[] = ["protocol", "agents-user"];

/**
 * The atom-profile hard-fail branch of `runApply` (review P2, card wire-profile-declares-roles):
 * a machine-global component is delivered only after a pass that did not hard-fail, so a SELECTED
 * one is skipped here. Two things this must get right, and the old single log line got both wrong:
 *   - it names ONLY the components this run actually selected — a run that asked for `--only
 *     agents-user` must never be told that "protocol" was skipped (it was never in play), and the
 *     component it DID ask for must not be skipped silently;
 *   - the returned code for a skipped component is `incomplete` (4), not `ok`: the step did not
 *     run, and `logDeliverySummary` reads `code === ok` as "delivered" — an `ok` here made the
 *     summary claim a delivery that never happened. The run's own exit code is unaffected: the
 *     profile pass's `hard` (1) outranks `incomplete` in `strongestExitCode`.
 */
function skipMachineGlobalComponentsAfterProfileHardFail(
  label: string,
  selected: ReadonlySet<DeliveryComponentId>,
): { readonly protocolCode: number; readonly agentsUserCode: number } {
  for (const id of MACHINE_GLOBAL_COMPONENTS) {
    if (!selected.has(id)) continue;
    log(
      `${label}: ${id} component skipped — the atom-profile pass hard-failed (see above); ` +
        `nothing profile-gated was delivered.`,
    );
  }
  const codeFor = (id: DeliveryComponentId): number =>
    selected.has(id) ? WIRE_EXIT.incomplete : WIRE_EXIT.ok;
  return { protocolCode: codeFor("protocol"), agentsUserCode: codeFor("agents-user") };
}

// `apply` subcommand — parses CLI args, runs performApply, exits with its code (2 on bad args,
// via usageError()). Exit codes: 0 full success; 1 hard failure; 2 usage/args; 3 truthfulness;
// 4 incomplete (a step was skipped for a reason the user did not ask for).
async function runApply(argv: string[]): Promise<void> {
  let offline = false;
  let all = false;
  let dryRun = false;
  let roleScopeFlag: RoleScope | undefined;
  const adoptPaths: string[] = [];
  let onlyComponents: DeliveryComponentId[] | undefined;
  let exceptComponents: DeliveryComponentId[] | undefined;
  let profileName: string | undefined;
  let harnessList: HarnessId[] | undefined;
  let skillsScopeFlag: SkillsScope | undefined;
  let forceFlag = false;
  const readComponentFlag = (flag: string, value: string | undefined): DeliveryComponentId[] => {
    if (value === undefined || value.trim() === "") {
      usageError(`apply: ${flag} requires a component list (one of ${DELIVERY_COMPONENT_IDS.join(", ")})`);
    }
    const parsed = parseComponentList(value);
    if (!parsed.ok) {
      usageError(`apply: ${parsed.message}`);
    }
    return [...parsed.ids];
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--offline") offline = true;
    else if (a === "--all") all = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--force" || a === "-f") forceFlag = true;
    else if (a.startsWith("--roles=")) {
      const v = a.slice("--roles=".length).trim();
      if (!isRoleScope(v)) {
        usageError(`apply: --roles must be one of ${ROLE_SCOPES.join("|")} (got '${v}')`);
      }
      roleScopeFlag = v;
    } else if (a === "--roles") {
      const v = argv[++i];
      if (!v || !isRoleScope(v.trim())) {
        usageError(`apply: --roles requires one of ${ROLE_SCOPES.join("|")}`);
      }
      roleScopeFlag = v.trim() as RoleScope;
    } else if (a === "--only") {
      onlyComponents = [...(onlyComponents ?? []), ...readComponentFlag("--only", argv[++i])];
    } else if (a.startsWith("--only=")) {
      onlyComponents = [...(onlyComponents ?? []), ...readComponentFlag("--only", a.slice("--only=".length))];
    } else if (a === "--except") {
      exceptComponents = [...(exceptComponents ?? []), ...readComponentFlag("--except", argv[++i])];
    } else if (a.startsWith("--except=")) {
      exceptComponents = [...(exceptComponents ?? []), ...readComponentFlag("--except", a.slice("--except=".length))];
    } else if (a === "--profile") {
      const v = argv[++i];
      if (!v || v.trim() === "") {
        usageError("apply: --profile requires an atom profile name (see: petbox-wire profile list)");
      }
      profileName = v.trim();
    } else if (a.startsWith("--profile=")) {
      const v = a.slice("--profile=".length).trim();
      if (!v) {
        usageError("apply: --profile requires an atom profile name (see: petbox-wire profile list)");
      }
      profileName = v;
    } else if (a === "--harness") {
      harnessList = [...(harnessList ?? []), ...parseHarnessList(argv[++i], "apply")];
    } else if (a.startsWith("--harness=")) {
      harnessList = [...(harnessList ?? []), ...parseHarnessList(a.slice("--harness=".length), "apply")];
    } else if (a === "--skills-scope") {
      skillsScopeFlag = parseSkillsScope(argv[++i], "apply");
    } else if (a.startsWith("--skills-scope=")) {
      skillsScopeFlag = parseSkillsScope(a.slice("--skills-scope=".length), "apply");
    } else if (a === "--adopt") {
      // Repeatable, and ABSOLUTE only. A relative path would be resolved against whatever cwd
      // apply happens to run in, which under `--all` is not the directory the file lives in —
      // the operator would name one path and adopt another. Refuse instead of guessing.
      const v = argv[++i];
      if (!v || v.startsWith("--")) {
        usageError("apply: --adopt requires an absolute path (repeat the flag for more than one)");
      }
      if (!isAbsolute(v)) {
        usageError(
          `apply: --adopt needs an ABSOLUTE path; got '${v}'. A relative path would resolve against ` +
            `this process's cwd, which under --all is not the directory the file lives in`,
        );
      }
      adoptPaths.push(v);
    } else if (a.startsWith("--")) {
      usageError(`apply: unexpected argument: ${a}`);
    } else {
      usageError(`apply: unexpected argument: ${a}`);
    }
  }
  // --harness is REQUIRED on apply (card wire-harness-required-pi-force; owner addition:
  // command symmetry with wire, profile apply included via its delegation to runApply):
  // absent → exit 2 HERE, before the component selection is even reported, let alone any
  // keys sync, seeding or write. --profile does NOT satisfy it — a profile is not a harness
  // choice; pass both. An unknown harness already exited 2 in parseHarnessList above.
  if (harnessList === undefined) {
    usageError(
      `apply: --harness is required (valid harnesses: ${HARNESS_IDS.join(", ")}) — pass --harness <list> ` +
        `(${HARNESS_FORMAT_HINT}; e.g. --harness claude-code,opencode) and optionally --profile <name> alongside it ` +
        `(the profile alone does not choose a harness). Nothing was written — ${harnessExample("apply")}`,
    );
  }
  // Component selection (delivery-components.ts): no flags = the apply defaults, i.e.
  // today's apply byte-for-byte. Unknown components already refused in readComponentFlag;
  // an empty result (--only roles --except roles) refuses here, naming the valid set.
  const selection = resolveComponentSelection({ only: onlyComponents, except: exceptComponents });
  if (!selection.ok) {
    usageError(`apply: ${selection.message}`);
  }
  let selectedComponents: ReadonlySet<DeliveryComponentId> = new Set(selection.selected);
  const harnessFilter: readonly HarnessId[] | undefined =
    harnessList !== undefined ? [...new Set(harnessList)] : undefined;
  log(
    `apply: components=[${selection.selected.join(",")}]` +
      (onlyComponents === undefined && exceptComponents === undefined
        ? " (no --only/--except — the apply defaults, unchanged behavior)"
        : "") +
      (harnessFilter !== undefined ? ` harnesses=[${harnessFilter.join(",")}]` : "") +
      (skillsScopeFlag !== undefined ? ` skillsScope=${skillsScopeFlag}` : ""),
  );

  // Atom profile (phase 4): load + gate the component selection BEFORE anything is seeded or
  // written. The profile can only NARROW the CLI selection (delivery list, protocol mode,
  // mcp list — atom-profile.ts's applyProfileComponentGate); the per-atom resolution gate
  // (missing-required refusal) runs inside performApply/applyUserRoles, where the definition
  // and roles.json are already loaded. A profile that does not exist / does not parse is a
  // usage error (2): the operator named it on the command line, there is nothing to apply.
  let atomProfile: AtomProfile | undefined;
  if (profileName !== undefined) {
    try {
      atomProfile = loadAtomProfile(profileName, homedir(), {
        overlayDir: atomLayerDirs(homedir()).overlayDir,
        publicDir: atomLayerDirs(homedir()).publicDir,
      });
    } catch (e) {
      usageError(`apply: ${e instanceof Error ? e.message : String(e)}`);
    }
    const gate = applyProfileComponentGate(atomProfile, selectedComponents);
    for (const note of gate.notes) log(`apply: ${note}`);
    if (gate.selected.size === 0) {
      usageError(
        `apply: atom profile "${atomProfile.name}" gates every selected component out ` +
          `(delivery/protocol/mcp selection leaves nothing) — nothing would be delivered; refusing`,
      );
    }
    selectedComponents = gate.selected;
    log(
      `apply: atom profile "${atomProfile.name}" v${atomProfile.version} — components gated to ` +
        `[${[...gate.selected].join(",")}] (CLI selection intersected with the profile).`,
    );
  }

  // Pi gate (card wire-harness-required-pi-force): pi in --harness (now always explicit —
  // --harness is required above) AND roles/skills still selected after the profile gate →
  // this run would deliver pi roles/skills, which work only with the author's config —
  // refuse (exit 2, requirements listed) unless --force/-f confirms it. --only mcp (no
  // roles/skills) is MCP-only registration and is NOT gated. Checked here — after the
  // component selection is final, before keys sync, seeding, protocol or any write.
  if (
    !forceFlag &&
    harnessFilter?.includes("pi") &&
    (selectedComponents.has("roles") || selectedComponents.has("skills"))
  ) {
    refusePiDeliveryWithoutForce("apply");
  }

  // --dry-run outside --all is legal (previews the single cwd project) but --all without
  // --dry-run on the FULL registry is the exact trap the card names: a mass write into other
  // people's working directories, some of which may carry uncommitted work. Never refuse it —
  // the owner may genuinely want that — but never let it happen quietly either: say so loudly
  // before touching anything, once, above the per-project lines.
  if (all && !dryRun) {
    log(
      "apply --all: WRITING to every registered project directory (no --dry-run). " +
        "Re-run with --dry-run first if you have not already previewed this.",
    );
  }

  // keys.json auto-sync (card keys-json-doctor-drift-check): before this, only a full `wire` run
  // ever wrote the file, so a plain env-var rotation left it stale until the next full wire. A
  // --dry-run must leave the machine exactly as it found it (same rule the roleScope persistence
  // below follows) — skip the write there, but still say what WOULD have synced so a preview is
  // not silently different from the real run that follows it.
  if (dryRun) {
    const wouldSync = detectKeysStoreDrift();
    if (wouldSync.length > 0) {
      log(
        `apply: --dry-run — keys.json has ${wouldSync.length} key(s) out of sync with the ` +
          `environment (values never printed); a real run would sync them now.`,
      );
    }
  } else {
    const synced = syncKeysStoreFromEnv();
    if (synced.length > 0) {
      log(`apply: keys.json — synced ${synced.length} key(s) from the environment (values never printed).`);
    }
  }

  // Seed a fresh machine's roster BEFORE compiling — apply now refuses any declared role with
  // no local binding (reserve-unbound-inherits-session-model), so a bare `apply` on a machine
  // that never ran full `wire` needs this too, not just wire's own step 11 (see
  // seedDefaultRoleBindingsIfMissing's doc comment). No-op when roles.json already exists.
  if (selectedComponents.has("roles")) {
    seedDefaultRoleBindingsIfMissing("apply", {
      ...(atomProfile?.atoms.roles !== undefined ? { profileRoles: atomProfile.atoms.roles } : {}),
    });
  } else {
    log("apply: roles — not selected, default binding seed skipped.");
  }

  // WHERE roles go. An explicit `--roles=` wins; otherwise the machine policy in
  // ~/.petbox/wire.json, so a plain `apply` (a hook's, `update`'s, or full `wire`'s step 11)
  // never silently re-renders 90 project copies of roles the owner just moved into the profile.
  const { scope: roleScope, source: roleScopeSource } = resolveRoleScope(roleScopeFlag, homedir());
  log(`apply: roles → ${roleScope} scope (from ${roleScopeSource})`);
  if (roleScopeFlag !== undefined && !dryRun) {
    // Persist the DECISION, not the run. A --dry-run must leave the machine exactly as it found
    // it, this file included — a preview that changed the policy would make the next real run
    // behave differently from the one that was previewed.
    saveWireConfig({ roleScope: roleScopeFlag }, homedir());
    log(`apply: remembered roleScope=${roleScopeFlag} in ${wireConfigPath(homedir())}`);
  } else if (roleScopeFlag !== undefined && dryRun) {
    log(`apply: --dry-run — roleScope=${roleScopeFlag} NOT persisted (a preview writes nothing).`);
  }

  const adopt = createAdoptSet(adoptPaths);
  if (adopt.size > 0) {
    log(
      `apply: --adopt is active for ${adopt.size} explicitly named path(s). Nothing else changes ` +
        `behavior: any other unmarked file is still refused, and the run still exits ${WIRE_EXIT.hard}.`,
    );
  }

  if (all) {
    const code = await runApplyAll({
      offline,
      dryRun,
      roleScope,
      adopt,
      components: selectedComponents,
      ...(atomProfile !== undefined ? { atomProfile } : {}),
      ...(harnessFilter !== undefined ? { harnesses: harnessFilter } : {}),
      ...(skillsScopeFlag !== undefined ? { skillsScope: skillsScopeFlag } : {}),
    });
    // With an atom profile, a hard refusal (missing required atom) must not leave the
    // machine-global components delivered behind it — run them only after a pass that
    // did not hard-fail. Without a profile the historical order (protocol first) is kept.
    let protocolCode: number = WIRE_EXIT.ok;
    let agentsUserCode: number = WIRE_EXIT.ok;
    if (atomProfile === undefined) {
      protocolCode = runApplyProtocolComponent(selectedComponents, dryRun);
      agentsUserCode = runApplyAgentsUserComponent(selectedComponents, dryRun);
    } else if (code !== WIRE_EXIT.hard) {
      protocolCode = runApplyProtocolComponent(selectedComponents, dryRun);
      agentsUserCode = runApplyAgentsUserComponent(selectedComponents, dryRun);
    } else {
      const skipped = skipMachineGlobalComponentsAfterProfileHardFail("apply", selectedComponents);
      protocolCode = skipped.protocolCode;
      agentsUserCode = skipped.agentsUserCode;
    }
    logDeliverySummary("apply", {
      harnesses: harnessFilter ?? [],
      components: selectedComponents,
      ...(atomProfile !== undefined ? { profileName: atomProfile.name } : {}),
      results: [],
      protocolDelivered: protocolCode === WIRE_EXIT.ok && selectedComponents.has("protocol"),
      gitignoreDelivered: selectedComponents.has("gitignore"),
      agentsUserDelivered: agentsUserCode === WIRE_EXIT.ok && selectedComponents.has("agents-user"),
    });
    exitWith(strongestExitCode(code, protocolCode, agentsUserCode, reportUnmatchedAdopt(adopt)));
    return;
  }

  if (roleScope === "user") {
    // Without an atom profile the protocol component runs first, as before; with one it runs
    // after both passes and only if neither hard-failed (see the --all branch's comment).
    let protocolCode: number =
      atomProfile === undefined ? runApplyProtocolComponent(selectedComponents, dryRun) : WIRE_EXIT.ok;
    let agentsUserCode: number =
      atomProfile === undefined ? runApplyAgentsUserComponent(selectedComponents, dryRun) : WIRE_EXIT.ok;
    let userRoles: ApplyRunResult;
    if (selectedComponents.has("roles")) {
      userRoles = await applyUserRoles({
        dryRun,
        adopt,
        label: "apply [roles:user]",
        ...(atomProfile !== undefined ? { atomProfile } : {}),
        ...(harnessFilter !== undefined ? { harnesses: harnessFilter } : {}),
      });
    } else {
      log("apply [roles:user]: roles — not selected (--only/--except), user-profile render skipped.");
      userRoles = {
        code: WIRE_EXIT.ok,
        summary: summarize([]),
        writtenHarnesses: [],
        partialHarnesses: [],
        blockedHarnesses: [],
        hardError: false,
      };
    }
    const result = await performApply({
      offline,
      dryRun,
      roleScope,
      adopt,
      components: selectedComponents,
      ...(atomProfile !== undefined ? { atomProfile } : {}),
      ...(harnessFilter !== undefined ? { harnesses: harnessFilter } : {}),
      ...(skillsScopeFlag !== undefined ? { skillsScope: skillsScopeFlag } : {}),
      label: "apply",
    });
    if (atomProfile !== undefined) {
      if (userRoles.code !== WIRE_EXIT.hard && result.code !== WIRE_EXIT.hard) {
        protocolCode = runApplyProtocolComponent(selectedComponents, dryRun);
        agentsUserCode = runApplyAgentsUserComponent(selectedComponents, dryRun);
      } else {
        const skipped = skipMachineGlobalComponentsAfterProfileHardFail("apply", selectedComponents);
        protocolCode = skipped.protocolCode;
        agentsUserCode = skipped.agentsUserCode;
      }
    }
    reportSplitRunOutcome("apply", userRoles, result, dryRun);
    logDeliverySummary("apply", {
      harnesses: harnessFilter ?? [],
      components: selectedComponents,
      ...(atomProfile !== undefined ? { profileName: atomProfile.name } : {}),
      results: [userRoles, result],
      protocolDelivered: protocolCode === WIRE_EXIT.ok && selectedComponents.has("protocol"),
      gitignoreDelivered: selectedComponents.has("gitignore"),
      agentsUserDelivered: agentsUserCode === WIRE_EXIT.ok && selectedComponents.has("agents-user"),
    });
    exitWith(strongestExitCode(userRoles.code, result.code, protocolCode, agentsUserCode, reportUnmatchedAdopt(adopt)));
    return;
  }

  let protocolCode: number =
    atomProfile === undefined ? runApplyProtocolComponent(selectedComponents, dryRun) : WIRE_EXIT.ok;
  let agentsUserCode: number =
    atomProfile === undefined ? runApplyAgentsUserComponent(selectedComponents, dryRun) : WIRE_EXIT.ok;
  const result = await performApply({
    offline,
    dryRun,
    roleScope,
    adopt,
    components: selectedComponents,
    ...(atomProfile !== undefined ? { atomProfile } : {}),
    ...(harnessFilter !== undefined ? { harnesses: harnessFilter } : {}),
    ...(skillsScopeFlag !== undefined ? { skillsScope: skillsScopeFlag } : {}),
    label: "apply",
  });
  if (atomProfile !== undefined) {
    if (result.code !== WIRE_EXIT.hard) {
      protocolCode = runApplyProtocolComponent(selectedComponents, dryRun);
      agentsUserCode = runApplyAgentsUserComponent(selectedComponents, dryRun);
    } else {
      const skipped = skipMachineGlobalComponentsAfterProfileHardFail("apply", selectedComponents);
      protocolCode = skipped.protocolCode;
      agentsUserCode = skipped.agentsUserCode;
    }
  }
  // Same libuv race doctor/status hit (Assertion failed: !(handle->flags & UV_HANDLE_CLOSING),
  // src\win\async.c): performApply's workspace probe is a live network round-trip (the definition
  // resolve alongside it used to be a second one; it reads files now), and a hard process.exit()
  // right after races Windows' async-handle teardown for
  // whichever socket is still closing — the caller sees exit 127, not the WIRE_EXIT code apply's
  // own message just printed. exitWith (wire-exit.ts) is the one sanctioned spelling of the fix.
  logDeliverySummary("apply", {
    harnesses: harnessFilter ?? [],
    components: selectedComponents,
    ...(atomProfile !== undefined ? { profileName: atomProfile.name } : {}),
    results: [result],
    protocolDelivered: protocolCode === WIRE_EXIT.ok && selectedComponents.has("protocol"),
    gitignoreDelivered: selectedComponents.has("gitignore"),
    agentsUserDelivered: agentsUserCode === WIRE_EXIT.ok && selectedComponents.has("agents-user"),
  });
  exitWith(strongestExitCode(result.code, protocolCode, agentsUserCode, reportUnmatchedAdopt(adopt)));
}

/**
 * `--roles=user` is TWO write passes in one command: the machine profiles (applyUserRoles) and
 * then the project tree (performApply). Each one reports honestly about ITSELF, and each one's
 * refusal says "Nothing was written by this step" — but nothing used to reconcile them, so a run
 * where the first pass wrote 15 files and the second refused on a broken project layer ended with
 * "Nothing was written" as its last word and exit 1. That reads as "the machine is untouched",
 * which is false, and it is false in the direction that matters: the operator stops looking.
 *
 * So say it plainly, once, at the point where both outcomes are known. Only when they actually
 * disagree — a failed pass alongside a pass that already wrote — is there anything to reconcile;
 * a clean run and a wholly-failed run both speak for themselves already.
 */
function reportSplitRunOutcome(
  label: string,
  userRoles: ApplyRunResult,
  project: ApplyRunResult,
  dryRun: boolean,
): void {
  const wrote = userRoles.summary.filesWritten + userRoles.summary.removed;
  if (project.code === WIRE_EXIT.ok || wrote === 0) return;
  const verb = dryRun ? "would have changed" : "already changed";
  console.error(
    `${label}: PARTIAL RUN — the project-scope step above refused (exit ${project.code}) and ` +
      `changed nothing, but the user-scope step ${verb} ${wrote} file(s) under the harness ` +
      `profiles BEFORE it ran. The machine is not in the state it was in before this command. ` +
      `Fix what the refusal names, then re-run \`petbox-wire apply\` — it is idempotent, and the ` +
      `already-written profile files will report as unchanged.`,
  );
}

/**
 * A `--adopt` path apply never even looked at is a FAILED INSTRUCTION, not a no-op: the operator
 * typed a path (a typo, a stale one, one from a project not in this sweep) and got a silent exit
 * 0 with nothing adopted. Reported by name and folded into the exit code as a hard failure —
 * nothing was written on its account, so this can only ever turn a quiet success into a loud one.
 */
function reportUnmatchedAdopt(adopt: AdoptSet): number {
  const unmatched = adopt.unmatched();
  if (unmatched.length === 0) return WIRE_EXIT.ok;
  console.error(
    `apply: --adopt named ${unmatched.length} path(s) apply never considered — nothing was adopted for ` +
      `them (exit ${WIRE_EXIT.hard}):\n` +
      unmatched.map((p) => `  ${p}`).join("\n") +
      `\nCheck the spelling, and that the path is one apply actually writes in a registered project.`,
  );
  return WIRE_EXIT.hard;
}

// One row of `apply --all`'s per-project outcome — the "built-in row" for the card's requirement
// that a mass apply reports a understandable per-project verdict, not just an aggregate exit
// code. `outcome` is a closed enum so a caller (and a test) can branch on it without parsing
// prose: "written" — at least one file was written/would be written and nothing was refused;
// "unchanged" — the project was reached and every file already matched (a true no-op, dry or
// not); "refused" — at least one clobber refusal (see ApplyRunResult.hardError); "missing" — the
// registry's directory no longer exists on disk (a stale entry — this must NEVER abort the rest
// of the sweep, per the card); "error" — performApply threw something neither of the above
// covers (a genuinely unexpected failure for THIS project only).
export type RegistryApplyOutcome = "written" | "unchanged" | "refused" | "missing" | "error";

export type RegistryApplyRow = {
  readonly project: string;
  readonly dir: string;
  readonly outcome: RegistryApplyOutcome;
  readonly detail: string;
  readonly code: number;
};

/**
 * Run `performApply` once per entry in the global registry (~/.petbox/projects.json), instead of
 * once against the caller's own cwd. This is the "прогон по всему реестру" the card asks for:
 * one call sweeps every registered project directory, with a per-project outcome line, and a
 * directory that no longer exists on disk is reported and skipped — it never aborts the rest of
 * the run (bug this closes: there was no such command at all; `apply` only ever knew its own
 * cwd).
 *
 * Never throws: an unexpected failure for ONE registry entry is caught and reported as that
 * entry's own "error" row, exactly like the missing-directory case, so one bad entry can never
 * take down the sweep for the other seven. The RETURNED exit code is the strongest across every
 * row (wire-exit.ts's strongestExitCode) — a hard failure on entry 3 of 8 still shows every
 * other project's real outcome, but the process exit code still reflects it.
 */
async function runApplyAll(opts: {
  readonly offline: boolean;
  readonly dryRun: boolean;
  readonly roleScope: RoleScope;
  readonly adopt: AdoptSet;
  readonly components: ReadonlySet<DeliveryComponentId>;
  readonly atomProfile?: AtomProfile;
  readonly harnesses?: readonly HarnessId[];
  readonly skillsScope?: SkillsScope;
}): Promise<number> {
  const entries = readRegistry();
  const label = opts.dryRun ? "apply --all --dry-run" : "apply --all";
  log(`${label}: ${entries.length} registered project(s) in ${registryPath()}`);

  // Roles under the user scope are a MACHINE fact, not a per-project one: rendering them inside
  // the loop would write the identical 15 files eight times over. Once, up front, before any
  // project is touched — and its exit code folds into the sweep's like any row's.
  const userRoleCodes: number[] = [];
  if (opts.roleScope === "user" && opts.components.has("roles")) {
    const userRoles = await applyUserRoles({
      dryRun: opts.dryRun,
      adopt: opts.adopt,
      label: `${label} [roles:user]`,
      ...(opts.atomProfile !== undefined ? { atomProfile: opts.atomProfile } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
    });
    userRoleCodes.push(userRoles.code);
  }

  const rows: RegistryApplyRow[] = [];
  for (const entry of entries) {
    rows.push(await applyToRegistryEntry(entry, opts));
  }

  log("");
  log(`${label}: per-project outcome:`);
  for (const row of rows) {
    log(`${label}:   ${row.project} (${row.dir}) — ${row.outcome}: ${row.detail}`);
  }
  const written = rows.filter((r) => r.outcome === "written").length;
  const unchanged = rows.filter((r) => r.outcome === "unchanged").length;
  const refused = rows.filter((r) => r.outcome === "refused").length;
  const missing = rows.filter((r) => r.outcome === "missing").length;
  const errored = rows.filter((r) => r.outcome === "error").length;
  log(
    `${label}: summary — ${rows.length} project(s): written=${written} unchanged=${unchanged} ` +
      `refused=${refused} missing=${missing} error=${errored}.`,
  );

  const code = strongestExitCode(...userRoleCodes, ...rows.map((r) => r.code));
  return code;
}

/**
 * Render the role artifacts ONCE into the three harnesses' USER profiles (card:
 * normalize-all-environments-to-default item 1). 15 files instead of 90, and the only copy that
 * exists, so there is nothing left to drift against.
 *
 * The definition is the MACHINE-WIDE half of the cascade — base < user (definition-source.ts's
 * resolveUserScopeDefinition) — with the PROJECT layer deliberately excluded, and never resolved
 * against the caller's cwd (card: user-scope-roles-rendered-from-cwd-project-definition).
 * Measured 2026-09-02: the old code resolved a per-project server document against cwd, so the
 * SAME `apply --all --dry-run` reported "using server definition default v20" from $system and
 * "default v1" from pochtar — a run from the wrong directory silently downgraded the whole
 * machine profile to whichever project's document happened to be stale, and said nothing
 * alarming. User-scope roles are a MACHINE fact; writing N possibly-different documents to the
 * same 15 paths was always last-write-wins nonsense. Both layers used here are machine-wide, so:
 *   - deterministic by construction: identical bytes from any cwd, on any machine with the same
 *     kit build and the same ~/.petbox/agents — no registry lookup, no network, nothing per-cwd;
 *   - never "unavailable": the base ships inside the npm package (package.json's `files`
 *     allowlist) and is validated at module import time (agent-definition.ts's
 *     loadDefaultAgentDefinition) — a missing/corrupt copy throws loudly there, before this
 *     function ever runs, so there is no "source unreachable" branch to write here. The user
 *     layer is optional by design: absent = no opinion, never an error;
 *   - never a silent downgrade: a BROKEN user layer refuses the run below (loudly, naming the
 *     file) instead of quietly rendering the floor — the one thing D15 forbids is a resolve that
 *     keeps working off something other than what the operator wrote.
 *
 * Two things this deliberately does NOT do:
 *  - no pre-namespacing legacy cleanup (`worker.md` next to `petbox-worker.md`). Those unprefixed
 *    names were never written into a user profile by us, so there is nothing of ours to clean —
 *    the only thing such a probe could ever find is somebody else's file, which is exactly what
 *    `~/.factory/droids/worker.md` is on the owner's machine today.
 *  - no `.gitignore` policy. A harness profile is not a project checkout.
 * The orphan sweep always runs: a file cascade is never a degraded partial replica, so a role
 * dropped from it can never be mistaken for a network hiccup — its user-scope file must go too,
 * or it outlives the roster forever. (The project-scope path now agrees; see performApply.)
 */
async function applyUserRoles(opts: {
  readonly dryRun: boolean;
  readonly adopt: AdoptSet;
  readonly label: string;
  /** Atom profile (phase 4): same gate as performApply, against the machine-wide definition. */
  readonly atomProfile?: AtomProfile;
  /** Chain overrides recovered from local profiles (refresh seam — see
   * chainOverridesFromLocalProfiles): a derived profile's extended chain candidates
   * must survive a roles-write refresh that has no active --profile. The active
   * profile's own overrides, when present, win per chain key. */
  readonly chainOverrides?: Readonly<Record<string, unknown>> | undefined;
  /** `--harness` delivery filter (user-scope render only these harnesses). */
  readonly harnesses?: readonly HarnessId[];
}): Promise<ApplyRunResult> {
  const effectiveHarnesses: readonly HarnessId[] = opts.harnesses ?? HARNESS_IDS;
  if (effectiveHarnesses.includes("pi")) logPiTargetWarnings(opts.label);
  const mergedChainOverrides: Record<string, unknown> = {
    ...(opts.chainOverrides ?? {}),
    ...(opts.atomProfile?.overrides ?? {}),
  };
  const effectiveChainOverrides =
    Object.keys(mergedChainOverrides).length > 0 ? mergedChainOverrides : undefined;
  const ledger: ApplyLedger = createLedger();
  const emit = (action: ApplyAction): void => {
    ledger.record(action);
    const rendered = formatAction(opts.label, action, opts.dryRun);
    if (rendered.stderr) console.error(rendered.text);
    else log(rendered.text);
  };

  let definition: AgentDefinition;
  let rolesData: RolesFile;
  try {
    // base < user only — see this function's doc comment on why the project layer is excluded.
    // A broken user layer throws LayerSourceError straight into the catch below, before a single
    // profile file is touched.
    const local = resolveUserScopeDefinition({ homeDir: homedir() });
    if (local.errors.length > 0) {
      throw new Error(
        `the definition layer cascade reported ${local.errors.length} error(s):\n` +
          formatDefinitionErrors(local.errors) +
          `\nNothing was written by this step (${opts.label}). Fix the layer files named above, or remove them.`,
      );
    }
    definition = local.definition;
    // The base is already validated at module import time (agent-definition.ts) and the cascade
    // guarantees structural completeness of what it adds — re-validating here would be a second
    // copy of the same check, not extra safety.
    log(
      `${opts.label}: ${formatDefinitionLayersLine(local)} — machine-wide, same on every cwd ` +
        `running this build`,
    );
    log(`${opts.label}: per-field provenance — which layer supplied each field of each resolved role:`);
    log(formatDefinitionProvenance(local));
    const dangling = findDanglingTargets(definition);
    if (dangling.length > 0) {
      throw new Error(
        `definition "${definition.name}" names ${dangling.length} role(s) it does not define:\n` +
          formatDanglingTargets(dangling) +
          `\nNothing was written by this step (${opts.label}). Fix the definition (add the role, or drop the reference).`,
      );
    }
    rolesData = loadRoles(homedir(), { strict: true });
    if (opts.atomProfile !== undefined) {
      definition = applyAtomProfileGate({
        label: opts.label,
        profile: opts.atomProfile,
        definition,
        rolesData,
      });
    }
  } catch (e) {
    console.error(`${opts.label}: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    return {
      code: WIRE_EXIT.hard,
      summary: summarize(ledger.actions),
      writtenHarnesses: [],
      partialHarnesses: [],
      blockedHarnesses: [],
      hardError: true,
    };
  }

  const writtenHarnesses: string[] = [];
  const partialHarnesses: string[] = [];
  const blockedHarnesses: string[] = [];
  let clobberBlocked = false;
  // The sweep is unconditional here and in performApply alike: a file cascade is never a
  // degraded partial replica the way a network resolve could be (see the function doc comment).

  // Phase 6 user scope: machine-wide roles have no project/workspace — project/
  // envVar fall back to the kit defaults and workspace stays unresolved in this
  // context. Since card opencode-preload-context-hook no apply path renders preload
  // bodies (review P2 D2), that blocks nothing: roles write on the delivered-set
  // gate, and the BUILD of the preload runtime file filters project-scoped ids out
  // of user.json loudly (writePreloadRuntimeFile user scope, review P2 D1).
  // Delivered set = kit (or the profile's selection, when one is in play).
  const userPreloadCtx = preloadContextForApply({
    atomProfile: opts.atomProfile,
    definition,
    roles: rolesData,
  });
  for (const harness of effectiveHarnesses) {
    const dir = userAgentFilesRoot(harness, homedir());
    log(`${opts.label}: [${harness}] user-scope agent dir = ${dir}`);
    const rawRoleModels = resolveAgentRoles(rolesData, harness);
    // Phase 7 render seam (user scope): same first-resolved-candidate rendering and
    // missing-required block as the project apply path above.
    let roleModels: Record<string, string> = { ...rawRoleModels };
    try {
      const chainRes = resolveChainsForRender(definition, rolesData, harness, opts.label, effectiveChainOverrides);
      if (chainRes.missingRequired.length > 0) {
        blockedHarnesses.push(harness);
        continue;
      }
      roleModels = { ...rawRoleModels, ...chainRes.effectiveModels };
    } catch (err) {
      console.error(
        `${opts.label}: chain resolution failed for ${harness} — ${err instanceof Error ? err.message : String(err)}; roles for this harness NOT rendered`,
      );
      blockedHarnesses.push(harness);
      continue;
    }
    const plan = planApply(definition, harness, roleModels, userPreloadCtx, {
      petboxGate: petboxGateForHarness(opts.label, harness, { homeDir: homedir() }),
    });

    let writtenThisHarness = 0;
    let clobberedThisHarness = false;
    for (const file of plan.files) {
      // basename ONLY: planApply's relativePath carries the PROJECT layout, and two of the three
      // user-scope directories differ from it (opencode's is `agents`, not `agent`). Taking the
      // filename and re-rooting it is the whole translation — never a string edit of the path.
      const abs = join(dir, basename(file.relativePath));
      opts.adopt.consider(abs);
      const outcome = writeArtifact(abs, file.content, {
        dryRun: opts.dryRun,
        adopt: opts.adopt.has(abs),
      });
      if (outcome.kind === "blocked") {
        clobberBlocked = true;
        clobberedThisHarness = true;
        emit({ kind: "refuse", subject: "role", path: abs });
        continue;
      }
      if (outcome.reason !== "unchanged") {
        emit({
          kind: "write",
          subject: "role",
          path: abs,
          ...(outcome.reason === "own"
            ? { note: "updated in place — ours" }
            : outcome.reason === "adopted"
              ? { note: "ADOPTED — unmarked file overwritten because --adopt named this exact path" }
              : {}),
        });
        writtenThisHarness++;
      } else {
        emit({ kind: "unchanged", subject: "role", path: abs });
      }
    }

    for (const orphan of sweepOrphanArtifactsIn(dir, harness, definition, { dryRun: opts.dryRun })) {
      emit(
        orphan.outcome === "removed"
          ? {
              kind: "remove",
              subject: "orphan",
              path: orphan.path,
              note: `its role is no longer in definition "${definition.name}"`,
            }
          : {
              kind: "kept",
              subject: "orphan",
              path: orphan.path,
              note: "no role by that name in the definition",
            },
      );
    }

    for (const w of plan.warnings) console.error(`${opts.label}: warn — ${w}`);

    if (plan.violations.length > 0 || clobberedThisHarness) {
      if (plan.violations.length > 0) {
        console.error(formatApplyBlocked(plan.violations, plan.harness, plan.skippedRoles));
      }
      if (writtenThisHarness > 0) partialHarnesses.push(plan.harness);
      else blockedHarnesses.push(plan.harness);
    } else if (writtenThisHarness > 0) {
      writtenHarnesses.push(plan.harness);
    }
  }

  // User-scope apply has no registry project: its runtime file is user.json, and this
  // call touches ONLY that file (never a project's).
  writeChainRuntimeFile(definition, rolesData, opts.label, opts.dryRun, USER_CHAIN_RUNTIME_KEY, true, effectiveChainOverrides);
  // User-scope preload runtime: touches ONLY user.json (card opencode-preload-context-hook).
  writePreloadRuntimeFile(definition, opts.label, opts.dryRun, USER_PRELOAD_RUNTIME_KEY, true, true);
  const summaryCounts = summarize(ledger.actions);
  log(formatSummaryLine(opts.label, summaryCounts, opts.dryRun));
  if (opts.dryRun) {
    const rolePaths = ledger.actions
      .filter((a) => a.subject === "role")
      .map((a) => a.path.replace(/\\/g, "/"));
    const cc = rolePaths.filter((p) => p.includes("/.claude/agents/")).length;
    const oc = rolePaths.filter((p) => p.includes("/.config/opencode/agents/")).length;
    const pi = rolePaths.filter((p) => p.includes("/.pi/agent/agents/")).length;
    const price = rolesPrice(definition, userPreloadCtx);
    log(
      `${opts.label}: component preview (dry run — nothing written): roles: ${rolePaths.length} file outcome(s) ` +
      `(claude-code=${cc}, opencode=${oc}, pi=${pi}) ~${price.tokens} tok (${price.basis})`,
    );
  }
  const code = classifyApplyExit({
    hardError: clobberBlocked,
    hadTruthfulnessBlock: partialHarnesses.length > 0 || blockedHarnesses.length > 0,
    unintendedIncomplete: false,
  });
  return {
    code,
    summary: summaryCounts,
    writtenHarnesses,
    partialHarnesses,
    blockedHarnesses,
    hardError: clobberBlocked,
  };
}

async function applyToRegistryEntry(
  entry: RegistryEntry,
  opts: {
    readonly offline: boolean;
    readonly dryRun: boolean;
    readonly roleScope: RoleScope;
    readonly adopt: AdoptSet;
    readonly components: ReadonlySet<DeliveryComponentId>;
    readonly atomProfile?: AtomProfile;
    readonly harnesses?: readonly HarnessId[];
    readonly skillsScope?: SkillsScope;
  },
): Promise<RegistryApplyRow> {
  const dir = entry.prefix;
  if (!existsSync(dir)) {
    // A registry entry whose directory is gone (moved, deleted, a worktree cleaned up) must
    // never fail the whole sweep — the card is explicit about this trap. Reported, skipped, and
    // counted as "ok" for exit-code purposes (WIRE_EXIT.ok): a stale registry row is a cleanup
    // item for the owner, not a defect in THIS run.
    return {
      project: entry.project,
      dir,
      outcome: "missing",
      detail: `directory no longer exists — skipped (registry entry is stale)`,
      code: WIRE_EXIT.ok,
    };
  }
  try {
    const result = await performApply({
      offline: opts.offline,
      dryRun: opts.dryRun,
      roleScope: opts.roleScope,
      adopt: opts.adopt,
      components: opts.components,
      ...(opts.atomProfile !== undefined ? { atomProfile: opts.atomProfile } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
      ...(opts.skillsScope !== undefined ? { skillsScope: opts.skillsScope } : {}),
      cwd: dir,
      label: `apply[${entry.project}]`,
    });
    if (result.hardError) {
      return {
        project: entry.project,
        dir,
        outcome: "refused",
        detail:
          result.summary.refusedPaths.length > 0
            ? `refused to overwrite ${result.summary.refusedPaths.length} non-PetBox file(s)`
            : `hard failure (see log lines above)`,
        code: result.code,
      };
    }
    // filesWritten, not the old role-only counter: a project whose only change was twelve skill
    // files used to report "unchanged — no changes" here while the lines above it listed twelve
    // writes (observation apply-all-summary-undercounts-writes). Removals count as a change too —
    // a project that only had its role copies swept is not "unchanged" either.
    if (result.summary.filesWritten === 0 && result.summary.removed === 0) {
      return { project: entry.project, dir, outcome: "unchanged", detail: "no changes", code: result.code };
    }
    // Neutral wording on purpose ("writes=", not "would write"): the per-file lines are the only
    // place those two verbs appear, which is what lets the counting test grep for them and
    // compare against the summary without counting the summary itself (apply-ledger.ts).
    const parts = [
      `writes=${result.summary.filesWritten} (roles=${result.summary.roleFilesWritten} ` +
        `skills=${result.summary.skillFilesWritten})`,
      ...(result.summary.removed > 0 ? [`removals=${result.summary.removed}`] : []),
    ];
    return {
      project: entry.project,
      dir,
      outcome: "written",
      detail: parts.join(", "),
      code: result.code,
    };
  } catch (e) {
    // Genuinely unexpected — performApply itself already catches its own known failure modes and
    // returns a result record; reaching here means something outside that contract threw (e.g. a
    // filesystem permission error on THIS specific directory). One entry's surprise must not cost
    // the rest of the registry its results.
    return {
      project: entry.project,
      dir,
      outcome: "error",
      detail: e instanceof Error ? e.message : String(e),
      code: WIRE_EXIT.hard,
    };
  }
}

// Print active profile + agent/role/model tree from ~/.petbox/roles.json. Exit 0 when empty.
async function runRoles(argv: string[]): Promise<void> {
  // roles | roles export | roles --check-models  (+ optional --help)
  const sub = argv[1];
  if (sub === "--help" || sub === "-h") usage(0);
  if (sub === "--list-models") {
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
      if (a === "--help" || a === "-h") usage(0);
      usageError(`roles --list-models: unexpected argument: ${a}`);
    }
    await runRolesListModels();
    return;
  }
  if (sub === "--check-models") {
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
      if (a === "--help" || a === "-h") usage(0);
      usageError(`roles --check-models: unexpected argument: ${a}`);
    }
    await runRolesCheckModels();
    return;
  }
  if (sub === "export") {
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
      if (a === "--help" || a === "-h") usage(0);
      usageError(`roles export: unexpected argument: ${a}`);
    }
    const data = loadRoles();
    // stdout only — bootstrap for a new machine (document in usage).
    console.log(JSON.stringify(exportRolesBootstrap(data), null, 2));
    return;
  }
  if (sub !== undefined) {
    usageError(`roles: unexpected argument: ${sub}`);
  }
  const data = loadRoles();
  if (isEmptyRoles(data) && !data.profiles[data.activeProfile]) {
    log(
      `roles: no bindings in ${rolesPath()} (activeProfile would be "default").\n` +
        `  Bindings are local — set models in that file or via a future apply path; nothing is invented.`,
    );
    return;
  }
  log(formatResolvedBinding(data));
}

/**
 * `roles --check-models` — run the stage-B2 live gate over EVERY binding in roles.json and print
 * the three-way tally. READ-ONLY by construction: it loads the file, consults each harness's
 * source, and writes nothing anywhere.
 *
 * Opt-in rather than folded into plain `roles` because the sweep costs one network round trip and
 * one `opencode models` spawn (~2s total, once, thanks to the shared ModelSourceCache) — a price
 * a plain listing should not silently pay.
 *
 * Exit code is deliberately 0 even with INVALID rows: this verb REPORTS, it does not gate. The
 * gate lives on the write path (`model set`), which is where a mistake can still be prevented.
 */
async function runRolesCheckModels(): Promise<void> {
  const data = loadRoles();
  const rows = await checkRolesModelValidity(data, { cache: createModelSourceCache() });
  if (rows.length === 0) {
    log(`roles: no bindings in ${rolesPath()} — nothing to check.`);
    return;
  }
  const counts = { valid: 0, invalid: 0, unverified: 0 };
  for (const row of rows) {
    counts[row.validity.verdict]++;
    if (row.validity.verdict === "valid") continue;
    log(`${row.profile} / ${row.agent} / ${row.role} = ${row.validity.model}`);
    log(`  ${formatModelValidity(row.validity).split("\n").join("\n  ")}`);
  }
  log(
    `roles --check-models: ${rows.length} bindings — ${counts.valid} valid, ${counts.invalid} invalid, ` +
      `${counts.unverified} could not be verified.`,
  );
  log(
    `  "valid" means the catalog knows the identifier. It is NOT proof the model works: reach ` +
      `through the active provider and a working credential are separate questions.`,
  );
}

/**
 * `roles --list-models` — per-harness inventory of the ids each source can name on this
 * machine (model-validity.ts listHarnessModels). READ-ONLY and always exits 0, like
 * --check-models: this verb REPORTS what the sources know; it invents no catalog and a
 * failed source is printed as failed (never as "no models").
 */
async function runRolesListModels(): Promise<void> {
  for (const harness of HARNESS_IDS) {
    const listing = await listHarnessModels(harness, { cache: createModelSourceCache() });
    if (!listing.ok) {
      log(`roles --list-models: ${harness} — UNAVAILABLE (${listing.source}): ${listing.reason ?? "unknown reason"}`);
      continue;
    }
    log(`roles --list-models: ${harness} — ${listing.ids.length} id(s) (${listing.source}):`);
    for (const id of listing.ids) log(`  ${id}`);
    log(`  note: ${listing.note}`);
  }
}

// `catalog pull <source> [--overlay]` (phase 5, catalog-pull.ts): clone/update a git atom
// catalog into the resolver's cache. Argument-shape errors exit 2 via usageError(); a refused pull
// (dirty cache, broken catalog, clone failure) is operational — exit 1, cache not activated.
async function runCatalog(argv: string[]): Promise<void> {
  const sub = argv[1];
  if (sub === "--help" || sub === "-h") usage(0);
  if (sub !== "pull") {
    usageError(`catalog: expected "pull <source> [--overlay]"${sub ? `, got "${sub}"` : ""}`);
  }
  let source: string | undefined;
  let overlay = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--overlay") overlay = true;
    else if (a.startsWith("-")) {
      usageError(`catalog pull: unexpected argument: ${a}`);
    } else if (source === undefined) source = a;
    else {
      usageError(`catalog pull: unexpected argument: ${a}`);
    }
  }
  if (source === undefined || source.trim() === "") {
    usageError("catalog pull: requires a <source> (git URL or local path)");
  }
  try {
    const result = pullCatalog({ source, overlay, homeDir: homedir() });
    log(
      `catalog pull: ${result.action === "cloned" ? "cloned" : "updated"} '${source}' -> ${result.dir} ` +
        `(${result.target}, ${result.atomCount} atom(s) validated${result.head ? `, HEAD ${result.head}` : ""})`,
    );
  } catch (e) {
    if (e instanceof CatalogPullError) console.error(e.message);
    else console.error(`catalog pull: hard failure — ${e instanceof Error ? e.message : String(e)}`);
    exitWith(WIRE_EXIT.hard);
  }
}

// Atom-profile verbs (phase 4): list / show / save / export / apply. `use` below keeps its
// shipped roles.json meaning (set activeProfile) — atom-profile ACTIVATION is `profile
// apply <name>` ≡ `apply --profile <name>`; see atom-profile.ts's header for the fork.
// Argument-shape errors exit 2 via usageError(); a named profile/catalog that is missing or
// broken is an operational failure (exit 1 via exitWith) — the operator asked for a real
// thing and the machine answered badly, which is not a usage slip.
async function runAtomProfileCommand(sub: string, argv: string[]): Promise<void> {
  const { overlayDir, publicDir } = atomLayerDirs(homedir());
  const unexpected = (from: number): boolean => {
    for (let i = from; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue;
      if (a === "--help" || a === "-h") usage(0);
      usageError(`profile ${sub}: unexpected argument: ${a}`);
    }
    return true;
  };
  if (sub === "list") {
    unexpected(2);
    const profiles = listAtomProfiles(homedir(), { overlayDir, publicDir });
    if (profiles.length === 0) {
      log(
        `profile: no atom profiles in ${atomProfilesDir(homedir())}` +
          ` (overlay fallback ${join(overlayDir, "profiles")} and public catalog ${join(publicDir, "profiles")} also empty) — ` +
          `save one with: petbox-wire profile save <name>`,
      );
    }
    for (const p of profiles) {
      log(`profile: ${p.name} — atom profile (${p.source}, ${p.path})`);
    }
    const roles = loadRoles();
    const bindingProfiles = Object.keys(roles.profiles);
    log(
      `profile: roles.json binding profiles (model sets, managed by "profile use" — NOT atom ` +
        `profiles): ${bindingProfiles.length > 0 ? bindingProfiles.join(", ") : "(none)"}; ` +
        `activeProfile=${roles.activeProfile} (${rolesPath()})`,
    );
    return;
  }
  const name = argv[2];
  if (!name || name.startsWith("-")) {
    usageError(`profile ${sub}: requires a non-empty <name>`);
  }
  if (sub === "apply") {
    await runApply(["apply", "--profile", name, ...argv.slice(3)]);
    return;
  }
  const loadOrExit = (): AtomProfile | undefined => {
    try {
      return loadAtomProfile(name, homedir(), { overlayDir, publicDir });
    } catch (e) {
      console.error(`profile ${sub}: ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return undefined;
    }
  };
  // The definition `show`/`save` resolve against: the same local cascade apply compiles
  // (base < user < project, from cwd's root). A broken layer is a hard failure here too.
  const definitionOrExit = (): AgentDefinition | undefined => {
    try {
      const local = resolveLocalDefinition({ root: resolveApplyRoot(process.cwd()).root });
      if (local.errors.length > 0) {
        throw new Error(
          `the definition layer cascade reported ${local.errors.length} error(s):\n` +
            formatDefinitionErrors(local.errors),
        );
      }
      validateAgentDefinition(local.definition);
      return local.definition;
    } catch (e) {
      console.error(`profile ${sub}: hard failure — ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return undefined;
    }
  };
  const resolveForShow = (profile: AtomProfile, definition: AgentDefinition) => {
    const roles = loadRoles();
    const layers = buildAtomLayers({
      definition,
      templatesRoot: join(HERE, "templates"),
      roles,
      project: definition.name,
      homeDir: homedir(),
    });
    const resolution = resolveAtomProfile(profile, layers, {
      roles: new Set(definition.roles.map((r) => r.slug)),
      skills: renderableSkillIds(layers),
    });
    return { roles, resolution };
  };

  if (sub === "derive") {
    const sourceName = argv[2];
    const newName = argv[3];
    if (!sourceName || sourceName.startsWith("-") || !newName || newName.startsWith("-")) {
      usageError("profile derive: requires <source> <new-name> --harness <harness>");
    }
    let deriveHarness: string | undefined;
    let extendChains = false;
    for (let i = 4; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue;
      if (a === "--help" || a === "-h") usage(0);
      else if (a === "--harness") deriveHarness = argv[++i];
      else if (a.startsWith("--harness=")) deriveHarness = a.slice("--harness=".length);
      else if (a === "--extend-chains") extendChains = true;
      else {
        usageError(`profile derive: unexpected argument: ${a}`);
      }
    }
    if (!deriveHarness || !(HARNESS_IDS as readonly string[]).includes(deriveHarness)) {
      usageError(
        `profile derive: --harness is required and must be one of ${HARNESS_IDS.join(", ")} (got '${deriveHarness ?? ""}')`,
      );
    }
    try {
      assertAtomProfileName(newName!, join(atomProfilesDir(homedir()), `${newName}.json`));
    } catch (e) {
      usageError(`profile derive: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      assertDeriveDestinationFree(newName!, homedir());
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      exitWith(WIRE_EXIT.hard);
      return;
    }
    let sourceProfile: AtomProfile;
    try {
      sourceProfile = loadAtomProfile(sourceName!, homedir(), { overlayDir, publicDir });
    } catch (e) {
      console.error(`profile derive: ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return;
    }
    const definition = definitionOrExit();
    if (!definition) return;
    try {
      const roles = loadRoles();
      const layers = buildAtomLayers({
        definition,
        templatesRoot: join(HERE, "templates"),
        roles,
        project: definition.name,
        homeDir: homedir(),
      });
      const result = deriveAtomProfile(sourceProfile, newName!, {
        targetHarness: deriveHarness,
        roles,
        aliases: loadModelAliases(homedir()),
        layers,
        extendChains,
      });
      const path = saveAtomProfile(result.profile, homedir());
      for (const line of result.lines) log(`profile: ${line}`);
      log(
        `profile: derived atom profile "${newName}" -> ${path} (local only; overlay/public catalogs untouched; ` +
          `validate with: petbox-wire doctor --profile ${newName})`,
      );
    } catch (e) {
      console.error(`profile derive: ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return;
    }
    return;
  }
  if (sub === "export") {
    unexpected(3);
    const profile = loadOrExit();
    if (!profile) return;
    console.log(JSON.stringify(profile, null, 2));
    return;
  }
  if (sub === "show") {
    unexpected(3);
    const profile = loadOrExit();
    if (!profile) return;
    const definition = definitionOrExit();
    if (!definition) return;
    let resolved: ReturnType<typeof resolveForShow>;
    try {
      resolved = resolveForShow(profile, definition);
    } catch (e) {
      console.error(`profile show: hard failure — ${e instanceof Error ? e.message : String(e)}`);
      exitWith(WIRE_EXIT.hard);
      return;
    }
    for (const line of formatAtomProfileReport(profile, resolved.resolution)) {
      log(`profile: ${line}`);
    }
    for (const diff of bindingPreferenceDiffs(profile, resolved.roles)) {
      // One branch for models AND chains: a profile binding is a PREFERENCE and apply/model-set
      // never writes roles.json from it — `model set` takes both forms (chain:<id> included, for
      // the primary agent `orchestrator@opencode` just like for a worker), so the same adopt
      // command is the whole answer either way.
      console.error(
        `profile: binding preference ${diff.key}: profile wants '${diff.preference}', roles.json has ` +
          `${diff.current !== null ? `'${diff.current}'` : "(unbound)"} — NOT written; adopt with: ${modelSetHint(diff)}`,
      );
    }
    if (resolved.resolution.missingRequired.length > 0) {
      exitWith(WIRE_EXIT.hard);
    }
    return;
  }
  // save
  let rolesSubset: string[] | undefined;
  let skillsSubset: string[] | undefined;
  let protocolMode: ProtocolMode | undefined;
  let saveSkillsScope: SkillsScope | undefined;
  let noBindings = false;
  const parseIdList = (flag: string, value: string | undefined): string[] => {
    if (value === undefined || value.trim() === "") {
      usageError(`profile save: ${flag} requires a comma-separated list`);
    }
    const ids = value.split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) {
      usageError(`profile save: ${flag} requires a comma-separated list`);
    }
    return ids;
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--roles") rolesSubset = parseIdList("--roles", argv[++i]);
    else if (a.startsWith("--roles=")) rolesSubset = parseIdList("--roles", a.slice("--roles=".length));
    else if (a === "--skills") skillsSubset = parseIdList("--skills", argv[++i]);
    else if (a.startsWith("--skills=")) skillsSubset = parseIdList("--skills", a.slice("--skills=".length));
    else if (a === "--protocol") {
      const v = argv[++i]?.trim();
      if (!v || !(PROTOCOL_MODES as readonly string[]).includes(v)) {
        usageError(`profile save: --protocol must be one of ${PROTOCOL_MODES.join("|")} (got '${argv[i] ?? ""}')`);
      }
      protocolMode = v as ProtocolMode;
    } else if (a === "--skills-scope") {
      saveSkillsScope = parseSkillsScope(argv[++i], "profile save");
    } else if (a.startsWith("--skills-scope=")) {
      saveSkillsScope = parseSkillsScope(a.slice("--skills-scope=".length), "profile save");
    } else if (a === "--no-bindings") noBindings = true;
    else if (a.startsWith("--")) {
      usageError(`profile save: unexpected argument: ${a}`);
    } else {
      usageError(`profile save: unexpected argument: ${a}`);
    }
  }
  try {
    assertAtomProfileName(name, join(atomProfilesDir(homedir()), `${name}.json`));
  } catch (e) {
    usageError(`profile save: ${e instanceof Error ? e.message : String(e)}`);
  }
  const definition = definitionOrExit();
  if (!definition) return;
  const kitRoleIds = definition.roles.map((r) => r.slug);
  const kitSkillIds = PROJECT_SKILLS.map((s) => s.dir);
  if (rolesSubset !== undefined) {
    const unknown = rolesSubset.filter((id) => !kitRoleIds.includes(id));
    if (unknown.length > 0) {
      usageError(`profile save: unknown role id(s): ${unknown.join(", ")} (kit roles: ${kitRoleIds.join(", ")})`);
    }
  }
  if (skillsSubset !== undefined) {
    const unknown = skillsSubset.filter((id) => !kitSkillIds.includes(id));
    if (unknown.length > 0) {
      usageError(`profile save: unknown skill id(s): ${unknown.join(", ")} (kit skills: ${kitSkillIds.join(", ")})`);
    }
  }
  const profile = defaultAtomProfile(name, {
    kitRoleIds,
    kitSkillIds,
    roles: loadRoles(),
    includeBindings: !noBindings,
    ...(rolesSubset !== undefined ? { rolesSubset } : {}),
    ...(skillsSubset !== undefined ? { skillsSubset } : {}),
    ...(protocolMode !== undefined ? { protocol: protocolMode } : {}),
    ...(saveSkillsScope !== undefined ? { skillsScope: saveSkillsScope } : {}),
  });
  let path: string;
  try {
    path = saveAtomProfile(profile, homedir());
  } catch (e) {
    console.error(`profile save: ${e instanceof Error ? e.message : String(e)}`);
    exitWith(WIRE_EXIT.hard);
    return;
  }
  log(
    `profile: saved atom profile "${name}" -> ${path} ` +
      `(${profile.atoms.roles?.length ?? 0} role(s), ${profile.atoms.skills?.length ?? 0} skill(s), ` +
      `${Object.keys(profile.bindings).length} binding preference(s)${noBindings ? " — bindings skipped (--no-bindings)" : " snapshotted from roles.json (preferences only; roles.json was not changed)"}, skillsScope=${profile.atoms.skillsScope ?? "user"})`,
  );
}

// profile use <name> — set activeProfile; create empty shell if missing.
async function runProfile(argv: string[]): Promise<void> {
  const sub = argv[1];
  if (sub === "--help" || sub === "-h") usage(0);
  if (sub === "list" || sub === "show" || sub === "save" || sub === "export" || sub === "apply" || sub === "derive") {
    await runAtomProfileCommand(sub, argv);
    return;
  }
  if (sub !== "use") {
    usageError(
      `profile: expected "use <name>" (roles.json model-binding profile) or list|show|save|export|apply <name> (atom profiles) or derive <source> <new-name> --harness <harness> [--extend-chains]${sub ? `, got "${sub}"` : ""}`,
    );
  }
  const name = argv[2];
  if (!name || name.startsWith("-")) {
    usageError("profile use: requires a non-empty <name>");
  }
  // --force/-f (fix D1): confirms the author pi config for the derived refresh below —
  // without it pi role files are NOT refreshed (bindings still switch). Nothing else.
  let profileUseForce = false;
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--force" || a === "-f") profileUseForce = true;
    else {
      usageError(`profile use: unexpected argument: ${a}`);
    }
  }
  const before = loadRoles();
  const created = !before.profiles[name];
  const next = useProfile(before, name);
  saveRoles(next);
  log(
    `profile: activeProfile = "${next.activeProfile}"` +
      (created ? " (created empty profile shell)" : "") +
      `\n  wrote ${rolesPath()}`,
  );
  // Refresh scope (fix D1): the agents BOUND in the newly activated profile — the only
  // harnesses whose rendered model lines this switch can change. A profile with no
  // bindings refreshes nothing (and says so in the summary line).
  const useScope: readonly HarnessId[] = [
    ...new Set(
      Object.keys(next.profiles[name]?.agents ?? {})
        .map((a) => canonicalAgentId(a))
        .filter(isKnownHarness),
    ),
  ];
  await refreshDerivedArtifactsAfterRolesWrite("profile use", { harnesses: useScope, force: profileUseForce });
}

// A (profile, agent, role) cell as a one-line address, for slice-op output ("покажи, что именно
// изменится" — the card's own predictability requirement).
function cellLabel(cell: SliceCell): string {
  return `${cell.profile}/${cell.agent}/${cell.role}`;
}

// Shared --agent/--all-agents/--profile/--all-profiles[/--allow-unknown-model] flag scan for
// model set/unset/reset (task role-model-bindings-review-refactor, stage D) — ONE parser so the
// three verbs cannot drift into three slightly different flag grammars.
type ModelSliceFlags = {
  readonly agent: string;
  readonly allAgents: boolean;
  readonly profile: string | undefined;
  readonly allProfiles: boolean;
  readonly allowUnknownModel: boolean;
  /** `--force`/`-f`: confirm the author pi config for the derived-refresh pass only (D1) —
   * a pi role-file refresh without it is refused with the PI_TARGET_WARNINGS requirements;
   * the binding write itself is never gated. */
  readonly force: boolean;
};

function parseModelSliceFlags(
  argv: string[],
  startIdx: number,
  cmdLabel: string,
  opts: { readonly allowUnknownModelFlag: boolean },
): ModelSliceFlags {
  // --agent is REQUIRED (card wire-harness-required-pi-force, owner addition — command
  // symmetry with --harness): the historical silent default to claude-code made a binding
  // write land on a harness nobody named. Pass --agent <id> for one cell, or --all-agents
  // for the whole slice; there is no default agent anymore.
  let agent = "";
  let allAgents = false;
  let profile: string | undefined;
  let allProfiles = false;
  let allowUnknownModel = false;
  let force = false;
  for (let i = startIdx; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    else if (a === "--force" || a === "-f") force = true;
    else if (a === "--agent") agent = argv[++i] ?? "";
    else if (a === "--all-agents") allAgents = true;
    else if (a === "--profile") profile = argv[++i];
    else if (a === "--all-profiles") allProfiles = true;
    else if (opts.allowUnknownModelFlag && a === "--allow-unknown-model") allowUnknownModel = true;
    else {
      usageError(`${cmdLabel}: unexpected argument: ${a}`);
    }
  }
  if (!allAgents && !agent.trim()) {
    usageError(
      `${cmdLabel}: --agent is required (valid agents: ${CANONICAL_AGENT_IDS.join(", ")}; or pass ` +
        `--all-agents for every agent) — there is no default agent. Nothing was written`,
    );
  }
  if (profile !== undefined && allProfiles) {
    usageError(`${cmdLabel}: --profile and --all-profiles are mutually exclusive`);
  }
  return { agent, allAgents, profile, allProfiles, allowUnknownModel, force };
}

/** The derived-refresh scope for a model command (fix D1): exactly the harness(es) this
 * invocation named — the one `--agent`, or every canonical agent under `--all-agents`.
 * Never the whole canon by default: a claude-code binding write must not silently render
 * pi/opencode role files. */
function modelRefreshScope(flags: ModelSliceFlags): readonly HarnessId[] {
  const agents = flags.allAgents ? [...CANONICAL_AGENT_IDS] : [canonicalAgentId(flags.agent)];
  return [...new Set(agents.filter(isKnownHarness))];
}

// Print the SAME three-outcome wording runModelSet has used since stage B2, once per agent this
// gate ran against — the wording itself is unchanged; stage D only adds the loop and the
// optional agent prefix for the slice form ("written unverified" must never read as approval,
// and "does not know this id" must never read as an unreachable source).
function logModelValidity(validity: ModelValidity, agentPrefix?: string): void {
  const p = agentPrefix ? `${agentPrefix}: ` : "";
  if (validity.verdict === "invalid") {
    log(`model: ${p}WARN — the live source says this id is not valid: ${validity.detail}`);
    log(`  source: ${validity.source}`);
    log(`  Written anyway (this harness's source describes THIS machine, not the model's existence).`);
  } else if (validity.verdict === "unverified") {
    log(`model: ${p}COULD NOT VERIFY — ${validity.detail}`);
    log(`  source: ${validity.source}`);
    log(`  This is NOT a claim that the model is wrong; the source could not be consulted.`);
  } else {
    log(`model: ${p}verified — ${validity.detail}`);
    log(`  source: ${validity.source}`);
    log(`  Known to that catalog. That is NOT proof the model works: reachability through the`);
    log(`  active provider and a working credential are separate questions.`);
  }
}

// model set/unset/reset — the tool verbs for a role→model binding (spec binding-set-by-tool):
// before `model set` existed at all, ~/.petbox/roles.json could ONLY be written by hand-editing
// an undocumented JSON format, and hand-editing it wrong is exactly how the 2026-07-12 incident (a
// droid id in the claude-code block) happened.
//
// TWO gates run for `model set`, and they answer DIFFERENT questions — do not merge them:
//   1. setRoleModel's shape gate (harness-models.ts's classifyModel) — "is this even the right
//      harness's kind of id?", offline, and the only thing that existed before stage B2.
//   2. checkModelValidity's LIVE gate (model-validity.ts, stage B2) — "does the catalog that
//      would have to resolve this id actually know it?", against this machine's real
//      qwen/droid/codex/opencode sources. Three outcomes; `unverified` (source unreachable) never
//      becomes `invalid` and never blocks, because a missing key is not evidence about a model.
//
// `--all-roles`/`--all-agents`/`--all-profiles` (task role-model-bindings-review-refactor, stage
// D, defect #5) turn a single-cell edit into a SLICE edit — a whole harness across every role, one
// role across every harness, or every profile at once — reusing the exact same single-cell
// primitives per cell (roles.ts's setRoleModelSlice/unsetRoleModelSlice/resetRoleModelSlice), so
// there is no second offline validation path and no second CLI grammar. The live gate (2) runs
// ONCE per DISTINCT canonical agent the slice touches, sharing one ModelSourceCache — the model
// value is the SAME literal string across the whole slice, so per-cell repeats would just be the
// same network round trip N times over for no new information. `unset`/`reset` need no live gate
// at all: `unset` validates nothing, and `reset` writes the kit's OWN known-good default, never a
// user-supplied id.
async function runModel(argv: string[]): Promise<void> {
  const sub = argv[1];
  if (sub === "--help" || sub === "-h") usage(0);
  if (sub === "set") {
    await runModelSet(argv);
    return;
  }
  if (sub === "unset") {
    await runModelUnset(argv);
    return;
  }
  if (sub === "reset") {
    await runModelReset(argv);
    return;
  }
  usageError(
    `model: expected "set <role> <model>", "unset <role>" or "reset <role>"${sub ? `, got "${sub}"` : ""}`,
  );
}

// model set <role|--all-roles> <model> (--agent <id>|--all-agents) [--profile <name>|--all-profiles]
//           [--allow-unknown-model]
async function runModelSet(argv: string[]): Promise<void> {
  const roleArg = argv[2];
  const allRoles = roleArg === "--all-roles";
  if (!allRoles && (!roleArg || roleArg.startsWith("-"))) {
    usageError("model set: requires a non-empty <role>, or --all-roles");
  }
  const model = argv[3];
  if (!model || model.startsWith("-")) {
    usageError("model set: requires a non-empty <model> (use `model unset <role>` to clear a binding)");
  }
  const flags = parseModelSliceFlags(argv, 4, "model set", { allowUnknownModelFlag: true });

  // Every distinct canonical agent this invocation touches — one entry for the single-cell path,
  // up to CANONICAL_AGENT_IDS.length for --all-agents. The live gate runs once per entry, sharing
  // one cache, BEFORE anything is loaded or written: a binding refused here never reaches the file
  // at all.
  const agents = flags.allAgents ? [...CANONICAL_AGENT_IDS] : [canonicalAgentId(flags.agent)];
  const validityCache = createModelSourceCache();
  const validityByAgent = new Map<string, ModelValidity>();
  for (const agent of agents) {
    validityByAgent.set(agent, await checkModelValidity(agent, model, { cache: validityCache }));
  }
  const blocked = agents.filter((a) => {
    const v = validityByAgent.get(a);
    return v !== undefined && v.verdict === "invalid" && v.blocking && !flags.allowUnknownModel;
  });
  if (blocked.length > 0) {
    for (const a of blocked) {
      const v = validityByAgent.get(a);
      if (v) console.error(`  - ${a}: ${v.detail}\n    source: ${v.source}`);
    }
    console.error(
      `model set: REFUSED — the live source says '${model}' is not valid for ${blocked.length} of ` +
        `${agents.length} agent(s) in this request. Pass --allow-unknown-model to write it anyway ` +
        `if you are certain.`,
    );
    exitWith(WIRE_EXIT.truthfulness);
    return;
  }

  const before = loadRoles();

  if (!allRoles && !flags.allAgents) {
    // Single cell — byte-for-byte the pre-slice behavior.
    const result = setRoleModel(before, {
      agent: flags.agent,
      role: roleArg,
      model,
      ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
      allowUnknownModel: flags.allowUnknownModel,
    });
    const canon = canonicalAgentId(flags.agent);
    const profileName = (flags.profile ?? "").trim() || before.activeProfile;
    if (!result.ok) {
      console.error(`model set: REFUSED — ${result.reason}`);
      exitWith(WIRE_EXIT.truthfulness);
      return;
    }
    saveRoles(result.data);
    log(`model: set ${canon}/${roleArg} = ${model} (profile "${profileName}")`);
    if (result.warning) log(`model: warn — ${result.warning}`);
    const v = validityByAgent.get(canon);
    if (v) logModelValidity(v);
    log(`  wrote ${rolesPath()}`);
    await refreshDerivedArtifactsAfterRolesWrite("model set", { harnesses: modelRefreshScope(flags), force: flags.force });
    log(`next: petbox-wire apply --harness <list>`);
    return;
  }

  // Slice form: same model, every cell the selector expands to. The live gate already ran above
  // (once per distinct agent) — this only re-runs the OFFLINE shape gate per cell, same as ever.
  const sel = {
    profiles: flags.allProfiles ? ("all" as const) : [flags.profile?.trim() || before.activeProfile],
    agents: flags.allAgents ? ("all" as const) : [flags.agent],
    roles: allRoles ? ("all" as const) : [roleArg as string],
    model,
    allowUnknownModel: flags.allowUnknownModel,
  };
  const result = setRoleModelSlice(before, sel);
  if (!result.ok) {
    // Per-cell detail first, the anchored summary line immediately before the exit (kept within
    // wire-process-exit-whitelist.test.ts's 3-line lookback window on purpose). This exit can be
    // preceded by the live-gate's network round trip above, so it ends the run through exitWith,
    // never a raw process.exit — the same libuv socket-teardown reasoning stage B2 applied to the
    // single-cell path.
    for (const o of result.outcomes) {
      if (!o.ok) console.error(`  - ${cellLabel(o.cell)}: ${o.reason}`);
    }
    console.error(`model set (slice): REFUSED — ${result.reason}`);
    exitWith(WIRE_EXIT.truthfulness);
    return;
  }
  saveRoles(result.data);
  log(`model set (slice): ${result.changes.length} cell(s) set to "${model}":`);
  for (const c of result.changes) {
    log(`  ${cellLabel(c.cell)}: ${c.modelBefore ?? "(unbound)"} -> ${c.modelAfter}`);
  }
  for (const c of result.changes) {
    if (c.warning) log(`model: warn — ${cellLabel(c.cell)}: ${c.warning}`);
  }
  for (const agent of agents) {
    const v = validityByAgent.get(agent);
    if (v) logModelValidity(v, agents.length > 1 ? agent : undefined);
  }
  log(`  wrote ${rolesPath()}`);
  await refreshDerivedArtifactsAfterRolesWrite("model set", { harnesses: modelRefreshScope(flags), force: flags.force });
  log(`next: petbox-wire apply --harness <list>`);
}

// model unset <role|--all-roles> (--agent <id>|--all-agents) [--profile <name>|--all-profiles]
async function runModelUnset(argv: string[]): Promise<void> {
  const roleArg = argv[2];
  const allRoles = roleArg === "--all-roles";
  if (!allRoles && (!roleArg || roleArg.startsWith("-"))) {
    usageError("model unset: requires a non-empty <role>, or --all-roles");
  }
  const flags = parseModelSliceFlags(argv, 3, "model unset", { allowUnknownModelFlag: false });

  const before = loadRoles();

  if (!allRoles && !flags.allAgents) {
    const result = unsetRoleModel(before, {
      agent: flags.agent,
      role: roleArg,
      ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
    });
    saveRoles(result.data);
    const canon = canonicalAgentId(flags.agent);
    const profileName = (flags.profile ?? "").trim() || before.activeProfile;
    if (result.removed) {
      log(`model: unset ${canon}/${roleArg} (profile "${profileName}") — binding removed.`);
    } else {
      log(`model: ${canon}/${roleArg} had no binding in profile "${profileName}" — nothing to remove.`);
    }
    log(`  wrote ${rolesPath()}`);
    await refreshDerivedArtifactsAfterRolesWrite("model unset", { harnesses: modelRefreshScope(flags), force: flags.force });
    log(`next: petbox-wire apply --harness <list>`);
    return;
  }

  const sel = {
    profiles: flags.allProfiles ? ("all" as const) : [flags.profile?.trim() || before.activeProfile],
    agents: flags.allAgents ? ("all" as const) : [flags.agent],
    roles: allRoles ? ("all" as const) : [roleArg as string],
  };
  const result = unsetRoleModelSlice(before, sel);
  saveRoles(result.data);
  const removed = result.changes.filter((c) => c.removed);
  log(`model unset (slice): ${removed.length} of ${result.changes.length} cell(s) had a binding removed:`);
  for (const c of removed) log(`  ${cellLabel(c.cell)}: removed`);
  log(`  wrote ${rolesPath()}`);
  await refreshDerivedArtifactsAfterRolesWrite("model unset", { harnesses: modelRefreshScope(flags), force: flags.force });
  log(`next: petbox-wire apply --harness <list>`);
}

// model reset <role|--all-roles> (--agent <id>|--all-agents) [--profile <name>|--all-profiles]
//
// Explicit "give this cell back to the kit" (task role-model-bindings-review-refactor, stage D):
// unlike seedMissingRoleBindings (which only ever refreshes a cell ALREADY labelled "kit"), reset
// overwrites unconditionally — including an "owner" binding — and stamps origin "kit", so the
// next default change reaches this cell automatically again. A cell with no kit default at all
// (opencode; a role name the kit's seed does not know) is reported, never invented.
async function runModelReset(argv: string[]): Promise<void> {
  const roleArg = argv[2];
  const allRoles = roleArg === "--all-roles";
  if (!allRoles && (!roleArg || roleArg.startsWith("-"))) {
    usageError("model reset: requires a non-empty <role>, or --all-roles");
  }
  const flags = parseModelSliceFlags(argv, 3, "model reset", { allowUnknownModelFlag: false });

  const before = loadRoles();

  if (!allRoles && !flags.allAgents) {
    const result = resetRoleModelToKitDefault(before, {
      agent: flags.agent,
      role: roleArg,
      ...(flags.profile !== undefined ? { profile: flags.profile } : {}),
    });
    const canon = canonicalAgentId(flags.agent);
    const profileName = (flags.profile ?? "").trim() || before.activeProfile;
    if (!result.ok) {
      console.error(`model reset: REFUSED — ${result.reason}`);
      process.exit(WIRE_EXIT.truthfulness);
    }
    saveRoles(result.data);
    log(
      `model: reset ${canon}/${roleArg} (profile "${profileName}") — ` +
        `${result.modelBefore ?? "(unbound)"} -> ${result.modelAfter} [origin: kit]`,
    );
    log(`  wrote ${rolesPath()}`);
    await refreshDerivedArtifactsAfterRolesWrite("model reset", { harnesses: modelRefreshScope(flags), force: flags.force });
    log(`next: petbox-wire apply --harness <list>`);
    return;
  }

  const sel = {
    profiles: flags.allProfiles ? ("all" as const) : [flags.profile?.trim() || before.activeProfile],
    agents: flags.allAgents ? ("all" as const) : [flags.agent],
    roles: allRoles ? ("all" as const) : [roleArg as string],
  };
  const result = resetRoleModelSlice(before, sel);
  saveRoles(result.data);
  const applied = result.changes.filter((c): c is Extract<(typeof result.changes)[number], { ok: true }> => c.ok);
  const skipped = result.changes.filter((c) => !c.ok);
  log(`model reset (slice): ${applied.length} of ${result.changes.length} cell(s) reset to the kit default [origin: kit]:`);
  for (const c of applied) log(`  ${cellLabel(c.cell)}: ${c.modelBefore ?? "(unbound)"} -> ${c.modelAfter}`);
  if (skipped.length > 0) {
    log(`model reset (slice): ${skipped.length} cell(s) skipped — no kit default to reset to:`);
    for (const c of skipped) if (!c.ok) log(`  ${cellLabel(c.cell)}: ${c.reason}`);
  }
  log(`  wrote ${rolesPath()}`);
  await refreshDerivedArtifactsAfterRolesWrite("model reset", { harnesses: modelRefreshScope(flags), force: flags.force });
  log(`next: petbox-wire apply --harness <list>`);
}

// `layers` — diagnostic-only subcommand answering the two questions manual `find` + hashing used
// to answer by hand (card role-definition-cascade-revisit, requirement 1, never covered by the
// accepted idea's spec_plan): which definition LAYERS exist on this machine, where they
// physically live, and — by FIELD, not "the files differ" — what they disagree about. Read-only:
// never writes, never gates apply's own exit code.
//
// Built entirely on layer-cascade.ts's resolveDefinitionLayers — this file does not re-derive a
// second comparator. With NO arguments it now checks EXACTLY what apply/doctor/status resolve:
// definition-source.ts's canonical layer list (`~/.petbox/agents` for user,
// `<project root>/.petbox/agents` for project) laid over the kit's shipped base
// (default-agents.json). That used to be this command's own documented guess, printed with a
// disclaimer that the base "is not yet a layer directory (client-side merge, P5, has not
// landed)" — both the guess and the disclaimer are gone, because the merge landed (card
// wire-stops-fetching-definition) and there is now one list, in one module, that everything uses.
//
// Passing explicit directories keeps the OTHER mode: your list, literally, lowest priority
// first, with NO base underneath it. That is what makes the command usable as a bench for an
// arbitrary layout (a scratch pair of directories, a candidate layer before it is installed)
// rather than only for the machine's real one.
//
// The trap this must not repeat (observation doctor-drift-check-silent-skip-unregistered-dir):
// "no divergence" and "could not check" must never look the same. Every early return below prints
// to stderr and uses a DIFFERENT exit code (LAYERS_EXIT.cannotCheck) than both the clean path
// (LAYERS_EXIT.ok) and the found-a-problem path (LAYERS_EXIT.cascadeError) — a script branching on
// exit code, not just prose, cannot confuse the three.
//
// Exit codes (own small taxonomy, not WIRE_EXIT's — this command never touches apply's roster):
//   0  clean       — the cascade resolved with zero cascade ERRORs (E0-E5/E1; warnings do not
//                    change the exit code — a W3 replica-layer nudge is not a hard problem).
//                    Includes the ordinary fresh-machine case: the kit base alone IS a resolvable
//                    cascade, and printing its provenance is a real answer, not a non-answer.
//   1  diverged    — cascade resolved but reported at least one ERROR (dangling target, orphan
//                    tombstone, incomplete new role, replace+append conflict, bad filename/mode)
//   2  usage       — bad arguments
//   3  cannotCheck — there is genuinely nothing to show: a present layer's source is broken and
//                    could not be read (LayerSourceError), or explicit-directory mode was given
//                    fewer than two present directories (no base is implied there, so one
//                    directory has nothing to be laid over) — NEVER folded into 0 or 1
const LAYERS_EXIT = { ok: 0, cascadeError: 1, usage: 2, cannotCheck: 3 } as const;

type LayerCandidate = { readonly label: string; readonly dir: string };

function runLayers(argv: string[]): void {
  const explicitDirs: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    if (a.startsWith("-")) {
      usageError(`layers: unexpected flag: ${a}`);
    }
    explicitDirs.push(resolve(a));
  }

  const usingDefaults = explicitDirs.length === 0;
  const candidates: LayerCandidate[] = usingDefaults
    ? definitionLayerCandidates(resolveApplyRoot(process.cwd()).root).map((c) => ({
        label: c.label,
        dir: c.dir,
      }))
    : explicitDirs.map((d, i) => ({ label: `arg${i + 1}:${basename(d)}`, dir: d }));

  log(
    `layers: checking ${candidates.length} candidate layer location(s), lowest priority first ` +
      `(${usingDefaults ? "the kit's canonical layer locations" : "explicit directories from argv"}):`,
  );
  if (usingDefaults) {
    log(
      `  base                 PRESENT   ${DEFAULT_AGENT_DEFINITION_PATH} (kit v${KIT_VERSION}) — ` +
        `the shipped floor, always in play; a flat document, not a directory, so its absence is a ` +
        `broken install rather than "no opinion".`,
    );
  }

  const present: LayerCandidate[] = [];
  for (const c of candidates) {
    // isLayerDirectory, not existsSync: a directory that exists but DECLARES nothing (empty, or
    // holding only `.DS_Store`/`Thumbs.db`/a README) has no opinion, and listing it as PRESENT
    // here would then contradict what apply/doctor actually resolve.
    const exists = isLayerDirectory(c.dir);
    log(`  ${c.label.padEnd(20)} ${exists ? "PRESENT  " : "absent   "} ${c.dir}`);
    if (exists) present.push(c);
  }

  // cannotCheck now means EXACTLY "there is nothing to show", and on the default path that can no
  // longer happen: the kit base is a layer, it is always there, and a full cascade — trace,
  // per-field provenance, diagnostics — is a real answer even when it has exactly one layer in
  // it. The old rule ("fewer than two ⇒ CANNOT CHECK") was written while the base was still a
  // footnote rather than a layer, and it aged into a lie: on a fresh machine — which is EVERY
  // consumer's state at publication — `layers` exited 3 while `doctor`, resolving the same
  // cascade, printed the whole table. The skill sends agents here first; it must answer.
  //
  // Explicit-directory mode keeps the two-directory minimum, because there is no base under it:
  // one directory alone genuinely has nothing to be laid over.
  if (!usingDefaults && present.length < 2) {
    console.error(
      present.length === 0
        ? "layers: CANNOT CHECK — no layer directory exists at any candidate location above. " +
            'This is NOT "no divergence": nothing was read, nothing was compared.'
        : `layers: CANNOT CHECK — only one layer is present (${present[0]!.label} at ` +
            `${present[0]!.dir}) and no base is implied in explicit-directory mode. Nothing to ` +
            'lay it over. This is NOT "no divergence": divergence needs at least two layers.',
    );
    exitWith(LAYERS_EXIT.cannotCheck);
    return;
  }

  let resolution: CascadeResolution;
  const resolveOptions: ResolveLayersOptions = usingDefaults ? { base: baseLayer() } : {};
  try {
    resolution = resolveDefinitionLayers(
      present.map((c) => c.dir),
      resolveOptions,
    );
  } catch (e) {
    if (e instanceof LayerSourceError) {
      console.error(
        `layers: CANNOT CHECK — a present layer's source is broken and could not be read: ` +
          `${e.message}`,
      );
      exitWith(LAYERS_EXIT.cannotCheck);
      return;
    }
    throw e;
  }

  log("");
  log("layers: resolved layers (lowest priority first):");
  for (const l of resolution.layers) log(`  ${l.name}  mode=${l.mode}  ${l.dir}`);

  log("");
  log("layers: cascade trace — what each layer did to the roster:");
  log(resolution.trace.length > 0 ? formatCascadeTrace(resolution) : "  (no roles resolved)");

  log("");
  log("layers: per-field provenance — which layer supplied each field of each resolved role:");
  log(
    resolution.definition.roles.length > 0
      ? formatCascadeProvenance(resolution)
      : "  (no roles resolved)",
  );

  log("");
  log("layers: cascade diagnostics — problems, never ordinary field overrides:");
  log(formatCascadeReport(resolution));

  const errors = cascadeErrors(resolution);
  if (errors.length > 0) {
    console.error(
      `layers: DIVERGED — ${errors.length} cascade ERROR(s) found across ` +
        `${resolution.layers.length} layer(s); see diagnostics above.`,
    );
    exitWith(LAYERS_EXIT.cascadeError);
    return;
  }
  log(
    resolution.layers.length === 1
      ? `layers: clean — one layer in play (${resolution.layers[0]!.name}), zero cascade errors. ` +
          `Nothing overrides it; this IS the "no divergence problem" answer, reached by actually ` +
          `resolving. Create ${candidates.map((c) => c.dir).join(" or ")} to add one.`
      : `layers: clean — ${resolution.layers.length} layer(s) compared, zero cascade errors ` +
          `(this IS the "no divergence problem" answer, reached by actually checking).`,
  );
  exitWith(LAYERS_EXIT.ok);
}

// ---- small helpers ---------------------------------------------------------

const log = (msg: string) => console.log(msg);

// deriveEnvVar / resolveWorkspace live in wire-identity.ts (importable by unit tests; wire.ts
// itself runs main() on import and cannot be imported).

// Cross-platform key store (~/.petbox/keys.json): a flat JSON map { "<ENV_VAR>": "<key-or-$VAR-reference>" }.
// The kit's own hooks read it (via registry.ts) with no env var required. The per-project MCP
// configs still reference ${ENV_VAR}, so persistKeyForAgents() additionally materializes a real
// environment variable per platform.
function keysStorePath(): string {
  return petboxKeysJsonPath();
}

// Read a key from the store, resolving a $VAR/${VAR} reference the same way registry.ts's
// readKeyStore does (that module is the single source of truth for the format — this just
// reuses inspectKeyStoreEntry rather than re-implementing the parse). Returns "" only when the
// entry is genuinely absent or a literal empty string. Throws UnresolvedEnvRefError — same as
// registry.ts — when the entry is a reference this process's environment cannot satisfy;
// callers on the CLI's bootstrap path are expected to catch it and fail with a clear message
// before doing anything else (never silently fall through to "no key found").
function readKeyFromStore(name: string, project = "(unknown project)"): string {
  const entry = inspectKeyStoreEntry(name);
  if (entry.kind === "absent") return "";
  if (entry.kind === "literal") return entry.value;
  if (entry.resolved === null) throw new UnresolvedEnvRefError(name, entry.refVar, project);
  return entry.resolved;
}

// Merge (never clobber) a key into the store. On POSIX tighten the file to 0600 (best-effort;
// skipped on Windows, where chmod is a no-op / can throw). `value` is written AS GIVEN — literal
// or a $VAR/${VAR} reference; callers decide which (see step 4 of main(), which writes a
// reference whenever the key it just resolved came from a live env var — card decision: bootstrap
// writes references itself, not only as a manual option).
function writeKeyToStore(name: string, value: string): void {
  const path = keysStorePath();
  const store = readJson(path) ?? {};
  store[name] = value;
  writeJson(path, store);
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best-effort */
    }
  }
}

// Auto-sync ~/.petbox/keys.json from the environment (card keys-json-doctor-drift-check): before
// this, the file was written ONLY by a full `wire` run (writeKeyToStore above), so a plain env-var
// rotation left it stale until the next full wire — sometimes indefinitely. Runs on `apply` and
// `doctor` too now, not only full `wire`. Copies env → file ONLY (matches registry.ts's env-first
// precedence, registry.ts:152); never touches an envVar unset in this process, so it can never
// clobber a good file value with nothing. Never logs or returns key material — only the envVar
// names it touched, for the caller to name in its own log line.
function syncKeysStoreFromEnv(): string[] {
  const drifts = detectKeysStoreDrift();
  if (drifts.length === 0) return [];
  const path = keysStorePath();
  const store = readJson(path) ?? {};
  for (const d of drifts) {
    const v = process.env[d.envVar];
    if (v) store[d.envVar] = v;
  }
  writeJson(path, store);
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best-effort */
    }
  }
  return drifts.map((d) => d.envVar);
}

// The agent MCP configs (.mcp.json `${VAR}`, opencode `{env:VAR}`, droid `${VAR}`) resolve the
// key from a REAL environment variable — keys.json alone only covers the kit hooks. Persist it:
//  - Windows: user-scope env via PowerShell (visible to NEW terminals);
//  - POSIX: regenerate ~/.petbox/env.sh from the whole key store and make sure the login
//    profiles source it (marker-guarded, idempotent).
function persistKeyForAgents(envVar: string, project = "(unknown project)"): void {
  if (SANDBOX_BASE_URL !== undefined) {
    // Loopback sandbox: this is the only step on the full-wire path that writes MACHINE-GLOBAL
    // state (HKCU Environment via PowerShell). Everything else lands under HOME, which the suite
    // already redirects to a temp dir. Skipping it keeps a test run from persisting a junk
    // PETBOX_*_API_KEY into the developer's own user environment.
    log(`[4/10] loopback sandbox — SKIPPED user-scope env persistence for ${envVar}.`);
    return;
  }
  if (process.platform === "win32") {
    // readKeyFromStore resolves a reference the same as everywhere else. This is called
    // immediately after step 4 just wrote the store (possibly as a reference — see there), so
    // the env var it points at is, by construction, the one this very process just observed
    // set; an UnresolvedEnvRefError here would mean something changed the environment out from
    // under this run mid-flight — genuinely exceptional, so it gets the same clean abort as
    // step 2 rather than a bare stack trace.
    let value: string;
    try {
      value = readKeyFromStore(envVar, project);
    } catch (e) {
      if (e instanceof UnresolvedEnvRefError) abortRun(WIRE_EXIT.usage, `[4/10] ${e.message}`);
      throw e;
    }
    try {
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[Environment]::SetEnvironmentVariable('${envVar}', $env:WIRE_KEY_VALUE, 'User')`,
        ],
        { encoding: "utf8", env: { ...process.env, WIRE_KEY_VALUE: value } },
      );
      log(`[4/10] persisted ${envVar} to user-scope env (MCP configs read it; NEW terminals see it).`);
    } catch (e) {
      console.error(`[4/10] failed to persist ${envVar} to user-scope env — ${(e as Error).message}`);
      process.exit(1);
    }
    return;
  }

  // The actual file-writing logic lives in posix-env.ts — a side-effect-free module (no
  // top-level main()) so it stays importable by tests, unlike wire.ts itself. Same clean-abort
  // treatment as the Windows branch above: an unresolved reference here is exceptional (see
  // persistKeyForAgentsPosix's comment) and gets a one-line message, not a bare stack trace.
  let envShPath: string;
  try {
    envShPath = persistKeyForAgentsPosix(homedir(), project);
  } catch (e) {
    if (e instanceof UnresolvedEnvRefError) abortRun(WIRE_EXIT.usage, `[4/10] ${e.message}`);
    throw e;
  }
  log(`[4/10] wrote ${envShPath} and ensured login profiles source it (MCP configs read ${envVar}; new login shells see it).`);
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Read an existing JSON config a caller is about to MERGE into and write back (never a whole-file
 * replace) — used by mergeMcpServer only. A MISSING file is legitimate ({} lets the caller seed
 * one fresh), but a PRESENT file that fails to parse must never be folded into the same "no file"
 * case: readJson's null-on-any-error contract erases that distinction, and every merge caller's
 * `readJson(path) ?? {}` then happily writes petbox's own config over whatever unreadable content
 * the owner actually had on disk — exit code 0, file gone (defect
 * wire-mcp-configs-silently-replace-unparseable-json-whole, caught live on a settings.json with an
 * invalid `\s` JSON escape sequence). Aborts the whole run instead, WIRE_EXIT.hard: the file is
 * left completely untouched, and the message names the path and the parser's own complaint.
 */
function readJsonForMerge(path: string): any {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    return abortRun(
      WIRE_EXIT.hard,
      `refusing to merge petbox's MCP server into ${path}: existing content is not valid JSON ` +
        `(${e instanceof Error ? e.message : String(e)}). The file was left UNTOUCHED — fix or ` +
        `remove it by hand, then re-run.`,
    );
  }
}

function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function toFileUrl(absPath: string): string {
  // Build a file:/// URL the way Node does (handles Windows drive letters / backslashes).
  return new URL("file://" + (process.platform === "win32" ? "/" : "") + absPath.replace(/\\/g, "/")).href;
}

// ---- step 4: validate ------------------------------------------------------

// What GET /api/auth/validate reports back (AuthValidResponse). `workspace` is only present on
// servers new enough to report it — absent on an older deployment, which is a supported case
// (the caller then requires --workspace instead of inventing a default).
type ValidatedKey = {
  project?: string;
  scopes?: unknown;
  workspace?: string;
};

// Validate the key and RETURN what the server said about it (null when the server could not be
// asked meaningfully: endpoint missing / non-JSON body). ABORTS THE RUN on a rejected key or a
// project mismatch, so nothing is persisted for a bad key.
//
// Aborts via abortRun (wire-exit.ts), never process.exit: all three failure branches fire
// immediately after a completed live round trip, which is precisely the shape that races
// Windows' socket teardown and surfaces as 127 instead of 1 (wire-six-remaining-exit-races —
// the same defect fixed in doctor, status and apply before it). abortRun still cuts control
// flow dead (it returns `never`), so nothing this function used to skip now runs: main() never
// reaches step 4's persistence, exactly as before.
async function validateKey(
  baseUrl: string,
  key: string,
  projectKey: string,
): Promise<ValidatedKey | null> {
  const uri = `${baseUrl}/api/auth/validate`;
  let resp: Response;
  try {
    resp = await fetch(uri, {
      method: "GET",
      headers: { "X-Api-Key": key },
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    abortRun(
      WIRE_EXIT.hard,
      `[3/10] validate: could not reach ${uri} — ${(e as Error).message}. Aborting.`,
    );
  }

  if (resp.status === 401) {
    abortRun(WIRE_EXIT.hard, `[3/10] validate: server rejected the API key (401). Aborting.`);
  }
  if (!resp.ok) {
    // Non-standard / endpoint missing → warn and continue. Class-Б: the key still gets
    // persisted below on this ambiguous read, so leave a trace doctor can surface even after
    // this run's stdout has scrolled away (wire-silent-failures-invisible).
    log(`[3/10] validate: unexpected status ${resp.status} (endpoint missing?); continuing with a warning.`);
    wireLog("validate", `unexpected status ${resp.status} from ${uri}; key persisted anyway`);
    return null;
  }
  let body: any = null;
  try {
    body = await resp.json();
  } catch {
    log(`[3/10] validate: 200 but non-JSON body; continuing with a warning.`);
    wireLog("validate", `200 but non-JSON body from ${uri}; key persisted anyway`);
    return null;
  }
  // Contract (AuthApi.cs): 200 => { project, scopes, workspace } (camelCase, ASP.NET web
  // defaults). `workspace` is newer than the other two — an older server omits it.
  const proj = body?.project ?? body?.Project;
  if (typeof proj === "string" && proj.length > 0) {
    if (proj !== projectKey) {
      abortRun(
        WIRE_EXIT.hard,
        `[3/10] validate: key belongs to project '${proj}', not '${projectKey}'. Aborting.`,
      );
    }
    log(`[3/10] validate: OK — key scoped to '${proj}'.`);
  } else {
    log(`[3/10] validate: 200 without a project field; continuing with a warning.`);
    wireLog("validate", `200 from ${uri} without a project field; key persisted anyway`);
  }
  const ws = body?.workspace ?? body?.Workspace;
  const projectValue = typeof proj === "string" ? proj : undefined;
  const workspaceValue = typeof ws === "string" && ws.trim().length > 0 ? ws.trim() : undefined;
  return {
    ...(projectValue !== undefined ? { project: projectValue } : {}),
    scopes: body?.scopes ?? body?.Scopes,
    ...(workspaceValue !== undefined ? { workspace: workspaceValue } : {}),
  };
}

// ---- step 5: stable kit copy -----------------------------------------------

// Short content fingerprint of every regular file under root (path + bytes, sorted). Used by
// `update` (and full wire's stable copy) so operators can see before/after kit identity without
// a package version (published package.json is often 0.0.0 until CI stamps it).
function kitFingerprint(root: string): string {
  if (!existsSync(root)) return "(absent)";
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) files.push(abs);
    }
  };
  walk(root);
  const h = createHash("sha256");
  for (const abs of files) {
    const rel = relative(root, abs).replace(/\\/g, "/");
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(abs));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

type CopyKitResult = { before: string; after: string; skipped: boolean };

// Delivery stamp for KIT_VERSION's hook-context fallback (agent-definition.ts's loadKitVersion,
// card kit-version-unknown-inside-hooks) — the FALLBACK sibling stamp (that doc comment's step
// 3), for the one case its same-directory stamp (step 2, written by bin/petbox-wire.js into the
// npx scratch dir) cannot cover: a checkout-sourced `update`, whose HERE never carries a
// same-directory kit-version.json at all (only bin.js writes one, and a checkout is not run
// through bin.js). Written NEXT TO the mirror (~/.petbox/kit-version.json, a SIBLING of STABLE),
// deliberately NOT inside it: pruneStaleMirrorEntries treats STABLE as an EXACT mirror of HERE
// and deletes anything HERE does not also ship, so a stamp living inside ~/.petbox/wire/ would be
// wiped and rewritten every single run, spamming the "orphan cleanup" log for a file that was
// never an orphan. Outside the mirror this problem does not exist at all.
//
// `version` is KIT_VERSION as already resolved in THIS run's context (HERE) — correct whether
// that resolution came from a checkout's real `../package.json`, or (for a real `npx` run) from
// the same-directory stamp bin.js already dropped into HERE before wire.ts was even imported —
// so this never needs a second resolver of its own. `kitHash` is the exact `after` fingerprint
// copyKitToStable already computes and logs — never a second hash.
//
// Best-effort: a failure to write the stamp must never fail the copy it rides along on. The
// hook-context fallback then simply stays "unknown", the same soft degradation as before this
// stamp existed.
function writeKitVersionStamp(kitHash: string, label: string): void {
  try {
    writeJson(join(petboxDir(), "kit-version.json"), {
      version: KIT_VERSION,
      kitHash,
      installedAt: new Date().toISOString(),
      source: HERE,
    });
  } catch (err) {
    log(
      `${label} stable copy: could not write kit-version stamp at ${join(petboxDir(), "kit-version.json")} ` +
        `(non-fatal, hook-context KIT_VERSION stays "unknown"): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Orphan cleanup — STABLE must be an EXACT MIRROR of HERE at EVERY depth, never a UNION. cpSync
// overwrites but never DELETES, so an entry the shipped kit dropped would keep standing next to
// its NEWER peers. This used to compare only the TOP-LEVEL of STABLE against the top level of
// HERE, which caught a whole file/dir vanishing (e.g. the retired prompt-rag.ts) but missed
// anything ONE LEVEL DEEPER — a subdirectory that survives (e.g. `templates/`) while entries
// INSIDE it are renamed or dropped, so the diff never even looked inside.
//
// Bug caught live (task: kit-version-lands-everywhere-and-sweeps, measured 2026-09-02): after
// `templates/analysis-workspace` and `templates/factory-run` were renamed to
// `templates/petbox-analysis-workspace` / `templates/petbox-factory-run`, `update` left the OLD
// directories standing in ~/.petbox/wire/templates/ right next to the new ones — both complets at
// once, forever, because `templates` itself still existed on both sides so the old top-level-only
// diff never recursed into it.
//
// The fix: recurse the same "not on the other side → remove" rule at every directory level, not
// just the root. STABLE holds nothing but a verbatim copy of HERE, so this is still "belongs to
// the kit" by LOCATION, not a name guess — the same reasoning the top-level version already
// relied on, just no longer stopping one level too early.
function pruneStaleMirrorEntries(hereDir: string, stableDir: string, label: string): void {
  if (!existsSync(stableDir)) return;
  const hereEntries = existsSync(hereDir) ? new Set(readdirSync(hereDir)) : new Set<string>();
  for (const name of readdirSync(stableDir)) {
    const stableAbs = join(stableDir, name);
    if (!hereEntries.has(name)) {
      rmSync(stableAbs, { recursive: true, force: true });
      log(
        `${label} orphan cleanup: removed ${relative(STABLE, stableAbs).replace(/\\/g, "/")} ` +
          `from ${STABLE} (not shipped by this kit).`,
      );
      continue;
    }
    const hereAbs = join(hereDir, name);
    let hereIsDir: boolean;
    let stableIsDir: boolean;
    try {
      hereIsDir = statSync(hereAbs).isDirectory();
      stableIsDir = statSync(stableAbs).isDirectory();
    } catch {
      continue; // raced away between readdir and stat — cpSync below will settle it
    }
    // Both sides agree it's a directory → recurse to catch renames/drops nested inside it
    // (this is the templates/ case). A file<->dir type flip is left to cpSync's overwrite.
    if (hereIsDir && stableIsDir) {
      pruneStaleMirrorEntries(hereAbs, stableAbs, label);
    }
  }
}

// Copy the running kit (HERE — an npx cache dir or a checkout's src/) into the stable location
// (~/.petbox/wire/), overwriting. Every global hook/plugin link is computed from STABLE, so the
// wiring keeps working after npx evicts its cache or a checkout moves. Copies the whole src dir
// (all .ts files + templates/). No-op when already running the installed copy.
// `label` prefixes log lines (full wire uses "[5/10]"; `update` uses "update").
function copyKitToStable(label: string = "[5/10]"): CopyKitResult {
  const before = kitFingerprint(STABLE);
  if (resolve(HERE) === resolve(STABLE)) {
    log(`${label} stable copy: already running the installed kit at ${STABLE} — skipped.`);
    return { before, after: before, skipped: true };
  }
  mkdirSync(STABLE, { recursive: true });
  // (The settings-side half of this removal is pruneLegacyPromptRagHooks — files AND hooks must
  // go.) See pruneStaleMirrorEntries's own comment for why this now recurses.
  pruneStaleMirrorEntries(HERE, STABLE, label);
  cpSync(HERE, STABLE, { recursive: true, force: true });
  const after = kitFingerprint(STABLE);
  writeKitVersionStamp(after, label);
  log(`${label} stable copy: kit installed to ${STABLE} (from ${HERE}); hash ${before} → ${after}.`);
  return { before, after, skipped: false };
}

// ---- migration: the retired prompt-RAG hook --------------------------------
//
// prompt-RAG is gone from the kit, but a machine that once ran `--prompt-rag` still has the hook
// command sitting in ~/.claude/settings.json and ~/.factory/settings.json, pointing at a
// prompt-rag.ts the kit no longer ships — which would fail on EVERY prompt. So: prune it
// UNCONDITIONALLY (no flag gates it any more) on every wire/update run. Idempotent by construction:
// the file is only rewritten when something was actually removed, so a second run is a byte-identical
// no-op. Other hooks in those files are never touched (see hook-prune.ts).
function pruneLegacyPromptRagHooks(label: string): void {
  const targets: Array<[string, string]> = [
    ["claude", join(homedir(), ".claude", "settings.json")],
  ];
  for (const [agent, path] of targets) {
    const settings = readJson(path);
    if (!settings || typeof settings !== "object") continue;
    if (!settings.hooks || typeof settings.hooks !== "object") continue;
    const pruned = pruneDeadPromptRagHooks(settings.hooks);
    if (pruned === 0) continue; // nothing to do → do not touch the file at all
    writeJson(path, settings);
    log(
      `${label} migration: pruned ${pruned} dead ${agent} prompt-rag UserPromptSubmit hook(s) from ${path} ` +
        `(the feature was removed; the hook pointed at a file the kit no longer ships).`,
    );
  }
}

// Safe kit-text refresh only: mirror THIS package into ~/.petbox/wire with orphan cleanup, plus the
// prompt-RAG hook migration (a refreshed kit drops prompt-rag.ts, so the dead hook must go with it).
// Intentionally does NOT: rotate/require API keys, touch ~/.petbox/keys.json or projects.json,
// (re)install any live hook, rewrite per-project MCP/skills, or flip the sticky telemetry flag.
// v1: STABLE kit only — re-run full wire to regenerate per-project skill bodies / MCP configs.
function runUpdate(argv: string[]): void {
  // `update` takes no flags other than help; reject extras so typos don't silently no-op.
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
    if (a === "--help" || a === "-h") usage(0);
    usageError(`update: unexpected argument: ${a}`);
  }
  log(`update: refreshing stable kit ${STABLE} from ${HERE}`);
  log(`update: source hash ${kitFingerprint(HERE)}`);
  const result = copyKitToStable("update:");
  pruneLegacyPromptRagHooks("update:");
  if (result.skipped) {
    log(`update: done — kit already at ${STABLE} (hash ${result.after}).`);
  } else if (result.before === result.after) {
    log(`update: done — kit unchanged (hash ${result.after}).`);
  } else {
    log(`update: done — kit hash ${result.before} → ${result.after}.`);
  }
  log(
    "update: skipped keys, registry, sticky telemetry, global hooks reinstall, " +
      "and per-project MCP/skills (re-run full wire to refresh those).",
  );
}

// ---- step 6: registry ------------------------------------------------------

// Reuse the envVar of an existing registry entry for this exact prefix, so a plain re-run
// stays idempotent even when the var name was customized via --env in the past.
function registryEnvVar(prefix: string): string | undefined {
  const data = readJson(registryPath());
  const entries: any[] = Array.isArray(data?.entries) ? data.entries : [];
  const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  const hit = entries.find((e) => norm(String(e?.prefix ?? "")) === norm(prefix));
  const v = hit?.envVar;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

// Same reuse for the entry's baseUrl (card wire-base-url-param): a plain re-run without
// --base-url keeps the base URL recorded by the run that set it — the registry entry is the
// project's own fact, not a per-invocation choice.
function registryEntryBaseUrl(prefix: string): string | undefined {
  const data = readJson(registryPath());
  const entries: any[] = Array.isArray(data?.entries) ? data.entries : [];
  const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  const hit = entries.find((e) => norm(String(e?.prefix ?? "")) === norm(prefix));
  const v = hit?.baseUrl;
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

// The run's CONTENT base URL, resolved in ONE place (card wire-base-url-param): --base-url
// flag > existing registry entry > ~/.petbox/wire.json baseUrl (machine default) >
// DEFAULT_BASE_URL. This is the value the MCP configs (step 7) are built from;
// resolveProject (registry.ts) applies the same chain minus the flag to every consumer
// that reads a project back (hooks, plugin, pull-memory).
//
// The test loopback seam is NOT part of this chain. Under the seam, step 6 deliberately
// records the seam's loopback into the registry entry (unchanged seam semantics: later
// in-run resolves like step 11's skills probe must stay on the fake server, not the real
// host) — that recorded value is an artifact of the TEST RUN, not a project fact, so a
// seam run skips the entry here and its MCP configs keep the real base URL, byte-identical
// to what a run without the seam would write.
function resolveRunBaseUrl(dir: string, flag: string | undefined): string {
  if (flag !== undefined) return flag;
  if (SANDBOX_BASE_URL === undefined) {
    const existing = registryEntryBaseUrl(dir);
    if (existing !== undefined) return existing.replace(/\/+$/, "");
  }
  const machine = loadWireConfig(homedir()).baseUrl;
  if (machine !== undefined) return machine;
  return DEFAULT_BASE_URL;
}

// Upsert the registry entry for `prefix` — prefix/project/envVar (+ baseUrl when non-default).
// The entry is rewritten whole, so a retired key from an older kit (the removed `promptRag` gate)
// is dropped on the next wire rather than lingering as dead config.
function upsertRegistry(prefix: string, project: string, envVar: string, baseUrl: string): void {
  const path = registryPath();
  const data = readJson(path) ?? {};
  const entries: any[] = Array.isArray(data.entries) ? data.entries : [];
  const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  const np = norm(prefix);
  const next = entries.filter((e) => norm(String(e?.prefix ?? "")) !== np);
  const entry: any = { prefix, project, envVar };
  if (baseUrl !== DEFAULT_BASE_URL) entry.baseUrl = baseUrl;
  next.push(entry);
  writeJson(path, { entries: next });
  log(`[6/10] registry: upserted ${prefix} → ${project} (${envVar}) in ${path}`);
}

// ---- step 7: per-project files --------------------------------------------

// Merge one MCP server into a possibly-shared JSON config (Droid's .factory/mcp.json can hold
// team servers), preserving every other server and top-level key. Idempotent: re-running with
// the same inputs yields byte-identical output. Only the `name` entry is (re)generated.
//
// `serversKey` defaults to "mcpServers" (claude-code's .mcp.json, droid's .factory/mcp.json,
// qwen's .qwen/settings.json all use that key); opencode's own config nests servers under `mcp`
// instead, so callers pass `serversKey: "mcp"` there. `defaults` seeds top-level keys ONLY when
// they are still absent (opencode's `$schema`) — never overwrites a value the project already
// set (bug wire-mcp-wipes-foreign-servers: opencode's `theme` and any other top-level setting
// must survive untouched).
//
// Name-conflict warning (same bug, second half): if `name` was already claimed by SOMETHING ELSE
// — a foreign server of that name, or petbox's own entry from a prior run with different content
// (an env-var/URL rotation) — say so before overwriting it. A byte-identical re-run never prints
// this (existing === server), which is what keeps a plain idempotent re-wire quiet.
function mergeMcpServer(
  path: string,
  name: string,
  server: unknown,
  opts?: { readonly serversKey?: string; readonly defaults?: Readonly<Record<string, unknown>> },
): void {
  const serversKey = opts?.serversKey ?? "mcpServers";
  const data = readJsonForMerge(path);
  if (opts?.defaults) {
    for (const [k, v] of Object.entries(opts.defaults)) {
      if (!(k in data)) data[k] = v;
    }
  }
  if (!data[serversKey] || typeof data[serversKey] !== "object") data[serversKey] = {};
  const existing = data[serversKey][name];
  if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(server)) {
    console.error(
      `[7/10] WARNING: ${path} already had a "${name}" MCP server entry with different ` +
        `content — overwriting it with petbox's own config now. If that entry belonged to ` +
        `someone else's server, rename it before the next wire so this name is not claimed again.`,
    );
  }
  data[serversKey][name] = server;
  writeJson(path, data);
}

/**
 * A ledger of its own for a caller that has none — full `wire`'s step 7, which writes skills once
 * outside any apply pass. Same lines, same counting rule; the only difference is that nobody else
 * folds these actions into an exit code (step 11's apply re-runs the same writes right after).
 */
function reportSkillOutcomesStandalone(label: string, result: SkillWriteResult): boolean {
  const ledger = createLedger();
  return reportSkillOutcomes((action) => {
    ledger.record(action);
    const rendered = formatAction(label, action, false);
    if (rendered.stderr) console.error(rendered.text);
    else log(rendered.text);
  }, result);
}

/**
 * Fold one writeSkillFiles result into the caller's ledger. Returns true when at least one path
 * was REFUSED (the caller's clobber flag / exit 1). It no longer prints anything itself and no
 * longer returns the blocked paths: every line and every count now comes from the ledger, which
 * is what makes the `--dry-run` summary provably the summary of the run that would execute
 * (observation apply-all-summary-undercounts-writes — skill writes used to be invisible to the
 * counter entirely, so `one-c` with 12 real writes printed as "unchanged").
 */
function reportSkillOutcomes(emit: (action: ApplyAction) => void, result: SkillWriteResult): boolean {
  let refused = false;
  for (const outcome of result.writes) {
    if (outcome.kind === "blocked") {
      refused = true;
      emit({ kind: "refuse", subject: "skill", path: outcome.path });
    } else if (outcome.kind === "declared-manual") {
      // NOT a refusal and NOT an error (spec: wire-skill-manual-declared-not-error): the project
      // declared this path its own, the kit honoured that. Never a refusal, so it can never
      // reach the exit code.
      emit({ kind: "manual", subject: "skill", path: outcome.path });
    } else if (outcome.reason === "unchanged") {
      emit({ kind: "unchanged", subject: "skill", path: outcome.path });
    } else {
      emit({
        kind: "write",
        subject: "skill",
        path: outcome.path,
        ...(outcome.reason === "adopted"
          ? { note: "ADOPTED — unmarked file overwritten because --adopt named this exact path" }
          : outcome.reason !== "new"
            ? { note: outcome.reason }
            : {}),
      });
    }
  }
  // Pre-rename sweep (bug: wire-skill-cleanup-on-replace) — same rules as the agent-role rename
  // cleanup above: an owned leftover is removed, anything not ours is named and kept. Never a
  // refusal: keeping a file we may not delete is the correct outcome, not a failure of the run.
  for (const cleanup of result.cleanups) {
    if (cleanup.outcome === "removed") {
      emit({
        kind: "remove",
        subject: "skill",
        path: cleanup.path,
        note: `legacy name, ours, superseded${cleanup.removedDir ? " — and its now-empty directory" : ""}`,
      });
    } else if (cleanup.outcome === "kept-foreign") {
      emit({ kind: "kept", subject: "skill", path: cleanup.path });
    }
  }
  return refused;
}

/**
 * Wire step 7's MCP half, extracted verbatim (work: wire-apply-granularity) so `apply
 * --only mcp` delivers registration through the exact same merge — one implementation,
 * two callers, no drift. Behavior (paths, log lines, merge semantics) is unchanged.
 */
/** MCP config paths for a harness set, in canonical order (cc, opencode, pi). */
function mcpTargetPaths(dir: string, harnesses: readonly HarnessId[]): string[] {
  const paths: string[] = [];
  if (harnesses.includes("claude-code")) paths.push(join(dir, ".mcp.json"));
  if (harnesses.includes("opencode")) paths.push(join(dir, ".opencode", "opencode.json"));
  if (harnesses.includes("pi")) paths.push(join(dir, ".pi", "mcp.json"));
  return paths;
}

function writeProjectMcpFiles(
  dir: string,
  envVar: string,
  harnesses: readonly HarnessId[] = HARNESS_IDS,
  baseUrl: string = DEFAULT_BASE_URL,
): void {
  // .mcp.json (Claude Code) — a project-level file a person may hand-edit to add their own MCP
  // servers, so merge (never clobber) rather than regenerate whole (bug
  // wire-mcp-wipes-foreign-servers: this used to be a whole-file
  // writeJson that silently destroyed every foreign server and any other top-level key on each
  // full `wire`).
  if (harnesses.includes("claude-code")) {
    const mcpJsonPath = join(dir, ".mcp.json");
    mergeMcpServer(mcpJsonPath, "petbox", {
      type: "http",
      url: `${baseUrl}/mcp`,
      headers: { "X-Api-Key": `\${${envVar}}` },
    });
    log(`[7/10] merged petbox MCP server into ${mcpJsonPath}`);
  }

  // .opencode/opencode.json (opencode) — same fix, same primitive, but opencode nests its server
  // map under `mcp` (not `mcpServers`) and the file commonly carries unrelated top-level settings
  // (e.g. `theme`) that must survive untouched. `$schema` is seeded only when the project hasn't
  // already set one of its own.
  if (harnesses.includes("opencode")) {
    const opencodeJsonPath = join(dir, ".opencode", "opencode.json");
    mergeMcpServer(
      opencodeJsonPath,
      "petbox",
      {
        type: "remote",
        url: `${baseUrl}/mcp`,
        enabled: true,
        headers: { "X-Api-Key": `{env:${envVar}}` },
      },
      { serversKey: "mcp", defaults: { $schema: "https://opencode.ai/config.json" } },
    );
    log(`[7/10] merged petbox MCP server into ${opencodeJsonPath}`);
  }

  // .pi/mcp.json (pi) — pi accepts ONLY stdio|http|streamable-http and expands ONLY
  // `${VAR}` (the opencode `{env:VAR}`/remote spelling is REJECTED there — reviewer P1,
  // wire-minimal-default-pi-target). Shape mirrors the author's live entry; an existing
  // author `description` is preserved across the merge instead of being dropped.
  if (harnesses.includes("pi")) {
    const piMcpPath = join(dir, ".pi", "mcp.json");
    const existingPi = readJsonForMerge(piMcpPath)?.["mcpServers"]?.["petbox"];
    const existingDescription =
      existingPi && typeof existingPi === "object" && typeof existingPi["description"] === "string"
        ? existingPi["description"]
        : undefined;
    mergeMcpServer(
      piMcpPath,
      "petbox",
      {
        type: "http",
        url: `${baseUrl}/mcp`,
        headers: { "X-Api-Key": `\${${envVar}}` },
        ...(existingDescription !== undefined ? { description: existingDescription } : {}),
      },
      { serversKey: "mcpServers" },
    );
    log(`[7/10] merged petbox MCP server into ${piMcpPath}`);
  }
}

function writeProjectFiles(
  dir: string,
  project: string,
  envVar: string,
  workspace: string,
  opts: {
    readonly harnesses?: readonly HarnessId[];
    readonly skillsScope?: SkillsScope;
    readonly homeDir?: string;
    /** Atom-profile skill selection (bare wire --profile): deliver only these kit skills. */
    readonly skillIds?: ReadonlySet<string>;
    /** PetBox base URL for the MCP server entries (card wire-base-url-param). Absent = the
     * kit default, byte-identical to what this function wrote before the flag existed. */
    readonly baseUrl?: string;
  } = {},
): void {
  writeProjectMcpFiles(dir, envVar, opts.harnesses ?? HARNESS_IDS, opts.baseUrl ?? DEFAULT_BASE_URL);

  // Skill bodies: `petbox` (project-scoped), `petbox-agent-factory` (on-demand, no
  // placeholders), `petbox-methodology` (thin, project-agnostic pointer at the LIVE
  // methodology this project runs — never this repo's own rules; see skill-files.ts),
  // `petbox-write-economy` (bodyRef/fragment write-cost mechanisms) and `petbox-node-authoring`
  // (node/comment BODY structure). Rendered once per skill (see PROJECT_SKILLS in
  // skill-files.ts — the one place a new skill is registered), then dropped into every native
  // skill surface (writeSkillFiles / skill-files.ts).
  const specs = opts.skillIds !== undefined ? PROJECT_SKILLS.filter((s) => opts.skillIds!.has(s.dir)) : PROJECT_SKILLS;
  const templatesRoot = join(HERE, "templates");
  for (const spec of specs) {
    log(
      `[7/10] skill surface — ${describeSkillSurfaces(spec, dir, { templatesRoot, ...(opts.skillsScope !== undefined ? { scope: opts.skillsScope } : {}), ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}), ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}) })}`,
    );
  }
  reportSkillOutcomesStandalone(
    "[7/10]",
    writeSkillFiles(dir, templatesRoot, project, workspace, envVar, specs, {
      ...(opts.skillsScope !== undefined ? { skillsScope: opts.skillsScope } : {}),
      ...(opts.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      // {{BASE_URL}} in delivered skills = the same resolved value the MCP configs above got.
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    }),
  );
}

// ---- step 7b: telemetry (opt-in, --telemetry) ------------------------------

// Ensure the target named log exists. PetBox OTLP ingest is project+log-scoped in the PATH
// (`/v1/{metrics,logs}/{project}/{log}`) and returns 404 if the log is absent, so the log MUST
// pre-exist before Claude Code starts exporting. Idempotent: a 409 ("already exists") is success.
//
// Both failure branches abort via abortRun (wire-exit.ts), never process.exit: each fires right
// after a completed live round trip — the socket-teardown race shape (wire-six-remaining-exit-
// races). abortRun returns `never`, so the caller still skips writeTelemetrySettings and every
// later step exactly as the hard exit did.
async function ensureTelemetryLog(
  baseUrl: string,
  project: string,
  key: string,
  logName: string,
): Promise<void> {
  const uri = `${baseUrl}/api/logs/${project}/logs`;
  let resp: Response;
  try {
    resp = await fetch(uri, {
      method: "POST",
      headers: { "X-Api-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ name: logName }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    abortRun(
      WIRE_EXIT.hard,
      `[telemetry] could not reach ${uri} — ${(e as Error).message}. Aborting.`,
    );
  }
  if (resp.ok || resp.status === 409) {
    // 201 Created (fresh) or 409 Conflict (already exists) — both mean the log is ready.
    log(`[telemetry] log '${logName}' ready in project '${project}' (HTTP ${resp.status}).`);
    return;
  }
  const text = await resp.text().catch(() => "");
  abortRun(
    WIRE_EXIT.hard,
    `[telemetry] failed to ensure log '${logName}' — HTTP ${resp.status} ${text}. Aborting.`,
  );
}

// Persist the OTLP export env for Claude Code, SPLIT by secrecy (per-project, NOT machine-scope:
// machine env would make EVERY CC session on the box export):
//  - non-secret vars (endpoints, protocol, exporters, interval) → .claude/settings.json `env`;
//  - the API-key-bearing OTEL_EXPORTER_OTLP_HEADERS → .claude/settings.local.json `env` (the CC
//    local-override file, conventionally gitignored) — the raw key lands there, never in the
//    shareable settings.json.
// Why the raw key and not `${envVar}`: Claude Code does NOT expand `${VAR}` inside settings.json
// `env` values (unlike `.mcp.json`) — empirically verified 2026-07-06 — so a reference form sends
// the literal string and the ingest returns 401. The key already lives plaintext in
// ~/.petbox/keys.json; settings.local.json (gitignored) is the same trust boundary, per-project.
// A literal key PINS the value: if the project api key rotates the header goes stale — re-run wire
// (--telemetry) to re-provision. The header shape/name is built in buildTelemetryOtlpEnv (which the
// unit test covers); this function only merges the result into the two files, preserving other
// keys/env entries — only our OTEL_* / CLAUDE_* keys change.
function writeTelemetrySettings(
  dir: string,
  project: string,
  key: string,
  logName: string,
): void {
  const { publicEnv, secretEnv } = buildTelemetryOtlpEnv(DEFAULT_BASE_URL, project, key, logName);
  // Non-secret export config → committable settings.json.
  mergeEnvIntoSettings(join(dir, ".claude", "settings.json"), publicEnv);
  log(`[telemetry] merged OTLP export config into .claude/settings.json (log '${logName}').`);

  // Secret header (carries the API key) → gitignored settings.local.json.
  mergeEnvIntoSettings(join(dir, ".claude", "settings.local.json"), secretEnv);
  log(`[telemetry] wrote OTLP auth header into .claude/settings.local.json (gitignored — keep it out of git).`);
}

// Merge an env map into a Claude Code settings file's `env` block, preserving all other keys/entries.
function mergeEnvIntoSettings(settingsPath: string, envMap: Record<string, string>): void {
  const settings = readJson(settingsPath) ?? {};
  if (!settings.env || typeof settings.env !== "object") settings.env = {};
  for (const [k, v] of Object.entries(envMap)) settings.env[k] = v;
  writeJson(settingsPath, settings);
}

// ---- step 8: global install ------------------------------------------------

// Hook commands are `node "<STABLE>/<file>.ts"`. Older wirings (this repo's own owner box
// included) left commands pointing at a checkout — e.g. `node "D:\…\agents\wiring\push-session.ts"`.
// Recognize a kit hook by these command suffixes so we can prune the stale ones (any that don't
// equal one of this run's stable commands).
const KIT_HOOK_SUFFIXES = [
  'push-session.ts"',
  'pull-memory.ts"',
  'subagent-model-gate.ts"',
];

// Remove kit hook entries whose command is NOT one of the current stable commands (validCmds),
// then drop any now-empty groups. Mutates hooksObj in place; returns the count pruned.
function pruneStaleKitHooks(hooksObj: any, validCmds: Set<string>): number {
  let removed = 0;
  for (const event of Object.keys(hooksObj)) {
    const groups: any[] = Array.isArray(hooksObj[event]) ? hooksObj[event] : [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h: any) => {
        const c = typeof h?.command === "string" ? h.command : "";
        const isKit = KIT_HOOK_SUFFIXES.some((s) => c.endsWith(s));
        return !(isKit && !validCmds.has(c));
      });
      removed += before - g.hooks.length;
    }
    hooksObj[event] = groups.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
  }
  return removed;
}

// Install the live kit hooks (Stop / SessionStart on both agents, plus a Claude-Code-only
// PreToolUse model-pin gate — see modelGateCmd below) and, on the way through, run the
// retired-prompt-RAG migration on each settings object before it is written back — one read, one
// write per file, so the prune costs nothing extra and cannot be skipped.
//
// NO MCP SERVER ENTRY IS WRITTEN AT USER SCOPE — OWNER DECISION 09.09.2026, verbatim «Нет —
function installGlobalHooks(_dir: string): void {
  const pushCmd = `node "${join(STABLE, "push-session.ts")}"`;
  const pullCmd = `node "${join(STABLE, "pull-memory.ts")}"`;
  // Claude Code ONLY — subagent-model-enforcement-hook. The Task tool's `model` spawn parameter
  // is the surface being gated, and Claude Code is the only harness where that parameter does
  // anything (opencode has no equivalent parameter at all), so this command is Claude-Code-only. See subagent-model-gate.ts's own
  // header comment for the rule and why it stops at petbox-* + explicit model.
  const modelGateCmd = `node "${join(STABLE, "subagent-model-gate.ts")}"`;
  // Perf, not correctness: without a matcher this hook's node process would spawn on EVERY
  // PreToolUse event — every Read, Edit, Bash, in every session, on every project on this
  // machine (the settings this writes into are global). Measured cost: ~60ms per invocation: a
  // session with hundreds of tool calls would pay tens of seconds for a branch that only ever
  // fires a handful of times per session. The matcher is scoped to the spawn tool by NAME so the
  // process only starts there; the actual gate (subagent-model-gate.ts's shape check on
  // tool_input) is unchanged and remains the real decision — the matcher is an optimization on
  // top of it, never a substitute for it. Covers both names this kit has seen Claude Code use
  // for the subagent-spawn tool ("Task" and "Agent") in one regex, since neither is a documented
  // stable contract.
  // FAILURE MODE, stated plainly: if a future Claude Code build renames the spawn tool to
  // something outside this set, the matcher stops selecting it and the gate goes SILENT —
  // no crash, no log, just a `model` parameter on a petbox-* spawn that is no longer caught.
  // Nothing here detects that drift; a maintainer who suspects it should check with an actual
  // spawn call, not assume this comment is still accurate.
  const MODEL_GATE_MATCHER = "^(Task|Agent)$";
  // Every kit hook command this run considers current — the prune keeps these, drops the rest.
  const validCmds = new Set([pushCmd, pullCmd, modelGateCmd]);

  const settingsPath = join(homedir(), ".claude", "settings.json");
  const settings = readJson(settingsPath) ?? {};
  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};
  const prunedClaude = pruneStaleKitHooks(settings.hooks, validCmds);
  if (prunedClaude > 0) log(`[8/10] pruned ${prunedClaude} stale claude kit hook(s) not pointing at ${STABLE}.`);

  // Claude Code hooks shape: settings.hooks[event] = [{ matcher?, hooks: [{type, command}] }]
  const ensureHook = (event: string, command: string, matcher?: string) => {
    const groups: any[] = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    const already = groups.some(
      (g) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => h?.command === command),
    );
    if (already) {
      log(`[8/10] claude hook ${event} already present — skipped.`);
      return;
    }
    const group: any = { hooks: [{ type: "command", command }] };
    if (matcher !== undefined) group.matcher = matcher;
    groups.push(group);
    settings.hooks[event] = groups;
    log(`[8/10] claude hook ${event} added.`);
  };

  ensureHook("Stop", pushCmd);
  ensureHook("SessionStart", pullCmd);
  // Matcher-scoped (see MODEL_GATE_MATCHER above) — the shape check inside subagent-model-gate.ts
  // stays tool_name-agnostic and remains the real gate; the matcher only stops the process from
  // spawning on tool calls it would immediately no-op on anyway. Claude Code only (see above).
  ensureHook("PreToolUse", modelGateCmd, MODEL_GATE_MATCHER);
  // Migration (unconditional): drop any leftover prompt-rag UserPromptSubmit hook — the feature is
  // gone and the kit no longer ships the file its command points at.
  const ragPrunedClaude = pruneDeadPromptRagHooks(settings.hooks);
  if (ragPrunedClaude > 0) {
    log(`[8/10] pruned ${ragPrunedClaude} dead claude prompt-rag UserPromptSubmit hook(s) (feature removed).`);
  }
  writeJson(settingsPath, settings);
  log(`[8/10] merged hooks into ${settingsPath}`);

  // Global opencode plugin: thin shim re-exporting the kit plugin from the stable copy's file
  // URL (overwritten each run, so an old shim pointing at a checkout is replaced).
  const pluginAbs = join(STABLE, "opencode-plugin.ts");
  const pluginUrl = toFileUrl(pluginAbs);
  const shimDir = join(homedir(), ".config", "opencode", "plugins");
  mkdirSync(shimDir, { recursive: true });
  const shimPath = join(shimDir, "petbox.ts");
  const shim = `// Auto-generated by wire.ts — global PetBox opencode plugin shim.
// Re-exports the kit plugin from its absolute path so a single source of truth serves
// every project (the active project is resolved from cwd via the shared registry).
export { PetboxPlugin, default } from "${pluginUrl}";
`;
  writeFileSync(shimPath, shim, "utf8");
  log(`[8/10] wrote global opencode plugin shim ${shimPath} → ${pluginUrl}`);

}

/**
 * Everything a roles.json write path can safely refresh WITHOUT a separate `wire`/`apply` call
 * (acceptance #4): the WRITTEN per-harness role files (applyUserRoles) only when this machine's
 * roleScope is "user" — applyUserRoles needs no project cwd at all (its own doc comment), so it is
 * always safe to call from here; roleScope "project" needs a project cwd this command was never
 * given (a bare `model set` has no idea which project to render into), so that case is left on
 * the existing "next: petbox-wire apply" hint instead of guessing a directory.
 */
/**
 * Phase 7 (chains.ts): resolve chain bindings for ONE harness at apply-render time and
 * print the per-binding report (resolved/partial as info, missing as errors). Throws on
 * a broken source (atom layer / model-aliases.json) — callers block the harness rather
 * than rendering an unexamined `chain:<id>`.
 */
function resolveChainsForRender(
  definition: Parameters<typeof buildAtomLayers>[0]["definition"],
  rolesData: Parameters<typeof resolveChainBindings>[0],
  harness: string,
  label: string,
  /** Active atom profile's overrides, when one is in play — a derived profile's
   * extended chain candidates (profile-derive.ts) take effect through this. */
  overrides?: Readonly<Record<string, unknown>>,
): ChainBindingResolution {
  if (harness === "pi") {
    // Chain runtime delivery is opencode-only (virtual router/* models are pi-local):
    // wire resolves NO chain candidate for pi and blocks nothing — planApply renders
    // chain-bound pi roles WITHOUT a model and warns per role.
    log(`${label}: pi — chain bindings are not resolved by wire (opencode-only runtime); pi files render without a model for chain-bound roles`);
    return { effectiveModels: {}, reports: [], missingRequired: [] };
  }
  const layers = buildAtomLayers({
    definition,
    templatesRoot: join(HERE, "templates"),
    roles: rolesData,
    project: definition.name,
    homeDir: homedir(),
  });
  const aliases = loadModelAliases(homedir());
  const res = resolveChainBindings(rolesData, harness, layers, aliases, overrides);
  for (const report of res.reports) {
    for (const line of formatChainBindingReport(report)) {
      if (report.status === "resolved" || report.status === "partial") log(`${label}: ${line}`);
      else console.error(`${label}: ${line}`);
    }
  }
  return res;
}

/**
 * Phase 7 / per-project (card wire-chains-runtime-per-project): (re)write
 * ~/.petbox/wire-chains/<projectKey>.json — the opencode plugin's chain runtime
 * (chains.ts ChainRuntimeFile) for ONE project (`user` for user-scope applies). Called
 * after every apply role render so THIS project's file always matches roles.json +
 * layers + aliases as of THIS run: regenerated from scratch, and REMOVED when no
 * opencode chain binding resolves (a stale file would keep falling back along chains
 * the owner unbound). This call NEVER touches another project's file (nor the legacy
 * global ~/.petbox/wire-chains.json, which is no longer written): apply in project B
 * cannot delete the fallback project A still needs — that is the point of the scheme.
 * With no resolved project (project-scope apply in an unregistered directory) there is
 * no file this call may honestly write or delete, so it refuses LOUDLY (owner decision:
 * write the error instead of silently overwriting) and touches nothing — that branch
 * stays an INTENTIONAL skip. Returns true (an unintended incompleteness for the
 * caller's exit classification) ONLY when a REGISTERED project's key is refused: an
 * unsafe filename stem, or the reserved `user` key arriving on the project path
 * (allowUserKey=false), which would alias the user-scope file. On a broken
 * source this project's own stale file is removed too (fail closed: no fallback beats a
 * wrong fallback) and the failure is printed — the render paths above already blocked
 * the affected harness.
 */
function writeChainRuntimeFile(
  definition: Parameters<typeof buildAtomLayers>[0]["definition"],
  rolesData: Parameters<typeof resolveChainBindings>[0],
  label: string,
  dryRun: boolean,
  projectKey: string | null,
  allowUserKey: boolean,
  overrides?: Readonly<Record<string, unknown>>,
): boolean {
  if (projectKey === null) {
    console.error(
      `${label}: chain runtime NOT written — no resolved registry project for this directory, so there is no ` +
        `per-project file to write (refusing to guess one, and refusing to fall back to any other project's file). ` +
        `Wire the project first (petbox-wire <dir> <projectKey>) so apply can resolve it, or use --roles=user for the user-scope file.`,
    );
    return false; // intentional skip: an unregistered directory opted into nothing
  }
  if (!allowUserKey && projectKey === USER_CHAIN_RUNTIME_KEY) {
    console.error(
      `${label}: chain runtime NOT written — project key ${JSON.stringify(projectKey)} is REFUSED on the project path: ` +
        `"${USER_CHAIN_RUNTIME_KEY}" names the user-scope runtime file, and a project must never alias it. ` +
        `Rename this project in ~/.petbox/projects.json, then re-run apply; nothing was touched.`,
    );
    return true;
  }
  let path: string;
  try {
    path = chainRuntimePath(projectKey, homedir());
  } catch (err) {
    console.error(
      `${label}: chain runtime NOT written — ${err instanceof Error ? err.message : String(err)}; nothing touched`,
    );
    return true; // a REGISTERED project whose key cannot name its file: unintended incomplete
  }
  let agents: Record<string, ChainRuntimeAgent>;
  try {
    const layers = buildAtomLayers({
      definition,
      templatesRoot: join(HERE, "templates"),
      roles: rolesData,
      project: definition.name,
      homeDir: homedir(),
    });
    const aliases = loadModelAliases(homedir());
    // The agents map is built by chains.ts's ONE formula — the same helper doctor's runtime
    // freshness check builds its expectation from (card opencode-runtime-hardening-pkg2).
    agents = buildChainRuntimeAgents(resolveChainBindings(rolesData, "opencode", layers, aliases, overrides));
  } catch (err) {
    console.error(
      `${label}: chain runtime NOT written — ${err instanceof Error ? err.message : String(err)}; ` +
        `removing any stale ${path} (chains will not fall back until a clean apply)`,
    );
    if (!dryRun) rmSync(path, { force: true });
    return false;
  }
  if (Object.keys(agents).length === 0) {
    if (existsSync(path) && !dryRun) rmSync(path, { force: true });
    log(`${label}: chain runtime — no resolved opencode chain bindings (${path} absent)`);
    return false;
  }
  if (dryRun) {
    log(
      `${label}: chain runtime — would write ${path} for agent(s): ${Object.keys(agents).join(", ")} ` +
        `(consumed only by the opencode V2 plugin; no chain runtime on opencode V1 or claude-code)`,
    );
    return false;
  }
  mkdirSync(chainRuntimeDir(homedir()), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`, "utf8");
  log(
    `${label}: chain runtime — wrote ${path} for agent(s): ${Object.keys(agents).join(", ")} ` +
      `(consumed only by the opencode V2 plugin; no chain runtime on opencode V1 or claude-code)`,
  );
  return false;
}

/**
 * Card opencode-preload-context-hook: (re)write ~/.petbox/wire-preloads/<projectKey>.json
 * — the opencode V2 plugin's preload runtime (preloads.ts PreloadRuntimeFile: role
 * slug → preloaded skill ids) for ONE project (`user` for user-scope applies),
 * consumed by the plugin's context/compaction/generate hooks. Same per-project
 * discipline as writeChainRuntimeFile: regenerated from scratch after every project
 * roles render (and by user-scope apply), REMOVED when no role preloads anymore,
 * never touches another project's file. A null key (unregistered directory)
 * refuses LOUDLY and touches nothing (intentional skip, returns false); returns
 * true (unintended incomplete, exit 4 via preloadRuntimeIncomplete) ONLY when a
 * REGISTERED project's key is refused — unsafe filename stem, or the reserved
 * `user` key arriving on the project path (allowUserKey=false).
 */
function writePreloadRuntimeFile(
  definition: Parameters<typeof buildAtomLayers>[0]["definition"],
  label: string,
  dryRun: boolean,
  projectKey: string | null,
  allowUserKey: boolean,
  userScope: boolean = false,
): boolean {
  if (projectKey === null) {
    console.error(
      `${label}: preload runtime NOT written — no resolved registry project for this directory, so there is no ` +
        `per-project file to write (refusing to guess one, and refusing to fall back to any other project's file). ` +
        `Wire the project first (petbox-wire <dir> <projectKey>) so apply can resolve it, or use --roles=user for the user-scope file.`,
    );
    return false; // intentional skip: an unregistered directory opted into nothing
  }
  if (!allowUserKey && projectKey === USER_PRELOAD_RUNTIME_KEY) {
    console.error(
      `${label}: preload runtime NOT written — project key ${JSON.stringify(projectKey)} is REFUSED on the project path: ` +
        `"${USER_PRELOAD_RUNTIME_KEY}" names the user-scope runtime file, and a project must never alias it. ` +
        `Rename this project in ~/.petbox/projects.json, then re-run apply; nothing was touched.`,
    );
    return true;
  }
  let path: string;
  try {
    path = preloadRuntimePath(projectKey, homedir());
  } catch (err) {
    console.error(
      `${label}: preload runtime NOT written — ${err instanceof Error ? err.message : String(err)}; nothing touched`,
    );
    return true; // a REGISTERED project whose key cannot name its file: unintended incomplete
  }
  // User scope (review P2 D1): project-scoped preload ids are filtered OUT of
  // user.json — a HOME surface never receives them, so the plugin could never
  // inject them and apply would otherwise stay silent while the runtime logs
  // "not found" per session. The drop is LOUD here (per role, the ids, the
  // reason), mirroring planApply's pi dropped-preload warning; the project path
  // keeps scoped ids (their bodies ARE delivered per project).
  if (userScope) {
    for (const dropped of droppedProjectScopedPreloadIds(definition)) {
      console.error(
        `${label}: preload runtime (user scope) — role '${dropped.slug}': project-scoped preloaded skill(s) [${dropped.ids.join(", ")}] are NOT written to ${path} — ` +
          `project-scoped skills (templates carrying {{PROJECT}}/{{WORKSPACE}}/{{ENV_VAR}}, or declaring needsWorkspace) are delivered per project only and never land on a HOME surface, so the opencode plugin could never inject them machine-wide. ` +
          `They remain preloaded via a project-scope apply in a project that delivers them; drop them from this role's preloadSkills for the user profile, or accept spawn without them.`,
      );
    }
  }
  const runtime = buildPreloadRuntime(definition, userScope ? "user" : "project");
  const agentSlugs = Object.keys(runtime.agents);
  if (agentSlugs.length === 0) {
    if (existsSync(path) && !dryRun) rmSync(path, { force: true });
    log(`${label}: preload runtime — no roles with preloadSkills (${path} absent)`);
    return false;
  }
  if (dryRun) {
    log(
      `${label}: preload runtime — would write ${path} for agent(s): ${agentSlugs.join(", ")} ` +
        `(consumed only by the opencode V2 plugin context/compaction/generate hooks; no preload runtime on opencode V1 or claude-code)`,
    );
    return false;
  }
  mkdirSync(preloadRuntimeDir(homedir()), { recursive: true });
  writeFileSync(path, `${JSON.stringify(runtime, null, 2)}\n`, "utf8");
  log(
    `${label}: preload runtime — wrote ${path} for agent(s): ${agentSlugs.join(", ")} ` +
      `(consumed only by the opencode V2 plugin context/compaction/generate hooks; no preload runtime on opencode V1 or claude-code)`,
  );
  return false;
}

/**
 * Recover chain overrides for a roles-write refresh that runs WITHOUT an active
 * `--profile` (P2 seam, card wire-adoption-guidance-gaps review): after
 * `model set worker chain:<id> --agent opencode` — exactly how the adoption skill
 * teaches adopting a derived profile's binding preference — the refresh must not
 * silently rewrite the chain runtime from the bare catalog atom and drop the
 * derived profile's extended candidate list (doctor --profile would still show the
 * extension as working). Scan LOCAL atom profiles (`listAtomProfiles` with no
 * fallback dirs): a profile contributes its `chain:<id>` override when one of its
 * binding preferences names a `<role>@<harness>` cell whose CURRENT roles.json
 * binding is that same `chain:<id>` preference (post-write truth — for `model set`
 * that is precisely the cell just written; for unset/reset it simply no longer
 * matches). First profile (name order) wins per chain key. No matching profile →
 * undefined, i.e. exactly the pre-fix behaviour. A broken local profile is
 * reported and skipped here (it still fails loudly under doctor/apply --profile;
 * a refresh after a roles write must not be held hostage by an unrelated file).
 */
function chainOverridesFromLocalProfiles(label: string): Record<string, unknown> | undefined {
  let roles: RolesFile;
  try {
    roles = loadRoles();
  } catch {
    return undefined;
  }
  const found: Record<string, unknown> = {};
  const sources: string[] = [];
  for (const listed of listAtomProfiles(homedir())) {
    let profile: AtomProfile;
    try {
      profile = loadAtomProfile(listed.name, homedir());
    } catch (e) {
      console.error(
        `${label}: skipping local atom profile "${listed.name}" while recovering chain overrides — ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }
    for (const [key, preference] of Object.entries(profile.bindings)) {
      const chainId = parseChainRef(preference);
      if (chainId === null) continue;
      const at = key.lastIndexOf("@");
      const role = key.slice(0, at);
      const harness = key.slice(at + 1);
      if (resolveAgentRoles(roles, harness)[role] !== preference) continue;
      const overrideKey = `chain:${chainId}`;
      if (profile.overrides[overrideKey] !== undefined && !(overrideKey in found)) {
        found[overrideKey] = profile.overrides[overrideKey];
        sources.push(`"${profile.name}" (${key})`);
      }
    }
  }
  if (Object.keys(found).length === 0) return undefined;
  log(
    `${label}: chain override(s) recovered from local profile(s) ${sources.join(", ")} — ` +
      `extended chain candidates preserved in this refresh (same seam as apply --profile)`,
  );
  return found;
}

/**
 * Derived user-scope refresh after a roles.json write (model set/unset/reset, profile use).
 * Fix D1 (reviewer BLOCK): the CALLING command hands in an explicit harness scope — the
 * `--agent` it named (or every canonical agent under `--all-agents`; for `profile use`, the
 * agents bound in the newly activated profile) — and this pass renders ONLY those
 * harnesses' user-profile role files. The historical unscoped call rendered all three
 * harnesses, so `model set … --agent claude-code` silently delivered pi roles with no
 * --force anywhere in sight. Pi in scope is gated here exactly like apply: without
 * `--force` on the calling command the pi refresh is REFUSED (loud note + the
 * PI_TARGET_WARNINGS requirements + the `apply --harness pi --force` instruction) while
 * the binding write that triggered this refresh stands — only the file delivery is gated.
 * Ends with one machine-readable summary line (delivered/skipped per scope).
 */
async function refreshDerivedArtifactsAfterRolesWrite(
  label: string,
  opts: { readonly harnesses: readonly HarnessId[]; readonly force: boolean },
): Promise<void> {
  const piBlocked = opts.harnesses.includes("pi") && !opts.force;
  const effective: readonly HarnessId[] = piBlocked
    ? opts.harnesses.filter((h) => h !== "pi")
    : opts.harnesses;
  if (piBlocked) {
    console.error(
      `${label}: pi role-file refresh REFUSED — pi is in this command's harness scope but --force was not given; ` +
        `pi roles work only with the author's correct config:\n` +
        PI_TARGET_WARNINGS.map((w) => `  - ${w}`).join("\n") +
        `\n${label}: the roles.json binding was written as before; to refresh pi role files run ` +
        `\`petbox-wire apply --harness pi --force\` (or re-run this command with --force).`,
    );
  }
  const { scope } = resolveRoleScope(undefined, homedir());
  if (scope !== "user") {
    log(
      `${label}: roleScope=${scope} — per-harness role files NOT refreshed here (no project cwd to ` +
        `render into); run \`petbox-wire apply --harness <list>\`.`,
    );
    log(
      `${label}: summary — harnesses=[${opts.harnesses.join(",")}] delivered=[] ` +
        `skipped=[${opts.harnesses.join(",")}] (roleScope=${scope}; refresh needs user scope)`,
    );
    return;
  }
  if (effective.length === 0) {
    log(
      `${label}: summary — harnesses=[${opts.harnesses.join(",")}] delivered=[] ` +
        `skipped=[${opts.harnesses.join(",")}]${piBlocked ? " (pi without --force)" : " (no harness in scope)"}`,
    );
    return;
  }
  const result = await applyUserRoles({
    dryRun: false,
    adopt: NO_ADOPT,
    label: `${label} [roles:user]`,
    chainOverrides: chainOverridesFromLocalProfiles(label),
    harnesses: effective,
  });
  if (result.code !== WIRE_EXIT.ok) {
    console.error(
      `${label}: refreshing user-scope role files reported exit ${result.code} — run ` +
        `\`petbox-wire apply --harness <list>\` to see the full detail.`,
    );
  }
  log(
    `${label}: summary — harnesses=[${opts.harnesses.join(",")}] delivered=[${effective.join(",")}] ` +
      `skipped=[${piBlocked ? "pi" : ""}] (user-scope role files refreshed)`,
  );
}

// ---- step 9: cleanup legacy ------------------------------------------------

function cleanupLegacy(dir: string): void {
  // .claude/hooks/ — drop the whole per-project hooks folder.
  const hooksDir = join(dir, ".claude", "hooks");
  if (existsSync(hooksDir)) {
    rmSync(hooksDir, { recursive: true, force: true });
    log(`[9/10] removed ${hooksDir}`);
  }

  // .claude/settings.local.json — drop ONLY the hooks key, keep permissions etc.
  const localPath = join(dir, ".claude", "settings.local.json");
  const local = readJson(localPath);
  if (local && typeof local === "object" && "hooks" in local) {
    delete local.hooks;
    writeJson(localPath, local);
    log(`[9/10] removed 'hooks' key from ${localPath}`);
  }

  // .opencode/plugin/ — drop the per-project plugin folder.
  const pluginDir = join(dir, ".opencode", "plugin");
  if (existsSync(pluginDir)) {
    rmSync(pluginDir, { recursive: true, force: true });
    log(`[9/10] removed ${pluginDir}`);
  }

  // .opencode node deps — only if package.json depends solely on @opencode-ai/plugin.
  const ocPkgPath = join(dir, ".opencode", "package.json");
  const ocPkg = readJson(ocPkgPath);
  if (ocPkg) {
    const deps = { ...(ocPkg.dependencies ?? {}), ...(ocPkg.devDependencies ?? {}) };
    const keys = Object.keys(deps);
    const onlyPlugin = keys.length > 0 && keys.every((k) => k === "@opencode-ai/plugin");
    const noDeps = keys.length === 0;
    if (onlyPlugin || noDeps) {
      for (const f of ["package.json", "bun.lock", "node_modules"]) {
        const p = join(dir, ".opencode", f);
        if (existsSync(p)) {
          rmSync(p, { recursive: true, force: true });
          log(`[9/10] removed ${p}`);
        }
      }
    } else {
      log(`[9/10] kept .opencode deps — package.json has non-plugin deps: ${keys.join(", ")}`);
    }
  }
}

// ---- step 10: self-smoke ---------------------------------------------------

// Returns whether the smoke succeeded — the caller (main()) uses this to decide whether "done."
// is allowed to print (selfsmoke-failure-prints-done: a failed smoke must never be followed by
// a line that reads like success). Response classification itself lives in self-smoke.ts so it
// is unit-testable without a network call; this wrapper only owns the fetch + exit-code side effect.
async function selfSmoke(baseUrl: string, project: string, key: string): Promise<boolean> {
  const uri = `${baseUrl}/api/sessions/${project}/wire-smoke?agent=wire`;
  const body = JSON.stringify({ role: "user", content: "wire.ts self-smoke — verifying the session push pipeline." });
  let resp: Response;
  try {
    resp = await fetch(uri, {
      method: "POST",
      headers: { "X-Api-Key": key, "Content-Type": "application/x-ndjson; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    console.error(`[10/10] self-smoke: POST failed — ${(e as Error).message}`);
    process.exitCode = 1;
    return false;
  }
  const text = await resp.text();
  const result = classifySelfSmokeResponse(resp.ok, resp.status, text);
  if (result.ok) {
    log(result.message);
  } else {
    console.error(result.message);
    process.exitCode = 1;
  }
  return result.ok;
}

// ---- step 11: seed a default role binding + apply --------------------------

// HARNESS_ROLE_MODEL_SEEDS / seedMissingRoleBindings now live in roles.ts (single source of
// truth shared with status.ts's per-role model-source enumeration — see that file's comment).

// Seed ~/.petbox/roles.json's role->model bindings — for a brand-new file (nothing exists yet)
// AND for a pre-existing one that predates a harness this kit now knows how to seed. Without
// this, a brand-new machine's roles.json is empty, and apply now REFUSES to write a declared
// role with no local model binding on any CLOSED-model-space harness
// (reserve-unbound-inherits-session-model; apply-artifacts.ts's planApply) — so an unseeded
// roster on a fresh machine would leave claude-code fully blocked (exit WIRE_EXIT.truthfulness),
// not merely silently tier-drifting the way the 2026-07-26 incident (and, structurally, the
// 2026-07-12 one before it) grew from.
// Called from BOTH the full `wire` run (step 11, below) and the standalone `apply` subcommand
// (runApply) — previously only the former, so running a bare `apply` on a fresh machine (no
// roles.json yet) hit the unbound-role refusal with nothing to fix it.
//
// bug harness-seed-skipped-when-roles-json-exists (live smoke, wire-support-codex-qwen): the
// OLD version of this function only ever seeded on a totally ABSENT file — `if (existsSync(...))
// return`. Adding codex/qwen to HARNESS_IDS did nothing for any machine that already had a
// roles.json from before those harnesses existed (three profiles, each already carrying
// opencode/droid/claude-code): the new harnesses got zero bindings, forever, and every codex/qwen
// role silently inherited the session model. Fixed by running seedMissingRoleBindings — which
// fills in only what is ABSENT, per harness, per role, across EVERY profile in the file — on
// every call, not only the file-doesn't-exist branch.
//
// Also seeds `droid` — every role bound to the literal `inherit` — even though droid's model
// space is OPEN (apply would only warn, never block, an unbound droid role). `inherit` is not
// an invented id: it is Factory's own documented frontmatter default
// (https://docs.factory.ai/cli/configuration/custom-droids § Controlling the model), the exact
// value renderDroidMarkdown already wrote for an unbound role before this whole card. Seeding it
// explicitly turns that implicit fallback into a real, visible binding — same output, no warning
// needed, nothing invented. `opencode` has no equivalent safe placeholder (no universal "just
// inherit" keyword in its `provider/model` id space) — it stays genuinely unbound and apply
// warns about it instead of failing (newcomer-equivalent-experience's happy path: exit 0).
//
// `opts.profileRoles` — the role list an atom profile declares (`atoms.roles`, card
// wire-profile-declares-roles). A profile that names its roles declares the COMPLETE list, so the
// seed fills in bindings for those roles only: the kit defaults it does not name (`reserve`,
// `explore`, `worker-highstakes` for the shipped roster) are skipped and SAID OUT LOUD here,
// never seeded quietly. Absent (no profile, or one with no `atoms.roles`) = every kit seed role,
// exactly as before.
function seedDefaultRoleBindingsIfMissing(
  label: string,
  opts: { readonly profileRoles?: readonly string[] | undefined } = {},
): void {
  const fresh = !existsSync(rolesPath());
  const loaded = fresh
    ? {
        data: {
          formatVersion: ROLES_FORMAT_VERSION,
          activeProfile: "default",
          profiles: { default: { agents: {} } },
        } satisfies RolesFile,
        migrations: [],
      }
    : loadRolesMigrated();
  const before: RolesFile = loaded.data;
  logRolesMigration(label, loaded.migrations);
  const profileRoles = opts.profileRoles;
  const { data: after, changed, refreshed, reattributed } = seedMissingRoleBindings(
    before,
    profileRoles !== undefined ? { seedRoles: profileRoles } : {},
  );
  logKitBindingRefresh(label, refreshed);
  logKitBindingReattribution(label, reattributed);
  if (profileRoles !== undefined) {
    const declared = new Set(profileRoles);
    const seedable = Object.values(HARNESS_ROLE_MODEL_SEEDS).flatMap((m) => Object.keys(m));
    const skipped = [...new Set(seedable)].filter((role) => !declared.has(role));
    log(
      `${label} roles: the profile declares the role list [${profileRoles.join(", ")}] — ` +
        `only those roles may be seeded` +
        (skipped.length > 0
          ? `; skipped kit default(s) the profile does not declare: ${skipped.join(", ")} ` +
            `(bind them yourself with \`petbox-wire model set <role> <model> --agent <id>\` if you want them back, ` +
            `or drop the profile's atoms.roles to restore the full kit roster)`
          : ""),
    );
  }
  // The format migration is a REASON TO WRITE in its own right: on a machine whose roles.json
  // already has every harness, the seeder changes nothing, and without this the migrated file
  // (origin/provider stamped, kit bindings brought up to the current defaults) would be recomputed
  // in memory on every run and never persisted.
  const migrated = loaded.migrations.length > 0;
  if (!changed && !migrated) {
    log(`${label} roles: ${rolesPath()} already exists — left as-is (existing bindings kept).`);
    logProviderInconsistencies(label, after);
    return;
  }
  saveRoles(after);
  if (!changed) {
    log(
      `${label} roles: ${rolesPath()} rewritten at format v${ROLES_FORMAT_VERSION} ` +
        `(origin + provider recorded per binding); no seed binding was missing.`,
    );
    logProviderInconsistencies(label, after);
    return;
  }
  const seededHarnesses = Object.keys(HARNESS_ROLE_MODEL_SEEDS).filter((harness) =>
    Object.entries(after.profiles).some(([profileName, afterProfile]) => {
      const beforeProfile = before.profiles[profileName];
      const key = agentLookupKeys(harness).find((k) => k in afterProfile.agents) ?? harness;
      const afterCount = Object.keys(afterProfile.agents[key]?.roles ?? {}).length;
      const beforeKey = beforeProfile
        ? agentLookupKeys(harness).find((k) => k in beforeProfile.agents)
        : undefined;
      const beforeCount = beforeKey
        ? Object.keys(beforeProfile?.agents[beforeKey]?.roles ?? {}).length
        : 0;
      return afterCount > beforeCount;
    }),
  );
  log(
    fresh
      ? `${label} roles: seeded ${rolesPath()} — profile "default": ${seededHarnesses.join(", ")} ` +
          `bound from this kit's default seeds. opencode is intentionally left unbound (its model ` +
          `space is open/unknowable from the kit) — apply will warn about it, not fail; bind it ` +
          `yourself with \`petbox-wire model set <role> <model> --agent opencode\` when you know what ` +
          `to bind it to.`
      : `${label} roles: ${rolesPath()} already existed — filled in missing default seed ` +
          `bindings for: ${seededHarnesses.join(", ")} (every OWNER-set binding, any harness, ` +
          `left byte-for-byte; kit-set ones are refreshed to the current defaults and reported ` +
          `above).`,
  );
  logProviderInconsistencies(label, after);
}

// The roles.json format migration (v1 -> v2) rewrites model VALUES — every binding it attributes
// to a past version of this kit is brought up to the kit's current default. That is the entire
// point (a changed default never used to reach a machine that already had a roles.json), and it is
// also exactly the kind of change that must never happen quietly: the operator sees each cell, its
// old value, its new value, and the origin the migration decided.
function logRolesMigration(label: string, migrations: readonly RoleBindingMigration[]): void {
  if (migrations.length === 0) return;
  const rewritten = rewrittenByMigration(migrations);
  const owned = migrations.filter((m) => m.origin === "owner").length;
  log(
    `${label} roles: migrated ${rolesPath()} to format v${ROLES_FORMAT_VERSION} — ` +
      `${migrations.length} binding(s) labelled with origin + provider, ${owned} attributed to ` +
      `you and left byte-for-byte, ${rewritten.length} kit-seeded one(s) updated to this kit's ` +
      `current defaults.`,
  );
  for (const m of rewritten) {
    log(
      `  - profile '${m.profile}' ${m.agent}/${m.role}: ${m.modelBefore} -> ${m.modelAfter} ` +
        `(provider ${m.provider ?? "unknown"}; matched a seed this kit shipped previously, so it ` +
        `was this kit's own past choice, not yours)`,
    );
  }
}

// A kit-origin binding moving because the kit's defaults moved — the steady-state version of the
// migration report above, on a file already at the current format.
function logKitBindingRefresh(label: string, refreshed: readonly RoleBindingRefresh[]): void {
  if (refreshed.length === 0) return;
  log(
    `${label} roles: ${refreshed.length} kit-set binding(s) updated to this kit's current ` +
      `defaults (bindings you set yourself are never touched):`,
  );
  for (const r of refreshed) {
    log(`  - profile '${r.profile}' ${r.agent}/${r.role}: ${r.modelBefore} -> ${r.modelAfter}`);
  }
}

// A binding still LABELLED kit whose value this kit has never shipped — i.e. edited straight in
// the file rather than through `model set`, which stamps the origin itself. The value is kept and
// the label corrected, so the next run does not silently revert a deliberate edit; saying so out
// loud is what keeps the origin field honest rather than magic.
function logKitBindingReattribution(
  label: string,
  reattributed: readonly RoleBindingReattribution[],
): void {
  if (reattributed.length === 0) return;
  log(
    `${label} roles: ${reattributed.length} binding(s) marked as set by this kit no longer hold a ` +
      `value this kit ships — treating them as yours from now on (value kept as-is):`,
  );
  for (const r of reattributed) {
    log(`  - profile '${r.profile}' ${r.agent}/${r.role}: ${r.model}`);
  }
}

// The `provider` label on a binding is only worth reading if something checks it against the value
// it claims to describe. The kit derives it on every write, so this can only fire on a hand-edited
// file — which is precisely the case where a reader would otherwise trust a label that lies.
// Internal consistency ONLY (value vs label); checking either against live machine config is
// stage B2.
function logProviderInconsistencies(label: string, data: RolesFile): void {
  const issues = findBindingProviderInconsistencies(data);
  if (issues.length === 0) return;
  console.error(
    `${label} roles: ${issues.length} binding(s) carry a provider label that contradicts their ` +
      `own model value. Warning only: nothing was rewritten or blocked.`,
  );
  for (const i of issues) console.error(`  - ${i}`);
}

// ---- main ------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Two-level help entry points, intercepted before any subcommand parser: bare launch
  // (no args) and bare `help`/`--help`/`-h` print the short command list; `help <topic>`
  // and any `<command> --help`/`-h` print that topic's detailed section. Expected refusals
  // never print help at all — they point here via usageError().
  if (argv.length === 0) usage(0);
  if (argv[0] === "--help" || argv[0] === "-h") usage(0);
  if (argv[0] === "help") {
    const topic = argv[1];
    if (topic === undefined) usage(0);
    if ((HELP_TOPICS as readonly string[]).includes(topic)) usage(0, undefined, topic as HelpTopic);
    usageError(`help: unknown topic '${topic}' (topics: ${HELP_TOPICS.join(", ")})`);
  }
  if (argv.some((a) => a === "--help" || a === "-h")) {
    const first = argv[0] ?? "";
    usage(0, undefined, (HELP_TOPICS as readonly string[]).includes(first) ? (first as HelpTopic) : "wire");
  }
  // Subcommands that need no project/key. Must run before parseArgs, which requires
  // <dir> <projectKey> positionals for the full wire path.
  if (isUpdateCommand(argv)) {
    runUpdate(argv);
    return;
  }
  if (isDoctorCommand(argv)) {
    await runDoctor(argv);
    return;
  }
  if (isApplyCommand(argv)) {
    await runApply(argv);
    return;
  }
  if (isStatusCommand(argv)) {
    let offline = false;
    let all = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === undefined) continue; // unreachable: i < argv.length is the loop condition
      if (a === "--help" || a === "-h") usage(0);
      else if (a === "--offline") offline = true;
      else if (a === "--all") all = true;
      else {
        usageError(`status: unexpected argument: ${a}`);
      }
    }
    if (all) {
      await runRegistryStatus({ offline, cwd: process.cwd() });
      return;
    }
    await runStatus({ offline, cwd: process.cwd() });
    return;
  }
  if (isRolesCommand(argv)) {
    await runRoles(argv);
    return;
  }
  if (isProfileCommand(argv)) {
    await runProfile(argv);
    return;
  }
  if (isCatalogCommand(argv)) {
    await runCatalog(argv);
    return;
  }
  if (isModelCommand(argv)) {
    await runModel(argv);
    return;
  }
  if (isLayersCommand(argv)) {
    runLayers(argv);
    return;
  }

  const args = parseArgs(argv);
  const dir = resolve(args.dir);
  const project = args.projectKey;
  // Delivery mode (card wire-harness-required-pi-force): --harness is REQUIRED —
  // --profile does not satisfy it (parseArgs already refused harness-absent with exit 2,
  // before anything was written or fetched), so every wire run that reaches here is a FULL
  // delivery scoped to the selected harnesses — MCP registration and roles/skills/
  // gitignore alike. A named profile is loaded BEFORE anything is persisted, so a missing
  // profile exits 2 on an untouched machine.
  let bareAtomProfile: AtomProfile | undefined;
  if (args.profile !== undefined) {
    try {
      const { publicDir, overlayDir } = atomLayerDirs(homedir());
      bareAtomProfile = loadAtomProfile(args.profile, homedir(), { overlayDir, publicDir });
    } catch (e) {
      usageError(`wire: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const bareHarnesses: readonly HarnessId[] = args.harness ?? HARNESS_IDS;
  const bareSkillsScope: SkillsScope = args.skillsScope ?? bareAtomProfile?.atoms.skillsScope ?? "user";
  log(
    `[0/10] full delivery (harnesses=[${bareHarnesses.join(",")}]${bareAtomProfile ? ` profile="${bareAtomProfile.name}"` : ""} skillsScope=${bareSkillsScope}).`,
  );
  if (SANDBOX_BASE_URL !== undefined) {
    log(`[0/10] loopback sandbox base URL in use: ${SANDBOX_BASE_URL} (petbox-wire's own tests).`);
  }
  // Base URL (card wire-base-url-param), resolved in ONE place: --base-url flag > existing
  // registry entry > ~/.petbox/wire.json baseUrl > DEFAULT_BASE_URL (resolveRunBaseUrl). The
  // CONTENT value (contentBaseUrl) builds the MCP configs (step 7). `baseUrl` below is the
  // NETWORK value the run talks to and — as before this card — the value step 6 records in
  // the registry entry: without the test seam it equals contentBaseUrl, so a real run records
  // its real base URL; under the seam it is the loopback, preserving the seam's own semantics
  // (see resolveRunBaseUrl and step 6).
  const contentBaseUrl = resolveRunBaseUrl(dir, args.baseUrl);
  if (contentBaseUrl !== DEFAULT_BASE_URL) {
    log(`[0/10] base URL = ${contentBaseUrl} (non-default; recorded in the registry entry).`);
  }
  const baseUrl = SANDBOX_BASE_URL ?? contentBaseUrl;

  if (!existsSync(dir)) {
    console.error(`directory does not exist: ${dir}`);
    process.exit(1);
  }

  // 1. env var — explicit --env wins; else reuse the existing registry entry (idempotent
  // re-run with a customized var name); else derive from the project key.
  const envVar = args.env ?? registryEnvVar(dir) ?? deriveEnvVar(project);
  log(`[1/10] envVar = ${envVar}`);

  // 2. key — --key wins, else process env (owner's inherited user-scope var still works),
  // else the cross-platform key store (~/.petbox/keys.json).
  let key = args.key;
  // Set only in the env-fallback branch below (never for --key): tells step 4 whether to
  // persist a $VAR reference instead of a literal (card decision — see there).
  let keyFromEnv = false;
  if (key) {
    log(`[2/10] using --key from the command line.`);
    // key-in-argv-npm-log-leak: npm writes the FULL argv (this key included) to its own debug
    // log (~/.npm/_logs/*.log) on every invocation, in plain text, with no rotation — a log from
    // months ago can still carry it. --key stays supported (breaking an already-scripted wiring
    // pipeline is worse), but every use gets a loud, un-suppressable warning pointing at the
    // env-var alternative. Never print the key itself here.
    console.error(
      `[2/10] WARNING: --key puts the API key in argv. npm logs the full command line to\n` +
        `  ~/.npm/_logs/*.log in plain text (no rotation) — that key will sit there readable.\n` +
        `  Prefer setting ${envVar} in the environment instead (see the Connect page for the\n` +
        `  exact command). Already ran with --key? Clean it up: grep -l -F <key> ~/.npm/_logs/*.log\n` +
        `  and remove or scrub the matching file(s).`,
    );
  } else {
    // keyFromEnv tracks provenance for step 4 below (card decision: bootstrap writes a $VAR
    // reference into keys.json whenever the key it used came straight from a live env var,
    // not only as a manual option for the owner). A key found via the file fallback is, by
    // definition, already whatever the file said (literal or reference) — nothing new to write.
    keyFromEnv = !!process.env[envVar];
    if (keyFromEnv) {
      key = process.env[envVar]!;
    } else {
      // readKeyFromStore throws UnresolvedEnvRefError — not silence, not "" — when keys.json
      // holds a reference this environment can't satisfy. That is a DIFFERENT, more specific
      // failure than "nothing wired yet" (the plain-absent case below), so it gets its own
      // clean operator-facing abort instead of falling through to the generic message.
      try {
        key = readKeyFromStore(envVar, project) || "";
      } catch (e) {
        if (e instanceof UnresolvedEnvRefError) abortRun(WIRE_EXIT.usage, `[2/10] ${e.message}`);
        throw e;
      }
    }
    if (!key) {
      console.error(
        `[2/10] no API key found.\n` +
          `  Provide one with --key <KEY>, or set ${envVar} (env or ~/.petbox/keys.json) first.\n` +
          `  A key for a NEW project has no agent on it yet, so it can't mint its own key —\n` +
          `  ask a workspace admin to mint one on the project's Connect page:\n` +
          `    /ui/admin/ws/<workspace>/projects/${project}/connect (mint only happens there)\n` +
          `  Then re-run with --key <KEY>. (Minting keys is out of scope for wire.ts.)`,
      );
      process.exit(1);
    }
    log(`[2/10] using existing ${envVar} (env or key store).`);
  }

  // 3. validate — BEFORE persisting anything, so a bad key never lands in the stores.
  const validated = await validateKey(baseUrl, key, project);

  // 3b. workspace for the skill template ({{WORKSPACE}}): --workspace overrides the workspace the
  // server reports at /api/auth/validate; there is NO hardcoded default. Resolved BEFORE any
  // persistence so an unresolvable workspace leaves the machine untouched.
  const ws = resolveWorkspace(args.workspace, validated?.workspace);
  if (!ws.ok) {
    // `ws.exitCode` READS like a child process's status being forwarded; it is not. It is a
    // locally computed WIRE_EXIT.usage from resolveWorkspace (wire-identity.ts), fired the
    // instant after step 3's `await validateKey(...)` finished a live round trip — i.e. exactly
    // the socket-teardown race shape, and it was mis-triaged as safe on first reading twice.
    // Plain early return works here (unlike validateKey's three sites) because this IS main().
    console.error(ws.message);
    exitWith(ws.exitCode);
    return;
  }
  const workspace = ws.workspace;
  log(
    `[3/10] workspace = ${workspace} (${ws.source === "flag" ? "--workspace" : "reported by /api/auth/validate"}).`,
  );

  // 4. persist everywhere agents look: keys.json (kit hooks read it immediately) + a real
  // env var per platform (the per-project MCP configs reference ${envVar}). Idempotent, so
  // re-runs self-heal a machine where only one of the two exists.
  //
  // keys-json-supports-env-var-references, decision 1: whenever the key came straight from a
  // live env var, keys.json gets a $VAR reference, not a copy of the secret — not only as a
  // manual option for the owner, bootstrap does this itself by default. A key from --key or
  // from the file fallback is written as-is (there is no live env value to point at, or the
  // file already dictated the form — see readKeyFromStore/writeKeyToStore's comments).
  const storeValue = keyFromEnv ? toEnvRef(envVar) : key;
  writeKeyToStore(envVar, storeValue);
  log(
    `[4/10] persisted ${envVar} to ${keysStorePath()} ` +
      `(${keyFromEnv ? "as a $VAR reference — no key material copied into the file" : "as a literal value"}).`,
  );
  persistKeyForAgents(envVar, project);

  // 5. stable kit copy
  copyKitToStable();

  // 6. registry — the NETWORK base URL, as before the flag existed: under the test loopback
  // seam the entry records the seam's loopback so later in-run resolves (step 11's skills
  // probe via resolveProject) stay on the fake server instead of the real host — that is
  // the seam's documented semantics and must not change. Without the seam this equals
  // contentBaseUrl exactly (flag > entry > wire.json > default), so a real run records its
  // real base URL.
  upsertRegistry(dir, project, envVar, baseUrl);

  // 7. project files — MCP registration + skills, scoped to the selected harnesses.
  writeProjectFiles(dir, project, envVar, workspace, {
    harnesses: bareHarnesses,
    skillsScope: bareSkillsScope,
    homeDir: homedir(),
    baseUrl: contentBaseUrl,
    ...(bareAtomProfile?.atoms.skills !== undefined ? { skillIds: new Set(bareAtomProfile.atoms.skills) } : {}),
  });

  // 7b. telemetry (opt-in): ensure the target log exists, then persist the OTLP export env into
  // the project's .claude/settings.json. Off by default — only when --telemetry is passed.
  // opencode/droid are intentionally NOT wired: their OTLP exporters append `/v1/{signal}` to a
  // base endpoint and cannot carry the project/log path PetBox's ingest requires — CC-only.
  if (args.telemetry) {
    await ensureTelemetryLog(baseUrl, project, key, args.telemetryLog);
    writeTelemetrySettings(dir, project, key, args.telemetryLog);
  } else {
    log(`[telemetry] not requested — skipped (pass --telemetry to enable Claude Code OTLP export).`);
  }

  // 7c. seed a default role→model binding (fresh machine only) — MUST run BEFORE step 8's qwen
  // config-fragment print (task wire-fragment-first-run-empty-grades, found by independent review
  // of wire-print-config-fragment): step 8's installGlobalHooks reads roles.json via loadRoles()
  // to build the printed `agents.modelGrades` fragment. On a brand-new machine roles.json does not
  // exist yet — printing before this seed step ran gave the very first `wire` run on any machine
  // an empty `agents.modelGrades: {}` fragment, silently correct on the SECOND run only. That is
  // exactly the one run a fresh owner is expected to paste (this fragment is meant to be pasted
  // once, not diffed run over run) — so the bug was invisible to the one person who could not
  // afford it. NEVER ABORTS THE RUN (see this function's own header comment): the key is already
  // validated by this point, so a compile hiccup here must not throw away the rest of an otherwise
  // successful wire run; re-running `petbox-wire apply` retries just this step. Idempotent by
  // construction (seedMissingRoleBindings is purely additive — see its own doc comment) — moving
  // this call earlier does not create a second write: step 11 below no longer calls it a second
  // time, it only applies/compiles against whatever this call already settled.
  seedDefaultRoleBindingsIfMissing("[7c/10]", {
    ...(bareAtomProfile?.atoms.roles !== undefined ? { profileRoles: bareAtomProfile.atoms.roles } : {}),
  });

  // 8. global install — installs the live Stop/SessionStart hooks and, unconditionally, prunes the
  // dead prompt-rag UserPromptSubmit hook left behind by a kit that still had the feature.
  installGlobalHooks(dir);

  // 9. cleanup legacy
  if (args.cleanupLegacy) cleanupLegacy(dir);
  else log(`[9/10] cleanup-legacy not requested — skipped.`);

  // 10. self-smoke
  const smokeOk = await selfSmoke(baseUrl, project, key);

  // 11. apply — compile per-harness startup artifacts NOW, so the freshly-wired roster is actually
  // usable. The default-binding SEED itself already ran at step 7c (task
  // wire-fragment-first-run-empty-grades) — moved there so step 8's printed qwen fragment sees a
  // seeded roster on the very first run; this step only compiles/applies against whatever roles.json
  // already holds by now. NEVER ABORTS THE RUN: the key is already validated and every other file
  // is already written by this point, so a compile hiccup here (e.g. a transient workspace-probe
  // failure, which only downgrades the skill refresh) must not throw away work that already
  // succeeded; re-running `petbox-wire apply` retries just this step (fresh-wire-roster-unusable).
  //
  // "Does not abort" is NOT "does not count" (full-wire-exit-ignores-step-11). Those two were
  // fused in this comment and the code only implemented the first: step 11 could return 1
  // (a clobber refusal), 3 or 4 and the run still ended 0, which made the exit-code table's
  // "0 — every requested step ran" false for the full-wire path and re-opened the very bug this
  // step exists to close — a machine whose agent artifacts were never written is then
  // indistinguishable, to a script, from a fully wired one.
  // The machine's remembered role-scope policy (~/.petbox/wire.json) applies here too — a full
  // `wire` re-run on a machine that moved its roles into the harness profiles must not silently
  // re-create the project copies it just deleted (card: normalize-all-environments-to-default).
  let userRoleResult: ApplyRunResult | undefined;
  let applyResult: ApplyRunResult | undefined;
  const step11Scope = loadWireConfig(homedir()).roleScope;
  log(`[11/10] roles → ${step11Scope} scope (machine policy: ${wireConfigPath(homedir())})`);
  userRoleResult =
    step11Scope === "user"
      ? await applyUserRoles({
          dryRun: false,
          adopt: NO_ADOPT,
          label: "[11/10 roles:user]",
          chainOverrides: chainOverridesFromLocalProfiles("[11/10]"),
          harnesses: bareHarnesses,
          ...(bareAtomProfile !== undefined ? { atomProfile: bareAtomProfile } : {}),
        })
      : undefined;
  applyResult = await performApply({
    offline: false,
    roleScope: step11Scope,
    label: "[11/10]",
    harnesses: bareHarnesses,
    skillsScope: bareSkillsScope,
    ...(bareAtomProfile !== undefined ? { atomProfile: bareAtomProfile } : {}),
  });
  // Same two-pass reconciliation `apply --roles=user` needs (see reportSplitRunOutcome): under the
  // user policy this step has already written the harness profiles before the project pass ran.
  if (userRoleResult) reportSplitRunOutcome("[11/10]", userRoleResult, applyResult, false);
  if (applyResult.code !== WIRE_EXIT.ok) {
    console.error(`[11/10] next: petbox-wire apply --harness <list>`);
  }

  // Fold step 11's outcome into the run's own code, the same way step 10 does it: set
  // process.exitCode and KEEP GOING (selfSmoke, above) — never exitWith/abortRun, which would
  // cut the run off and break the decision this step deliberately made.
  //
  // strongestExitCode, not a bare assignment: step 10 may already have set 1, and
  // `process.exitCode = applyResult.code` would DOWNGRADE that to 3/4 for no better reason than
  // step 11 assigning last. The winner is the taxonomy's declared priority (1 > 3 > 4 > 0).
  // The current process.exitCode is folded in as well, so any earlier non-aborting step (today:
  // only self-smoke) is carried rather than re-derived here; `smokeOk` is passed too so a future
  // refactor of selfSmoke's side effect cannot silently drop it. The result is never weaker than
  // what was already set, which is why assigning it unconditionally is safe.
  const runCodeSoFar = typeof process.exitCode === "number" ? process.exitCode : WIRE_EXIT.ok;
  process.exitCode = strongestExitCode(
    runCodeSoFar,
    smokeOk ? WIRE_EXIT.ok : WIRE_EXIT.hard,
    applyResult?.code ?? WIRE_EXIT.ok,
    // The user-scope role pass is part of step 11 when the machine policy says so; its failure
    // must not be weaker than the project pass's for the sole reason of being a separate call.
    userRoleResult?.code ?? WIRE_EXIT.ok,
  );

  // Compact final summary (owner addition): what this run actually delivered, per harness,
  // and what it skipped and why. Printed on stdout BEFORE the terminal finish block so the
  // failure-last-line contract below keeps its last stderr line.
  logDeliverySummary("wire", {
    harnesses: bareHarnesses,
    components: null,
    ...(bareAtomProfile !== undefined ? { profileName: bareAtomProfile.name } : {}),
    results: [userRoleResult, applyResult].filter((r): r is ApplyRunResult => r !== undefined),
    protocolDelivered: true,
    gitignoreDelivered: existsSync(join(dir, ".gitignore")),
    mcpDeliveredHarnesses: new Set(
      bareHarnesses.filter((h) => mcpTargetPaths(dir, [h]).some((p) => existsSync(p))),
    ),
  });

  // Terminal message set depends on the smoke outcome AND on step 11 — a failure must be the LAST
  // line, in red, never followed by "done." (selfsmoke-failure-prints-done). A non-zero step 11 is
  // a failure by exactly that standard: the run now exits non-zero, so its last line must not read
  // like a full success either.
  const finish = finishWireRun({
    smokeOk,
    applyCode: applyResult?.code ?? WIRE_EXIT.ok,
    envVar,
    envVarPresentInProcess: !!process.env[envVar],
    platform: process.platform,
  });
  for (const line of finish.lines) {
    if (finish.toStderr) console.error(line);
    else log(line);
  }
}

// The single entrypoint handler, and the place a deliberate deep abort becomes an exit code.
//
// Its fate was left open by wire-six-remaining-exit-races ("решить его судьбу явно"); decided:
// it is NOT safe, so it is converted like the rest. It is the last-resort handler for ANY throw
// out of main(), and main() can throw while a live fetch (validateKey, ensureTelemetryLog,
// selfSmoke, performApply, the definition resolve) has just completed — the same
// completed-round-trip-then-hard-exit shape, only reachable from more places than any single
// call site. exitWith is correct here for the same reason it is correct there.
main().catch((e) => {
  if (e instanceof RunAbort) {
    // A deliberate abort from depth (abortRun) — its message is the operator-facing report, not
    // a crash. No stack: this is an expected outcome (bad key, unreachable server), and a stack
    // would bury the actionable line.
    console.error(e.message);
    exitWith(e.code);
    return;
  }
  console.error(e?.stack ?? String(e));
  exitWith(WIRE_EXIT.hard);
});
