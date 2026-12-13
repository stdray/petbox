---
name: petbox-profile-adoption
description: >-
  Walk the owner through choosing an atom profile — which kit roles, skills, protocol mode and
  delivery components to adopt, with a preview of what each atom costs and where it lands.
  Use when the owner asks to slim down, customize or share what petbox-wire delivers, mentions
  atoms/profiles/catalogs/overlay, or wants a reviewed subset instead of the full kit. This
  skill only SELECTS and VALIDATES a profile; the mechanisms it drives are `profile save/show`,
  `doctor --profile`, `apply --profile --dry-run` and (on the owner's explicit confirm) a real
  `apply --profile`.
# petbox: managed
petbox-digest: manual
---

# Profile adoption: preview, choose, validate, then apply

An ATOM is one selectable unit of what the kit delivers: a role, a skill, a chain definition,
a model binding, the protocol injection path, a delivery component, or the MCP registration.
An atom PROFILE (`~/.petbox/profiles/<name>.json`) is a named selection of atoms plus binding
preferences. Your job in this skill is to walk the owner through that selection with a preview
BEFORE anything is saved or applied — never to apply first and explain after.

## 1. Inventory — what exists on this machine

Run the read-only commands and work from their output, not from memory:

```
npx petbox-wire profile list
npx petbox-wire doctor
```

`profile list` shows the saved atom profiles (and, separately, the roles.json MODEL-binding
profiles — a different concept: those are model sets switched by `profile use`; do not confuse
the two when you talk to the owner). `doctor` prints the delivery-component registry with the
honest token prices for roles / skills / protocol (per harness: claude-code pays its
session-start banner budget, opencode pays the protocol per request) / mcp / gitignore. Those
printed prices are the ONLY prices you may quote — if a number is not in doctor's output, say
it is unmeasured instead of estimating one.

Atom sources, lowest precedence first: the bundled kit (always present) < a public catalog
(`$PETBOX_CATALOG_DIR`, default `~/.petbox/catalogs/public`) < a private overlay
(`$PETBOX_OVERLAY_DIR`, default `~/.petbox/overlay`) < local atoms (`$PETBOX_ATOMS_DIR`,
default `~/.petbox/atoms`) plus the machine's own `~/.petbox/roles.json` bindings. An ABSENT
layer directory has no opinion and is normal on a fresh machine. A PRESENT but broken layer
(unreadable/invalid `atoms.json`) fails loudly by design — if a command reports one, show the
owner the exact path named and offer the two honest remedies (fix the file, or remove the
directory); never suggest working around it.

## 2. Preview — show the owner what each choice means

Get a resolution report for the candidate selection:

```
npx petbox-wire profile save <candidate-name> --no-bindings   # draft only, nothing delivered
npx petbox-wire profile show <candidate-name>
npx petbox-wire doctor --profile <candidate-name>
```

Present a short table per atom the owner is deciding about: **what** it is, **price** (doctor's
printed estimate, quoted), **where it lands** (roles → per-harness agent files under
`.claude/agents` / `.opencode/agent` or the user profiles; skills → `.claude/skills/<name>/`;
protocol → the global hooks/plugin injection path; mcp → `.mcp.json` + `.opencode/opencode.json`;
gitignore → the managed block in `.gitignore`), and **resolution** (`resolved` from the kit,
`substituted` by a catalog/overlay/local atom — name the source and version from the report —
or missing). Call out the three phase boundaries explicitly when they are relevant:

- `protocol: "pointer-only"` is RESERVED: recorded in the manifest as intent, delivered as
  not-delivered (same as `off`) today. `full` delivers the real injection path; there is no
  cheap pointer-only path yet, and nobody should promise one.
- Catalog atom PAYLOADS are recorded and resolved, but phase-4 delivery still renders from the
  kit's definition/templates. A profile naming an atom that exists only in a catalog is
  refused as missing-required ("not renderable") — surface that, don't paper over it.
- `chain:` atoms and `chain:` binding preferences resolve as data; chain EXECUTION is a later
  phase. A chain preference is recorded, never applied as a model.

## 3. Offer the choice — whole, subset, or overrides

Put the decision to the owner explicitly; the three shapes are:

1. **Whole** — the default profile: every kit role and skill, protocol `full`, delivery
   `roles,skills,gitignore`, mcp on. Equivalent to a plain `apply` today.
2. **Subset** — `profile save <name> --roles a,b --skills x,y [--protocol off] [--no-bindings]`.
   Dropping a role the owner still activates via spawn references will warn at apply time;
   mention it when the preview shows it.
3. **Overrides** — edit the saved manifest's `overrides` (`"<kind>:<id>"` → payload patch).
   Overrides merge at the REGISTRY level (what `profile show` reports); they do not change
   rendered files in this phase. Say so plainly if the owner expects a rendering change.

Binding preferences (`bindings: {"<role>@<harness>": "<model>"}`) need their own explicit
moment: `profile show`/`apply` REPORT divergences from `~/.petbox/roles.json` with the exact
`petbox-wire model set …` command that would adopt each one — apply NEVER writes roles.json
from a profile. If the owner wants a preference adopted, run (or hand them) that `model set`
command as its own step; never edit roles.json by hand and never describe a profile save as
having changed bindings. Note `profile save` snapshots the CURRENT roles.json bindings into
the profile as preferences by default — that snapshot is a photograph, not a sync.

## 4. Save — locally, or into the overlay for sharing

```
npx petbox-wire profile save <name> [--roles …] [--skills …] [--protocol …]
```

This writes `~/.petbox/profiles/<name>.json`. If the owner keeps a shared overlay
(`$PETBOX_OVERLAY_DIR` set, or `~/.petbox/overlay` in use), offer to also place the profile
there so other machines with the same overlay see it:

```
npx petbox-wire profile export <name> > "<overlay-dir>/profiles/<name>.json"
```

Load precedence is local profile first, then the overlay's copy — a broken local file is loud,
never silently replaced by the overlay's. Ask before writing into the overlay; it may be a
shared/team directory.

## 5. Validate — doctor and a dry run, in that order

```
npx petbox-wire doctor --profile <name>
npx petbox-wire apply --profile <name> --dry-run
```

Read the reports back to the owner: every `missing-required` atom refuses the real apply
(fix the profile or supply the atom in a catalog layer — do not just retry), every
`missing-optional` atom is a warning where a transitive dependency is absent and delivery
continues degraded. Binding-preference divergences print with their `model set` hints; if the
owner adopted none of them, say explicitly that the apply ran on roles.json's bindings.

## 6. Apply — only on the owner's word

```
npx petbox-wire apply --profile <name>
```

No other step in this skill writes project files. If the owner declines or defers, the saved
profile and the dry-run report are the deliverable — stop there. After a real apply, summarize
from the apply output itself: which components were gated in, what the resolution report said,
and any binding preferences left unadopted (with their `model set` commands, if they still
want them).
