---
name: petbox-agent-factory
description: On-demand compile of per-harness agent artifacts from portable PetBox definitions + local role→model bindings. Use after role/profile changes — not every session; never invent models; never put this procedure into canon. Owner-triggered: it applies when the owner names it directly or explicitly asks for this process — the model may call it then, but the trigger is that explicit request, never an automatic routine.
# petbox: managed
petbox-digest: manual
---

# Agent factory (on-demand skill)

Factory is an **on-demand skill**, not session canon. Run it when definitions or local
bindings change; do **not** re-run every session and do **not** paste this procedure into
hooks, protocol, or memory canon.

## Axis

| What | Where |
| --- | --- |
| Portable definition | Files, laid over each other lowest first: `base` (the kit's own `default-agents.json`, always present) < `user` (`~/.petbox/agents/`) < `project` (`<root>/.petbox/agents/`) — roles/capabilities, **no models**. Never fetched from a server. |
| Local binding | `~/.petbox/roles.json` (owner = `$HOME`) — profile → role → **model**, plus who set it (`origin`) and which provider serves it |
| Compiled artifacts | Per-harness agent files written by `apply` |

Never invent a model id. If a role has no binding, leave model unset and report it.
Owner axis is `$HOME`; definitions are portable across machines, models are not.

## Procedure

1. See what the definition currently IS, and which layer said what:
   ```bash
   npx petbox-wire layers
   ```
   Prints every layer in play, what each did to the roster (added / patched a field / tombstoned
   a role / replaced the roster), and, per role and field, which layer supplied it. To CHANGE a
   role, edit a layer — `~/.petbox/agents/` for a machine-wide change, `<root>/.petbox/agents/`
   for one project — never a generated agent file. A layer holds `layer.json` (its name and
   `"mode": "overlay" | "replace"`) plus `petbox-<slug>.json` (add a role, or patch just the
   fields it names), `petbox-<slug>.md` (replace its prose), `petbox-<slug>.append.md` (add a
   section attributed to that layer) and `{"slug": "...", "removed": true}` (tombstone).
   Exit **3** here means the command could not compare anything — read it, it says which.
2. Inspect / switch / set local binding as needed:
   ```bash
   npx petbox-wire roles
   npx petbox-wire profile use <name>
   npx petbox-wire model set <role> <model> --agent <id> [--profile <name>]   # --agent is REQUIRED (or --all-agents); there is no default agent
   npx petbox-wire model unset <role> --agent <id> [--profile <name>]   # --agent is REQUIRED (or --all-agents)
   ```
   `model set` is the ONLY command-line way to write a binding — validated against the target
   harness's model-id policy (harness-models.ts) so a foreign-harness id (e.g. a droid `custom:*`
   id landing in the claude-code block) is refused, not silently written. For claude-code, name a
   TIER ALIAS (`sonnet|opus|haiku|fable|inherit`), never a concrete id — see "Never invent a
   model id" below.
3. Gate:
   ```bash
   npx petbox-wire doctor
   ```
   Doctor reports truthfulness violations (role + capability + harness). Exit 3 on a violation — fix before apply.
4. Materialize:
   ```bash
   npx petbox-wire apply --harness <list>   # REQUIRED (no default harness set); add --force when pi is named
   ```
   Apply writes per-harness agent files from the definition + local binding; `model:` only when bound. Any harness violation blocks all writes.

## Do not confuse with `update`

| Command | Effect |
| --- | --- |
| `npx petbox-wire apply --harness <list>` | Compile per-harness agent artifacts from definition + binding (`--harness` required; pi delivery needs `--force`) |
| `npx petbox-wire update` | Refresh only the stable kit under `~/.petbox/wire/` (hooks/scripts/templates) |

`update` does **not** rebuild agent artifacts. After a kit-text change that includes this
skill template, re-run a **full wire** to reinstall skill files into the project.

## Boundaries

- Factory procedure stays in this skill — not in `protocol.ts`, SessionStart canon, or AGENTS.md.
- Portable defs ship without models; local `roles.json` is the only model source.
- Prefer reporting missing bindings over inventing them.
- Bind with `model set`, never by editing `roles.json` by hand: the command records the binding as YOURS, and the kit then never rewrites it when its own defaults change.
- Not canon; on-demand only.
