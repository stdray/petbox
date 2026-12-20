# pi harness wiring (unofficial)

Setting this environment up on a **new machine** (a colleague's, a Linux box, a fresh
laptop) is described end to end — including what to verify after each step and what only a
human can answer — in **[../doc/environment-setup.md](../doc/environment-setup.md)**. That
file is written for an agent to execute, not for a human to read top to bottom.

The [pi](https://pi.dev) coding agent is wired to PetBox by **hand-deployed files**, not by
`petbox-wire`. This directory is the source of truth for all of them; the copies pi actually
loads live in `~/.pi/agent/`, outside the repo, and are refreshed by `deploy.sh`:

```
tools/pi/extensions/petbox-pi.ts         ──▶  ~/.pi/agent/extensions/petbox-pi.ts
tools/pi/extensions/agent-rules.ts       ──▶  ~/.pi/agent/extensions/agent-rules.ts
tools/pi/extensions/<name>/              ──▶  ~/.pi/agent/extensions/<name>/   (whole directory)
tools/pi/chains/role-router.chains.json  ──▶  ~/.pi/agent/extensions/role-router.ts  (GENERATED, see below)
tools/pi/agents/*.md                     ──▶  ~/.pi/agent/agents/*.md
tools/pi/rules/amd-*.md                  ──▶  ~/.pi/agent/skills/amd-*.md
tools/pi/skills/model-tuning/*           ──▶  ~/.pi/agent/skills/model-tuning/*
```

**Not installed by `deploy.sh`:** `tools/pi/pi-web/` — an optional host-specific adapter for
pi-web, copied by hand only where pi-web runs (see below).

Flat `extensions/*.ts` files are copied with a `cmp` check; `extensions/<name>/`
directories are mirrored with `diff -r` (pi loads `index.ts` from a subdirectory and its
sibling modules have to arrive with it). Both are idempotent — a second run writes nothing.
The installed directory is mirrored, not merged — do not hand-edit `~/.pi/agent/extensions/<name>/`, it is replaced wholesale whenever the repo copy changes.

```sh
./tools/pi/deploy.sh --dry-run   # what would change
./tools/pi/deploy.sh             # install / refresh
```

Then restart pi: extensions load at startup, and `/reload` re-reads config but not new files.

**Tests live in `tests/`, not beside the extensions.** `deploy.sh` copies `extensions/*.ts` into
pi's load path, so a `*.test.ts` sitting there would be loaded as an extension. Run them with:

```sh
bun test tools/pi/tests/                          # the whole suite; no network, no opencode needed
bun test tools/pi/tests/deploy-install.test.ts    # the install itself, into a temp PI_AGENT_DIR
```

**This folder has its own gate, not the Cake one.** A change confined to `tools/pi/**` is proven by
`bun test tools/pi/tests/` plus a real `tools/pi/deploy.sh` run whose *second*
invocation writes nothing (`+` absent, everything `=`) — not by the repo's Cake `Test` target, because
this folder is shipped to `~/.pi/agent`, not built into the product, and `dotnet format` / `WebTs*`
never see it. The moment a diff escapes into `src/`, `tests/` or `build.cs`, the full Cake gate
applies to that change again.

## `extensions/session-origin/` — the calling session id, stamped at the tool call

`originSessionId` on a task node is write-once and is filled ONLY from the `sessionId` argument of
a write, and nothing delivers this session's id to the model: the kit's SessionStart hook drops
`session_id`, and pi's banner carries no id. Telling the model its id does not work either (the
parameter existed and worked while 182 server warnings accumulated). So the extension stamps it
one level below the model: one `tool_call` handler, no prompt text, no state.

- **Whitelist, never "any tool with a `sessionId`".** `CALLER_SESSION_TOOLS` in `origin.ts` is
  `tasks_upsert` and `tasks_observation_promote` only. The `session_*` verbs use the same field
  name for the session being READ, and stamping there would relabel somebody else's session as
  this one's — a wrong provenance is worse than a missing one, because nobody can retract it.
- **An explicit value wins.** Only an absent, `null` or blank `sessionId` is filled; a model that
  names a session of its own keeps it. A non-object input is never patched, and a blank session id
  writes nothing.
- **Nested calls are covered for free.** A codemode script reaches the MCP verb through its own
  `tool_call` event, which is why one generic handler serves both the direct and the nested route.
- **An injection that throws must not take the write down with it** — the failure is caught and
  reported on stderr only.

`origin.ts` holds the pure rule and is imported by `tests/session-origin/`; `index.ts` is only the
pi wiring. Nothing under `extensions/<name>/` may import the wire kit (the directory is mirrored
with `cp -r`, with no placeholder rendering).

## `chains/` — the default role chains and the generated `role-router.ts`

`chains/role-router.chains.json` is the profile's default fallback chain per role
(`scout`, `worker`, `main`, `reviewer`, `oracle`) — the config the `model-tuning` skill writes and
reads. It is the ONE editable source for the virtual models: `deploy.sh` renders the extension from
it on every install and puts the result at `<target>/extensions/role-router.ts`:

```sh
bun tools/pi/skills/model-tuning/model-tune.mjs virtual \
  --config tools/pi/chains/role-router.chains.json --out <ext.ts>
```

The generated file is NOT tracked and must not be hand-edited — an install replaces it. Editing a
chain is editing the JSON (or `/model-tuning`), then `deploy.sh`.

`deploy.sh` runs the generator with `node` when it is on PATH and `bun` otherwise. The difference
is cosmetic but real: the generator embeds `decideRoute`'s source via `Function#toString()`, which
node returns verbatim and bun returns rewritten (`new Error` → `Error`, `true` → `!0`). Both are
chosen from the same config and both are deterministic, so the second install writes nothing
either way; node is preferred because it reproduces the router the owner's machine already has
byte for byte.

## `pi-web/` — the optional pi-web adapter (NOT installed by `deploy.sh`)

`@tintinweb/pi-subagents` children are invisible to pi-web's sidebar: pi-web classifies a session
from a `pi-web:subagent` marker in the CHILD's file, and the third-party engine cannot write
another session's file. `pi-web/piweb-family.ts` is the adapter that adds it from the parent's
process; two one-shot `.mjs` scripts repair the children that finished before it existed.

It lives here, outside `extensions/`, precisely so `deploy.sh` does NOT install it — it is only
meaningful where pi-web runs and its listeners are dead weight in the terminal host. Install it by
hand where needed; see `pi-web/README.md`.

**Role files are merged, not copied.** `model:` and `thinking:` in a role's frontmatter are owned
by the Roles panel, which writes them into the *installed* file (that is where the
`*.md.bak-before-models-panel-*` files come from). A plain copy reverted the owner's model choice
on every deploy, so `deploy.sh` keeps the installed pins for those two keys and the repo's own
values are the baseline a fresh machine gets. Everything else in the file — `session_dir:` and
`skills:` included — still comes from the repo: those two keys are the ONLY ones taken from the
installed copy.

Every role declares `session_dir: _children` (a `@tintinweb/pi-subagents` 0.26.3 frontmatter
field): a persisted child session is written to `_children/` under the agent's cwd instead of
landing in the project's ordinary session directory. A session outside the parent's session
directory is listed separately by the hosts, so children stop looking like ordinary project
sessions.

It is deliberately **not part of `petbox-wire`**: the kit owns the shared ladder (registry,
transcript filters, protocol + canon rendering, budget), and these files only adapt pi's
in-process session tree, prompt sections and subagent roles to it. Nothing in `petbox-wire
apply` / `update` touches them, so an update never clobbers them and a deploy never overwrites
a kit file. pi is not a wire harness (owner decision 2026-10-20): roles here are free to differ
from `src/common/default-agents.json`.

## Layout

| Path | What it is |
|---|---|
| `extensions/petbox-pi.ts` | session mirror + memory banner + recall nudge (see below) |
| `extensions/agent-rules.ts` | assembles `rules/amd-*.md` into the `agent_rules` prompt section for the main session; reports an unreadable or missing fragment once to the log and the UI instead of dropping the whole section silently, and checks that every role's `skills:` resolves to an installed fragment — in the same roots `pi-subagents` searches (the session's `.pi/skills` and `.agents/skills`, then the user scope), `<name>.md` or `<name>/SKILL.md` |
| `extensions/session-id-status.ts` | one extra footer line: `sid:xxxxxxxx · up 12m · compact×2` |
| `extensions/review-scope/` | `review_scope` + `review_coverage`: compute `git diff --name-status <base>..HEAD` classified by this repo's policy (tests and markdown in; generated, snapshot, lockfile, vendored, binary and `data/` out with a reason) and cross-check a reviewer's coverage ledger against it — read-only, git only (directory extension: `index.ts` + `scope.ts`) |
| `extensions/session-origin/` | stamps the CALLING session id onto the petbox writes that accept one — `tasks_upsert` and `tasks_observation_promote` only (directory extension: `index.ts` wiring + `origin.ts` rule, imported by its test) |
| `chains/role-router.chains.json` | the profile's default fallback chain per role; `deploy.sh` renders `extensions/role-router.ts` from it (`model-tune.mjs virtual`) — generated, not tracked |
| `agents/*.md` | our five subagent roles: `worker`, `scout`, `oracle`, `reviewer`, `researcher` |
| `rules/amd-*.md` | the operating rules, one topic per file (always injected) |
| `rules/pbx-*.md` | PetBox-specific rules — injected only when the session declares a petbox MCP tool |
| `skills/model-tuning/` | the `model-tuning` skill and its zero-dependency CLI |
| `skills.mjs` | renders the three PetBox skills from the kit's templates |
| `pi-web/` | optional pi-web adapter — **not** installed by `deploy.sh`, copied by hand where pi-web runs (see `pi-web/README.md`) |

## Rules: why skills and not `AGENTS.md`

A pi context file cannot include another file, and a subagent in `prompt_mode: replace` never
loads context files at all — so one big `AGENTS.md` reaches either the main session or the
children, never both. The rules are therefore one file per topic, consumed by two paths:

- **main session** — `agent-rules.ts` reads `rules/amd-*.md` **once, on `session_start`**, and
  serves that exact text for the rest of the session. Editing a rule takes effect at the next
  **`session_start`** — a new session, `/new`, a fork, **and a resume** all re-read the files; the
  same contract a context file has. The freeze is not laziness: a section that
  changes mid-transcript makes pi replay the prompt and the provider re-read the whole
  conversation without its cache (`Cache miss: N tokens re-billed`) — and a resume after editing
  a rule costs exactly that one replay, by design. Files
  named `pbx-*.md` go into a separate `petbox_rules` section that is added **only when the
  session declares a petbox MCP tool** — PetBox prose must not reach a session that cannot
  call the board. Same capability test and asymmetry as `petbox-pi.ts`'s banner: a positive
  sticks, a negative is re-checked every run because MCP tools register asynchronously;
- **children** — each role lists the files it needs in its `skills:` frontmatter, and
  `pi-subagents` preloads exactly those.

The files sit in a skills directory but are **flat `.md`**, which pi's skill discovery ignores
(it only accepts directories containing `SKILL.md`), so they never pollute the main session's
skills catalog and need no `disable-model-invocation` flag. The trade-off is that they are not
`/skill:name`-invokable.

Per-role assignment is deliberate: `scout` and `reviewer` do not carry the destructive-action or
delegation rules, because they have no tools to act on them.

The PetBox gate is decided once per session too, from the MCP **config** (`getMcpServers()`, then
the effective `mcp.json` files) rather than the live tool registry: MCP connects in the
background, so a runtime check is false at the first prompt of every short run and would add the
section later — another re-bill, and none at all in headless runs.

## `petbox-pi.ts`

- **Session mirror** — appends the active branch's dialogue (user/assistant text only) to the
  PetBox Sessions module: one incremental push per turn, a final best-effort push on shutdown.
  A cwd that is not in `~/.petbox/projects.json` is a silent no-op.
  **Only the MAIN session is mirrored** (same rule as Claude Code and opencode): a pi-subagents
  child session — a session whose header carries `parentSession`, whose `session_start` reason is
  `startup`, AND whose parent session file is live in this same process (pi-subagents runs its
  children in-process) — is never pushed as a standalone session. Everything the user drives stays
  mirrored even when the file is parented: fork/branch (reason `fork`), and opening or resuming
  any existing file (`pi <file>.jsonl` or `/resume`) — a fresh process has no live parent, so a
  file that was once a subagent child is mirrored like any other conversation the user opened.
  Mirror/banner state is kept per session id, because pi-subagents runs each child in the SAME
  process: one process-wide slot let a child's `session_start`/`session_shutdown` clobber the
  parent's mirror.
- **Memory-protocol banner** — injects the same protocol + canon banner the
  Claude Code / opencode hooks inject, as a pi system-prompt section named `petbox`
  (codex was withdrawn from the canon 2026-12-13, and the owner-only-skills block was
  removed with the skill-invocation axis).
  Built once per session (see "Banner stability" below).
- **Recall nudge** — on a resumed session, one message telling the model to recall recent
  session/decision memories, so the frozen banner does not have to carry it.

## Install

Prerequisites for `petbox-pi.ts`: `petbox-wire` has run on this machine at least once (the
`extension imports the stable kit mirror `~/.petbox/wire`), the project is registered in
`~/.petbox/projects.json`, and its key is reachable as an env var (or via `~/.petbox/keys.json`).

**`deploy.sh` copies and NEVER deletes.** A file removed from this repo stays in
`~/.pi/agent/…` and pi keeps loading it — remove such leftovers by hand. Current leftovers
from earlier deploys: `~/.pi/agent/extensions/pwsh-tool.ts`,
`~/.pi/agent/extensions/opencode-bridge/`, `~/.pi/agent/extensions/child-session-dir.ts`,
`~/.pi/agent/extensions/role-router.chains.json` (and the removed `worker-local` /
`researcher-local` role files under `~/.pi/agent/agents/`).

Subagent child sessions land in `<project>/_children/` (`session_dir: _children` in the role
files): keep `_children/` in the project's `.gitignore` (this repo's root `.gitignore` does).

What `petbox-pi.ts` does, once deployed:
cp .pi/mcp.json <project>/.pi/mcp.json     # adjust the key env var if the project is not $system

# 3. the key itself (never committed; .pi/mcp.json only references ${...})
export PETBOX_API_KEY=...                  # or PETBOX_<PROJECT>_API_KEY for another project

# 4. restart pi (extensions are loaded once at startup; `/reload` re-reads config, not new files)
```

`.pi/mcp.json` is the pi analogue of Claude Code's `.mcp.json`: one `petbox` server, exposed via
`codemode` with eight core tools declared `direct` (`tasks_search`, `tasks_node_get`,
`tasks_upsert`, `tasks_delta`, `comments_upsert`, `tasks_methodology_guide`, `memory_search`,
`memory_remember`) so the methodology core is callable without a `tool_search` hop; the remaining
~90 tools stay reachable from codemode scripts. Project config is read only for **trusted**
projects, so the first pi run in a project asks.

## Verify

1. `/mcp` in pi lists `petbox` as connected, and `tool_search "memory_upsert"` finds the
   non-direct tools.
2. The model opens its first reply with the PetBox banner line (the section was injected).
3. The banner is in the session file, once, as the leading system message's `petbox` section:
   ```sh
   grep -c '"petbox"' ~/.pi/agent/sessions/<cwd-slug>/<session>.jsonl
   ```
4. A `session_*` search over the same period shows the pi session being appended.

## Banner stability (why the section is frozen, and where it is withheld)

pi replays the system prompt as an **append-only transcript of section patches**: it diffs the
desired sections against the ones the current system message carries, and when any section
differs it appends a new system message containing that section **whole**
(`dist/core/agent-session.js` → `_preparePromptAndToolLoadout` → `diffSystemPromptSections`).
Unchanged sections cost nothing; a changed one is re-injected in full.

The banner must therefore be byte-stable for the life of a transcript. On `session_start` the
extension first looks for a `petbox` section already present on the restored branch and reuses it
verbatim — **unwrapping one tag level first**: pi stores a section the way
`buildSystemPromptSections` built it (`<petbox>…</petbox>`), so feeding the stored value straight
back in makes pi wrap it a second time, and the banner grows one tag level per restart until the
grown text re-injects itself. Only a transcript without a section gets a freshly assembled banner. The SessionStart reason
(`startup` / `new` / `resume` / `fork` / `reload`) never reaches the section — a resumed session
gets the kit's recall line as a one-shot message instead. Consequence, by design: a resumed
session keeps the canon it started with, and a canon/definition edit reaches the model at its next
session rather than by re-rendering the prompt mid-conversation.

The section is also **withheld where the protocol cannot be acted on**: if the session declares no
petbox MCP tool (`pi.getActiveTools()` has nothing under the kit's own tool prefix), neither the
banner nor the nudge is injected — a pi subagent runs with a strict native tool allowlist and has
no MCP tools at all, so the banner there was an instruction it could not follow. A subagent that
does declare them (a custom agent listing them in `tools`) gets the banner normally.

The check is asymmetric on purpose: **a positive sticks, a negative is re-checked every run.** MCP
tools are declared asynchronously, so the first run of a restart can see an empty catalog on a
session that does have them (observed live on a healthy main session). Freezing that first "no"
would silently withhold the protocol for the whole session; re-checking costs at most one late
injection on the run where the tools appear. The first negative is traced to
`~/.petbox/wire.log`.

Background: observation `pi-banner-reinjected-mid-conversation` (`$system` board `observations`),
which recorded a 7.6 KB banner re-injected 157 messages into a live yobagent session.

## Portability

The kit imports at the top of `petbox-pi.ts` are **machine-absolute** — the user-scoped and
project-scoped extension directories sit at different depths, so no single relative specifier
reaches `~/.petbox/wire` from both. The tracked file therefore carries a placeholder:

```ts
import { pushTranscript } from "@PETBOX_WIRE_ROOT@/append.ts";
```

`deploy.sh` substitutes it at install time from `${PETBOX_WIRE_ROOT:-$HOME/.petbox/wire}`, in
forward-slash form on every platform (under Git Bash `cygpath -m` turns `$HOME` into
`C:/Users/…`, which is what the imports held before the placeholder existed). The render is
deterministic, so a second deploy writes nothing, and **the tracked file is deliberately not
loadable as-is** — the installed copy is the only loadable one. Never hand-edit the installed
file; change the source, or point the deploy at a kit mirror somewhere else:

```sh
PETBOX_WIRE_ROOT=/opt/petbox/wire tools/pi/deploy.sh --dry-run   # what would change
```

## Layout

| Path | Role |
| --- | --- |
| `tools/pi/extensions/petbox-pi.ts` | session mirror, memory banner, recall nudge |
| `tools/pi/extensions/agent-rules.ts` | assembles `rules/amd-*.md` into the `agent_rules` prompt section |
| `tools/pi/agents/*.md` | subagent roles (`worker`, `scout`, `oracle`, `reviewer`, `researcher`) |
| `tools/pi/rules/amd-*.md` | operating rules, one topic per file |
| `tools/pi/skills/model-tuning/` | `model-tuning` skill: quota-aware role/model tuning — `model-tune.mjs` (zero-dependency) collects the pi catalog, opencode-go meters/activity, nominal costs vs Go caps and effective roles by tier, and generates virtual-model fallback chains and an `opencode-go2` provider snippet |
| `tools/pi/skills.mjs` | renders `petbox-methodology`, `petbox-write-economy` and `petbox-node-authoring` from the kit's own templates (`src/clients-ts/petbox-wire/src/templates`) through the kit's own `renderSkillTemplate`, applies the pi-specific deltas (each pinned to an anchor, so an upstream template edit fails the install loudly instead of silently dropping a delta), and writes `<target>/skills/<name>/SKILL.md` plus its `extraFiles` (`validate-body.mjs` and `page-render.mjs` for `petbox-node-authoring`) — `<target>` is `$PI_AGENT_DIR` or `~/.pi/agent`, same as `deploy.sh` |
| `tools/pi/chains/role-router.chains.json` | the profile's default fallback chains; the source `deploy.sh` renders `<target>/extensions/role-router.ts` from (generated, never hand-edited) |
| `tools/pi/pi-web/` | optional pi-web adapter (**not** installed by `deploy.sh`) |
| `tools/pi/deploy.sh` | installs all of the above into `~/.pi/agent` |
| `.pi/mcp.json` | pi MCP config for **this** project — the template for others |
| `~/.petbox/wire/*` | the petbox-wire kit mirror `petbox-pi.ts` imports (installed by `petbox-wire`, not by us) |
