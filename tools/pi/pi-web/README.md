# pi-web adapter — `@tintinweb/pi-subagents` children in the pi-web sidebar

An **optional** adapter for one host: `@agegr/pi-web`. It makes the children spawned by
`@tintinweb/pi-subagents` show up inside their parent's family in pi-web's sidebar.

pi-web decides "is this session a subagent" from a `pi-web:subagent` custom entry in the
**child's own file** (`lib/session-relation.ts`). pi-web's built-in engine writes that marker
itself, so its children fold into the parent. `@tintinweb/pi-subagents` follows pi's extension
API and cannot write another session's file, so its children are invisible to pi-web — forks or
orphans in the sidebar while the run is perfectly real.

**`deploy.sh` does not install these files, by design.** It globs `extensions/*.ts` and
`extensions/*/` and this directory sits outside both, because the adapter is meaningless (and
its listeners are dead weight) on a machine without pi-web. The terminal pi host needs none of
it.

## Install by hand, only where pi-web runs

```sh
cp tools/pi/pi-web/piweb-family.ts ~/.pi/agent/extensions/piweb-family.ts
# restart pi-web / pi — extensions load at startup
```

The two `.mjs` files are one-shot repair scripts, not extensions: keep them wherever you can
run `node` against them (no install required).

| File | What it is |
|---|---|
| `piweb-family.ts` | the extension: lives in the PARENT's process, listens to the engine's `subagents:*` lifecycle events, verifies in the child's own header that the child is this session's DIRECT child, and appends the `pi-web:subagent` marker plus the advisory lifecycle entries through pi's own `SessionManager` |
| `piweb-family-backfill.mjs` | one shot over `~/.pi/agent/sessions`: declares the children the engine has ALREADY spawned (from the `subagents:record` entries in the parent's file). Dry run by default — `node piweb-family-backfill.mjs --write` |
| `piweb-family-restate.mjs` | appends a fresh copy of a child's marker when the original has drifted outside BOTH 256 KiB scan windows pi-web reads (head and tail), so a long-finished child would otherwise read as a plain `fork`. Dry run by default — `node piweb-family-restate.mjs --write` |

Deliberate limits: the adapter writes only that marker and the lifecycle entries, never states a
run's liveness, leaves a child that already carries a marker alone, and never throws into pi — a
broken or half-written child file must not break a run. Failures go to stderr and nowhere else.
