# Agent-wiring kit

A single global TypeScript kit that wires any project to PetBox for **Claude Code**,
**opencode** and **pi** — the supported harness canon (owner decision, 2026-12-13: the set was
exactly `{claude-code, opencode}` with droid, codex and qwen withdrawn; card
wire-minimal-default-pi-target then added pi as a third target **with caveats** — pi delivery
works only under the owner's author config (tintinweb pi-subagents, agent-rules, petbox-pi),
which wire does not install and whose warnings doctor/apply/generated files print) — instead of
copying PowerShell hooks and a per-project opencode plugin into
every repo. The logic is installed once at user scope; each project keeps only thin config files
(no logic). The active project is resolved per call by **cwd** against a global registry, so the
global hooks are a clean no-op in unregistered folders.

The kit ships as the **`petbox-wire`** npm package, so a project can be wired without cloning the
repo: `npx petbox-wire <dir> <project> --key <KEY> --harness <id>` (`--harness` is required — a bare wire exits 2; naming `pi` also requires `--force`).

Kit locations:
- **Repo (source of truth):** `src/clients-ts/petbox-wire/src/` (the package's `src/`; `wire.ts`
  is the bootstrap CLI, `bin/petbox-wire.js` is the npm launcher).
- **Runtime (stable copy):** `~/.petbox/wire/` — `wire.ts` copies the kit here on every run, and
  every global hook / opencode plugin link points at this stable path (so wiring survives npx
  cache eviction and does not depend on any checkout).

Kit modules (all under `src/clients-ts/petbox-wire/src/`):

- `wire.ts` — bootstrap CLI (everything below; the only module with a top-level `main()`, so it is
  never importable by a test — that is why `posix-env.ts` / `telemetry-settings.ts` / `wire-exit.ts`
  exist as separate side-effect-free modules).
- `registry.ts` — reads `~/.petbox/projects.json`, longest-prefix match of cwd → project + key
  (key from `process.env[VAR]`, else `~/.petbox/keys.json`).
- `protocol.ts` — the **single source** for the injected memory-protocol text. `buildProtocol(project, tool, opts)`
  renders one canonical text parametrized only by the MCP tool namer (`mcp__petbox__<verb>` for
  Claude Code, `petbox_<verb>` for opencode) plus the opt-in
  resume/compact suffix. Both SessionStart injectors render from it so the texts can't drift
  as hand-synced copies. (The droid namer `petbox___<verb>` was withdrawn 2026-12-13 with the
  droid harness.)
- `canon.ts` — memory-canon fetch + LKG cache (`~/.petbox/cache/<project>.canon.md`); see §6.
- `push-session.ts` — Claude Code **Stop** hook (mirrors the transcript into the Session module —
  the MAIN transcript only; a subagent's own dialogue never becomes a session, only its role +
  model ride the same push's `X-PetBox-Session-Meta` as `subagentRuns`).
- `pull-memory.ts` — Claude Code **SessionStart** hook (injects the memory protocol + canon).
- `opencode-plugin.ts` — global opencode plugin (system-prompt memory protocol + turn-completion
  transcript push). **Dual entrypoint, supports both opencode majors from one file** (work:
  opencode-v2-plugin-api-port): the default export is simultaneously a V1 `PluginModule`
  (`{id?, server}`, the object-entrypoint shape opencode 1.18.29+ recognizes) and a V2 `Plugin`
  (`{id, setup}`, `@opencode/plugin`'s `Plugin.define` shape) — each loader reads the field it
  understands and ignores the other. Check which major is installed with `opencode --version`
  (v1: `1.x`, package `opencode-ai`; v2: `2.x`, package `@opencode/cli`, a SEPARATE npm package —
  the two are not installed side by side by default, the v2 installer replaces the v1 binary).
  **Upgrade order: kit first, then the binary.** Run `petbox-wire update` (or a fresh
  `petbox-wire` wire) to land this dual-entrypoint plugin BEFORE upgrading `opencode` itself to
  v2 — a pre-port plugin (V1-only shape) silently fails to load under v2 and the session runs
  bare, with no error surfaced anywhere in the TUI. The push trigger's event NAME differs by
  major: V1 fires on `session.idle`; V2 does NOT (that type still exists in v2's event schema but
  was measured live to never fire on turn completion) — V2's actual signal is
  `session.execution.succeeded`/`failed`/`interrupted`, all pushed the same way so a failed turn's
  partial transcript is not dropped.
  **Only the MAIN session is mirrored, in BOTH majors** (work `wire-opencode-subagent-sessions`,
  Claude Code parity): a session whose own row carries a parent — opencode v2 makes one session per
  subagent, `SessionInfo.parentID` — is never pushed as a standalone PetBox session; its role and
  model instead ride the parent's `X-PetBox-Session-Meta` as `subagentRuns` (the same key/type the
  Claude Code path sends). V2 has no session list on the plugin ctx (`SessionDomain` picks
  `create|get|…|context`, not `list`), so children come from two sources: `session.created`
  events (`data.parentID`) and the parent's own transcript (a spawn's tool result names the child
  session id — `<task id="ses_…">`, `task_id: ses_…`, `(sessionID: ses_…)`), both validated
  against the child's row (`parentID` must be this session, not a fork, an agent named); v1 uses
  `client.session.get` + `session.children`. A child that appeared before the plugin process
  started AND whose spawn result is gone from the parent's context (compacted) is unknown →
  omitted from `subagentRuns`, never guessed; the push block itself never depends on either
  source (it reads the child row's own `parentID`), and a lookup failure fails OPEN (the session
  is pushed). A USER FORK is parented too (v2 `session.forked`, `SessionInfo.fork`) but is the
  user's own conversation and keeps being mirrored. Subagent sessions already stored under a
  standalone id BEFORE this fix are not cleaned up.
- **Withdrawn 2026-12-13:** `droid-pull-memory.ts`, `droid-push-session.ts` and
  `droid-transcript.ts` (the Factory Droid hook/adapter) were removed with the droid harness;
  they remain only in git history (see §8).
- `transcript.ts` — Claude Code transcript parsing + the shared `extractText`/`isExcluded` rules.
- `append.ts` — the shared session-push HTTP call the Stop hooks / plugin use.
- `import-sessions.ts` — one-shot backfill of the local agent history (§7).
- `posix-env.ts` — POSIX half of `persistKeyForAgents` (regenerates `~/.petbox/env.sh` from the key
  store and marker-guards the login-profile source lines).
- `telemetry-settings.ts` — builds the OTLP export env (`--telemetry`), split into a non-secret half
  (→ `.claude/settings.json`) and the API-key-bearing header (→ `.claude/settings.local.json`).
- `agent-definition.ts` — the portable agent-definition type + validator + `DEFAULT_AGENT_DEFINITION`,
  the kit's shipped **base layer**. Roles carry `slug`/`tier`/`requiredCapabilities`/`spawn`/`escalation`
  and **never** a model id.
- `layer-cascade.ts` — the resolver: lay ordered layer DIRECTORIES over each other (add / patch a
  field / tombstone a role / replace the roster), with per-field provenance, a trace and a
  diagnostic report. No cache, by decision: a broken layer throws with the file and the parser's
  own position rather than degrading into a stale-but-working resolve.
- `definition-source.ts` — WHERE the layers are, and the two modes every caller uses:
  `resolveLocalDefinition` (BUILD — `apply`/`doctor`; a broken layer refuses the run) and
  `resolveDefinitionForSession` (RENDER — the SessionStart hooks; never throws, but a broken layer
  puts a marker line naming the file at the head of the banner and a trace in `~/.petbox/wire.log`).
  Order: `base` (in-package `default-agents.json`) < `user` (`~/.petbox/agents`) < `project`
  (`<root>/.petbox/agents`). Nothing in the kit resolves a definition any other way, and nothing
  asks a server for one; `definition-source.test.ts` carries a structural ratchet against the
  retired `/agent-defs/` path reappearing in non-test source.
- `harness-capabilities.ts` — kit data: which capabilities each harness declares
  (`HARNESS_IDS = claude-code, opencode, pi` — pi added by wire-minimal-default-pi-target with
  honest cells: MCP/spawn/dynamic-model declared under the tintinweb author config, hooks and
  `builtin_explore_inherits_model` never claimed; droid/codex/qwen withdrawn). Every cell is a
  factual claim from that harness's docs.
- `truthfulness.ts` — the gate: list every `(role, capability)` a role requires that the target
  harness does not declare. Non-empty ⇒ the caller must fail loud.
- `apply-artifacts.ts` — pure `planApply(definition, harness, roleModels)` → the per-harness role
  files. Clean roles are emitted; a dirty role is skipped WHOLE and reported (never written with the
  offending line silently dropped).
- `roles.ts` — the local role→model binding store `~/.petbox/roles.json` (`formatVersion` +
  `activeProfile` + `profiles.<name>.agents.<harness>.roles.<role>`). Machine-authoritative,
  offline, never uploaded, never invents a model. A binding is `{ model, origin, provider }`
  (format **v2**, see §2g).
- `binding-provider.ts` — which provider serves a binding, parsed out of the harness's own model
  grammar (one sourced rule per harness; an unparseable value derives `null`, never a guess).
  Pure and offline: it reads no config file and makes no network call — validating a binding
  against LIVE machine config is a separate, later stage.
- `wire-exit.ts` — the exit taxonomy (`WIRE_EXIT`, `classifyApplyExit`) **and** the two sanctioned
  ways a run may end (`exitWith`, `abortRun`); see §2b and §2b-2.
- `templates/petbox/SKILL.md` — per-project petbox skill template (`{{PROJECT}}` / `{{WORKSPACE}}`).
- `templates/petbox-agent-factory/SKILL.md` — the on-demand `petbox-agent-factory` skill (no
  placeholders): the `roles` / `profile` / `doctor` / `apply` procedure.
- `templates/petbox-methodology/SKILL.md` — the on-demand `petbox-methodology` skill (only
  `{{PROJECT}}`): a THIN, project-agnostic pointer that fetches the wired project's live
  task-methodology rules via `tasks_methodology_guide` at runtime — it never bakes in this repo's
  own gates (preset `quartet`, `spec_plan`, …), because a wired project may run a different preset,
  a custom instance, or no methodology at all.
- `templates/petbox-write-economy/SKILL.md` — the on-demand `petbox-write-economy` skill (only
  `{{PROJECT}}`): `bodyRef`/`fragment` write-cost mechanisms, raw UTF-8 vs. `\uXXXX`, the `bodyLen`
  read contract, and when the mechanisms don't pay off.
- `templates/petbox-node-authoring/SKILL.md` — the on-demand `petbox-node-authoring` skill (no
  placeholders, so generic): how to structure a node/comment BODY — GFM formatting the renderer already gives
  for free, the GFM-alert callout convention, the sanitized inline-SVG diagram convention (a
  `<figure>`/`<figcaption>` pair carrying the same claim as the drawing's own `role="img"`/`<title>`
  text alternative), and — the part that matters most — when a diagram is not worth drawing.
- `templates/petbox-analysis-workspace/SKILL.md` — the deliberate `petbox-analysis-workspace`
  skill (no placeholders): run a voluminous, multi-part investigation as staged files in an
  external working folder instead of hundreds of tool calls or one sprawling transcript.
- `templates/petbox-factory-run/SKILL.md` — the deliberate `petbox-factory-run` skill (no
  placeholders): drive a batch of already-written task statements to completion in one unattended
  pass — one implementer per task in its own worktree, sequential merges, gates, deploy, cards.
- `templates/petbox-second-reading/SKILL.md` — the deliberate `petbox-second-reading` skill (no
  placeholders): a blind second reading of an ask, compared against the caller's own sealed
  reading before either becomes work, plus a short acceptance tail scored against the ask itself.
  **Retained but unregistered:** it is not in `PROJECT_SKILLS` (pinned by
  `UNREGISTERED_TEMPLATES_RETAINED` in `skill-files.test.ts`), so wire does not deliver it —
  the template is kept for the catalog only.
- `templates/petbox-profile-adoption/SKILL.md` — the deliberate `petbox-profile-adoption` skill
  (no placeholders, `petbox-digest: manual`): walk the owner through choosing an atom profile
  (which roles, skills, protocol mode and delivery components to adopt) with a preview, then
  validate — it only selects, apply stays the owner's explicit confirm.

**Registration and what actually pins it.** `skill-files.ts`'s `PROJECT_SKILLS` is the one place a
new skill is registered. Three separate ratchets keep the pieces from drifting, and they cover
different things — no one of them covers the prose in this file:

- `templates/` ⇄ `PROJECT_SKILLS`, both directions (`skill-files.test.ts`): a template directory
  that nothing registers, or a registry entry with no directory, fails the kit's own test suite.
- `PROJECT_SKILLS` → the kit's `README.md` "What it installs" section (`skill-files.test.ts`):
  every registered `dir` must be named there. It stops at the npm package boundary — `README.md`
  ships inside the package, this file and the Doc-site page do not.
- `templates/` → **this file** and `src/PetBox.Web/Pages/Doc/content/wire.md`
  (`tests/PetBox.Tests/Core/WireSkillDocsSyncTests.cs`): a .NET test reads the template directory
  names off disk and requires each one to be mentioned in both documents. It exists because the
  skill list in these two documents had drifted from the delivered set twice, and a hand-fixed
  list is exactly what drifted the second time. It is a **name-presence** ratchet only: it proves
  every delivered name is mentioned, never that what is written about it is true.

Runtime: plain TypeScript executed by **node ≥ 23.6** native type-stripping. Zero dependencies.
(No `enum`/`namespace`/parameter-properties; type-only imports; relative imports with explicit
`.ts`.) The npm package carries `bin/petbox-wire.js` (a plain-JS launcher that checks the Node
version, then imports `wire.ts`) plus the `src/` kit.

## 1. Wiring a new project

1. **Mint an API key.** From a Claude Code session on the `$system` project, call
   `mcp__petbox__apikey_create` scoped to the new project. (Key minting is intentionally out of
   scope for `wire.ts`.)
2. **Run wire** (no clone needed):
   ```
   npx petbox-wire <dir> <project> --key <KEY> --env <VAR> --harness <id>
   ```
   Dev, from a checkout (identical behavior — the kit is still copied to `~/.petbox/wire/`):
   ```
   node src/clients-ts/petbox-wire/src/wire.ts <dir> <project> --key <KEY> --env <VAR> --harness <id>
   ```
   - `--env` is optional; the canonical derived name is **`PETBOX_<PROJECT>_API_KEY`** (project key
     upper-cased, runs of non-alphanumerics → a single `_`, leading/trailing `_` trimmed, `PETBOX_`
     prefixed — the same derivation the UI Connect page shows). `$system` → `PETBOX_SYSTEM_API_KEY`,
     `kpvotes` → `PETBOX_KPVOTES_API_KEY`. A machine wired **before** this scheme keeps its recorded
     name: the var is read back from `~/.petbox/projects.json` rather than re-derived, so the legacy
     CLI form (`<PROJECT>_API_KEY`, e.g. `_SYSTEM_API_KEY`) survives a re-run. `~/.petbox/keys.json`
     is the ground truth for what a given machine actually has.
   - `--workspace` is optional and has **no hardcoded default**: the workspace comes from the server
     (`GET /api/auth/validate` reports it for the key). Resolution order: `--workspace` (explicit
     override) → the workspace the server reports → a usage error (exit 2) if neither. It is used for
     exactly one thing: stamping `{{WORKSPACE}}` into the generated SKILL.md.
   - `--key` persists the key (after validation) to `~/.petbox/keys.json` AND to a real
     environment variable (Windows user-scope env / POSIX `~/.petbox/env.sh` sourced from the
     login profiles) — the MCP configs reference `${VAR}`. Omit it once the key is already
     stored. Kit hooks see the key immediately; **agents need a new terminal** after the first
     wiring so their MCP configs resolve the env var.
   - `--harness <list>` — **required**: name the harness(es) this run delivers to (`claude-code`, `opencode`, `pi`). A bare wire exits 2 before anything is written, and `--profile` alone does not satisfy the requirement. Naming `pi` additionally requires `--force`, confirming the author's tintinweb / agent-rules / petbox-pi config (which wire does not install).
   - `--telemetry` / `--telemetry-log <name>` — opt-in Claude Code OTLP export (§2c).
   - `--cleanup-legacy` — remove a project's old per-project hook/plugin copies (§3).
   - `--help` / `-h` — the usage banner on stdout, exit 0.

## 2. What the full wire does (idempotent, 10 steps)

1. Derive the env-var name (`--env`, else the existing registry entry's `envVar` for this
   prefix, else `PETBOX_<PROJECT>_API_KEY`).
2. Obtain the key (`--key`, else `process.env[VAR]`, else `~/.petbox/keys.json`). If absent, it
   prints how to mint one and exits 1.
3. Validate the key: `GET /api/auth/validate` with `X-Api-Key`. On 200 it compares the returned
   `project` to your `<project>` and aborts on mismatch; 401 aborts; a missing/non-standard
   endpoint only warns and continues. (Contract: `src/PetBox.Core/Auth/AuthApi.cs`.) Validation
   runs BEFORE persistence, so a bad key never lands in the stores. The same response also carries
   the **workspace** the key belongs to — that is where `{{WORKSPACE}}` comes from when `--workspace`
   is not passed. No workspace from either source ⇒ usage error, exit 2 (there is no fallback).
4. Persist the key everywhere agents look: the cross-platform key store `~/.petbox/keys.json`
   (merge, never clobber; POSIX `chmod 0600`) for the kit hooks, plus a real environment
   variable for the MCP configs — Windows: user-scope env via PowerShell; POSIX:
   `~/.petbox/env.sh` regenerated from the key store and sourced (marker-guarded) from
   `~/.profile`/`~/.bashrc`/`~/.zshenv`. Header values in the committed configs stay as `${VAR}`
   references, so no secret lands in any project file.
5. Copy the running kit (npx cache or checkout `src/`) into the stable location `~/.petbox/wire/`
   (whole `src/` dir: all `.ts` + `templates/`, overwrite). It is an **exact mirror, never a union**:
   top-level entries present in `~/.petbox/wire/` but not shipped by this kit are removed first
   (orphan cleanup), so a downgrade cannot leave a newer file standing next to older peers. A short
   content fingerprint is printed before → after. Skipped when already running the installed copy.
   Every global link in step 8 is computed from this stable path.
6. Upsert the registry entry `~/.petbox/projects.json`: `{prefix: <dir>, project, envVar}`
   (replace by prefix; other entries untouched). `baseUrl` is written only when non-default.
7. (Re)generate per-project files in `<dir>`:
   - `.mcp.json` — Claude Code MCP, `X-Api-Key: ${VAR}` (petbox-only file, regenerated whole).
   - `.opencode/opencode.json` — opencode remote MCP, `X-Api-Key: {env:VAR}` (regenerated whole).
   - **Withdrawn 2026-12-13:** `.factory/mcp.json` (Factory Droid MCP) is no longer written;
     droid/codex/qwen are not wire targets (see §8 for the pre-withdrawal state).
   - `.claude/skills/petbox/SKILL.md` — from the template with `{{PROJECT}}`/`{{WORKSPACE}}`.
     Serves Claude Code natively **and** opencode, which discovers it via its Claude-compatible
     skills path (`.claude/skills/…`); wire.ts deliberately writes no second `.opencode/skills/`
     copy (a same-name duplicate whose resolution opencode does not document).
   - **Withdrawn 2026-12-13:** the `.factory/skills/…` copies and qwen's pointer wiring are
     gone; `.claude/skills/` (`SKILL_SURFACES`) is the only surface, serving both supported
     harnesses.
   - **skillsScope (wire-minimal-default-pi-target):** generic skills (no `{{PROJECT}}`
     placeholders) now land on HOME surfaces by default — `~/.claude/skills/`,
     `~/.config/opencode/skills/`, `~/.pi/agent/skills/` — under `skillsScope=user|project|both`
     (atom-profile field `atoms.skillsScope`, `apply --skills-scope` overrides per run).
     Project-scoped `{{PROJECT}}`-bearing skills always stay project-side (`.claude/skills/`,
     pi: `.pi/skills/`); the managed `.gitignore` block lists only project-side paths, and
     leftover generic project copies are reported by doctor as info, never swept silently.
   - `.claude/skills/petbox-agent-factory/SKILL.md`
     — the on-demand **agent-factory** skill (`templates/petbox-agent-factory/SKILL.md`, no
     placeholders): the `roles` / `profile` / `doctor` / `apply` procedure. It is a skill an agent
     loads when it needs it, not every session.
   - `.claude/skills/petbox-methodology/SKILL.md`
     — the **methodology** skill (`templates/petbox-methodology/SKILL.md`, `{{PROJECT}}` only): a
     thin, project-agnostic pointer that fetches the wired project's live task-methodology rules
     (`tasks_methodology_guide`) at runtime instead of assuming this repo's own gates.
   - `.claude/skills/petbox-write-economy/SKILL.md`
     — the **write-economy** skill (`templates/petbox-write-economy/SKILL.md`, `{{PROJECT}}`
     only):
     `bodyRef` (upload a body once, write by reference), `fragment` (point-patch a body), the raw
     UTF-8 vs. `\uXXXX` cost, the `bodyLen` read contract, and when none of it pays off.
   - `.claude/skills/petbox-node-authoring/SKILL.md`
     — the **node-authoring** skill (`templates/petbox-node-authoring/SKILL.md`, no placeholders —
     generic, so it lands on a HOME surface under the default `skillsScope=user`): what GFM
     formatting already gives an author for free, the GFM-alert callout convention,
     the sanitized inline-SVG diagram convention and its caption-states-the-claim discipline, and
     when a diagram is not worth drawing.
   - `.claude/skills/petbox-analysis-workspace/SKILL.md` — the **analysis-workspace** skill
     (`templates/petbox-analysis-workspace/SKILL.md`, no placeholders): staging a large,
     multi-part investigation as files in an external folder. `petbox-digest: manual`, with
     owner-triggered wording in the description — never an automatic routine.
     Sweeps a pre-rename copy at `analysis-workspace/` (`legacyDirs`, see §2f).
   - `.claude/skills/petbox-factory-run/SKILL.md`
     — the **factory-run** skill (`templates/petbox-factory-run/SKILL.md`, no placeholders): a
     batch of prepared task statements driven to completion in one unattended pass. Same
     `petbox-digest: manual` gate + owner-triggered description; sweeps a pre-rename copy at
     `factory-run/`.
   - **Not written:** `.claude/skills/petbox-second-reading/SKILL.md`. The `petbox-second-reading`
     template is retained for the catalog but deliberately unregistered (not in `PROJECT_SKILLS`),
     so the render step above does not write it — its template declares `petbox-digest: manual`
     and an agent-triggered description (§2f), but no file lands in the project.
   - `.claude/skills/petbox-profile-adoption/SKILL.md` — the **profile-adoption** skill
     (no placeholders): choosing an atom profile with a cost/landing preview before any apply.
     `petbox-digest: manual` — reached when the owner names profiles/atoms/subsetting.
   - *7b (opt-in, `--telemetry`)*: ensure the named log exists
     (`POST /api/logs/<project>/logs`; 201 or 409 = ready, anything else aborts), then merge the OTLP
     export env into `.claude/settings.json` (non-secret) and the API-key-bearing
     `OTEL_EXPORTER_OTLP_HEADERS` into `.claude/settings.local.json` (gitignored). See §2c.
8. Global install (idempotent; all commands point at the stable copy `~/.petbox/wire/`):
   - `~/.claude/settings.json` — **merge** a `Stop` → `node "~/.petbox/wire/push-session.ts"` and
     `SessionStart` → `node "~/.petbox/wire/pull-memory.ts"` hook. The rest of the live settings
     (env/permissions/statusLine/model/…) is preserved; duplicate commands are not re-added.
     **Stale-hook prune:** any existing kit hook whose command does not point at the current
     stable path (e.g. an old checkout path like `…/agents/wiring/push-session.ts`) is removed.
   - **Withdrawn 2026-12-13:** the merge of droid hooks into `~/.factory/settings.json`
     (`droid-push-session.ts` / `droid-pull-memory.ts`) is gone with the droid harness; nothing
     is written there any more.
   - `~/.config/opencode/plugins/petbox.ts` — a thin shim that re-exports the kit plugin from the
     stable copy's `file:///` URL (single source of truth; overwritten each run).
9. `--cleanup-legacy` (see §3).
10. Self-smoke: `POST /api/sessions/<project>/wire-smoke?agent=wire` (application/x-ndjson) and assert a numeric `version` in the response.
11. Seed / refresh `~/.petbox/roles.json` (§2g): fill in any harness that has no entry at all,
    migrate a v1 file to v2, and bring bindings whose `origin` is `kit` up to this kit's current
    defaults. **A binding whose `origin` is `owner` is never touched**, in any of those passes.
    With `--profile <name>` the profile's `atoms.roles` is the COMPLETE role list: a harness the
    seed fills in gets bindings for those roles only, and every kit default the profile does not
    declare is named in the log instead of seeded (§2j).
    Then run `apply` in-process (§2d) so the roster this run just wired is actually usable
    (`fresh-wire-roster-unusable`). Logged as `[11/10]` — it
    is deliberately outside the "of 10" count because it compiles artifacts rather than wiring the
    machine. It never aborts the run; its exit code nonetheless counts toward the run's own (§2b).

## 2a. Subcommands (no `<dir> <project>`)

Every subcommand below resolves the project itself (longest registry prefix against cwd) or needs
none at all. They are dispatched **before** arg parsing, so they never require a key.

| Command | What it does |
| --- | --- |
| `petbox-wire update` | Mirror this package's `src/` into `~/.petbox/wire/` (same orphan cleanup as step 5, content hash before → after). **Only** that: no keys, no registry, no hooks reinstall, no MCP/skills regeneration, no sticky-flag reset. It does **not** compile agent artifacts — that is `apply`. |
| `petbox-wire apply --harness <list> [--offline] [--force]` | Compile the per-harness agent role files from the portable definition (the file cascade base < user < project) + the local role→model binding. `--harness` is **required** (bare `apply` → exit 2; `--profile` alone does not satisfy it) and scopes delivery to the named harnesses; naming `pi` for roles/skills requires `--force`. See §2d. |
| `petbox-wire layers [dir...]` | Diagnose the cascade: which layers exist, what each did to the roster, and which layer supplied every field. With no arguments it checks exactly what `apply` would; explicit directories compare an arbitrary set instead (no base added). Read-only. Exit **0** clean / **1** a cascade ERROR / **2** usage / **3** could not check (nothing to compare, or a present layer's source is broken) — the three are never confused. |
| `petbox-wire status [--offline]` | Print FACT, not a verdict, per role × harness: materialized artifact path, bound model, and where that model came from (roster / seed / none). Plus a four-pillar summary: definition layers (which are present, and which supplied each field), roster completeness, memory canon size, and skill-file drift. Reads the same resolvers `apply`/`doctor` use; never gates, never writes. `--offline` skips the canon/skill-template network calls (the definition resolve has none). A broken layer is REPORTED here — named, by absolute path — rather than thrown: `status` always exits **0** unless it itself crashes. |
| `petbox-wire doctor [--offline]` | Gate (exit code is significant): resolves the agent definition from the file cascade (base < user < project), then runs `checkTruthfulness(resolvedDefinition, harness, resolveAgentRoles(roles, harness))` for every id in `HARNESS_IDS` and prints OK or each violation. It gates the **resolved** definition — the one `apply` would compile — not the bare base layer, and it prints the layers plus their per-field provenance so you can see which is which. A **broken layer is a hard failure here** (exit 1, the file named by absolute path), for the same reason it is in `apply`: doctor exists to gate what apply would build. Also reports skill-file drift (materialized vs. kit templates: in sync / behind / foreign-BLOCKED), the session-banner budget margin, and a tail of `~/.petbox/wire.log`. Network checks are skipped with an explicit reason when the server is unreachable. `--offline` skips them up front instead: the skill-file-drift and banner-budget checks — both of which need a live workspace probe — are not attempted. The definition resolve and the truthfulness gate are unaffected, because neither touches a network. The local binding is not *required* — but where one exists it is fed into the gate, so a binding this harness cannot resolve is caught here. (The built-in-vs-server definition drift check that used to live here is gone: there is no second document to drift from.) |
| `petbox-wire roles` | Print `activeProfile`, the file's format version, and the resolved role→model tree from `~/.petbox/roles.json` — each row as `<role>: <model>  [<provider>, set by <kit\|owner>]`. Offline. An empty store exits **0** with a message — it never invents a model. |
| `petbox-wire roles --check-models` | Run the live model-identifier gate (§2h) over **every** binding in `roles.json` and print the three-way tally, listing each non-`valid` row. Strictly read-only: writes nothing, gates nothing, always exits **0** — reporting is its whole job; the gate that can still prevent a mistake lives on the write path. Costs one `opencode models` spawn for the WHOLE sweep, not per binding, which is why it is opt-in rather than folded into plain `roles`. (The codex round trip is gone: codex was withdrawn 2026-12-13.) |
| `petbox-wire roles export` | Write a bootstrap copy of `roles.json` to **stdout** (no secrets); pipe it to a file on a new machine. Offline. |
| `petbox-wire profile use <name>` | Set `activeProfile` in `~/.petbox/roles.json`, creating an empty profile shell if the name is new. Offline; compiles nothing — re-run `apply --harness <list>` afterwards. |
| `petbox-wire model set <role> <model> (--agent <id>\|--all-agents) [--profile <name>] [--allow-unknown-model]` | The only sanctioned way to write a role→model binding into `~/.petbox/roles.json`. Validated against `harness-models.ts`'s three-tier policy (known/unknown write, unknown warns; a recognizably foreign harness id is refused unless `--allow-unknown-model`). Stamps `origin: "owner"` and derives `provider` — from then on the kit never rewrites that cell (§2g). A **second, live** gate then asks the harness's own machine-local or network source whether the identifier is known at all, with three outcomes (§2h). **Not offline** for `--agent opencode` (an `opencode models` spawn); offline for claude-code. (`--agent codex`/`qwen`/`droid` are withdrawn ids since 2026-12-13.) Compiles nothing — prints `next: petbox-wire apply --harness <list>`. `--agent` is required (no default agent; valid `claude-code`, `opencode`, `pi`, or `--all-agents`). |
| `petbox-wire model unset <role> (--agent <id>\|--all-agents) [--profile <name>] [--force]` | Remove a role→model binding for the given agent/profile from `~/.petbox/roles.json` (`--agent` required, no default). Offline; compiles nothing — re-run `apply --harness <list>` afterwards. |

## 2b. Exit codes

`src/wire-exit.ts` is the single definition (`WIRE_EXIT`, the pure `classifyApplyExit`, and
`strongestExitCode`, so the classification is unit-testable without spawning a process). It also
owns the only two sanctioned ways a run may end — see §2b-2.

| Code | Meaning |
| --- | --- |
| `0` | Success — every requested step ran. |
| `1` | Hard failure — invalid definition, unexpected throw, a refused clobbering write, a rejected/unreachable API key. |
| `2` | Usage / bad arguments. |
| `3` | Truthfulness policy block — some roles/harnesses were refused. **A partial write is possible.** |
| `4` | **Incomplete** — a requested step did not run for a reason the user did not ask for. |

`3` is a *policy* outcome, not a crash: the definition asked a harness for a capability it does not
declare. Fix the definition (or accept the skip) — retrying changes nothing.

`doctor` never reports `4` — it skips no step of its own.

### The **full `wire`** contract: which steps raise the run's exit code

The table above says what each code *means*; this says what actually produces one in a full wiring
run, which the table alone left to guesswork (`full-wire-exit-ignores-step-11`). Read off `wire.ts`'s
`main()`, not inferred — every entry is a real call site.

| Step | Raises | Aborts the run? |
| --- | --- | --- |
| argv parsing → `usage()` | `2` | yes |
| pre-flight: `<dir>` does not exist | `1` | yes |
| 2 — no API key found anywhere | `1` | yes |
| 3 — `validateKey`: unreachable, `401`, or key scoped to another project | `1` | yes (`abortRun`) |
| 3b — no workspace resolvable (no `--workspace`, server reports none) | `2` | yes |
| 4 — Windows user-scope env persistence fails | `1` | yes |
| 7b — `--telemetry` only: the log-ensure call fails | `1` | yes (`abortRun`) |
| 10 — self-smoke fails | `1` | **no** — the run continues to the end |
| 11 — `apply` (seed bindings + compile artifacts) | `1`, `3` or `4` | **no** — the run continues to the end |
| anywhere — an unexpected throw reaches `main().catch` | `1` | yes |

Steps **1, 5, 6, 7, 8, 9** (envVar derivation, kit copy, registry, project files, global hooks,
`--cleanup-legacy`) have no exit code of their own: they either succeed or throw, and a throw lands
in `main().catch` ⇒ `1`. Nothing on that list swallows a failure (the single `catch` inside them is a
best-effort `chmod 0600` on the key store).

Consequences worth scripting against:

- **A full `wire` really can exit `3` or `4`** — through step 11, which runs `apply` in-process. The
  older advice ("do not script against `3`/`4` outside `apply`") is obsolete; `2` on the other hand
  still only comes from argv parsing and step 3b.
- **Non-aborting is not code-free.** Steps 10 and 11 both keep going *and* raise the code. Step 11 in
  particular must not abort: the key is validated and every other file is written by then, and
  throwing that away over a compile hiccup is the bug `fresh-wire-roster-unusable` fixed. Reporting
  `0` for it was a *different* decision that got fused into the same comment, and it is what
  `full-wire-exit-ignores-step-11` undid.
- **When both fail, the strongest code wins**, by the same `1` > `3` > `4` > `0` priority —
  `strongestExitCode` in `wire-exit.ts`, not "whichever step assigned last" (step 11 assigns last, so
  a bare assignment would report its `4` over step 10's `1`).
- **The final line never contradicts the code.** A non-zero step 10 *or* step 11 suppresses `done.`
  and makes the failure the last line, on stderr (`selfsmoke-failure-prints-done`, `finishWireRun`).

Pinned end-to-end by `wire-full-exit-step11.test.ts` (every step-11 code out of a real process, the
both-failed priority case, and the proof that the run is still not interrupted) and
`wire-full-exit-races.test.ts` (the aborting sites above).

### `4` (incomplete) — added 2026-07-28, **breaking**

A path that used to exit `0` now exits `4`. That is deliberate. `apply` could complete "successfully"
while silently skipping its skills refresh, and the only trace was a line of stdout — invisible to
the one reader that matters here, a CI step branching on the exit code
(`wire-exit-incomplete-is-invisible-to-automation`).

- **Unintentional** skip ⇒ `4`: the workspace probe that gates the skills refresh failed (HTTP error,
  timeout, a key without the scope). Retrying later can succeed, so `4` means *retry*, not *broken*.
- **Intentional** skip ⇒ still `0`: `--offline`, or a directory that is not a registered project.
  The user asked for these; alarming on them trains people to ignore the alarm.
- **Not `3`.** `3` means policy blocked something on purpose. A step that failed for a reason outside
  the user's control is not policy, and folding them together would make `3` mean two things — the
  exact ambiguity this taxonomy exists to prevent.
- **Priority:** `1` > `3` > `4` > `0`. A refusal to write and a policy block are statements about what
  the run *refused* to do; "a step did not get to run" is the weaker claim and yields to both. It is
  never lost — it stays in the `summary` JSON under `skillsSkipped`. Pinned by `wire-exit.test.ts`
  (pure classifier) and `apply-skills-skip.test.ts` (end-to-end, both orderings).
  The same ladder decides between codes raised by *different* steps of one run —
  `classifyApplyExit` ranks conditions inside one `apply` pass, `strongestExitCode` ranks the
  finished codes of the steps that each kept going (full `wire`: steps 10 and 11).

## 2b-2. How a run ends (never `process.exit`)

A hard exit tears the process down while libuv may still be closing a socket left by a just-completed
`fetch`. On Windows that races the teardown —
`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c` — and the caller observes
**127** instead of the code the call site named. The same defect was fixed one place at a time in
`doctor`, then `status`, then `apply`, then in six further sites in the full `wire` command plus
`import-sessions.ts`. Three of those recurrences happened because each fix left no guard behind.

So the mechanism now lives in `wire-exit.ts` and there are exactly two spellings:

| Use | When |
| --- | --- |
| `exitWith(code)` | The run is over and control is already where it needs to be. Sets `process.exitCode`, unrefs handles still mid-close, lets Node exit naturally. Does **not** abort control flow — `return` after it. |
| `abortRun(code, message)` | The run must end from deep inside a helper with no clean `return`. Returns `never`, so it cuts control flow exactly as `process.exit()` did; the entrypoint's `.catch` turns it back into `exitWith`. |

`wire-process-exit-whitelist.test.ts` enforces this across **every** non-test source in the package:
a new raw `process.exit(` fails the build unless it is added to that file's whitelist with a
justification for why no network call can precede it. There is deliberately no "tracked risk"
verdict — a site that would need one has `exitWith`/`abortRun` available instead.

## 2c. Telemetry (`--telemetry`, off by default)

Claude Code only: opencode's OTLP exporter appends `/v1/{signal}` to a base endpoint and
cannot carry the project/log path PetBox's path-scoped ingest (`/v1/{metrics,logs}/{project}/{log}`)
requires. `--telemetry-log <name>` picks the target named log (default `cc-telemetry`); it is created
if missing (409 = already there = success), because the ingest 404s when the log is absent.

The env is written **split by secrecy**: endpoints/protocol/interval → `.claude/settings.json`;
`OTEL_EXPORTER_OTLP_HEADERS` (which carries the raw API key) → `.claude/settings.local.json`, the
conventionally-gitignored local override. The key is written **resolved, not as `${VAR}`** — Claude
Code does not expand `${VAR}` inside `settings.json` `env` values (verified 2026-07-06), so a
reference form ships the literal string and the ingest 401s. That also **pins** the value: rotate the
project key and the header goes stale — re-run the wire with `--telemetry` to re-provision.

## 2d. `apply` — compiled agent artifacts

Run it explicitly, or as wire's step 11 on a delivery (`wire --harness <list>` — `--harness`
is **required** on both `wire` and `apply`: a bare wire/`apply` exits 2, and `--profile` alone
does not satisfy it). `apply --harness <list>` scopes delivery to those harnesses (unknown id →
exit 2). Naming `pi` for roles/skills delivery requires `--force`, confirming the author's
tintinweb / agent-rules / petbox-pi config — without it the run is refused (exit 2).
It resolves the artifact root from git's own toplevel
for cwd (falling back to cwd), builds the definition from the **file cascade base < user < project**
(no network on that leg at all — `--offline` does not affect it), then per harness writes
(**withdrawn 2026-12-13:** the droid/codex/qwen rows below are history only — wire supports
`{claude-code, opencode, pi}`, pi with the author-config caveats above):

| Harness | Path |
| --- | --- |
| `claude-code` | `.claude/agents/<role>.md` |
| `opencode` | `.opencode/agent/<role>.md` |
| `pi` | `.pi/agents/<role>.md` (project) / `~/.pi/agent/agents/<role>.md` (user) — tintinweb author format (`tools:`/`thinking:` tier table, `prompt_mode: replace`, comma `skills:` list; a `chain:` binding renders no model — chain runtime is opencode-only) |
| `droid` | `.factory/droids/<name>.md` — **withdrawn** 2026-12-13 (not a supported target) |
| `codex` | `.codex/agents/<role>.toml` (whole TOML document, not frontmatter — auto-discovered per codex-spec.md §4) — **withdrawn** 2026-12-13 (not a supported target) |
| `qwen` | `.qwen/agents/<role>.md` (Claude Code subagent frontmatter schema, byte-identical renderer — qwen-spec.md §5) — **withdrawn** 2026-12-13 (not a supported target) |

These files are **overwritten** — they are generated. A role is written only when the target harness
declares every capability the role requires; a dirty role is skipped WHOLE and reported, and clean
roles in the same run are still written (⇒ exit 3, partial write). `model:`/`model =` appears only
when `roles.json` binds that role (droid unbound → `model: inherit`; codex/qwen have no such
universal default, so an unbound role is a hard refusal there too, same as claude-code — see
apply-artifacts.ts / harness-models.ts); a concrete model id is never invented. Three sources,
three owners: the definition is **file**-authoritative (kit base + the layers on this disk),
`roles.json` is **machine**-authoritative, the capability matrix is **kit** data.

**Withdrawn harness (2026-12-13)** — codex additionally needs USER-scope config (`model_providers`/`model_provider`/`model`/
`model_catalog_json` are denylisted at PROJECT scope — codex-spec.md §1) and pre-trusted hooks:
`wire`'s global-install step (`installGlobalHooks` in wire.ts) writes `$CODEX_HOME/hooks.json`,
merges `model_providers.deepseek` + `model_providers.opencode-go` (regenerated each run,
preserving the `opencode-go` session UUID across re-installs) plus `[hooks.state."<key>"]` trust
entries into `$CODEX_HOME/config.toml` (codex-hook-trust.ts reproduces codex's own SHA-256 trust
hash — see that file's header), and sets the root `model_provider = "deepseek"` / `model =
"deepseek-v4-pro"` scalars that govern a bare `codex`/`codex exec` invocation with no role file in
play (`model` matches the orchestrator role's own binding, the strongest model the direct
subscription serves). Codex pins **one** `model_provider` per process — a role `.toml`'s own
`model_provider` field is accepted and then silently DROPPED (measured: the child session hit the
parent's endpoint while the role's `model` was applied, a redirected local listener received
nothing), so a per-role split across two subscriptions is not possible on codex today; both roles
therefore stay on the same `deepseek` provider, and `[model_providers.opencode-go]` stays
registered but unused (owner decision 2026-09-08, until a routing proxy exists — idea
`model-prefix-routing-proxy`). `wire` also writes `$CODEX_HOME/petbox-model-catalog.json`
(codex-model-catalog.ts — the UNION of every codex role→model binding across every profile in
`roles.json`, sorted/de-duplicated, `inherit`/empty skipped; falls back to a 3-slug default,
logged, only when that union is empty — never the 3 slugs alone, so a `model set ... --agent
codex` rebinding lands in the catalog on the next full `wire` run). With the current bindings the
catalog holds exactly `deepseek-v4-flash` and `deepseek-v4-pro`. The catalog exists because a
model bound to a role but ABSENT from it silently loses the `apply_patch` tool and gets a 272000
context window instead of the kit's chosen 128000 — exit 0, no warning either way. Honest
limitation: **`apply` does not refresh this file** — only a full `wire` run does, so `model set
... --agent codex` needs a `wire` re-run, not just `apply`, to take full effect. The project layer
only ever carries `[mcp_servers.petbox]` (not denylisted).

**Withdrawn harness (2026-12-13)** — `apply` also writes ONE non-role project file: `<root>/.qwen/settings.json`
(qwen-project-settings.ts), carrying `mcpServers.petbox` and `skills.directories` — see the qwen
section below for what each is for. It is the one MCP config `apply` touches, and it is there
because it was the one whose ABSENCE was silent: the four others are written by `wire` only, but
a project that never gets them still has a working `.mcp.json`/`config.toml` from whenever it was
wired, whereas a project wired before this file existed had no `.qwen` directory at all and qwen
silently fell back to `.mcp.json`, which it cannot env-var-resolve — `needs authentication`, zero
tools, on a perfectly healthy key (caught live in `petsonde`, card
`wire-qwen-project-settings-mcp-and-skills`). Two preconditions, both refusals rather than
guesses: the root must be a real git working tree (under `--roles=user` the root can legitimately
BE the home directory, and a `skills.directories` written there would load at qwen's user level —
see the trap below), and the directory must be in the registry (the `${ENV_VAR}` name is the
registry's to state; `apply` never invents a project identity). `--offline` does not skip it: the
write is pure filesystem.

qwen additionally needs USER-scope `$QWEN_HOME/settings.json` (qwen-paths.ts; default `~/.qwen`,
overridable by `QWEN_HOME`), all written by the same `installGlobalHooks` step: `hooks.<Event>`
(Stop **and** StopFailure both point at `qwen-push-session.ts` — Qwen's `SessionStart`/`Stop`
have the SAME `{matcher?, hooks:[...]}` shape Claude Code uses, no separate hooks file and no
trust-hash mechanism the way codex needs one, because qwen's folder-trust default is disabled and
a user-scope hook is always honored regardless — qwen-spec.md §1/§3) and
`security.auth.selectedType = "openai"`.

**No `mcpServers.petbox` entry is written at user scope** (owner decision 09.09.2026, verbatim
«Нет — убрать глобальную запись»). It used to be, "for the owner's interactive use outside any
wired directory", and that was a cross-project leak: the file is machine-global while the
`${ENV_VAR}` it names is per-project, so the entry could only ever point at ONE project and every
later `wire` run silently repointed it. Measured on the owner's own box, it held
`${PETBOX_SMOKE_API_KEY}` — the last `wire` had run from a throwaway smoke directory — and that
variable was set and VALID (`whoami` → project `smoke`, scopes including `tasks:write`,
`memory:write`, `data:write`), so a bare `qwen` started outside a wired root was reading and
WRITING a foreign project's boards and memory with nothing warning about it. **Accepted cost,
decided deliberately: qwen launched outside a wired project has no PetBox boards and no memory at
all.** The kit only stopped *writing* — it does not prune an entry already present (a user-scope
entry may be the owner's own); the one stale entry an older kit had left behind was removed by
hand, once, with a dated backup. Pinned by `wire-qwen-user-scope-no-mcp.test.ts`, which fails on
both halves: a new entry appearing, and an existing one being repointed.

Model routing goes through a provider-keyed mechanism built for TWO distinguishable providers
(task wire-support-codex-qwen, live smoke on 0.23.0 with two local listeners), but as of the
owner's 2026-09-08 decision only one of them is actually bound to a role: **both** codex and qwen
run entirely on the DIRECT DeepSeek subscription until a routing proxy exists (idea
`model-prefix-routing-proxy`) — codex pins one `model_provider` per process (a role's own
`model_provider` field is silently dropped, measured), so a per-role split across two
subscriptions is not possible there today, and the owner preferred both harnesses consistently
direct over codex silently billing everything to the gateway. A provider name can never appear in
the `model:` selector itself — qwen matches the pre-colon segment against a closed auth-type enum
and silently treats any unknown prefix as a bare model id (measured: `opencode-go:glm-5.3-flash`
silently hit the wrong provider, exit 0, no warning) — so routing goes through a
wholesale-replaced `providerProtocol` (`deepseek` → `openai`, `opencode-go` → `openai`) paired
with a wholesale-replaced, provider-keyed `modelProviders` (`modelProviders.deepseek` — two
entries, `ds-deepseek-v4-pro` and `ds-deepseek-v4-flash`, direct to `https://api.deepseek.com/v1`,
no `x-opencode-session` header; `modelProviders.opencode-go` — two entries, `go-glm-5.3-flash` and
`go-qwen3.8-max`, still registered and still carrying `x-opencode-session` — reusing codex's OWN
just-minted UUID rather than minting a second — but unused by every role, kept only so a future
rebinding is a single `model set` away — qwen-spec.md §11/§12). Every id is globally unique across
both provider keys; the wire model name lives in `generationConfig.extra_body.model`, never in the
id. `agents.modelGrades` lists exactly the two `ds-*` ids `QWEN_ROLE_MODEL_SEED` actually binds
today — without an id listed there, a spawn-time `model` parameter on the Agent tool naming it is
rejected outright, qwen-spec.md §6; the `go-*` ids stay out of it for the same reason. `model.name`
is `ds-deepseek-v4-pro`. Note: `-m`/`--model` does NOT accept the `authType:model` grammar (it
silently falls back to the first registered model) — never pass `-m openai:...`; the bare id form
(`model.name`, or a role file's own `model:` frontmatter) is the only supported surface for these
ids.

`reserve` deliberately collapses onto `deepseek-v4-pro` (`openai:ds-deepseek-v4-pro` on qwen,
same as `orchestrator`/`worker-highstakes`) rather than getting a distinct model family: the direct
subscription serves only `deepseek-v4-pro`, `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp`,
so there is no third family available for it. This is a known, accepted cost until the routing
proxy lands.

**Inside a wired project**, the entry that governs is the WORKSPACE-scope one (defect
qwen-mcp-json-shadows-workspace-entry, live smoke wire-support-codex-qwen, root-caused against the
qwen-code source under `packages/cli/src/config/`): the project's own `.mcp.json` (written for
claude-code, above) has no `${ENV_VAR}` resolution at all (`mcpJson.ts`'s loader never calls
`resolveEnvVarsInObject`) and would send the API-key header out **literally**, so PetBox 401s —
and `.mcp.json` OUTRANKS anything at user scope by name (`assembleMcpServers`'s precedence:
user/default < project `.mcp.json` < workspace/system < `--mcp-config`), which is the second
reason a user-scope entry was never the one doing the work here even back when the kit wrote one.
Both `wire` (`writeProjectFiles`) and `apply` therefore merge the
`mcpServers.petbox` entry into the project's own `<root>/.qwen/settings.json`
(`SettingScope.Workspace` — the file `Storage.getWorkspaceSettingsPath()` resolves to), which both
outranks `.mcp.json` and IS env-var-resolved. One writer for both commands
(`qwen-project-settings.ts`), because for a year only `wire` wrote it and a project kept current
with `apply` alone never grew the file at all. Workspace scope is held behind qwen's pending-approval gate for an interactive
run exactly like project scope (`isGatedMcpScope`) — deliberately left unapproved by the kit (the
approval hash bakes in the *resolved*, i.e. literal-key, config, so a later key rotation would
silently invalidate a baked-in approval): headless callers pass `qwen --approval-mode yolo`
(bypasses the gate outright, already the default for this kit's own headless wrappers) and an
interactive user gets a one-time approval prompt on first launch (the closing NOTE `wire` prints
names this explicitly). Each project's workspace-scope entry resolves its own correct
`${ENV_VAR}`, so wiring a second project never disturbs the first — the machine-global
cross-project hazard the user-scope entry carried does not exist at this scope.

The workspace-scope `mcpServers.petbox` entry sets `alwaysLoadTools: true`: qwen
defers MCP tools to `tool_search` by default, declaring them to the model eagerly only when the
active model's id matches `/deepseek-(v3|v4|chat)/i` (`cli/src/config/config.ts`). Every role binds
a `ds-deepseek-v4-*` id today, which in fact matches that regex — but the flag is set
unconditionally regardless: it is cheap, harness-portable, and keeps working unchanged the moment
a role is rebound off DeepSeek (e.g. onto the `opencode-go` gateway once the routing proxy lands),
which the regex match alone would not survive.

The same project file carries `skills.directories` — an array of foreign skill roots, union-merged,
holding ONE entry: the ABSOLUTE path of this project's own `.claude/skills`. qwen is deliberately
NOT a `SKILL_SURFACES` entry (skill-files.ts): it reads foreign roots natively, the SKILL.md format
is compatible (`name`/`description` required — verified by running qwen 0.23.2's own
`SkillManager`), so a pointer beats a third
on-disk copy of every skill body. Two measured properties make the exact placement load-bearing,
and getting either wrong fails silently:
- **Absolute only.** A relative entry is resolved against the RUNTIME's `process.cwd()`, not
  against the project the settings file belongs to — so it names a different directory every time
  qwen is launched from somewhere else. `mergeQwenProjectSettings` throws on a relative path
  rather than write one.
- **Project scope only.** Every directory named in `skills.directories` is loaded at qwen's `user`
  LEVEL regardless of which settings file named it — so the same key in `~/.qwen/settings.json`
  would publish ONE project's skills into EVERY project on the machine. The user-scope file
  therefore never gets this key; a test asserts its absence there in the same run that asserts its
  presence in the project file.

Two qwen behaviors worth knowing when debugging either of the above, verified against the
qwen-code source rather than its own docs (which are wrong on the first one):
- `QWEN_CODE_DEBUG=1` — the variable qwen's own runtime warning tells you to set — **is read
  nowhere in the source**. The real switches are `--debug`, `DEBUG=1`, or `DEBUG_MODE=1`
  (`cli/src/config/config.ts`), and the resulting log goes only to a file, never stderr:
  `$QWEN_HOME/debug/<session-id>.txt` — pair with `--session-id` to know the filename in advance.
- MCP tools are deferred by default (`core/src/tools/mcp-tool.ts`) and reach the model through
  `tool_search` plus a names-only startup reminder, **except** for a model whose id matches
  `/deepseek-(v3|v4|chat)/i`, where `tool_search` is disabled and every MCP tool is declared
  eagerly up front (`cli/src/config/config.ts`) — see `alwaysLoadTools` above for how this kit
  works around that for every other model this kit routes to.

A layer directory that is absent is a layer with no opinion. A layer that is PRESENT and cannot be
read, parsed or validated **refuses the whole run**: exit 1, the absolute path and the parser's own
message on stderr, and not one artifact written or changed. No previously-successful result is ever
substituted — that substitution is precisely what turns a broken source into a silent one. Every
run prints its layers and, per role and field, which layer supplied it; `petbox-wire layers` prints
the same cascade in full, plus what each layer did to the roster.

The orphan sweep (removing the artifact of a role that left the definition, marker-gated) runs
unconditionally. It used to be gated on a server-sourced definition, because a degraded network
resolve could legitimately hold fewer roles than the project really has; a file cascade either reads
or refuses, so that state no longer exists.

**`preloadSkills` and the truthfulness gate** (card `wire-offline-preload-block`). A role may name
skill ids whose bodies must be in its context at start. `apply` blocks a role whose preloaded id is
not in the set THIS run can promise — kit skills plus, under `--profile`, the profile's selected
catalog skills. `--offline` is the one case that does not mean "delivers no skills": the skills
step still writes no `SKILL.md`, but the bodies a previous apply (or anything else) materialized on
a skill surface THAT THE APPLIED HARNESS READS are still there at spawn, so the gate counts exactly
those — PER HARNESS: claude-code `.claude/skills` (project) + `~/.claude/skills`, opencode
`.claude/skills` (project, shared Claude-compatible surface) + `~/.config/opencode/skills`, pi
`.pi/skills` (project) + `~/.pi/agent/skills`. A body sitting only on ANOTHER harness's surface
does not count (a role written for claude-code is not unblocked by a body in `.pi/skills` — the
harness would not find it at spawn). A preload body on the harness's own surfaces does not block;
an id whose body is NOT there still blocks — with the skill named. Body materialization from a
local atom catalog is NOT part of this gate (card `wire-offline-atoms`), so until that lands an
`--offline` apply of a preload id never yet delivered is blocked: run an online `apply` first. The
`result ...` line carries a `blocked-reasons=[<harness>: <reason>; ...]` field for every
partial/blocked harness that had truthfulness violations OR a chain-resolution failure (a missing
preload is named `role '<slug>' preload skill '<id>' missing`, a chain cause
`role '<slug>' chain:<id> <status>` / `chain resolution failed`), so `blocked=[opencode]` is never
the whole story.

## 2e. What lives under `~/.petbox/`

| Path | Owner / contents |
| --- | --- |
| `wire/` | The stable kit copy. Every global hook / plugin shim points here. Refreshed by a full wire or `update`; an exact mirror of the shipped kit. |
| `projects.json` | Registry: `{prefix, project, envVar, baseUrl?}` per entry. Resolved by longest prefix against cwd. |
| `keys.json` | Flat `{ "<ENV_VAR>": "<key>" }` the kit hooks read directly (no env var needed). POSIX `0600`. Ground truth for "what is my env-var actually called". |
| `env.sh` | POSIX only — regenerated from the whole key store, sourced (marker-guarded) from the login profiles. |
| `roles.json` | Local role→model bindings (`model` + `origin` + `provider`, format v2 — §2g) + `activeProfile`. Machine-authoritative; never uploaded. |
| `wire-chains/<projectKey>.json` | opencode chain runtime for ONE project (`user.json` = the machine-wide fallback), written by `apply` — §2i. |
| `model-aliases.json` | Machine-local alias catalog (`<alias>` → `{opencode?, "claude-code"?, harnesses?, free?}`) the chain candidate resolution reads — §2i. |
| `agents/` | OPTIONAL machine-wide definition layer (`layer.json` + `petbox-<slug>.{json,md,append.md}`). Absent = no opinion. Applied over the kit base, under a project's own `<root>/.petbox/agents`. |
| `cache/<project>.canon.md` | LKG copy of the memory canon (§6). The definition has no cache of its own — its layers ARE local files. |

Nothing here is regenerated by `update` except `wire/` itself.

## 2f. The skill delivery contract: provenance, digest mode, invocation lever, rename sweep

Four mechanisms decide what the kit may write over, what an agent is told about unprompted, what
an agent is allowed to call, and what gets cleaned up when a skill is renamed. They are four
**independent** axes and conflating any two of them has already cost a bug each. Everything below
is a statement about code in `src/clients-ts/petbox-wire/src/`; the file and function that decide
it are named inline, because a doc sentence about a mechanism is exactly the kind of claim that
rots without anyone noticing.

### Provenance — `petbox: managed` | `petbox: manual` | no marker

Every file the kit renders carries a `petbox:` line in its YAML frontmatter, written *before* any
write decision is taken, so a file already sitting at that path can be classified instead of
guessed at. `readPetboxProvenance` (`origin-marker.ts`) maps the value onto three states:

| Frontmatter | Meaning | What the kit does |
| --- | --- | --- |
| `petbox: managed` | The kit renders this file and is its only source of truth. | Safe to rewrite: overwritten silently whenever the render differs (an identical render reports `unchanged`). The **only** state `cleanupLegacyArtifact` will ever `unlink`. |
| `petbox: manual` | The project claims this path as its own. | Never written, never deleted, and **not counted as a conflict** — `writeSkillArtifact` returns `declared-manual` and the run stays clean. |
| no `petbox:` line | Somebody else's file. | Refused loudly and left byte-for-byte alone (`writeArtifact` → `blocked`). |

`hasPetboxMarker` is `true` for **`managed` only** (`origin-marker.ts`), and that narrowness is
the safety property, not an accident: it is the single gate on both overwriting and deleting, so
if it accepted any `petbox: <token>` a path the project had explicitly claimed would be silently
rewritten — and, once `legacyDirs` below existed, deleted. `petbox: manual` is therefore the
escape hatch: it is how you take one delivered skill out of the kit's hands **without** taking
the wire apart, and it is a different thing from `petbox-digest: manual`, which is about
attention, not ownership. `writeSkillArtifact` checks `isDeclaredManual` *first*, ahead of both
the pre-marker migration carve-out and `writeArtifact`, because either of those would otherwise
write.

One carve-out: an unmarked file that is byte-for-byte what the pre-marker template used to render
is a leftover of the kit's own, not a stranger's file, and is promoted in place (reason
`migrated`).

### `petbox-digest: auto | manual` — and the boundary that matters

`petbox-digest` answers one narrow question: *should this skill be named to the agent without
being asked?* Declaring `auto` puts a single trigger line — derived from the skill's own
`description:` frontmatter, never a copy of its body — into a salience index.

**That index is built for opencode and nothing else.** The whole read path is
`readAutoDigestSkillTriggers` → `buildAutoSkillsIndex` (`skill-files.ts`), and its sole caller is
`opencode-plugin.ts`, which pushes the block into opencode's system prompt. Nothing in Claude
Code's path reads the key. Concretely: **`petbox-digest: manual` saves no context on
Claude Code.** It lists every discovered skill's name and description in the
session regardless — that is the progressive-disclosure shape the index was written *not* to
duplicate (`skill-files.ts`, the salience-index header comment: only the body is lazy; name and
description are always listed). What `manual` buys on Claude Code is exactly nothing; the
lever there is the next mechanism.

Selection is by **declaration, not by directory name**: a skill enters the digest iff the
materialized file on disk says `petbox-digest: auto`. So a project can drop a delivered skill out
of its own opencode digest by editing one frontmatter line, and a repo-native skill that merely
happens to be named `petbox-something` never sneaks in.

### No invocation flag any more — manual digest + owner-triggered descriptions

Removed: the `disable-model-invocation` frontmatter lever, the `invocation: "user" | "agent"`
axis on `PROJECT_SKILLS`, `isModelInvocationDisabled`, and the SessionStart block that mirrored
the flag into every wired project (`buildOwnerOnlySkillsBlock` in `skill-files.ts`, injected by
the pull-memory / opencode-plugin paths). No template carries the flag any more, and no harness
refuses a model-initiated skill call on the kit's behalf.

What remains is deliberately weaker. `petbox-digest: manual` keeps a skill out of the opencode
salience digest — it is still listed by the harness and still callable. For
`petbox-agent-factory`, `petbox-analysis-workspace` and `petbox-factory-run` the template
descriptions carry owner-triggered wording (the trigger is the owner naming the process, never
an automatic routine). `petbox-second-reading` — retained but undelivered, so not part of this
contract — is `manual` in its template too, but its description is agent-triggered: an agent must
be able to run that check on its own initiative before spawning a worker. That is the whole
contract now — two prose-level signals, no hard gate.

The delivered set as it stands (digest axis only):

| Skill | `petbox-digest` |
| --- | --- |
| `petbox` | `auto` |
| `petbox-methodology` | `auto` |
| `petbox-write-economy` | `auto` |
| `petbox-node-authoring` | `auto` |
| `petbox-agent-factory` | `manual` |
| `petbox-analysis-workspace` | `manual` |
| `petbox-factory-run` | `manual` |
| `petbox-profile-adoption` | `manual` |

`petbox-second-reading` is absent on purpose: its template (which itself declares `manual`) is
retained for the catalog but unregistered and undelivered — wire never writes it.

That table is prose and drifts like prose. The frontmatter is the source of truth; the parity
tests in `skill-files.test.ts` are what hold it to `PROJECT_SKILLS`.

### `legacyDirs` — sweeping the name a skill used to have

A `PROJECT_SKILLS` entry may declare `legacyDirs: readonly string[]` — directory names this skill
was delivered under *before* it was renamed. Each old `<surface>/<legacyDir>/SKILL.md` is swept by
`cleanupLegacySkillDir` (`skill-files.ts`), because the kit was the only source of truth for what
it put there: leaving the file behind leaves a standing instruction to read a skill that no longer
exists.

The sweep is gated on the replacement having **actually landed** — `writeSkillFiles` skips it for
any outcome that is not `written`, so a `blocked` or `declared-manual` new path never causes the
old one to be deleted and orphan the skill entirely. `--adopt` does not reach the sweep either: it
is a write-side lever only, and deletion stays marker-gated with no override anywhere in the
package. A `--dry-run` previews the sweep without performing it.

Deletion goes through `cleanupLegacyArtifact` unchanged, so the provenance gate above still
holds — **only a `petbox: managed` file is ever unlinked**. A foreign file, a file the project
declared `petbox: manual`, or one that could not be read comes back `kept-foreign` and stays
exactly where it is. The now-empty directory is removed too, via a plain `rmdirSync` that is
allowed to fail: if anything else lives there (a `references/` folder, the project's own notes)
it throws `ENOTEMPTY` and the folder survives whole.

Currently declared: `petbox-analysis-workspace` sweeps `analysis-workspace/`, `petbox-factory-run`
sweeps `factory-run/`. Every other entry has none.

## 2g. `roles.json` format v2 — binding origin and provider

A binding is `{ model, origin, provider }`, and the file carries `formatVersion: 2`.

| field | what it is |
|---|---|
| `model` | The harness's OWN dialect, byte for byte. There is no name valid in both supported harnesses, so nothing is translated at render time — this file IS the correspondence table. |
| `origin` | `kit` (this kit seeded it) or `owner` (a human chose it, via `model set` or a hand edit). |
| `provider` | Which subscription/registry serves `model`, derived from the harness's grammar; `null` when the value genuinely cannot name one. |

**Why `origin` exists.** Without it the kit could not tell its own past seed from the operator's
choice, so the only safe seeding strategy was "never overwrite anything" — and a changed default
therefore never reached a machine that already had a `roles.json`. Two profiles on the owner's
machine sat on retired ids for a month that way, and one of them was a qwen id that harness
resolves by *silently* falling back to the first registered model. With `origin`, the kit updates
its own cells and leaves the owner's alone.

**How a legacy (v1) file is attributed** — one pass, on the next `wire`/`apply`, reported line by
line: a binding whose value matches **byte for byte** a value this kit has ever seeded *for that
exact harness and role* (`HISTORICAL_ROLE_MODEL_SEEDS`, append-only) is the kit's, and is brought
up to the current default; everything else is the owner's and is kept byte for byte. Matching is
per harness AND role because the same string can be a kit seed for one role and a deliberate
choice for another. The pass is idempotent, and it runs on read, so no writer can persist a file
whose bindings have not been attributed yet.

`origin` is a cached label, not a claim taken on trust: a cell still marked `kit` whose value this
kit has never shipped was edited by hand, so it is re-attributed to the owner and its value kept —
an edit is never silently reverted on the next run.

**Provider per harness** (each rule is a measured fact about that harness's grammar, in
`binding-provider.ts`):

| harness | provider | how |
|---|---|---|
| opencode | `deepseek`, `opencode-go`, … | the segment before the FIRST `/`; further slashes belong to the id |
| claude-code | `anthropic` | tier aliases and `claude-*` ids are one namespace; the grammar has no provider segment at all |

(**Withdrawn 2026-12-13:** the qwen/codex/droid provider rows are gone — `binding-provider.ts`
now derives a claim only for claude-code and opencode and returns `null` for any other harness.
The pre-withdrawal rows remain in git history.)

The label is checked against the value it describes on every `wire`/`apply`
(`findBindingProviderInconsistencies`) — internal consistency only, value vs. label. Checking the
identifier itself against LIVE machine config is the separate gate in §2h.

## 2h. The live model-identifier gate — three outcomes, never two

`model-validity.ts`. Of the two supported harnesses, opencode has an `open` model policy in
`harness-models.ts`. (Historical, pre-withdrawal: before this gate `model set --agent qwen worker
ds-deepsek-v4-pro` (one letter short) was accepted in silence — and qwen did not fail on an
unresolvable id either, it quietly fell back to the FIRST registered model of the protocol. A typo
therefore moved a role to a different model with no error anywhere, which is the acceptance this
closes.) qwen/droid/codex sources were withdrawn 2026-12-13; the gate now dispatches only
claude-code and opencode.

**The verdicts, and the line between them:**

| verdict | meaning |
|---|---|
| `valid` | the source was consulted and it knows this identifier |
| `invalid` | the source was consulted, it is complete for its own id space, and this identifier is not in it |
| `unverified` | the source could **not** be consulted at all — no key, no binary on `PATH`, no config file yet, timeout, unparseable answer. It says **nothing** about the model. |

`unverified` is a first-class third outcome and must never be folded into either neighbour.
Collapsing it into `invalid` is the defect recorded as
`apply-reports-missing-key-as-unregistered-project-and-exits-0` (a missing credential reported as a
fact about the subject). (Historically, for the withdrawn codex source, this was unavoidable at
the transport level: a **missing** key and a **wrong** key both answered `401` in ~0.4s, so the
status code could not tell them apart.)
Collapsing it into a warning nobody reads is the original defect this gate exists to close.

**Sources, cost and who blocks** (each measured on the owner's machine, 2026-09-09):

| harness | source | cost | on `invalid` |
|---|---|---|---|
| claude-code | the kit's own alias list (`harness-models.ts`) | ~0, offline | **REFUSES the write** |
| opencode | `opencode models` | ~1.1s, subprocess | warns and writes |

(**Withdrawn 2026-12-13:** the qwen/droid/codex source rows are gone — qwen's
`$QWEN_HOME/settings.json` read, droid's compiled-in catalog + `~/.factory/settings.json` read
and codex's `GET …/models` round trip are no longer consulted; they remain in git history.)

claude-code is the only blocking harness because it is the only one where the kit holds positive,
free, offline knowledge. Its concrete-`claude-*`-id tier stays **non-blocking** — that is the
deliberate 2026-07-13 decision (a closed catalog of concrete ids false-blocked genuinely new
models), and in this module's vocabulary that tier is exactly `unverified`. For opencode the
source describes THIS machine, and an absent or empty one is a legitimate "not configured yet": the
owner's normal order is bind roles first, configure providers second.

> [!IMPORTANT]
> No source here proves the model **works** — only that some catalog knows the identifier. The
> historical counter-example is a (now withdrawn) codex role bound to `grok-4.6`: real and served
> by `opencode-go`, while the active `model_provider` was `deepseek`, which had never heard of it
> (observation `codex-reserve-bound-to-unreachable-grok`). Existence and reach are different
> questions, and every message the gate emits says which one it answered.

Cost is paid once per process, not once per binding: a `ModelSourceCache` memoizes opencode's
spawn, so `roles --check-models` over 75 bindings costs one spawn rather than one per binding. It is deliberately **not** persisted to disk — a stale cached catalog reported as a live
fact is the same confusion in a new place.

(**Withdrawn 2026-12-13:** reading `~/.factory/settings.json` for `customModels[].id` — done for
droid's gate and nothing else — no longer happens; the file is not read by this gate any more.)

## 2i. Chain runtime (opencode only)

A role can be bound to an ordered fallback **chain** instead of one concrete model:
`model set worker chain:fast --agent opencode` (or a hand-edited `roles.json` entry
`chain:<id>`). The kit ships no chains — the data comes from a catalog layer
(`kind: "chain"` atom: `{ candidates: [{ alias, thinking?, harnesses? }], triggers? }`,
`triggers` default `["user", "retry"]`), and every candidate `alias` resolves through the
machine-local `~/.petbox/model-aliases.json` (a candidate written as a full `provider/model`
id needs no alias record on opencode). A binding whose chain resolves to **zero** candidates
for the harness is missing-required: `apply` refuses to render it and `doctor` reports it.

**Who executes it.** Only the **opencode V2 plugin**. Claude Code has no chain runtime — a
claude-code chain binding renders the first candidate and the report says so; a `pi` chain
binding renders no model at all. Mechanism (`opencode-plugin.ts`, `registerOpencodeChainHooks`):

- the first resolved candidate is what `apply` renders into the agent file;
- on a new **user turn** the prompt hook resets a chain-bound session to `chain[0]`
  (pi's `decideRoute` "user") — a session already on `chain[0]` costs one `session.get` and no
  switch;
- on a **candidate-local failure** (401/403/404/408/409/425/429/500/502/503/504,
  `isRetryableChainError`) the retry hook switches the session to the NEXT candidate and forces
  `{retry: true, delay: 0}`; at the last candidate it leaves opencode's own decision alone;
- a candidate's `thinking` becomes an opencode model **variant**, dropped with one loud line
  when the model does not declare that level.

The runtime file itself (`~/.petbox/wire-chains/<projectKey>.json`, `{version: 1, agents}`,
keyed by role slug) is rewritten by every `apply` for THAT project only and removed when the
project has no resolvable opencode chain binding left. Apply in project B never touches
project A's file. The legacy pre-per-project global `~/.petbox/wire-chains.json` is logged and
IGNORED — never read, never migrated; delete it.

### Chains in ANY folder (the user-scope fallback)

The machine-wide fallback is `~/.petbox/wire-chains/user.json`. Write it with ONE command,
from any directory:

```
npx petbox-wire apply --harness opencode --roles=user
```

`apply --roles=user` renders the role files into the harness profiles and writes
`user.json`; a fresh machine whose `~/.petbox/wire.json` says `roleScope: user` gets this
automatically from the step-11 apply of a full `wire` run. The plugin prefers a **project** file
when the session's directory resolves to a registered project and that project has one, and
falls back to `user.json` otherwise — INCLUDING in a directory that is **not registered at
all**: user-scope chains work in a brand-new folder out of the box.

The other half — a per-project file — needs the directory **registered** in
`~/.petbox/projects.json`. There is no second, lighter registration command: the registration
is step 6 of the existing wiring command:

```
npx petbox-wire <dir> <projectKey> --harness opencode --env <VAR>
```

(`--key` on the first run or an already-stored key — §1/§2.) `apply` from an unregistered
directory prints a loud `chain runtime NOT written — no resolved registry project` and touches
nothing (exit 0: an intentional skip). When project chain files exist but the session's
directory is unregistered AND no `user.json` exists, the plugin logs
`chain runtime IGNORED — cannot choose a project file for unregistered directory …`, names the
project files it refused to borrow, and registers no chain hooks — that message is the pointer
to the two remedies above.

### The primary agent (`default_agent`) is a chain target like any other

The **primary** opencode agent is just a role: `orchestrator`. Bind it exactly the way a worker
is bound:

```
npx petbox-wire model set orchestrator chain:fast --agent opencode
```

- `orchestrator` lands in the same runtime file under the key `orchestrator`, with the same
  candidate list and triggers;
- the rendered agent file is `petbox-orchestrator.md` and the plugin matches by that **emitted**
  name (`petbox-<slug>`) — so opencode's `default_agent` must name `petbox-orchestrator`, which
  is the name the rendered file carries (`name: petbox-orchestrator`);
- nothing in the chain runtime treats the primary agent specially: `chain[0]` resets on a new
  user turn and the retry hook advances it on a candidate-local failure, same as for a subagent
  role. **Where `agent`/`model` come from (see the manual-override section below):** opencode
  does not reliably report them on the session — a live opencode **v2.5.1** session created
  without `--agent`/`--model` reports `agent: null, model: null` before AND after a successful
  turn, and the prompt event carries neither field. The **`context` hook** (fires immediately
  before every model request; carries `{sessionID, agent, model}`) is the reliable source: the
  chain hooks remember the last observed pair per session and fall back to it whenever the
  session report / retry event reports nothing. A session whose agent is still unknown (no
  report and no observation yet — e.g. the very first prompt of a brand-new session, which is
  admitted before its first model request) is left untouched; with no model evidence at all
  nothing is claimed about an override.

An atom profile (`~/.petbox/profiles/<name>.json`) can record the preference
`bindings: {"orchestrator@opencode": "chain:fast"}`, but a profile binding is a **preference
only** — `apply --profile` never writes `roles.json` (that stays the machine truth) and prints
the exact adopt command above instead. The chain named by a preference is graded like any other
binding: absent from every layer = missing-required, so `apply --profile` refuses rather than
silently dropping it.

### Manual override: switching the session model by hand takes the session OUT of the chain

The chain governs a session's model **only while that model is one of the chain's candidates**
(providerID + id). Switch the model by hand in opencode and the session leaves the chain:

- the prompt hook no longer resets it to `chain[0]`;
- the retry hook does not advance it on a retryable failure (opencode's own retry policy stands);
- the session's model stays exactly where the user put it, until it is set back to a chain
  candidate (that resume needs no extra step — the same hooks start governing again).

This is **INFO, not a debug line** (card `wire-chain-runtime-user-scope`) — on every such turn
the plugin prints to stderr, with no env var required:

```
[petbox-chains] prompt manual override respected session=<id> agent=<petbox-slug> model=<provider>/<id> chain=<id> — the session is OUT of chain:<id> …
```

(and the matching `retry manual override respected …` line when an out-of-chain model fails).
Set `PETBOX_CHAIN_DEBUG=1` for the extra setup/reset lines.

**The override line is printed only on positive evidence** — when the session's model is
actually known (**reported** by the session report, or **observed** in the `context` hook) and
that model is not one of the chain's candidates. Both `Session.Info.agent` and
`Session.Info.model` are **optional** in opencode's own schema (`@opencode/schema`,
`Session.Info`: `agent?`, `model?`), and a live opencode v2.5.1 leaves them `null` on a session
created without `--agent`/`--model` — so an absent field is evidence of nothing:

- no `model` anywhere (neither reported nor observed in `context` yet) → the chain cannot be
  applied (unchanged behaviour: no switch, the retry hook does not advance either) and the
  plugin makes **no claim** about why — no `manual override …` line at INFO;
  `PETBOX_CHAIN_DEBUG=1` prints the honest `prompt chain NOT applied … carried no model …`
  instead;
- no `agent` anywhere (or an agent that is not an emitted `petbox-<slug>`) → the hooks do not
  act on that session at all, silently, exactly as before.

**Where `agent`/`model` actually come from** (card `wire-chain-agent-model-from-context`,
measured live — see `wire-live-opencode-verification`): the prompt event itself is exactly
`["sessionID","messageID","prompt","metadata","delivery"]` and a plain `opencode run`
session's `Session.Info` reports `agent: null, model: null` throughout, while the **`context`**
hook carries the real pair (`agent: "build"`, `model: {providerID, id}`). The chain hooks
therefore keep an observer on the `context` hook, remember the last observed pair per session,
and use it **only as a fallback** for what the session report / retry event does not report —
a session created with an explicit `--agent petbox-worker --model …` still reports both fields
and is chain-governed from its very first prompt (verified live: reset to `chain[0]` and the
manual-override INFO line both observed). A session with no observation yet (its first prompt
arrives before its first model request) is a no-op for that one turn and chain-governed from
the next user turn on; the INFO override line fires when the observed model is outside the
chain.

**One observation, one admission** (review P2 of the same card): a context observation
describes the model of the **last request**, and a manual `/model` switch between two turns is
invisible to the plugin until that turn's first model request reaches the context hook (prompt
admission runs earlier). So the prompt hook **consumes** the record it decided on — the next
user turn acts on nothing until a new context observation refreshes it (debug says
`no fresh observation — chain not applied this turn`), and it makes **no** override claim from
the stale model. Deciding twice from one observation would silently reset a fresh manual
switch back to `chain[0]`, which the no-clobber promise above forbids. The **retry** hook is
exempt (it reads the record without consuming it): there the observed model is the very
request that just failed, which is exactly the evidence the retry decision needs. *Unmeasured:
whether a live opencode v2.5.1 fills `Session.Info.model` after a TUI `/model` switch — the
verification card measured an untouched session only; if it does, the direct reading wins and
the window does not exist for that session.*

### Known limitation: synthetic prompts cannot be told apart from a user turn

The prompt hook sees only **prompt admission** — there is no flag on it saying who authored the
prompt. Measured against the opencode **v2.5.1** sources, `session.prompt` (real input from TUI,
SDK or automation) is the only path that fires it, while a synthetic prompt such as a subagent
result enters through `SessionInbox.admit` with NO hook — so on that version a synthetic prompt
does not reach the callback at all. But a harness or opencode version that routes a synthetic
prompt through `session.prompt` is **indistinguishable from a user turn here**: the prompt hook
will reset the session to `chain[0]` mid-work. Wire deliberately does not guess (a heuristic on
prompt text would clobber real user turns); the behaviour is stated as a limitation, and the
INFO override line above is how a session changing model under you is diagnosed.
## 2j. Atom profiles and delivery components — two rules

**A profile that names its roles declares the COMPLETE list.** An atom profile's `atoms.roles`
(`~/.petbox/profiles/<name>.json`) is not a "deliver these on top" hint: it is the whole roster
for that run. Two consequences, and they used to disagree:

- **artifacts** — `apply --profile <name>` renders exactly those roles (§2d); a role outside the
  list gets no `.claude/agents/petbox-<slug>.md` / `.opencode/agent/…` / `.pi/agents/…` file, and
  the orphan sweep removes one a previous unfiltered run left behind (marker-gated, as always).
- **bindings** — the local seed into `~/.petbox/roles.json` follows the same list. A harness the
  seed fills in gets bindings for the declared roles only; every kit default the profile does not
  declare is NAMED on the log line (`skipped kit default(s) the profile does not declare: …`),
  never seeded quietly. A profile declaring `roles: []` creates no harness entry at all, and a
  role list the seed has no default for (e.g. `scout`) leaves that harness untouched.

An existing cell is never deleted by this filter — the seeder is additive (§2g): it governs what
it ADDS, never what the owner already has. And **no profile, or a profile with no `atoms.roles`,
behaves exactly as before**: every kit default is seeded and every kit role is rendered.

**Kit roles live in the `petbox-` namespace, on purpose.** Every emitted artifact is
`petbox-<slug>` (`emittedRoleName`, agent-definition.ts) — `petbox-explore`, never `explore` — so a
kit role can never shadow a harness's own built-in agent (Claude Code ships a built-in `Explore`)
and never collides with an agent the user wrote. `role.slug` stays unprefixed in the definition and
in `roles.json`: only what `apply` RENDERS is namespaced (frontmatter `name:`, file basename, and
every spawn/escalation target named in prose).

**`agents-user` — the delivery component for the USER definition layer.** The cascade is
`base < user < project` (§2d), i.e. a machine can override a role's prose and fields from
`~/.petbox/agents/` — but until this component that directory had no delivery path, so an owner
who keeps role prose in their profile catalog had to maintain a hand-written mirror on every box.
`agents-user` closes that gap, the way `roles`/`skills` materialize their slices:

```
petbox-wire apply --harness <list> --only agents-user      # or atoms.delivery: ["agents-user"] in a profile
```

| | |
|---|---|
| Source | `<catalog layer>/agents/` — the same three catalog directories the atom layers use, in the same precedence: local (`~/.petbox/atoms`, `$PETBOX_ATOMS_DIR`) > overlay (`~/.petbox/overlay`, `$PETBOX_OVERLAY_DIR`) > public (`~/.petbox/catalogs/public`, `$PETBOX_CATALOG_DIR`). The first directory that DECLARES a layer wins; an absent or empty one has no opinion. |
| Destination | `~/.petbox/agents/` — the user layer. |
| What travels | `layer.json` + every `petbox-<slug>.{json,md,append.md}` (`layerDocumentFiles`, layer-cascade.ts) — copied VERBATIM (a marker line would become part of a role's prose). A `.DS_Store` / `Thumbs.db` / `README.md` beside them never travels. |
| Idempotence | byte-identical destination → `unchanged`, nothing rewritten; a second run reports `0 new, 0 updated, N unchanged`. `--dry-run` computes the same outcomes and writes nothing. |
| Never deleted | destination documents the source does not carry are reported as `kept … not in the source` — the user layer is the owner's own surface and may hold work that predates the catalog. |
| Refusals | a present-but-BROKEN source (unparseable JSON, missing/invalid `layer.json`, an E4/E5 cascade error) hard-fails (exit **1**) BEFORE the first write — materializing it would brick the definition resolve for every project on the machine. A machine with no source anywhere exits **4** (incomplete) and names every path it looked at. |
| Where it runs | machine-global, once per `apply`, next to the `protocol` component (the user layer is a property of the machine, not of a project) — never inside the per-project passes. It is opt-in: a plain `apply` does not touch `~/.petbox/agents`. `doctor` prints its price next to the other components. When selected, the final `apply: summary` line carries `agents-user=delivered|skipped` beside `protocol=`/`gitignore=` (a run that never selected it says nothing about it), and a profile hard-fail that skips it names only the machine-global components the run actually selected. |

The `delivery-components.ts` registry is the one list: `roles, skills, protocol, mcp, gitignore,
agents-user`; apply defaults are still `roles, skills, gitignore` (a flag-less `apply` is unchanged
byte for byte).

## 3. Migrating a legacy (per-project copy) repo

Run `wire.ts` with `--cleanup-legacy`. After (re)generating config it removes the old in-repo
logic from `<dir>` only:

- `.claude/hooks/` — the whole folder.
- `.claude/settings.local.json` — **only** the `hooks` key (permissions etc. are kept; absent
  file is skipped).
- `.opencode/plugin/` — the per-project plugin folder.
- `.opencode/package.json` + `bun.lock` + `node_modules` — only if `package.json` depends
  solely on `@opencode-ai/plugin` (otherwise kept, with a note).

## 4. Fixing / evolving the kit

The canonical source is `src/clients-ts/petbox-wire/src/` in the repo. The runtime source of
truth on each machine is the stable copy `~/.petbox/wire/`, which every global hook and the
opencode shim point at.

Workflow to ship a kit change:
1. Edit the kit in the repo (`src/clients-ts/petbox-wire/src/…`).
2. Publish by pushing the **`npm-wire`** tag — CI (`./build.sh --target=NpmWirePublish`)
   stamps the GitVersion version and publishes `petbox-wire` (one tag per package channel;
   `npm` still publishes only `@stdray-npm/petbox-client`).
3. On each machine, refresh:
   - kit text only (hooks / protocol / scripts / templates changed) → `npx petbox-wire@latest update`
     — no key, no registry write, no sticky-flag reset;
   - anything per-project (MCP config, rendered SKILL.md, registry entry, hook install) →
     `PETBOX_<PROJECT>_API_KEY=<KEY> npx petbox-wire@latest <dir> <project> --harness <id>` (or the dev checkout
     command), which refreshes `~/.petbox/wire/` *and* the generated config. `--key <KEY>` still
     works but puts the key in argv, which npm logs in plain text to `~/.npm/_logs/*.log` with no
     rotation — prefer the env var above (already wired? the key is already in `~/.petbox/keys.json`,
     so re-running needs no key at all);
   - agent role files → `npx petbox-wire apply --harness <list>` (neither of the above compiles them; naming `pi` also needs `--force`).

Editing `~/.petbox/wire/` in place is no longer canonical — it is overwritten on the next run.
Re-running `wire.ts` for a project is also how you change that project's config/registry entry.

## 5. Gotchas

- **Two key surfaces.** The kit hooks read `process.env[VAR]` first, then `~/.petbox/keys.json`
  (via `registry.ts`) — they work immediately after wiring. The agents' MCP configs resolve
  `${VAR}` from the real environment only, which wire persists per platform (Windows user-scope
  env / POSIX `env.sh` + profile source) — **they need a new terminal / login shell** after the
  first wiring. An already-exported env var always wins over the file.
- **Stale MCP schema in a live session after a PetBox deploy.** Newly-added MCP tool params are
  cached per session; smoke them from a fresh session, not the one open during deploy.
- **A folder outside the registry → hooks no-op.** This is normal and intended: the global hooks
  run in every project, resolve `null` for unregistered cwds, and silently do nothing.

## 6. Memory canon injected at session start

Both SessionStart injectors (`pull-memory.ts` for Claude Code, `opencode-plugin.ts` for
opencode) append the project's **memory canon** — the curated memory index, pointers to the
durable facts — beneath the memory protocol. The shared builder is `canon.ts`, so the injected
block is byte-identical across agents.

Both banners are additionally gated on the **petbox prose layer** (card
role-prose-petbox-layer-split): the base definition's `petboxBlocks` carry the PetBox-specific
paragraphs behind `{{petbox:<slug>}}` markers in role `notes`, and they render only when the
harness **config** declares the petbox MCP server (`petbox-gate.ts` — cc `<project>/.mcp.json`
or `~/.claude.json`, opencode `mcp.petbox` in project/home `opencode.json`, pi `.pi/mcp.json`
or `~/.pi/agent/mcp.json`). Registry membership alone no longer earns a banner: no declaration
→ no protocol+canon (push-session mirrors are never gated), and `doctor` prints
`petbox-connected <harness>: yes/no` with the declaring file — a broken config is a reported
line there, never a hard failure.

Session start is the **only** point at which the wiring injects context — there is no per-prompt
injection; within a session an agent pulls what it needs through the MCP tools.

- **Endpoint:** `GET {baseUrl}/api/memory/{project}/canon` with header `X-Api-Key` → 200
  `{ "project": {body,updatedAt,version}|null, "workspace": {...}|null }`. Best-effort, a 2 s
  wall-clock budget (`SESSION_FETCH_BUDGET_MS` in `pull-memory.ts`; the withdrawn
  `droid-pull-memory.ts` is gone).
  A part is `null` only when that leg was never queryable at all (no workspace, or withheld by
  sandbox containment) — a leg that WAS queried and has nothing curated yet comes back non-null
  at `version: 0` with an empty `body` (`MemoryApi.CanonAsync`), not null.
  `canon.ts` classifies each leg by `version` (0 = queried-but-empty, never by comparing `body`
  text) and renders it under its OWN heading either way: real content as
  `### Project ({project})` / `### Workspace`, an empty leg as `### Project ({project}) — empty`
  / `### Workspace — empty` followed by the kit's own curation-nudge line. Every rendered leg
  gets a heading — empty is always attributed to the SPECIFIC part it describes, and a populated
  section is never left directly adjacent to an unheaded empty-notice (card
  canon-banner-empty-notice-unlabelled). Nothing is injected only when BOTH legs are absent
  (`null`).
- **Offline cache:** every successful fetch writes the block to
  `~/.petbox/cache/{project}.canon.md`. If a later fetch fails and a cache file exists, the
  cached block is injected instead, prefixed with a stale marker line
  (`⚠ Canon below is from the local cache (PetBox unreachable) — may be stale.`).
- **Graceful degradation:** the endpoint is new — a server without it (404), any other error,
  a timeout, or bad JSON simply yields no canon block (or the stale cache, if present). The
  memory protocol is always injected regardless; the canon is purely additive. `canon.ts`
  never throws.

## 7. Importing local session history

`import-sessions.ts` backfills the PetBox session archive from the agents'' LOCAL history —
run it once after wiring a project (or any time) to make the whole past searchable:

Run it from the stable runtime copy (installed by `wire.ts`), or from a checkout:

```bash
node ~/.petbox/wire/import-sessions.ts                                          # cwd project, all agents
node ~/.petbox/wire/import-sessions.ts --agent claude --project mykey
# dev, from a checkout:
node src/clients-ts/petbox-wire/src/import-sessions.ts
# flags: --dry-run  --since YYYY-MM-DD  --limit N  --force
```

- Sources: Claude Code (`~/.claude/projects/*/*.jsonl`, attributed by the cwd recorded
  inside each transcript) and opencode (`~/.local/share/opencode/storage`, attributed by
  the session''s `directory`). Both resolve through the same registry matching the hooks use.
- Sessions are pushed under their agents'' NATIVE ids (the same ids the live hook/plugin
  uses), so re-imports replace, never duplicate; and the importer is **upgrade-only** — it
  skips any session whose server version is already >= the local message count (`--force`
  to override), so a stale file read can''t roll back a fresher snapshot.
- Only dialogue turns are sent (the shared `transcript.ts` parsing the Stop hook uses);
  raw tool outputs never leave the machine.
- After a big import the server pipelines (digest -> facts -> patterns) backfill in the
  background; with the budgeted drain expect tens of minutes for a multi-MB archive.
  Search fills in as it warms — nothing blocks.

## 8. Factory Droid specifics — WITHDRAWN (2026-12-13)

Factory Droid (the `droid` CLI) **was** a first-class wiring target — withdrawn from the harness
canon by owner decision 2026-12-13; pi joined the canon later (wire-minimal-default-pi-target)
as an author-config-gated target. The text below describes the pre-withdrawal state, kept for
git-history reference: after `wire.ts` it had MCP, hooks and skills with zero manual steps, at
parity with Claude Code.

- **MCP registration:** `<dir>/.factory/mcp.json` — Droid's documented project-level MCP config
  (`docs.factory.ai/cli/configuration/mcp`). Shape is the standard `mcpServers` map:
  `{"mcpServers":{"petbox":{"type":"http","url":"https://petbox.3po.su/mcp","headers":{"X-Api-Key":"${VAR}"},"disabled":false}}}`.
  Droid expands `${VAR}` (and `${VAR:-default}`) in `url` and header **values**, so the API key
  lives in the env var, never the committed file (matches Droid's "never put secrets in project
  config" guidance). `wire.ts` **merges** the `petbox` entry in — any other team servers and
  top-level keys are preserved; re-runs are byte-identical. (An equivalent interactive path is
  `droid mcp add petbox https://petbox.3po.su/mcp --type http --header "X-Api-Key: ${VAR}"`;
  writing the file directly keeps the merge idempotent and offline.)
- **Skills:** `<dir>/.factory/skills/petbox/SKILL.md` — Droid's documented native skills root
  (`docs.factory.ai/cli/configuration/skills`: workspace skills live at
  `<repo>/.factory/skills/<name>/SKILL.md`, YAML frontmatter with `name`/`description`). It is the
  same rendered template used for Claude Code. Droid's *only* Claude-compat skills root is
  `.agent/skills/` (not `.claude/skills/`), so it needs its own copy rather than piggybacking on
  the Claude one.

It also wires the same two hook behaviors as the other agents from the shared modules:

- **Settings location:** `~/.factory/settings.json`, `hooks` key (a documented fallback for
  `~/.factory/hooks.json`). Same JSON shape as Claude Code:
  `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"…"}]}]}}`. `wire.ts` merges
  the two droid hooks in and never clobbers existing content. The hooks reference documents no
  `enableHooks` flag gating execution, so none is written.
- **Hook events:** `SessionStart` → `droid-pull-memory.ts` (injects protocol + canon),
  `Stop` → `droid-push-session.ts` (mirrors the transcript).
- **Payloads:** droid delivers snake_case stdin (`session_id`, `transcript_path`, `cwd`,
  `source`, `stop_hook_active`) — the same fields Claude Code uses, so the hooks read them
  identically.
- **SessionStart output contract:** `droid-pull-memory.ts` returns context via the documented
  structured form `{ "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": "…" } }`
  on stdout (stdout-as-context is also accepted; the structured form is the documented preference).
- **MCP tool naming:** droid exposes MCP tools as `mcp__<server>__<tool>` (identical to Claude
  Code), so the petbox verbs are `mcp__petbox__*` and the injected protocol renders byte-identical
  to the Claude Code hook via the shared `protocol.ts` builder.
- **Transcript adapter:** `droid-transcript.ts` parses droid JSONL (line 1
  `{type:"session_start", …}`; turns `{type:"message", message:{role, content}}`, content a
  string or `text`/`thinking`/`tool_use`/`tool_result` parts). It keeps user/assistant TEXT
  turns only and reuses `transcript.ts`'s shared `extractText`/`isExcluded` rules, so
  `<system-reminder>` injections (and `visibility:"llm_only"` records) and tool dumps are
  dropped. Pushes under `agent:"droid"`.

## Headless / exec run modes (gotchas from live experiments, 2026-07-03)

Non-interactive runs behave differently per agent — the wiring works in both supported
harnesses, but the launch flags and sandbox rules differ:

(**Withdrawn 2026-12-13:** the Factory Droid bullet that stood here is history only — see §8.)
- **opencode** (`opencode run "…"`): permission prompts auto-reject in run mode, and paths
  OUTSIDE the project folder are `external_directory` — a sibling `git worktree` is
  unreachable. Create worktrees INSIDE the project folder (e.g. `./.wt-<task>`), remove them
  when done.
- **Claude Code** (`claude -p "…"`): headless prompts auto-deny too — pass
  `--permission-mode acceptEdits` (or, deliberately and only on a trusted task,
  `--dangerously-skip-permissions`). Claude Code also carries a built-in
  "commit/push only when asked" default that can override the repo's process contract in
  one-shot runs — phrase headless tasks with an explicit finish line ("доведи до Review:
  ветка + коммит + пуш"), which satisfies that rule.

## 9. Reaching another project's boards with a temporary key

The usual wiring binds ONE folder to ONE project: `petbox-wire` writes a single
`mcpServers.petbox` entry carrying that project's key, and `ProjectConnect` mints a key
scoped to that project. That is the right default, and it is also why "let an agent that
lives in project A read — or append to — project B's boards for an evening" has no obvious
route: re-wiring the folder would re-point it at B, and a standing `*` (cross-project) key
is far wider than the task.

The narrow route already works; it was simply never written down. Three steps.

### 9.1 Mint a scoped, expiring key for project B

Two equivalent doors:

- **UI** — `…/ui/admin/ws/{ws}/projects/{project}/connect` → *Mint an access key*, fill
  **Expires in (hours)**. Leave it empty (or `0`) for the historical non-expiring key.
- **MCP** — `apikey_create { projectKey: "B", scopes: "tasks:read,tasks:write",
  expiresInSeconds: 86400 }` (needs `admin:provision`, i.e. it runs on your own full key).

`tasks:read` alone is enough to look; add `tasks:write` only if the agent must append. The
key's project claim IS its default project (`McpProjectDefaultFilter`), so the agent never
repeats `projectKey` in a call.

Do **not** lend a `*` key for this. It authorizes every project on the instance, and the
whole point of a project-scoped key is that the blast radius matches the task.

### 9.2 Add a second MCP server entry

`.mcp.json` in the agent's folder (Claude Code; the other harnesses use their own config
file, same `mcpServers` shape):

```json
{
  "mcpServers": {
    "petbox": {
      "type": "http",
      "url": "https://petbox.3po.su/mcp",
      "headers": { "X-Api-Key": "${PETBOX_A_API_KEY}" }
    },
    "petbox-b": {
      "type": "http",
      "url": "https://petbox.3po.su/mcp",
      "headers": { "X-Api-Key": "${PETBOX_B_API_KEY}" }
    }
  }
}
```

`ProjectConnect` already emits the per-project variable name — `PETBOX_<PROJECT>_API_KEY`,
project sanitised to `A-Z0-9_` (`$system` → `PETBOX_SYSTEM_API_KEY`) — precisely so several
projects can coexist on one machine; a single `PETBOX_API_KEY` cannot. Its own comment says
so (`Pages/Admin/ProjectConnect.cshtml.cs`).

**A later `petbox-wire apply --harness <list>` will not eat this entry.** `mergeMcpServer`
(`src/clients-ts/petbox-wire/src/wire.ts`) reads the existing file and rewrites exactly one
key, `mcpServers["petbox"]`; anything else it finds is preserved. The one thing it warns
about is an entry *named* `petbox` with different content.

### 9.3 Clean up

`apikey_delete { key }` (or wait for the TTL). A key that was lent for an evening should not
outlive it — and `apikey_list` shows `ExpiresAt`, so "when does this one die" is answerable
without remembering the mint.

### Why no REST is involved

`/mcp` is **stateless** (`WithHttpTransport(o => o.Stateless = true)`), so there is no
session, no `initialize` handshake, and no client SDK to install: a single
`POST /mcp` with `X-Api-Key` and a JSON-RPC `tools/call` body is the entire exchange. Tasks
have no REST face at all (`tasks_*` is MCP-only), so this is not a workaround — it is the
only programmatic door, and it is one HTTP request wide. A `curl` shape, if you need one:

```
curl -s https://petbox.3po.su/mcp \
  -H "X-Api-Key: $PETBOX_B_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"tasks_search","arguments":{"board":"work","bodyLen":0}}}'
```

The response is SSE-framed (`event: message` + a `data:` line), so a script parses the
`data:` payload rather than the whole body.
