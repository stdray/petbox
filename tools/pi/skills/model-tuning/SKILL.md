---
name: model-tuning
description: >-
  Collect pi catalog, opencode-go subscription meters/activity, nominal cost
  estimates vs Go per-model caps, and effective subagent roles; then propose
  quota-aware model/thinking assignments and generate pi virtual-model router
  extensions with per-role fallback chains. Use when tuning which model each
  role runs, checking Go quota burn, or wiring fallback chains.
---

# Model tuning — quota-aware role/model assignment

Drive the bundled zero-dependency script:

```sh
node ~/.pi/agent/skills/model-tuning/model-tune.mjs <command>
# or, in this repo: node tools/pi/skills/model-tuning/model-tune.mjs <command>
```

## Workflow

1. **Collect a report first.** Run `report` (roles + subscription meters/activity
   for both accounts + configured catalog counts). Use the narrower subcommands
   when you need one slice: `catalog [--json]`, `subscription`, `caps [--json]
   [--refresh]`, `costs`, `roles [--cwd DIR]`.
2. **Analyze roles and quota.** Read the effective roles by tier (project >
   workspace > global; the winning file is whole-file effective, lower files
   are shadowed). Compare meter burn (fiveHour/week/month used vs limit) with
   the activity top models. Run `caps` for the live per-model Go caps and
   prices, then `costs --requests-per-day N
   --input-per-request K --output-per-request K [--days 30]` for a nominal
   what-if per Go model against the live caps (the script flags anything over
   80% of its cap, and marks free models and peak-multiplier windows).
   **How Go caps and allowance work (verified live 2026-12-18):**
   - `GET https://opencode.ai/inference/go/v1/models` (header
     `Authorization: Bearer <go key>`) returns per model
     `go.monthly_usage.go` (the real monthly cap in USD, `null` = free),
     `cost.text.input.price` / `cost.text.output.price` /
     `cost.text.input.cache.read`, `cost.multipliers` (array; peak windows
     multiply list cost, e.g. deepseek-v4.1-flash and deepseek-v4-pro carry
     x2 on weekdays 01:00-04:00 and 06:00-10:00 UTC), `go.zdr`,
     `go.training`, `go.limited_regions`, `capabilities.reasoning.effort`.
     Real caps today: deepseek-v4.1-flash 100, hy4-flash 100, glm-5.3 200,
     muse-ember-1.1 60, glm-5.3-flash 60, minimax-m3.1-flash 20,
     qwen3.8-flash 30, deepseek-v4-pro 15, gpt-6-luna 15, gpt-5.6-luna 15,
     subq-savant-1.4-free free.
   - Every Go inference response carries `usage.opencode.allowance`, and
     `allowance == list_cost * monthlyAllowance / cap` exactly, where
     `monthlyAllowance` is the `month` meter limit from
     `https://opencode.ai/console/api/go/status` ($60 on Go). So the ratio
     `monthlyAllowance / cap` is the multiplier between nominal list cost and
     real allowance debit (60/100=0.6, 60/200=0.3, 60/60=1, 60/15=4,
     60/20=3). Free models debit 0.
   - Capacity at the full monthly allowance, in tokens: `cap / effective list
     price` (per 1M input, output, cacheRead) — the `Mtok` columns of `caps`.
   - `caps` caches the live table at `<piHome>/model-caps-cache.json` with
     `fetchedAt` and a 12h TTL; `--refresh` bypasses the cache. The key is read
     at runtime (`auth.json` `opencode-go`, or `$OPENCODE_GO_KEY2`) and never
     printed.
3. **Propose, then wait.** Present a concrete proposal: per role, model +
   thinking level + fallback chain, and the quota reasoning behind it. **Apply
   nothing until the owner confirms the proposal.**
4. **Apply only after owner confirmation.** Edit the winning-tier role file
   only (the file `roles` reports as effective for that name — never a
   shadowed copy). Then generate virtual chains:

   ```sh
   node model-tune.mjs virtual --config chains.json --out <extension.ts>
   ```

   with config `{roles:{<role>:{provider,id,levels:[...],chain:[{model:"provider/id",thinkingLevel},...]}}}`.
   The generated extension routes `user` requests to chain[0], `continuation`/
   `direct` to the chain item matching the previous model, and `retry` to the
   next item after the failed model (clamped at the last).
5. **Re-verify with a fresh report.** Re-run `report` and compare meters,
   effective roles, and configured catalog against the proposal before calling
   the tuning done.

A second Go account can be exposed as a pi provider without ever writing its
key into a file:

```sh
node model-tune.mjs providers2            # print the opencode-go2 snippet only
node model-tune.mjs providers2 --apply    # merge into ~/.pi/agent/models.json (backs up first)
```

The snippet references `$OPENCODE_GO2_KEY` by env-var name only; the key value
itself lives in the owner's environment, never in `models.json`, logs, or chat.
No rights to create a working key? See [opencode-go-key.md](opencode-go-key.md) (sibling file in this skill).

## Guardrails

- **Secrets never printed.** Keys live in `~/.pi/agent/auth.json` and
  `$OPENCODE_GO_KEY2` at runtime. Never echo a key, subscriber id, org/workspace
  id, or email — the script selects subscription fields explicitly so id fields
  in the payload cannot leak; keep it that way.
- **Configured-only models.** Only propose models whose provider is configured
  (a credential in `auth.json`, or a hand-written provider in `models.json`).
  A catalog entry alone is not callable.
- **Thinking level must exist for the model.** Check the model's
  `thinkingLevels` in the catalog (`thinkingLevelMap` entries that are strings;
  `null` hides a level). Never assign a level the model does not offer; a role
  with missing/unknown thinking inherits the session default.
- **Edit the winning-tier role file only.** Project beats workspace beats
  global by name, whole-file. Editing a shadowed file changes nothing.
- **Allowance != nominal cost.** The `costs` estimate is nominal USD at catalog
  prices. Go allowance debits at `list_cost * monthlyAllowance / cap` (see the
  formula above), so the meters are the truth for quota pressure — use `costs`
  only to compare models against each other and against the per-model caps.
  Models with `cost.multipliers` cost more inside their peak UTC windows; the
  `multiplier` column flags them.
- **Live caps, not the embedded table.** `caps` fetches the live
  `/inference/go/v1/models` table and caches it for 12h; `costs` reads that
  cache and says so when it had to fall back to the embedded table. The
  embedded `GO_CAPS` table (owner plan screenshots, 2026-12-12, default $15) is
  a STALE offline fallback only — it is wrong by up to 6.7x. Re-run `caps
  --refresh` before acting on a flag.

## Commands

| Command | What it does |
|---|---|
| `catalog [--json]` | pi catalog + custom providers; per model: type, reasoning, input, thinking levels, context window, cost in/out |
| `subscription` | Go meters (fiveHour/week/month), term end, last-7-days activity and top models, per account |
| `caps [--json] [--refresh]` | live Go per-model caps/prices/multipliers from `/inference/go/v1/models` (12h cache at `<piHome>/model-caps-cache.json`); table: cap$, in/out/cacheRead$, allowance ratio, Mtok capacity at cap, flags (zdr/30d/region/multiplier) |
| `costs --requests-per-day N --input-per-request K --output-per-request K [--days 30]` | nominal monthly estimate per Go model vs its live cap (cached `caps`), flagging >80%, free models, and peak multipliers |
| `roles [--cwd DIR]` | effective roles by tier, shadowed files, dead `subagents.agentOverrides`, session default |
| `report [--cwd DIR]` | markdown: roles + subscription + activity + configured catalog counts |
| `virtual --config chains.json --out ext.ts` | generate a pi virtual-model router extension with fallback chains |
| `providers2 [--apply] [--models a,b,c]` | print (or merge) an `opencode-go2` provider snippet referencing `$OPENCODE_GO2_KEY` |
