# Creating a working opencode-go key when you lack rights

Recipe for getting an API key that works within the workspace subscription/limits,
when the account creating the key does not itself hold admin rights.

Source: screenshot of the owner's Workspace management console, 2026-12-13.
This records what that console showed; it does not claim more (see the note at the end).

## Steps

1. In **Workspace management**, add (or edit) a workspace member.
2. Set exactly the three rights below to **Read** — and nothing else. The console
   then reports **3 active**.
3. Create the API key for that member.
4. Use the key as the member's opencode-go credential (e.g. in `auth.json` or via
   an environment variable). The key works within the workspace
   subscription/limits; it does not grant rights beyond them.

## Rights matrix

| Right     | Value |
|-----------|-------|
| Usage     | Read  |
| Budgets   | Read  |
| Billing   | Read  |
| Everything else | None |

Total active rights: **3**.

## Notes

- SSO and service accounts are not needed for this recipe.
- The key value itself is a secret: keep it in the owner's credential store /
  environment (see the Guardrails in `SKILL.md`) — never in a file in this repo,
  logs, or chat.
- If the console changes its rights model, re-verify there before relying on this.
