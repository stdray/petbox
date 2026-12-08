---
name: petbox
description: Shared task boards, memory and session plans for this project via the PetBox MCP server (server name `petbox`). Use to record/read plans, durable notes and working-session state for {{PROJECT}} development.
# petbox: managed
petbox-digest: auto
---

This project is connected to a PetBox instance over MCP (server `petbox`, https://petbox.3po.su).
Pass projectKey "{{PROJECT}}" in every call (the key is scoped to the {{PROJECT}} project;
boards/memory/sessions live at https://petbox.3po.su/ui/{{WORKSPACE}}/{{PROJECT}}).

**Tool naming:** the base verbs are underscore-delimited (`tasks_upsert`, `memory_search`, …).
In opencode the MCP tools are `petbox_<verb>` (e.g. `petbox_tasks_upsert`, `petbox_memory_search`);
in Claude Code they are `mcp__petbox__<verb>`. Just prefix the base verb per runtime.

**Task nodes are FLAT slugs** (`key` = [a-z][a-z0-9_-]*); hierarchy is the `partOf` edge,
grouping is `tags` (`area:*` / `concern:*`). Give each node a short `title` and a markdown
`body`. A cold `tasks_upsert` to an **unknown** board is rejected (with a did-you-mean) —
create it first with `tasks_board_create` (or a methodology). The upsert response is a pure ack for
YOUR call (added/updated/removed cover only your nodes); to catch up on everyone's changes
call `tasks_delta` with `sinceVersion` = a previous `currentVersion`; a big delta is PAGED (`truncated:true` -> pass `currentVersion` back as `sinceVersion`, repeat until no `truncated`). `nodes`/`entries` are
TYPED arrays — pass real JSON arrays, not stringified JSON.

**`tasks_search` is THE read verb** — two modes: without `q` it's a deterministic LISTING
(pass `board` for one board, omit for the whole project; default order priority-then-key),
with `q` it's hybrid relevance search (FTS ⊕ vectors). Filters work in both modes:
`status[]`, `nodes[]`, `underNode` (subtree), `statusKind[]` (visibility: `open` |
`terminalok` | `terminalcancel` — omit for the mode default, name all three to see everything;
there is no `includeClosed`); `sort{by,desc}`
reorders; `bodyLen` snippets bodies. One node in full: `tasks_node_get`.
Every **node reference** (`nodes[]`, `underNode`, `node`, `partOf`, `blockedBy`,
`supersedes`, and relations' `from`/`to` in BOTH the single and the batch form) takes a slug
key **or** a 32-hex NodeId — both accepted. The NAME tells you: a node reference never ends in
`Id`/`Key`/`Slug`, exactly because it accepts either spelling (there is no `fromNodeId`
any more). A type suffix means it is NOT a reference: `tasks_upsert`'s `key` is the slug FIELD
being written — slug only, and REQUIRED on every node — `parentId` is a comment id, and
relations' `id`/`ids` are edge ids. `NodeId`-suffixed names appear only in RESPONSES, where the
value really is always a NodeId.

**Memory entries are typed** (`User` | `Feedback` | `Project` | `Reference`) — `type` is
required only when `memory_upsert` creates a NEW entry (version 0), not on an edit;
`tags` is an ARRAY of strings ([] clears, omit keeps).
`memory_search` is THE read verb: with `q`
a hybrid relevance search (FTS ⊕ vectors), without `q` a deterministic listing (updated
desc); no `scope` cascades project ⊕ workspace over every store (use `bodyLen` for snippets).

**Canon** — SessionStart injects an index from memory store `canon`, key `index` (per
scope: `{{PROJECT}}` project / `{{WORKSPACE}}`). To edit it: `memory_upsert` with
`store:"canon"`, `entries:[{key:"index", version:<from your last read>, body:"..."}]` at
the matching scope — the key already exists, so `version:0` always conflicts; read first
(`memory_get`/`memory_search`). Keep it a compact index of pointers, not a growing doc.
PetBox memory is primary — your harness's own local notes/autoindex is
secondary, never a parallel store. Propose promoting a fact to canon when it keeps getting
re-derived, a rule keeps getting repeated, or a gotcha bites twice — the owner curates, you
don't push silently.

**What goes where:**
- Session (`session_*`) — the current working plan/thinking. "Stale next week?" → session.
- Tasks (`tasks_*`) — a unit of work with a status tracked to Done.
- Memory (`memory_*`) — a durable fact that should outlive the work. Don't store what
  code/git already records, transient state, secrets, or actionable work (that's a task).
- Observations (board `observations`) — a defect-like finding: something broken, behaving
  unexpectedly, or contradicting docs. NOT a memory fact and not (yet) a task.

**Observations** — every project has a built-in, undeletable `observations` board (world
`$utility`, so it never enters the owner's decision queue or digest). It's an ordinary
board (`tasks_search`/`tasks_node_get`/`tasks_upsert` work on it like any other) holding
`observation` nodes: `seen` → `promoted` → `fixed` (terminal ok), or `declined` (terminal
cancel) — a status value, no separate FSM engine. Writing a similar node there dedupes onto
the existing one and bumps its `recurrenceCount` instead of creating a duplicate (surfaced as
`deduped` in the write response and as `observation.recurrenceCount`/`lastSeenAt` on search
hits) — this only fires on a purely-creating batch (every node `version:0`, no deletes), so
don't mix creates with edits in one call. `tasks_observation_promote` turns a `seen`
observation into a node on any existing board you name (`targetBoard` — no `work`/`ideas`
allowlist; a loose project's single `classic`/`simple` board works, system boards don't) via an
`observation_obligation` relation; that board's own workflow gates the write and decides the
`type` (omit it to take the kind's default — classic/simple -> `task`, ideas -> `idea`; a `work`
board still needs `feature|bug|chore`). The observation moves to `promoted` and stays addressable,
it does not disappear. When the linked task/idea reaches a terminal-ok status the observation
auto-flips to `fixed`; a terminal-not-ok reopens it to `seen`. A fresh hit of the same problem
after a fix reopens it to `seen` too, stamps `recurredAfterFixAt`, and flags
`decisionPending:true` on the task that had "fixed" it — that task's terminal status is not
touched automatically. The session extractor also files defect-like findings here on its own;
you don't need to do that manually for anything it would already catch.

**Tools:**
- `tasks_board_list / board_create / board_delete / search / node_get / upsert / delta / workflow`
- `tasks_observation_promote` — promote a `seen` observation onto any existing board you name (see above)
- `memory_store_list / store_create / store_delete / search / remember / get / upsert / delta`
- `session_search / get / upsert / append / delete` (`search` without `q` = the session listing; with `q` = two-stage archive search whose hits carry message ordinals for `session_get`)
- Logs: `log_query` (KQL), `log_create / list / delete`
- Admin (per-type, flat params): `project_create / list`, `apikey_create / list / delete`,
  `db_create / list / delete / describe`
