/**
 * petbox-session-origin — stamp the CALLING session id onto petbox writes that accept one.
 *
 * One `tool_call` handler, no prompt text, no state. It exists because node provenance
 * (`originSessionId`, write-once) is filled only from the `sessionId` argument of
 * `tasks_upsert`, and nothing delivers that value to the model: the kit's SessionStart hook
 * types its input as `{cwd?, source?}` and discards the `session_id` the harness sends, and pi
 * never puts its own id in the banner. Measured 2026-12-07 — project `infra`, board `work`: 0
 * of 11 nodes had an origin.
 *
 * Why injection rather than telling the agent its id: the "print the id, let the agent pass
 * it" fix depends on model discipline, and that is precisely what failed — the parameter
 * worked the whole time while 182 server warnings accumulated over three days. `tool_call`
 * fires BEFORE execution with a MUTABLE `event.input` and no re-validation afterwards
 * (`docs/extensions.md`), and nested calls — including the ones a codemode script makes —
 * traverse the same `tool_call`/`tool_result` handlers, so one hook covers both routes with no
 * dependence on how the model reached the verb.
 *
 * The rule itself (which verbs, when an explicit value wins) lives in `origin.ts`, which is
 * importable from `tools/pi/tests/`; this file is only the pi wiring. A directory extension is
 * mirrored by `deploy.sh` without placeholder rendering, so this file must NOT import the wire
 * kit — hence `console.error` for the one failure path that exists, instead of a `wire.log`
 * line. That path is a defect in pi or in this file, not a configuration problem a user could
 * have: an injection that throws must not take the model's write down with it, since losing a
 * write over lost provenance is the worse of the two.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { injectOriginSession } from "./origin.ts";

const ERROR_PREFIX = "petbox-session-origin:";

export default function (pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		try {
			// `toolName` and `input` are read as `unknown` on purpose: the event union types
			// both per built-in tool, and an MCP tool ("mcp__petbox__…") arrives as the untyped
			// CustomToolCallEvent. Narrowing here keeps the check honest instead of casting.
			const toolName: unknown = event.toolName;
			if (typeof toolName !== "string") return;
			const input: unknown = event.input;
			injectOriginSession(toolName, input, ctx.sessionManager.getSessionId());
		} catch (e) {
			console.error(`${ERROR_PREFIX} could not stamp the session id: ${e instanceof Error ? e.message : String(e)}`);
		}
	});
}
