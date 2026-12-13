# PetBox project methodology

> How we run PetBox itself — the model agents and the maintainer follow so the
> project's state stays **surveyable** and **deliberation is durable** (thinking
> isn't lost when a session closes). Designed 2026-06-01 (see decision-log).

## Why

State used to be smeared across 5 places (plan.md / roadmap board / parking /
sessions / decision-log), hand-synced, with a drifting style. Two pains:
- **Thinking gets lost.** Discuss-but-don't-execute (reject an idea, defer with
  unease, just explore) → the reasoning dies with the session and we circle back.
  The asset is the **reasoning, not the verdict**.
- **`Done` ≠ approved.** Agents marked work Done and shipped; the maintainer had no
  gate and repeatedly reopened. Agents must not self-certify completion.

## Two interacting but separate processes

### P1 — requirements evolution (functional + non-functional). Artifact: the spec tree.
Unit of work = an **Idea** (initially a tangled set of requirements). Lifecycle:
`raw idea → refined statement → plan to update the spec → new spec version`.
A **rejected** idea never enters the tree — it stays a record "considered, rejected: why".

### P2 — technical. Artifact: tasks.
Bridge from P1: `spec leaf with no linked tasks → create tasks → backlog`.

## Entities

1. **Session** — raw transcript of one episode; source material.
2. **Idea / Deliberation** — a thread of thinking, distilled from sessions, with an
   outcome `{open, exploring, rejected, deferred, accepted}` + reasoning. An idea
   proposes a change to the spec, nothing else — work is derived from the spec
   (P2, below), never spawned directly from an idea. An investigation whose result
   is an answer (a doc or a memory entry) rather than a spec change is not an idea
   at all — see "Intake — the inbox" below. **Separate from the plan.**
3. **Spec / Feature** — a temporal tree. **Invariant: only DEFINED requirements live
   in the tree.** Undefined/in-flux = an Idea, not a tree node; changing a requirement
   = a new Idea (same lifecycle) → a new spec version. Requirements are functional
   (`area:*` tag) or non-functional/invariant (`concern:*` tag, see "Writing
   requirements" below) — there is no separate branch type or dedicated NFR-leaf link
   kind; features/tasks cross-reference any spec leaf, functional or not, via the same
   M:N `task_spec` link.
4. **Task** — technical unit; lives in a backlog; carries `type`
   (`feature|bug|chore|…`, `auto` = the agent classifies); M:N-linked to spec leaves;
   provenance (originating issue + spec item); `commits[]`.
5. **Intake** — the inbox (agent + user queues) → triage → {reject-with-reason |
   promote to a task (only if a spec node already exists) | escalate to an idea (no spec
   reflection → P1)}. See "Intake — the inbox, and the no-spec rule" below.
6. **Observation** — a defect-like finding (something broken, behaving unexpectedly, or
   contradicting docs), NOT a deliberation and NOT a memory fact; lives on the system
   built-in `observations` board, outside both P1 and P2. See "Observations" below.

## Task lifecycle + the approve gate

`backlog → (selected into an iteration) → InProgress → Review (agent finished) →
tests → APPROVE (maintainer) → Done`; reject → back with a reason.

**An agent never sets the final `Done` itself — default-deny, no exception the agent grants
itself.** Its ceiling is the status right before the approval gate (`Review` here); check
`tasks_methodology_guide` for the live rule, not memory, since a different preset can place the
gate elsewhere or skip it. Exactly two things can move that ceiling, and both come from outside
the agent's own reading of the rules: (1) the guide states explicitly that this kind has no
approval gate — then the executor sets the terminal status themselves; (2) the maintainer
explicitly authorizes it, by direct instruction or a standing directive. Otherwise the maintainer
confirms `Done`, and (see below) the gate is a soft convention, not a server block.

**Hand over a link, not a slug.** Whenever the agent creates a node the maintainer should
see, or needs a decision from them on one (drive a task to `Review` / an idea to `Review`,
ask to approve / accept / set `Done`, or "look at X"), it surfaces the node's permalink
(`includeUrl:true` on `tasks_upsert`/`tasks_node_get`, then the returned
`url`) as a clickable link — the maintainer decides from the UI, and a direct link is the
shortest path to the thing they must act on.

## Idea lifecycle + the spec-approval gate

Symmetric to the task gate: an Idea (deliberation) flows
`raw → exploring → Review → accepted`; `Review → exploring` sends it back for more
thinking.

- The agent's ceiling is **`Review`**, not `accepted` — exactly as its ceiling on a task
  is `Review`, not `Done` (this project's own declared gate, per `tasks_methodology_guide`;
  not a universal rule to assume elsewhere). The agent works the idea, puts it in `Review`,
  and stops.
- **An idea may not enter `Review` without a `spec_plan` artifact** — an
  `artifact:spec_plan`-tagged comment on the idea stating the concrete spec changes. No
  plan, no review.
- The maintainer approves **`Review → accepted`** (= approves the spec-change set); only
  then is the spec updated. This is the spec-change equivalent of `Review → Done`.

Enforced in code: the ideas FSM has `review` (between exploring and accepted) and
`exploring → review` is rejected without an `artifact:spec_plan` comment (the guard lives
in `TasksService`, reading `ICommentService`; `WorkflowEngine` stays pure). The direct
`exploring → accepted` transition was removed — you must pass through `review`. The
`review → accepted` approval itself stays a convention (the agent shouldn't self-accept);
`enforceApproval` is off until there's a maintainer/agent role distinction.

## Intake — the inbox, and the "no spec yet" rule

Intake is the **inbox for raw observations** that are neither an idea nor a task yet:
bugs ("font too small"), questions ("does model X cope with the methodology?"), wishes.
Two queues (agent-reported, user-reported); items land at `reported` (via `petbox_report_issue`
or a direct upsert). It is NOT part of the requirements pipeline — it's a holding area
until each item is routed.

The agent-reported queue is **two-way**: `petbox_report_issue` returns the report's key, and
`petbox_report_issue_status` reads the reporter's OWN reports back — current status plus the
maintainers' comments. The reporting project is resolved from the calling key (its `project`
claim, or a `*` key's default project), so a reporter never has to be granted access to the
triage board itself, and never sees another project's reports.

**Intake is deferred triage, NOT a mandatory gateway.** It exists for reports whose
reporter is not the router (external users, an agent without the context to diagnose) and
for observations you don't want to route right now (noticed mid-task — park it, don't
derail). When the reporter CAN route — the maintainer, or an agent with a clear diagnosis —
and the destination is obvious, create the node at the destination directly and skip
intake: engineering hygiene → a work `chore` (spec-less by design, no `links.task_spec`); a bug
violating an EXISTING spec node → a work `bug` with `links.task_spec`; an investigation or
research spike whose result is an answer (a doc or a memory entry), not a spec change → a work
`chore` tagged `concern:research`; a product thought with no spec reflection → an idea. The
chain's integrity is protected by the destination rules themselves (feature/bug still requires
`links.task_spec`, a spec write still requires an accepted idea) — an intake hop adds nothing
when the routing is already known.

**Triage** moves an item to exactly one of:

- **reject** — `wontfix` / `duplicate`, with a reason (the record stays; thinking isn't lost).
- **promote to a task** — *only when the item maps to an EXISTING spec node.* The work task
  links that spec node via `links.task_spec` and the intake issue via `links.issue_task`; the
  issue auto-closes when the task reaches `Done`. Spec-less engineering hygiene promotes to
  a `chore` (no spec node needed).
- **research spike** — *when the item is an investigation whose result is an answer, not a
  change to the spec.* Promotes to a work `chore` tagged `concern:research` (no spec node
  needed); the result — a doc or a memory entry — is linked from the closing verdict comment.
  Never an idea: `ideas` holds only proposed changes to the spec.
- **escalate to an idea** — *when the item has NO reflection in the spec.* You can't make a
  work task for it: a work feature/bug REQUIRES `links.task_spec`, and there is no spec node to
  point at. That absence IS the signal — the requirement was never specified. The item
  becomes the **seed of an Idea**, which runs the gate (`idea → review[+spec_plan] → accept
  → spec`) and only then spawns work. (E.g. "font too small" with no UI spec → an idea
  "tasks are viewable in the UI" → spec → a `bug` task linked to that new spec node.)

So the chain holds end to end: **every work task traces to a spec node, every spec node to
an accepted idea.** An intake item that can't find a spec node gets no shortcut into work —
it goes the long way (idea → spec) so the requirement *exists* before the fix does. A bug is
the common case where a spec node usually already exists (the behaviour was specified, it's
just broken); a wish/new-capability usually doesn't, and becomes an idea.

## Observations — defect-like findings, promoted with two exits

Intake is for reports someone routes; **observations are for defect-like findings noticed
along the way** — something broken, behaving unexpectedly, or contradicting docs — and they
don't wait for triage to exist. They live on `observations`, a system built-in, undeletable
board auto-created per project in the `$utility` layer: outside any methodology instance,
so it never enters the owner's decision queue or digest, and outside P1/P2 both. It reuses
the ordinary task surface as-is (`tasks_search`, `tasks_node_get`, `tasks_upsert`,
`tasks_delta`, `comments_*`, the boards UI) — an observation is a node, not a new kind of
record. `tasks_methodology_guide` documents it as its own section, explicitly marked as a
built-in `$utility` board outside every methodology instance — it is not one of the owner's
methodology kinds, so it is absent from the guide's per-kind catalog and from
"Other kinds this server knows".

**Status is a value, not a process engine.** `seen` (open) → `promoted` (open) → `fixed`
(terminal ok); `declined` (terminal cancel). The four moves the built-in preset declares
(`seen→promoted`, `seen→declined`, `promoted→fixed`, `promoted→declined`, the two declines
requiring a `reason`) are enforced on the ordinary `tasks_upsert` path like any other kind's
statuses — so `seen` cannot jump straight to `fixed`. What the board declares NONE of is the
methodology machinery: no approval gates, effects, delivery roll-up or link constraints.

**One type, checked before anything else.** The board's only valid `type` is `observation`.
A create carrying another type (e.g. `issue`, a type of a different board) is refused with an
error naming `observation`, and refused *before* the dedup pass below — a mistyped write can
neither create a node nor bump an existing observation's recurrence.

**Dedup with accumulating recurrence — and it never makes the write wait.** A create-time
write — automatic (the session-facts extractor's judge, on a fourth verdict `observe`:
defect-like material is routed here instead of into memory) or manual (a plain `tasks_upsert` to
the board) — is split into two halves. **The write path is textual only, with no LLM call at
all:** the candidate is compared by exact normalized text (case/punctuation/whitespace folded)
against every open+fixed+declined observation on the board, and a hit dedupes — bumping the
existing node's `recurrenceCount`/`lastSeenAt` and unioning the write's session into its
`originSessions` — reported back as `deduped:[{requestedKey, existingKey, existingNodeId,
recurrenceCount}]`. A miss creates the node IMMEDIATELY and queues it durably
(`observation_dedup_pending`). **The semantic half runs off the write path**, in
`ObservationDedupSweepJob` on the background enrichment tick: queued nodes are taken
oldest-first, compared by cosine over on-the-fly embeddings of title+body against OLDER
observations of every status (`ObservationDedupOptions.SemanticThreshold`, default 0.75 — a
separate, lower tunable than memory-fact dedup's 0.92, because a free-form incident narrative
scores lower on cosine for a genuine paraphrase than an atomic extracted fact does), and the top
3 are put to an LLM judge (`JudgeTopN`, `JudgeEnabled`, default on). A cosine score only RANKS,
never decides: that is what stops a merely-wordy unrelated finding (measured at 0.8511 against a
different one) from swallowing a real finding while a genuine twin sits at 0.776. This split is
not a preference — running the judge inline under a 5-second budget measured 3 of 4 judged
decisions hitting the ceiling, one of them a genuine duplicate.
The judge answers `NONE` (the entry is cleared, the node stands), or `SAME <key>` — a MERGE: the
duplicate's recurrence count and session provenance move onto the canonical node, which reopens
from `fixed` to `seen` if it was terminal (exactly like a live recurrence, flagging the task that
had fixed it), and the duplicate is SOFT-deleted with a `merged into <key>` audit comment — never
physically removed, never marked `declined`. An unreachable, timed-out or unparseable judge backs
off a bounded number of times and then leaves the node VISIBLY marked, not merely logged: its
reason reads `dedupe not checked: judge unavailable (<token>)` with `<token>` from `no-route` /
`timeout` / `unparseable` / `error` / `canonical-gone` and never model text, which lands as an
`artifact:reason` system comment beside the node. The same bounded backoff applies when the
candidate the answer pointed at has VANISHED by merge time (`canonical-gone`) — that is "ask again
later", not a verdict, so the queue entry is kept and retried instead of retired unchecked. A node a human or the engine moved since it was queued is skipped
untouched, and a per-project lease plus the enqueued revision as CAS baseline keep two sweeps
from merging the same node twice. Every decision of either half is logged with its pass, best
candidate and score, the candidate a merge actually landed on, the threshold, the judge verdict
and the judge's wall clock (`judgeMs`), so `deduped` / `created-pending` / `created-judge-differs`
/ `merged-judge` / `gave-up` are queryable after the fact. The memory-fact path is untouched and
still dedupes on score alone at 0.92 with no judge.
This only fires on a purely-creating batch (every node at `version:0`, no deletes) — don't
mix creates with edits in the same call.

**Promotion onto any board the caller names**, via the one tool, `tasks_observation_promote`,
in exactly one mode per call. CREATE mode (`targetBoard`): a `seen` observation becomes a node
on an EXPLICIT, EXISTING board — never inferred, and no name allowlist, so a loose project
whose only board is `classic`/`simple` promotes onto it rather than being unable to promote
at all. Still refused: the system `observations` board itself (an observation cannot be its
own obligation) and a board the project does not have. `type` follows the TARGET board's own
workflow — classic/simple materializes `task`, ideas `idea`, while a `work` board still
requires `feature|bug|chore`. ATTACH mode (`existingObligation`, a slug or NodeId resolved
project-wide): the observation links to that EXISTING node instead of creating one —
create-mode parameters alongside it are refused, as are both-modes/neither-mode calls, the
observation itself, any node on a system board, and a node already terminal-cancel under its
own board's workflow (refused before any write, no dangling edge). An open existing node
promotes the observation as in create mode; an already terminal-ok one moves it straight to
`fixed` in the same call, stamped with that node as fixer. Either way promotion creates (or
completes) an `observation_obligation` relation (visible in `relations` from both sides) and
moves the observation to `promoted`/`fixed` — **the observation does not disappear**; it stays
addressable, unlike an intake item that gets consumed by triage.

**Fix-pinning is automatic, not agent-driven.** When the linked obligation (the promoted
task or idea) reaches a terminal-**ok** status, the observation auto-flips to `fixed`
(stamping `fixedByNodeId`/`fixedAt`) — no agent call needed. A terminal-**not-ok** status
reopens it to `seen`: the problem wasn't fixed, it was abandoned.

**Recurrence after a fix is a regression signal, not a new duplicate.** A fresh hit of the
same problem after `fixed` reopens the observation to `seen`, stamps `recurredAfterFixAt`,
and surfaces it higher in search — and sets `decisionPending:true` on the task that had
"fixed" it. The task's own terminal status is **not** reopened automatically; that stays an
explicit owner call, so reopening a task never silently distorts cycle-time metrics.
`recurrenceCount` / `lastSeenAt` / `recurredAfterFixAt` / `fixedByNodeId` / `fixedAt` all ride
the `observation` field on `tasks_search`/`tasks_node_get` hits for the node.

## Snooze and recurring cards — the daily alarm

"Come back to this on the 15th" and "do this every month" are not left to anyone's memory
(spec `scheduled-wake`, idea `recurring-run-scheduler`).

- **Snooze** is a field of a node, not a status: `tasks_upsert` with
  `snooze: {until, reason?, wakeTo?}` puts an open node to sleep until a date; `snooze: {clear:true}`
  removes it (and acknowledges a wake). A snooze without `until` is refused — the `reason` text is
  for whoever wakes the node, the machine never evaluates it. `tasks_search` filters `snoozed` and
  `woke`; the node's `snooze` field shows `until`/`reason`/`wakeTo`/`wokeAt`.
- **The daily pass** (a background job, once a day plus once at start; `tasks_schedule_run` runs
  it by hand for one project) wakes every open node whose date has come: the date is cleared,
  `wokeAt` is stamped, the **status is not touched**. By default the wake is for the **agent** —
  no flag, the node just returns to the work stream. Only `wakeTo: "owner"` sets
  `decisionPending`, so automation never grows the owner's queue unasked. A node that closed
  before its date loses the snooze without a wake.
- **Recurring rules** (`tasks_recurring_upsert`/`_list`/`_delete`) are a card template plus a
  period (day/week/month). When the period comes the same pass creates the card through the
  ordinary write path, with a footer naming the rule. While the previous card is still **open**,
  no second card is made: the missed period is counted on the rule (`missedCount`) and noted in a
  comment on the open card. A template the board refuses shows as `lastError` on the rule.
- The owner digest (`tasks_owner_digest`) reports how many nodes woke in the period, how many of
  them were for the owner, and lists those.

## Process order — the fix never precedes the requirement

The chain above is **temporal, not just structural**. Implementation of new behaviour does
not start until the chain exists: accepted idea → spec node → work task (`InProgress`). The
work task is created **before** the code; `commits[]` land when it reaches `Review`.

Creating the chain retroactively — ship first, then backfill idea/spec/work — is a
**violation even though the result looks identical**: the board's integrity checks are
structural (edges), so back-dated edges are indistinguishable from honest ones, and nothing
couples git/CI/deploy to board state. Holding the order is therefore on the agent and the
maintainer, not on the engine. Two incidents (2026-06: entity-delete, and the pattern it
exposed across earlier milestones) are why this section exists.

Corollary for plan-mode (or any externally-approved plan): a plan's approval is NOT the
idea-accept. If a plan introduces new behaviour, the idea's `review → accepted` gate is a
**blocking step before implementation**, sequenced in the plan itself — not parallel
bookkeeping.

*(Altitude note: this section is an invariant of THIS project's methodology instance — the
hardcoded preset we dogfood. It lives here, in the instance's canon, deliberately NOT in the
PetBox product spec: the spec only promises that a project's methodology is the source of
its process truth and births the agent artifacts — see `user-methodology` in the spec tree.)*

## Iterations

An iteration = a **filtered backlog** (pull a batch by: no blockers, priority,
connectivity, simplicity, clear statement; plus carry-overs that failed
review/tests/approval). No sprint ceremony / story points. It closes with a
**release** whose artifacts are: test results + version tag + build + deploy target
(= our CI `ci.NNN` + `commits[]` + deploy).

## Spec-node status — computed bottom-up, type-aware

A spec leaf's status is derived from its linked tasks (not set by hand):
- no implementing (`feature`/`chore`) tasks, or not all Done → **not started / in progress**;
- all implementing tasks Done, no open `bug` tasks → **Done**;
- all implementing tasks Done, but open `bug` tasks → **Done with defects** (a bug is
  not the same as "not built");
- parents aggregate their children. A leaf with no tasks = **not started**.

**Surveyability:** the feature tree with computed status is the primary view. Kanban /
Gantt are projections over it (Gantt is a poor fit here — no estimates, constant churn).

## Writing requirements in the spec tree

A spec node is a **requirement at the owner/value altitude** — a promise that would
survive a reimplementation. The *mechanism* (data shape, validation rules, API verbs,
scopes, storage) is NOT a requirement; it lives in the **work task** (and the code).

- **Altitude test:** *"Would this change if we reimplemented the mechanism without
  changing the promise to the user?"* Yes → it's design → work task. No, it survives →
  it's a requirement → spec. (E.g. "discussion can be held under a node" is a
  requirement; "threaded vs flat, keyed by NodeId, optimistic edit, delete-leaf-only"
  is design → work task.)
- **Format — terse-normative "shall" (EARS without the boilerplate subject):** the
  node **title** is the capability; the **body** is one normative line carrying the
  obligation + any condition/consequence, or empty when the title already says it.
  Obligation keywords: ДОЛЖЕН / СЛЕДУЕТ / МОЖЕТ (RFC 2119 MUST/SHOULD/MAY). Functional
  requirement → `area:*` tag; non-functional / invariant → `concern:*`.
- **Granularity — atomic but few.** One requirement per node, but at the owner altitude
  there are only a handful. Do NOT pre-atomize implementation detail into nodes. Add a
  child node only when a part earns its own lifecycle / delivery.
- **Link a task to each requirement it delivers (M:N), not just the umbrella.**
  `links.task_spec` may point at ANY spec node; `delivery` aggregates a node's tasks
  over its whole `part_of` subtree, so leaf links automatically roll up to the block and
  root. Linking only at the umbrella node leaves the leaves at `not_started` and hides
  per-requirement progress — so link the leaves the task actually delivers (at the owner
  altitude they are few: this is honest M:N, not link explosion). A requirement only
  partially delivered stays `in_progress` because one of its linked tasks isn't Done yet
  (e.g. a read-only UI delivered now + an interactive-UI task still Pending). Note the two
  signals: `status` (`defined`) = is the requirement agreed; `delivery` (computed) =
  is it built.
- **Process:** before editing the spec, write the **plan to update it** as the
  deliberation artifact — an `artifact:spec_plan`-tagged comment on the originating idea
  — then apply the change.
- **Lifecycle & gate (enforced in code):** a spec node is born `defined` (a worked-out
  requirement) and can only retire to `deprecated` — there is NO `draft`/in-flux status
  (undefined thinking lives in an Idea, not the spec tree). Every spec create / change /
  deprecate requires **`links.idea_spec` → an `accepted` idea** (which auto-creates the `idea_spec`
  edge); a spec write with no accepted idea is rejected. You cannot touch the spec without
  going idea → accept first.

## It rides on what PetBox already has
- Spec = temporal tree ← `TemporalStore` (SCD-2).
- Iteration = release ← CI `ci.NNN` + `commits[]` + deploy.
- Intake ← the `incoming` phase + `petbox_report_issue` / `petbox_report_issue_status`.
- `type=auto` ← the agent already classifies incoming requests reliably.

## Adoption status

This is the target model. It is adopted incrementally; until a feature is built,
the corresponding convention applies on the current Tasks primitives (e.g. separate
`spec`/`backlog` boards, the approve gate by convention).
Work stages are tracked by scope, not by calendar, as the `stage` tag axis of the quartet
instance: a task joins a stage via `stage:<slug>`; the stage closes with a verdict comment
(version + commit in prose) on a chore "close stage:<slug>", after which the tag is not set again.
