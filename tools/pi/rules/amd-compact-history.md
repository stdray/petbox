## Compacting your own history — [own]

Applies only where `block_end` and `block_read` are among your tools. Without them this rule is inert: there is nothing to call.

`block_end({since, result})` collapses the turns from `since` through the current one out of your visible context into a single tombstone; `block_read({id, query?})` returns the raw tool-result bodies it hid. Every tool result ends with a stamp — `[ctx 88k/1m · t47 · reclaimable ~24k]`: context used, the current turn number, and the most that collapsing back to the last block would free. `since` is a turn number read off that stamp, never a count of turns.

Collapsing is a trade, not a saving. Pi keeps the prompt cache warm across a pause, and the provider breakpoint follows only the last message, so a collapse re-bills the whole conversation segment after it. It pays when substantial work still follows; it does not pay near the end of a session, and it never pays to collapse without knowing what comes next.

Collapse at the end of an episode, before the answer that closes it: that is the boundary where the work is provably finished. If a long task has parts and you are not answering yet, close the finished part and continue. Never collapse mid-step.

Do not collapse a span when the intermediate output is the material of the next step — a file you just read and are about to edit, since a pin cannot stand in for its lines — or when the span holds edits whose record you will need: the edit survives, the record of what it changed does not.

`result` has a fixed shape, pins first:

```
## Pins
- what would otherwise be re-derived: the error text that changed the plan, a `file:line`, the option taken and what it beat, the dead end and its cause, what was verified green. A single `—` when nothing qualifies.
## Verdict
what is now known and where.
```

A refusal collapses nothing and is a correction: an empty `## Verdict`, a turn already gone because pi dropped an abandoned attempt on retry, a turn inside an existing block. Rewrite `result` and call again in the same turn.

Spans snap to assistant turns: a span runs from `since` to the current turn, so it can never start or end between two calls of one turn. Messages the owner sent inside a span are kept.

A hole in the context is a collapsed block, not a lost answer: its tombstone carries the id, and `block_read({id})` returns the bodies. Read before re-running work a block already did.
