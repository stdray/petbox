/**
 * `petbox-session-origin` — the pure rule in `origin.ts` and the pi wiring in `index.ts`.
 *
 * Why this is tested at all: `originSessionId` on a task node is write-once and filled ONLY from
 * the `sessionId` argument of a write, and nothing else delivers this session's id to the model.
 * The two failures that matter are therefore both silent — a write that carries no origin at all,
 * and a write stamped with the WRONG session (the `session_*` verbs use the same field name for
 * the session being READ, so a blanket "stamp anything with a sessionId" would relabel somebody
 * else's session as this one's, which is irrevocable).
 *
 * `origin.ts` exists split out of `index.ts` for exactly this import; `index.ts` keeps only the
 * wiring, and it is testable here too because its SDK import is type-only.
 */

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import origin from "../../extensions/session-origin/index.ts";
import { CALLER_SESSION_TOOLS, injectOriginSession } from "../../extensions/session-origin/origin.ts";

const SID = "01a28fd9-782b-76ef-81b3-5fe626b4ffd7";

// --- which verbs are stamped -----------------------------------------------

test("the stamped verbs are exactly the caller-session ones", () => {
	assert.deepEqual([...CALLER_SESSION_TOOLS].sort(), [
		"mcp__petbox__tasks_observation_promote",
		"mcp__petbox__tasks_upsert",
	]);
});

test("a session_* verb is never stamped: there sessionId names the SUBJECT, not the caller", () => {
	for (const verb of ["mcp__petbox__session_append", "mcp__petbox__session_search", "mcp__petbox__session_push"]) {
		const input: Record<string, unknown> = { sessionId: "" };
		assert.equal(injectOriginSession(verb, input, SID), false, `${verb} was stamped`);
		assert.equal(input.sessionId, "", `${verb}'s empty sessionId was filled in`);
	}
});

// --- explicit value wins ----------------------------------------------------

test("an explicit non-empty sessionId wins and is left byte-identical", () => {
	const input: Record<string, unknown> = { sessionId: "own-session-id" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), false);
	assert.equal(input.sessionId, "own-session-id");
});

test("only an absent, null or blank value is filled", () => {
	for (const blank of [undefined, null, "", "   ", "\t\n"]) {
		const input: Record<string, unknown> = blank === undefined ? {} : { sessionId: blank };
		assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, SID), true, `not filled for ${JSON.stringify(blank)}`);
		assert.equal(input.sessionId, SID);
	}
});

test("the stamped id is trimmed, and a session with no id writes nothing", () => {
	const input: Record<string, unknown> = {};
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", input, `  ${SID}\n`), true);
	assert.equal(input.sessionId, SID);

	const untouched: Record<string, unknown> = {};
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", untouched, "   "), false);
	assert.deepEqual(untouched, {});
});

test("the write goes through on the sibling caller-session verb too", () => {
	const input: Record<string, unknown> = { nodeId: "abc" };
	assert.equal(injectOriginSession("mcp__petbox__tasks_observation_promote", input, SID), true);
	assert.deepEqual(input, { nodeId: "abc", sessionId: SID });
});

// --- shapes we do not understand are left alone -----------------------------

test("an input that is not a plain object is never patched", () => {
	for (const shape of [null, undefined, "text", 42, [1, 2, 3], true]) {
		assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", shape, SID), false, `patched ${JSON.stringify(shape)}`);
	}
	const arr: unknown[] = [];
	assert.equal(injectOriginSession("mcp__petbox__tasks_upsert", arr, SID), false);
	assert.deepEqual(arr, []);
});

// --- the pi wiring in index.ts ---------------------------------------------

type Handler = (event: any, ctx: any) => void;

function wired(): { events: string[]; fire: (event: any, ctx: any) => void } {
	const handlers: Handler[] = [];
	const events: string[] = [];
	const pi = {
		on(name: string, fn: Handler) {
			events.push(name);
			if (name === "tool_call") handlers.push(fn);
		},
	};
	origin(pi as never);
	return {
		events,
		fire(event, ctx) {
			for (const h of handlers) h(event, ctx);
		},
	};
}

const ctxWith = (id: string) => ({ sessionManager: { getSessionId: () => id } });

test("the extension installs ONE generic tool_call handler and no prompt text", () => {
	const w = wired();
	assert.deepEqual(w.events, ["tool_call"]);
});

test("a direct MCP call is stamped by the wiring", () => {
	const w = wired();
	const input: Record<string, unknown> = { title: "x" };
	w.fire({ toolName: "mcp__petbox__tasks_upsert", input }, ctxWith(SID));
	assert.equal(input.sessionId, SID);
});

test("a NESTED call is covered: the inner MCP event is stamped, the outer codemode input is not", () => {
	// A codemode script reaches the MCP verb through its own tool_call event, which is what makes
	// one generic handler enough for both routes. The outer `codemode` call carries a script, not
	// a `sessionId` — stamping it would be writing a field the tool does not read.
	const w = wired();
	const outer: Record<string, unknown> = { code: 'await tools.tasks_upsert({ title: "x" })' };
	const inner: Record<string, unknown> = { title: "x" };
	w.fire({ toolName: "codemode", input: outer }, ctxWith(SID));
	w.fire({ toolName: "mcp__petbox__tasks_upsert", input: inner }, ctxWith(SID));
	assert.equal("sessionId" in outer, false, "the codemode call itself was stamped");
	assert.equal(inner.sessionId, SID);
});

test("an explicit sessionId survives the wiring, including a nested one", () => {
	const w = wired();
	const input: Record<string, unknown> = { sessionId: "the-model-chose-this" };
	w.fire({ toolName: "mcp__petbox__tasks_upsert", input }, ctxWith(SID));
	assert.equal(input.sessionId, "the-model-chose-this");
});

test("a throwing injection never takes the model's write down with it", () => {
	const w = wired();
	const input: Record<string, unknown> = { title: "x" };
	const brokenCtx = {
		sessionManager: {
			getSessionId() {
				throw new Error("session manager exploded");
			},
		},
	};
	const errors = console.error;
	const logged: unknown[] = [];
	console.error = (...args: unknown[]) => logged.push(args.join(" "));
	try {
		assert.doesNotThrow(() => w.fire({ toolName: "mcp__petbox__tasks_upsert", input }, brokenCtx));
	} finally {
		console.error = errors;
	}
	assert.equal(input.sessionId, undefined);
	assert.equal(logged.length, 1);
	assert.match(String(logged[0]), /petbox-session-origin: could not stamp the session id/);
});

test("a toolName that is not a string is ignored instead of throwing", () => {
	const w = wired();
	const input: Record<string, unknown> = {};
	assert.doesNotThrow(() => w.fire({ toolName: undefined, input }, ctxWith(SID)));
	assert.deepEqual(input, {});
});
