/**
 * Which petbox verbs accept a CALLER-session `sessionId`, and the pure rule that fills the
 * field in.
 *
 * Split out of `index.ts` for one reason only: `tools/pi/tests/` has to be able to import it.
 * A directory extension is mirrored by `deploy.sh` (`cp -r`, no `@PETBOX_WIRE_ROOT@`
 * rendering), so nothing under `extensions/<name>/` may import the wire kit — which is also
 * why this file imports nothing at all, not even a type.
 *
 * The problem this exists for, in one paragraph: `originSessionId`/`originSessions` on a task
 * node are filled ONLY from the `sessionId` argument of a write, and no harness delivers that
 * value to the model — the kit's SessionStart hook types its input as `{cwd?, source?}` and
 * drops the `session_id` the harness actually sends (`pull-memory.ts:46`), and pi's banner
 * carries no id at all (only `session-id-status.ts` shows one in the TUI footer, which the
 * model never reads). So the field arrives empty on effectively every agent write, the server
 * warns into its own log, and a created node is permanently origin-less — `originSessionId` is
 * write-once. Measured 2026-12-07: project `infra`, board `work` — 0 of 11 nodes carried one.
 *
 * Stamping it at the tool-call boundary is what makes the fix independent of model behaviour:
 * the alternative (tell the agent its id and trust it to pass the field) is exactly what
 * produced 182 server warnings while the parameter sat there, fully working.
 */

/**
 * The verbs whose `sessionId` means "the session making this call".
 *
 * A WHITELIST, deliberately, and not "any tool carrying a `sessionId`". The `session_*` verbs
 * use the same field name to mean the SUBJECT session — the blob being read, appended or
 * pushed — and stamping there would relabel somebody else's session as this one's. A wrong
 * provenance is worse than a missing one: it is read as fact and cannot be retracted.
 *
 * Server source of truth: `src/PetBox.Web/Mcp/TasksTools.cs` — `tasks_upsert` ("YOUR session
 * id … passed EXPLICITLY") and `tasks_observation_promote` ("YOUR session id — passed through
 * to BOTH writes, same contract as tasks_upsert's sessionId"). A new verb that takes a CALLER
 * session has to be added here, and nothing can detect the omission at runtime: a `tool_call`
 * event carries the name and the arguments, never the tool's schema.
 */
export const CALLER_SESSION_TOOLS: ReadonlySet<string> = new Set([
	"mcp__petbox__tasks_upsert",
	"mcp__petbox__tasks_observation_promote",
]);

/** The argument name every caller-session verb uses (`Mcp/TasksTools.cs`). */
const SESSION_FIELD = "sessionId";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fill `input.sessionId` with `sessionId` when the call is one of {@link CALLER_SESSION_TOOLS}
 * and the caller did not supply one. Returns whether it wrote, so the caller can trace it.
 *
 * Three refusals, each intentional:
 *
 * - **Not a caller-session verb** — see the whitelist above.
 * - **An explicit non-empty value wins.** Only an ABSENT, `null`, or blank value is filled. A
 *   model may legitimately pass a session id of its own (a resumed session naming the session
 *   it continues); overwriting that would be this extension inventing provenance.
 * - **An input that is not a plain object** — never patch a shape we do not understand; the
 *   cost of doing nothing is a missing id, the cost of guessing is a wrong one.
 *
 * Mutating the object in place is the contract: pi hands `tool_call` a mutable `event.input`
 * and performs no re-validation afterwards (`docs/extensions.md`), so no copy is needed and a
 * copy would not reach the tool anyway.
 */
export function injectOriginSession(toolName: string, input: unknown, sessionId: string): boolean {
	if (!CALLER_SESSION_TOOLS.has(toolName)) return false;
	const trimmed = sessionId.trim();
	if (trimmed.length === 0) return false;
	if (!isPlainObject(input)) return false;
	const current = input[SESSION_FIELD];
	if (typeof current === "string" && current.trim().length > 0) return false;
	input[SESSION_FIELD] = trimmed;
	return true;
}
