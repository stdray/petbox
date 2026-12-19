# petbox-wire

Wire any project to [PetBox](https://petbox.3po.su) for **Claude Code**, **opencode**
and **pi** (pi is a target WITH CAVEATS — it needs the author's tintinweb
pi-subagents/agent-rules/petbox-pi config; `doctor` prints the full warning list)
— one command, no repo clone:

```bash
npx petbox-wire <dir> <project> --key <KEY> --harness claude-code,opencode
```

Full documentation: <https://petbox.3po.su/doc/wire>.

## Requirements

**Node >= 23.6** — the kit is plain TypeScript run through Node's native type-stripping
(no build, zero runtime dependencies). Older Node exits with a clear version error.

## Commands

| Command | What it does |
| --- | --- |
| `petbox-wire <dir> <project> --harness <list> [--profile <name>] [--force]` | **Full delivery, harness REQUIRED**: validate the key → persist it → copy the kit → register the directory → write per-project MCP configs + skills for the selected harnesses → install the global protocol hooks → self-smoke → deliver roles/skills/`.gitignore` (step 11). No `--harness` → exit 2 before anything is written (`--profile` alone does not satisfy it). Idempotent. |
| `petbox-wire update` | Refresh only the stable kit under `~/.petbox/wire/` (exact mirror + orphan cleanup, content hash before → after). No keys, no registry, no hook reinstall, no MCP/skills, no sticky-flag reset. Does **not** compile agent files. |
| `petbox-wire apply --harness <list> [--offline] [--profile <name>] [--force] [--skills-scope user\|project\|both]` | Compile the per-harness agent role files from the portable agent definition (built from files: base < user < project) + your local role→model binding. `--harness` is **required** (same rule as `wire`; `--profile` alone does not satisfy it) and scopes the whole run; `--skills-scope` overrides the profile's skill placement. Unknown/missing harness or scope exits 2. Naming `pi` for roles/skills delivery requires `--force` (see Flags). |
| `petbox-wire layers [dir...]` | Show the definition cascade: which layers exist, what each did to the roster, and which layer supplied every field. Read-only. |
| `petbox-wire status [--offline]` | Print fact, not a verdict: per role × harness, the materialized artifact path, its bound model and where that model came from, plus a layers/roster/canon/skills summary. Read-only, never gates; `--offline` skips network lookups (the definition never needed one). Always exits 0 unless `status` itself crashes. |
| `petbox-wire doctor [--offline]` | Gate (exit code is significant): resolves the agent definition from the file cascade (base < user < project) and checks it against every known harness, printing OK or each violation, plus the layers and their per-field provenance. A broken layer is a hard failure here, same as in `apply`. Also reports skill-file drift against the kit templates, the session-banner budget margin, and a tail of `~/.petbox/wire.log`. Network checks are skipped with an explicit reason when the server is unreachable; `--offline` skips them itself up front (skill-file drift and banner-budget checks) — the definition resolve and the truthfulness gate still run, because neither touches a network. |
| `petbox-wire roles` | Print the active profile and its role→model bindings (`~/.petbox/roles.json`), each with the provider serving it and whether the kit or you set it. Offline; an empty store exits 0 — no model is ever invented. |
| `petbox-wire roles export` | Write a bootstrap copy of `roles.json` to stdout (no secrets). Pipe it to a file on a new machine. |
| `petbox-wire profile use <name>` | Set `activeProfile` in `~/.petbox/roles.json`. Compiles nothing — re-run `apply --harness <list>`. |
| `petbox-wire model set <role> <model> (--agent <id>|--all-agents) [--profile <name>] [--allow-unknown-model]` | The only sanctioned way to write a role→model binding to `~/.petbox/roles.json`. `--agent` is required (no default agent). Compiles nothing — prints `next: petbox-wire apply --harness <list>`. |
| `petbox-wire model unset <role> (--agent <id>|--all-agents) [--profile <name>]` | Remove a role→model binding (`--agent` required, no default) for the given agent/profile from `~/.petbox/roles.json`. Compiles nothing — re-run `apply --harness <list>` afterwards. |

`update`, `apply`, `status`, `doctor`, `roles`, `profile` and `model` take no `<dir> <project>`.

## Flags (full wire)

| Flag | Effect |
| --- | --- |
| `--key <KEY>` | The project's API key. Mint it on the project's **Connect agent** page in the UI — key minting is out of scope for this tool. Omitted → taken from the env var, then from `~/.petbox/keys.json`. |
| `--env <VAR>` | Override the env-var name holding the key. |
| `--workspace <WS>` | Workspace stamped into the generated `SKILL.md`. Omitted → the workspace the server reports for your key; if neither is available the wire stops with a usage error (exit 2). |
| `--cleanup-legacy` | Remove a project's old per-project hook/plugin copies. |
| `--telemetry` | Wire Claude Code OTLP export into the project (off by default; Claude Code only). |
| `--telemetry-log <name>` | Target named log for telemetry (default `cc-telemetry`; created if missing). |
| `--harness <list>` | **Required** on `wire`, `apply` and `profile apply` (comma list, repeatable): `claude-code`, `opencode`, `pi`. The selected harnesses are the run's whole scope — MCP registration AND roles/skills/gitignore delivery go only to them. Missing or unknown id → exit 2 naming the valid harnesses, before anything is written. `--profile` does not satisfy this requirement. |
| `--profile <name>` | Deliver this atom profile (same manifest `apply --profile` uses), intersected with `--harness`. Still requires `--harness` alongside it. |
| `--force` / `-f` | Confirm the author's pi config is in place, lifting the pi delivery gate: naming `pi` in `--harness` while roles/skills are delivered is refused (exit 2, requirements listed — tintinweb pi-subagents; agent-rules am-* prose; petbox-pi banner/canon; skills.mjs deltas wire does not apply; model/thinking belong to the Roles panel; `router/*` models pi-local, chain runtime opencode-only) unless `--force` confirms that config. MCP-only pi registration (`apply --only mcp --harness pi`) is not gated. `--force` bypasses nothing else (not `--adopt`, not a clobber refusal). |
| `--skills-scope user\|project\|both` | Where GENERIC skills land: `user` (default — HOME surfaces: `~/.claude/skills`, `~/.config/opencode/skills`, `~/.pi/agent/skills`), `project` (project surfaces only), `both`. Overridden by the atom profile's `atoms.skillsScope` when neither flag nor profile names one. Project-scoped skills (`petbox`, `petbox-methodology`, `petbox-write-economy`, `petbox-node-authoring` — they bake `{{PROJECT}}`) ALWAYS stay project-side; doctor/apply name that explicitly. |
| `--base-url <url>` | PetBox server base URL for this run and this project (default `https://petbox.3po.su`). Recorded in the project's registry entry, so the kit hooks, the opencode plugin and every generated MCP config target it after the run. Resolution: `--base-url` flag > the URL recorded for this directory in `~/.petbox/projects.json` > `~/.petbox/wire.json` `baseUrl` (machine-wide default) > built-in default; a re-run without the flag keeps the recorded URL. Must be an http(s) URL (stored without a trailing slash) — anything else exits 2 before anything is written. Local example: `petbox-wire . llama-tooling --harness claude-code,opencode --base-url http://192.168.1.10:5000`. |
| `--help`, `-h` | Usage banner, exit 0. |

The API key is validated against the server **before** anything is persisted, so a bad key never
lands in your stores.

## The env-var name

The key is held in `PETBOX_<PROJECT>_API_KEY` — the project key upper-cased, runs of
non-alphanumeric characters collapsed to `_`, leading/trailing `_` trimmed, `PETBOX_` prefixed
(`kpvotes` → `PETBOX_KPVOTES_API_KEY`). Same name the UI's Connect page shows you. `--env` overrides
it, and a re-run reuses whatever name is already recorded for that directory — so a machine wired
before this scheme keeps its older variable. `~/.petbox/keys.json` is the ground truth for the name
your machine actually has.

## What it installs

- **Global hooks** for Claude Code (`~/.claude/settings.json`): a `Stop` hook that mirrors
  each session into PetBox and a
  `SessionStart` hook that injects the memory protocol + canon — the only context the wiring
  injects; there is no per-prompt injection. Merged, never clobbered.
- **A global opencode plugin** (`~/.config/opencode/plugins/petbox.ts`) with the same two behaviors.
- **Per-project config** in `<dir>`: `.mcp.json` (Claude Code MCP), `.opencode/opencode.json`
  (opencode MCP), the rendered `SKILL.md` under `.claude/skills/petbox/`, and the on-demand
  **agent-factory** skill under `.claude/skills/petbox-agent-factory/`
  (`roles` / `profile` / `doctor` / `apply`), plus the **write-economy** skill under
  `.claude/skills/petbox-write-economy/` (`bodyRef`/`fragment`, when they pay off and when they
  don't), plus the **node-authoring** skill under `.claude/skills/petbox-node-authoring/`
  (GFM callouts, the sanitized inline-SVG diagram convention, and when a diagram is not worth
  drawing), plus the **methodology** skill under `.claude/skills/petbox-methodology/` (a thin,
  project-agnostic pointer that fetches this project's live task-methodology rules at runtime
  instead of assuming another project's), plus three **procedure** skills —
  **petbox-analysis-workspace** (run a voluminous multi-part investigation as staged files in an
  external folder instead of hundreds of tool calls), **petbox-factory-run** (drive a batch of
  prepared task statements to completion in one unattended pass), **petbox-profile-adoption**
  (walk the owner through choosing an atom profile — role/skill subsets, protocol mode,
  delivery components — with a priced preview, then validate via `doctor --profile` and
  `apply --harness <list> --profile --dry-run` before anything is delivered), and **petbox-second-reading** (a
  blind second reading of an ask, before any plan or diff exists, for work that is expensive or
  hard to reverse) — under the same root.
  Four of the eight registered skills — **petbox**, **petbox-methodology**, **petbox-write-economy** and
  **petbox-node-authoring** — declare `petbox-digest: auto`; **petbox-agent-factory**,
  **petbox-analysis-workspace**, **petbox-factory-run** and **petbox-profile-adoption** declare
  `petbox-digest: manual`, as does the retained-but-unregistered **petbox-second-reading**. That key drives exactly one thing: the one-line-per-skill salience
  index this kit's **opencode** plugin injects into opencode's system prompt (`auto` in, `manual`
  out). It is read nowhere else. On Claude Code it changes nothing and saves nothing — Claude
  Code already lists every discovered skill's name and description in the session, and only the
  body is fetched lazily on a `skill(name)` call.
  There is no second, invocation-blocking key any more: `disable-model-invocation` was dropped
  from every template (and the SessionStart owner-only block that mirrored it deleted with it).
  What gates the manual skills now is `petbox-digest: manual` — out of the opencode salience
  digest, still visible and callable — plus, for **petbox-agent-factory**,
  **petbox-analysis-workspace** and **petbox-factory-run**, owner-triggered wording in the skill
  description itself (the trigger is the owner naming the process, never an automatic routine).
  **petbox-second-reading** is also `manual` but agent-triggered by its description: out of the
  digest, still callable by an agent that decides the check applies. `doc/agent-wiring.md` §2f
  in the repo carries the full contract,
  including the `petbox: managed` / `petbox: manual` provenance marker on every file listed above.
- **Optional**, per flag: the Claude Code OTLP export env (`--telemetry`).

All three MCP configs reference the key by placeholder — the key itself is never written into a
project file: claude-code (`.mcp.json`) and pi (`.pi/mcp.json`) use `type: http` with `${VAR}`
(pi accepts only `stdio|http|streamable-http` and expands only `${VAR}`); opencode
(`.opencode/opencode.json`) uses `type: remote` with `{env:VAR}`. MCP files are
written only for the listed `--harness` harnesses (which is required, so there is no bare-wire all-three default any more).

**Where skills land** follows `--skills-scope` (default `user` for generic skills): generic skills
write to the HOME surfaces above, project-scoped `{{PROJECT}}`-bearing skills always to the project
(`.claude/skills/`, plus `.pi/skills/` for pi). The managed `.gitignore` block lists only
project-side paths. `doctor` prints the final surface of every skill; leftover generic copies an
older kit left in a project tree are reported as info, never swept silently.

## `apply` — generated agent files

`apply` resolves the root it writes into with **`git rev-parse --show-toplevel` from cwd** — the
worktree it is actually running in — falling back to cwd only when cwd is not inside a git working
tree. It deliberately does NOT use the registry for this: the registry answers project *identity*,
not *where artifacts land* (§5 of `doc/agent-wiring.md` and the Doc site say the same). That root is
doubly load-bearing now, because the **project** definition layer is looked up under it.

From there `apply` builds the portable agent definition **from files** — no network, no key, no
scope — and compiles one file per role.

The definition is a CASCADE of layers, laid over each other lowest first:

| Layer | Where | Notes |
| --- | --- | --- |
| `base` | `default-agents.json`, inside this package | Always present. Missing = a broken install, and it throws at import. |
| `user` | `~/.petbox/agents/` | Machine-wide. Optional. |
| `project` | `<project root>/.petbox/agents/` | Per worktree. Optional. |

A layer directory that does not exist is a layer with **no opinion** — the normal case, never a
warning. So is one that exists but declares nothing: an empty directory you made for a future
override, or one holding only `.DS_Store` / `Thumbs.db` / a `README.md`. A layer that IS there and
states an intent (a `layer.json`, or any `petbox-*` document) and then cannot be read, parsed or
validated **hard-refuses the run**, naming the file and the parser's own position, having written
nothing. There is deliberately no last-known-good cache anywhere on this path: substituting a
previously-successful result is exactly what turns a broken source into a silent one.

**The USER layer can also be DELIVERED** — `apply --harness <list> --only agents-user` (delivery
component `agents-user`, opt-in; a profile may name it in `atoms.delivery`) copies the layer from
the profile catalog's `agents/` directory into `~/.petbox/agents/`: the catalog layers are searched
in the atom order local (`~/.petbox/atoms`, `$PETBOX_ATOMS_DIR`) > overlay (`~/.petbox/overlay`,
`$PETBOX_OVERLAY_DIR`) > `public` (`~/.petbox/catalogs/public`, `$PETBOX_CATALOG_DIR`), the first
directory that declares a layer wins, and only `layer.json` + `petbox-<slug>.{json,md,append.md}`
travel — verbatim, idempotently, with destination documents the source does not carry reported as
`kept` rather than deleted. A broken source refuses before writing anything (exit 1); no source
anywhere is exit 4 and names every path checked. The master copy then lives in one catalog repo
instead of a hand-written mirror on each machine.

**An atom profile's `atoms.roles` is the COMPLETE role list.** `apply --profile <name>` renders
those roles only, and the local seed into `~/.petbox/roles.json` follows the same list — a
harness it fills in gets bindings for the declared roles only, and every kit default the profile
does not declare is named in the log (`skipped kit default(s) the profile does not declare: …`),
never seeded quietly. No profile (or a profile with no `atoms.roles`) keeps the full kit roster,
as before. Emitted files are always `petbox-<slug>`, so a kit role never shadows a harness's own
built-in agent name.

Each layer holds `layer.json` (its name and `"mode": "overlay" | "replace"`) plus per-role
documents: `petbox-<slug>.json` to add a role or patch fields, `petbox-<slug>.md` to replace its
prose, `petbox-<slug>.append.md` to add an attributed section, and `{"slug": "...", "removed": true}`
to tombstone one. `petbox-wire layers` prints the whole cascade — which layers exist, what each did
to the roster, and which layer supplied every field. `apply`, `doctor` and `status` print that
per-field provenance too, on every run.

The base layer's PetBox-specific paragraphs live in the definition's top-level `petboxBlocks`
map, referenced from role notes by `{{petbox:<slug>}}` markers. They render only when the
harness config declares the petbox MCP server (project or home config per harness — `doctor`
prints `petbox-connected <harness>: yes/no`); otherwise the markers drop whole and the role
renders generic prose. A layer's `petbox-<slug>.md` replacement replaces the role's prose
entirely, markers included — the cascade prunes that role's now-orphaned blocks.

### Upgrading from a kit that fetched the definition from the server

**Read this if you ever edited roles through the PetBox admin UI, `agent_def_upsert`, or
`PUT /api/{project}/agent-defs/{key}`.** Those edits are no longer read by anything. The kit does
not fetch a definition, and there is no cache of one left on disk either.

The server side is GONE too: the endpoints, the MCP `agent_def_*` tools, the admin screens and the
table behind them were removed once the kit stopped reading them, so those calls now 404 rather than
accepting a write nothing would honour. Whatever you had stored there is not retrievable — the list
below is what changed for you when the kit stopped fetching:

- a role you ADDED server-side is gone from the roster, and its generated agent file is deleted by
  the orphan sweep on the next `apply` (it carries our `petbox: managed` marker, so it is ours to
  remove);
- prose you REWROTE server-side reverts to whatever the kit's `base` layer says;
- a tier or capability you changed server-side reverts likewise.

Move each edit into a layer instead — `~/.petbox/agents/` if it should apply to every project on
this machine, `<project root>/.petbox/agents/` if it belongs to one checkout. A layer is a directory
holding a `layer.json` plus one document per role you are changing; you only write the fields you
are actually changing, and everything else keeps coming from the layer below:

```
~/.petbox/agents/
  layer.json                  {"name": "user", "mode": "overlay"}
  petbox-worker.json          {"slug": "worker", "tier": "worker-highstakes"}
  petbox-worker.md            replaces that role's prose entirely
  petbox-worker.append.md     adds a section, attributed to this layer by name
  petbox-explore.json         {"slug": "explore", "removed": true, "reason": "..."}
```

Run `petbox-wire layers` afterwards: it prints what each layer did to the roster and which layer
supplied every field, so you can confirm the move landed before you `apply`. There is no import
command and there is nothing left to import from, deliberately: this is a one-time move of a small
document, and a migration tool would have outlived its use by years.

Files compiled, one per role:

| Harness | Path |
| --- | --- |
| Claude Code | `.claude/agents/<role>.md` |
| opencode | `.opencode/agent/<role>.md` |
| pi | `.pi/agents/<role>.md` (author tintinweb format; user scope `~/.pi/agent/agents/`) |

These are **overwritten** — don't hand-edit them. Models come from your local `~/.petbox/roles.json`
binding only; an unbound role gets no `model:` line. A role that requires a
capability the target harness does not declare is **skipped and reported**, never silently written
without it.

`--offline` has nothing to do with the definition (that resolve is file-only and always runs). It
skips the one network call `apply` still makes: the `/api/auth/validate` workspace probe behind the
skill refresh.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success — every requested step ran. |
| `1` | Hard failure — invalid definition, unexpected throw, a refused clobbering write, a rejected or unreachable API key. |
| `2` | Usage / bad arguments. |
| `3` | Truthfulness policy block — some roles/harnesses were refused. **A partial write is possible.** |
| `4` | **Incomplete** — a requested step did not run for a reason you did not ask for. |

Only `apply` and `doctor` use the full taxonomy. The **full wire** exits `2` for usage errors and `1`
for *any* other failure — do not script against `3` or `4` there.

### `4` is new, and it is a breaking change

A run that skipped a step used to exit `0`, so `if petbox-wire apply --harness <list>; then …` could not tell a
partial run from a complete one — the honesty lived only in stdout, where no script reads it. Today
`apply` exits `4` when it had to skip a step for a reason outside your control (the workspace probe
that gates the skills refresh failed). **If you script against these codes, treat `4` as "retry
later", not as success.**

An **intentional** skip still exits `0`: `--offline` and running in a directory that is not a
registered project are things you asked for, and alarming on them would only teach you to ignore the
alarm.

When several conditions hold at once the stronger one owns the code — `1` and `3` both outrank `4`.
The skipped step is never lost: it stays in the `summary` JSON those failures print, under
`skillsSkipped`.

## Where things live

| Path | Contents |
| --- | --- |
| `~/.petbox/wire/` | The stable kit copy. Every hook and plugin points here, so wiring survives `npx` cache eviction. Refresh with `update`. |
| `~/.petbox/projects.json` | Registry: directory prefix → project, env-var name, base URL. |
| `~/.petbox/wire.json` | Machine policy: `roleScope` (where role files live) and the optional machine-wide default `baseUrl` (third in the resolution chain above — a project's own recorded base URL always wins). |
| `~/.petbox/keys.json` | `{ "<ENV_VAR>": "<key>" }` (POSIX: `chmod 0600`). The kit hooks read `process.env[<ENV_VAR>]` first, then this file. |
| `~/.petbox/env.sh` | POSIX only — generated from the key store, sourced from your login profiles. |
| `~/.petbox/roles.json` | Local role→model bindings + `activeProfile`. A binding is `{ model, origin, provider }`: `origin` is `kit` or `owner`, and the kit updates only its own — a binding you set with `model set` is never rewritten. Never uploaded. |
| `~/.petbox/agents/` | Optional machine-wide definition layer. Absent = no opinion. Materializable from a profile catalog with `apply --only agents-user`. |
| `~/.petbox/wire-chains/<projectKey>.json` | opencode chain runtime for one project — `user.json` is the machine-wide fallback that works in ANY directory (even unregistered); written by `apply`, see doc/agent-wiring.md §2i. |
| `~/.petbox/model-aliases.json` | Machine-local model aliases the chain candidates resolve through (`<alias>` → `{ opencode?, "claude-code"?, harnesses?, free? }`). |
| `~/.petbox/cache/` | LKG memory canon per project. The definition has no cache — its layers are local files. |

The per-project MCP configs resolve `${<ENV_VAR>}` from the **real** environment, so wire also
persists it (Windows: user-scope env; POSIX: `env.sh` + profile source). Start a **new terminal**
before launching agents after the first wiring — the kit's own hooks work immediately, because they
read `~/.petbox/keys.json` directly.
