---
name: petbox-profile-adoption
description: >-
  Walk the owner through choosing an atom profile — which kit roles, skills, protocol mode and
  delivery components to adopt, with a preview of what each atom costs and where it lands.
  Use when the owner asks to slim down, customize or share what petbox-wire delivers, mentions
  atoms/profiles/catalogs/overlay, wants a reviewed subset instead of the full kit, or says
  in plain words «let's set up a profile, what do we actually have» on a machine where PetBox is
  already wired but no profiles exist yet (the guided main flow, §0). This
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

## 0. Main flow — «let's set up a profile, what do we actually have» (guided, owner confirms in plain words)

The owner does **not** memorize commands in this flow — you run them. The owner only answers
proposals in ordinary words («давай», «не надо», «а что это даст?»). Before EVERY mutating
step below (anything that writes a file, a binding, a catalog, or a remote), state what you
are about to do and get the owner's explicit confirm; read-only inventory needs no confirm.
Never ask the owner to type a petbox-wire flag or a `model set` command — those are your
tool, not their homework.
Delivery commands (`wire`, `apply`, `profile apply`) now REQUIRE an explicit `--harness <list>`
— a profile alone does not choose a harness — and naming `pi` for roles/skills delivery requires
`--force` (the pi author-config confirmation); say both plainly when you propose a delivery step. On a clean machine (project already wired, no profiles yet) walk
these three phases in order; §1–§7 below are the reference mechanics each phase uses.

**Refresh the catalogs BEFORE any profile inventory — always.** A pulled catalog is only a
cache of its last pull, so a `profile list` taken before refreshing reports the past, not
what this machine can actually adopt now. Before the `profile list` step (§0.1, §1) you
MUST refresh every catalog layer already configured on this machine, using only the
existing `catalog pull`: `npx petbox-wire catalog pull <public-url>` when a public
catalog has been pulled before (layer present as its own git checkout:
`$PETBOX_CATALOG_DIR`, default `~/.petbox/catalogs/public`), and
`npx petbox-wire catalog pull <overlay-url> --overlay` when an overlay is configured
(`$PETBOX_OVERLAY_DIR`, default `~/.petbox/overlay`) — `<public-url>`/`<overlay-url>` is
each layer's already-configured source (that checkout's origin), never a URL you invent
or re-derive. Pull is idempotent (fast-forward only; a dirty cache is refused, never
overwritten) and prints the validated atom count and `HEAD <short>` — quote that HEAD,
do not re-measure it. Only after the refresh(es) run `profile list`. The owner's request
to start this flow (or a refresh trigger, below) IS the confirm for this refresh pull:
announce it in one line, but do not bundle it into another proposal's confirm (§0.2). If
a refresh pull refuses (dirty tree, broken catalog), report the exact path and reason
and treat that layer as the present-but-broken case in §0.1 — never inventory around it
silently. If a catalog has NEVER been pulled (layer absent), there is nothing to
refresh: never invent a source — propose the first pull exactly as §0.2.2 does, with the
owner confirming the exact source.

The trigger phrases «обнови список профилей» («обнови/актуализируй список», «проверь
новые профили», and their plain synonyms) mean exactly this refresh, not a bare re-list:
(1) snapshot `profile list` as the before-baseline, (2) run the configured-layer refresh
pulls above, (3) run `profile list` again, and (4) report briefly what is new — profile
names present after but not before (per source: `local`/`overlay`/`public`), names that
disappeared, and the `HEAD <short>` each pull printed; if nothing changed, say «нового
нет» with those HEADs. Never report a pre-refresh list as current, and never end at the
pulls without the after-list and the delta.

### 0.1 Inventory — show what this machine already has

Run, and present a plain-language summary (counts and names, not raw dumps):

```
npx petbox-wire doctor
npx petbox-wire roles                  # current role→model bindings, per harness/profile
npx petbox-wire roles --list-models    # model ids each harness source can name HERE
# FIRST refresh the catalogs already configured on this machine (§0) — profile list
# taken before the refresh is stale, not an inventory:
npx petbox-wire catalog pull <public-url>            # only if a public catalog was pulled before
npx petbox-wire catalog pull <overlay-url> --overlay # only if an overlay is configured
npx petbox-wire profile list           # local / overlay / public-catalog profiles (AFTER the refresh)
```

- **Bindings**: from `roles`/`doctor` — which role is bound to what on each harness, which
  are unbound, and any chain-binding reports (candidates skipped, with reasons).
- **Models available**: from `roles --list-models` — opencode lists every id this machine's
  configured providers report; claude-code lists only the kit's tier aliases (concrete
  `claude-*` ids are deliberately not enumerated by the kit — say exactly that, never imply
  the aliases are claude-code's whole catalog). If `~/.petbox/model-aliases.json` exists,
  also read it AS A FILE and fold its aliases into the summary: name, per-harness mapping,
  and any `harnesses`/`free` marks (a `free` alias marked `harnesses: ["opencode"]` exists
  only inside opencode — surface it as such).
- **Catalogs already pulled**: the refresh pulls above (quote each printed `HEAD`), then
  `profile list` labels (`local`/`overlay`/`public`) plus the
  layer directories themselves (`$PETBOX_CATALOG_DIR` default `~/.petbox/catalogs/public`,
  `$PETBOX_OVERLAY_DIR` default `~/.petbox/overlay`): present = pulled (name its
  `profiles/` examples and skill count from `profile show`), absent = no opinion, normal on
  a clean machine. A present-but-broken layer fails loudly — show the path, offer fix/remove.
- **Skills already on disk**: list `<project>/.claude/skills/*/SKILL.md` (the one root both
  harnesses discover through) and mark each as "delivered by the kit" vs "not a kit skill"
  (the latter are candidates for §0.2's overlay proposal).

Close the inventory with the honest gaps: unbound roles, harnesses with no models listed
(source unavailable ≠ no models — quote the reason `roles --list-models` printed), chains
whose candidates all skip, and "no profiles exist yet".

### 0.2 Proposals — each one confirmed before you act

Offer these as separate, plain-word proposals (skip any the inventory shows is already
done; never bundle two writes into one confirm):

1. **Create fallback chains from the available models.** From §0.1's model/alias inventory,
   propose per role a `chain:<id>` whose candidates are the aliases/models that actually
   resolve on the target harness — including `free` opencode-only aliases when the target
   is opencode (marked `harnesses: ["opencode"]` they stay out of claude-code resolves).
   Order is the owner's stated preference, not your tariff guess: if they have none, propose
   the current binding first and the rest after, and say so. To create one you use only
   existing mechanisms, each shown to the owner before running: alias entries in
   `~/.petbox/model-aliases.json`, a chain atom in a catalog layer the machine already reads
   (local atoms / overlay / public — an absent layer is created only with confirm), then
   `npx petbox-wire model set <role> chain:<id> --agent <harness>` as its own confirmed step.
   There is no `chain create` command — do not imply one. Afterwards `doctor` re-resolves
   the chain and reports skipped candidates by name. (Retargeting an existing profile's
   chains instead is §7's derive flow.)
2. **Take skills from the petbox-atoms catalog.** If the public catalog is not pulled yet,
   propose `npx petbox-wire catalog pull <source>` (`<source>` = the petbox-atoms git URL
   or a local clone path — confirm the exact source with the owner; the pull validates the
   catalog before activating it). Then list what arrived (`profile list` + the catalog's
   skill names from `profile show`/the pulled tree) and let the owner pick skills in words.
   Chosen catalog skills join the profile by ADDING their ids to the saved manifest's
   `atoms.skills` (a confirmed manifest edit — `profile save --skills` accepts kit skill
   ids only), then §5 validation (`doctor --profile` + dry-run) proves they materialize.
3. **Create a private overlay repo and publish the profile there.** Check first
   (`gh auth status`, run as your own tool step): if `gh` is missing or not logged in, say
   that plainly, offer the manual alternative (owner creates the repo, gives you its URL),
   and move on — never fake a created repo. If logged in: propose
   `gh repo create <name> --private` with the exact name shown; on confirm, create it, then
   lay it out as a catalog (profile via `npx petbox-wire profile export <name> >
   "<overlay>/profiles/<name>.json"`; skills under `skills/<id>/` with the catalog's
   `atoms.json` index — generated by that repo's own index script if it ships one, never
   hand-waved), commit and push as separate confirmed steps. Other machines adopt it with
   `npx petbox-wire catalog pull <repo-url> --overlay` (§4's sharing flow, now guided).
4. **Ask where skills should LIVE — an explicit choice, not a default you inherit.**
   Put this question to the owner in plain words as its own proposal, with the three answers
   spelled out (never bundle it into another confirm):
   - **user** (the kit default) — generic skills land ONCE per harness in the HOME surfaces
     (`~/.claude/skills/`, `~/.config/opencode/skills/`, `~/.pi/agent/skills/`); every project
     the owner wires on this machine sees them, and no project tree carries copies. Best when
     the owner works across many repos with the same harnesses.
   - **project** — skills land only in THIS repository (`<project>/.claude/skills/`, pi:
     `<project>/.pi/skills/`); another checkout does not get them until it is wired/apply'd
     the same way. Best when the skill set is repo-specific or the repo is shared.
   - **both** — HOME surfaces AND the project tree (duplication on purpose, e.g. a project
     that must be self-contained for other machines).
   One honest exception to state in the same breath: skills whose bodies bake this project's
   key (`petbox`, `petbox-methodology`, `petbox-write-economy`, `petbox-node-authoring` —
   the ones whose templates carry a per-project placeholder) ALWAYS stay project-side under every answer above, because
   a HOME copy rendered for project A would silently lie inside project B. `doctor` prints
   the final surface of every skill and marks those PROJECT-SCOPED lines explicitly.
   Record the answer as `atoms.skillsScope` in the saved manifest
   (`profile save <name> --skills-scope <user|project|both>`); a one-run override is
   `apply --skills-scope …`, which never edits the manifest. Show the owner the doctor
   skill-surface lines for the chosen scope before applying.
5. **Rescue the owner's local skills into the overlay.** For each non-kit skill found in
   §0.1 (named individually — never a bulk copy): propose copying its directory into the
   overlay repo's `skills/<id>/`, regenerating the catalog index by that repo's own
   mechanism, and committing/pushing only on confirm. Afterwards the same skill is
   available on other machines/harnesses through `catalog pull … --overlay` + a profile
   that selects it (§0.2.2) — that is the reuse path, and it ends at materialization;
   catalog *roles* stay data-only (§2), so do not promise role delivery from a catalog.

### 0.3 Close

Re-run `doctor` (and `doctor --profile` if a profile was created), and summarize in plain
words: what exists now, which proposals were accepted/declined, and what remains manual
(unlogged `gh`, a catalog source the owner must name, a binding adoption left undecided).
A declined proposal is a finished outcome, not a failure — record it in the summary and stop.

## 1. Inventory — what exists on this machine

Run the read-only commands and work from their output, not from memory:

```
npx petbox-wire profile list
npx petbox-wire doctor
```

`profile list` shows the saved atom profiles (and, separately, the roles.json MODEL-binding
profiles — a different concept: those are model sets switched by `profile use`; do not confuse
the two when you talk to the owner). When the owner asks «покажи список профилей», run
`profile list` and present it as the inventory: every atom profile with its source
(`local` = `~/.petbox/profiles/`, `overlay`, or `public` = a pulled catalog's `profiles/`
example such as petbox-atoms' `full`/`minimal`) and its path, then the roles.json binding
profiles separately. But «покажи список профилей» is a bare listing, while «обнови список
профилей» (and synonyms) is the §0 refresh trigger: snapshot-before, refresh pulls,
list-after, and a short delta report — never present the pre-refresh list as current.
For a one-line summary of any listed profile, run
`npx petbox-wire profile show <name>` and quote its resolution summary — do not summarize a
profile from its filename. `doctor` prints the delivery-component registry with the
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
`.claude/agents` / `.opencode/agent` or the user profiles; skills → HOME surfaces (`~/.claude/skills/<name>/`, `~/.config/opencode/skills/<name>/`, `~/.pi/agent/skills/<name>/`) under `skillsScope=user`, project surfaces (`<project>/.claude/skills/<name>/`) under `project`/`both` — project-scoped placeholder-bearing skills always project-side (doctor prints the final per-skill surfaces);
protocol → the global hooks/plugin injection path; mcp → `.mcp.json` + `.opencode/opencode.json`;
gitignore → the managed block in `.gitignore`), and **resolution** (`resolved` from the kit,
`substituted` by a catalog/overlay/local atom — name the source and version from the report —
or missing). Call out the three phase boundaries explicitly when they are relevant:

- `protocol: "pointer-only"` is RESERVED: recorded in the manifest as intent, delivered as
  not-delivered (same as `off`) today. `full` delivers the real injection path; there is no
  cheap pointer-only path yet, and nobody should promise one.
- Catalog atom PAYLOADS differ by kind. Catalog SKILLS (phase 5) are materialized: a profile
  naming a skill that exists only in a catalog (overlay/public/local) is delivered from that
  catalog payload by `apply --profile`, and the resolution report says so per skill. Catalog
  ROLES are still data-only: a role that exists only in a catalog resolves as data but phase-4
  delivery renders only definition roles, so it is downgraded to missing-required
  ("not renderable") and the apply is refused — surface that, don't paper over it. (A catalog
  atom for a KIT skill id does not replace the kit template; delivery renders the template
  and the report grades the catalog copy as substituted-not-rendered.)
- `chain:` atoms and `chain:` binding preferences resolve through the same machinery apply
  uses: a chain binding renders its first resolved candidate, and on opencode the remaining
  candidates are the runtime fallback list (`~/.petbox/wire-chains/`). Candidates and aliases
  may carry a `harnesses` availability mark — a candidate marked for other harnesses only is
  skipped with a note at resolution, like an unresolved alias. A chain preference in a
  profile is still only a preference: apply never writes roles.json from it (adopt it with
  the printed `model set` command, §3).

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

Skill placement (`atoms.skillsScope`: `user` | `project` | `both`, §0.2.4) is likewise its
own explicit question when the owner is setting a profile up — ask it, record the answer in
the manifest, and quote doctor's per-skill surface lines back. Never silently inherit the
`user` default for an owner who expected project-local skills (or vice versa); the difference
is visible months later as skills appearing — or not — in a fresh checkout.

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
npx petbox-wire apply --profile <name> --harness <list> --dry-run   # --harness required even for a preview; add --force when pi is named
```

Read the reports back to the owner: every `missing-required` atom refuses the real apply
(fix the profile or supply the atom in a catalog layer — do not just retry), every
`missing-optional` atom is a warning where a transitive dependency is absent and delivery
continues degraded. Binding-preference divergences print with their `model set` hints; if the
owner adopted none of them, say explicitly that the apply ran on roles.json's bindings.

## 5a. Primary setup — no profiles yet

If `profile list` shows no atom profiles at all, do not invent a selection from memory:

```
npx petbox-wire profile save <name>            # snapshots the CURRENT roles.json bindings as preferences
npx petbox-wire doctor
```

`profile save` with no subset flags snapshots every kit role/skill plus the current
roles.json bindings (both harnesses) as preferences — a photograph of the machine as wired
today, not a change to it. Then continue at §2 (preview) / §5 (validate). Offer the catalog
example profiles (`profile list` sources labelled `public`) as alternatives only via the
derive flow in §7 — `profile save` always snapshots the local machine, never a catalog file.

## 5b. Migrating from an existing (pre-profile) configuration

When the owner arrives with a working hand-wired setup and wants it captured as a profile:

1. **Back up `roles.json` first** — copy `~/.petbox/roles.json` to a timestamped sibling
   (e.g. `roles.json.pre-adoption-<date>`) and say so. The steps below do not rewrite
   roles.json, but the backup is what makes every later step reversible by hand.
2. **Inventory** (§1): `profile list` + `doctor`, read back to the owner.
3. **Snapshot**: `npx petbox-wire profile save <name>` — the profile now records the current
   selection and binding preferences.
4. **Validate the snapshot** (§5): `doctor --profile <name>`, then
   `apply --profile <name> --dry-run`. The dry run must show the same bindings `doctor`
   reports from roles.json; if a binding preference in the snapshot diverges, that is the
   snapshot being *stale*, not a license to edit roles.json — re-save or adopt via `model set`.
5. **Re-wire** only on the owner's word (§6): `apply --profile <name>`. A plain `apply`
   afterwards is equivalent for delivery; the profile's value is the recorded selection.

## 6. Apply — only on the owner's word

```
npx petbox-wire apply --profile <name> --harness <list>   # --harness is required, --profile alone does not satisfy it; add --force when pi is named
```

No other step in this skill writes project files. If the owner declines or defers, the saved
profile and the dry-run report are the deliverable — stop there. After a real apply, summarize
from the apply output itself: which components were gated in, what the resolution report said,
and any binding preferences left unadopted (with their `model set` commands, if they still
want them).

## 7. Derive a profile for another harness — «на основе профиля X создадим профиль X-opencode»

When the owner wants a variant of an existing profile retargeted at one harness (the common
case: a claude-code profile, or a catalog example, re-derived for opencode — whose free-model
catalogs differ, and some of whose free models exist only inside the opencode harness):

```
npx petbox-wire profile derive <source> <new-name> --harness <harness>
```

Deriving only rewrites the manifest; DELIVERING a derived pi profile (`apply`/`wire` with
`--harness pi`) additionally needs `--force` — the pi author-config gate (see §0).

`<source>` may be a local profile, an overlay profile, or a catalog example profile
(`<public-catalog>/profiles/<name>.json` — see `profile list` for exact names/sources).
Derive saves a LOCAL manifest only (`~/.petbox/profiles/<new-name>.json`); it never writes
the overlay or a catalog, and it refuses to overwrite an existing local profile. Read its
report back to the owner line by line:

- **bindings** — rewritten to `<role>@<harness>` from roles.json where a binding exists;
  otherwise the previous preference is kept only when valid for the target harness, and
  every dropped binding is named with its reason (never silently dropped). Derive never
  changes roles.json — bindings stay preferences, adopted later via `model set` (§3).
- **chains** — unchanged by default. The report lists *extension candidates*: aliases
  marked available only for the target harness (`harnesses: [<harness>]` in
  `~/.petbox/model-aliases.json`) that are absent from a referenced chain.

Then put the extension proposal to the owner explicitly, quoting the candidate aliases from
the report (including any marked `free`). Only if the owner agrees:

1. Remove the just-created local manifest (derive printed its exact path; it is the file
   this flow just created — derive refuses to overwrite it, so a second run to the same
   name needs it gone first). Remove nothing else.
2. Re-run the identical command with `--extend-chains`. Target-only candidates are appended
   to each referenced chain (thinking copied from the same alias in another chain when
   known), other-harness-only candidates are dropped, and every append/drop is reported;
   the result is recorded in the manifest's `overrides["chain:<id>"]`.
3. Validate the derived profile exactly as §5: `doctor --profile <new-name>`, then
   `apply --profile <new-name> --dry-run` — the extended candidates are what resolution
   reports for the active profile; no real apply without the owner's word (§6).

If the owner declines the extension, the default derived profile (chains unchanged) is the
deliverable — say so, and stop. Note that a chain extension only takes effect when the
active profile is the derived one (doctor/apply pass its overrides to chain resolution) and
the role is actually bound to `chain:<id>` in roles.json; if `doctor` shows the binding
preference unadopted, adopting it is the owner's separate `model set` step.
