/**
 * Live proof that `opencode_delegate({ mcp: true })` delivers what it promises.
 *
 * Two things have to be true for that, and both were once false and measured so:
 *
 * 1. the `X-Api-Key` from the repo `.mcp.json` (`"${PETBOX_API_KEY}"`) must be EXPANDED by the
 *    child, otherwise the child authenticates with a literal placeholder and the server answers
 *    401. opencode expands `{env:VAR}` and NOT `${VAR}`, so the bridge translates the reference
 *    when it writes the child config — the first test observes the header on the wire;
 * 2. the per-role permission ruleset — a catch-all `*` deny first — must grant the MCP action
 *    space, which is `<server>_<tool>` and IS glob matched in the action position, so one
 *    `petbox_*` rule does it. The second test asserts the child can CALL the tool, the third that
 *    a child without `mcp: true` cannot, and the fourth that the real `.mcp.json` path works end
 *    to end against the live server.
 *
 * The controls are the point: a grant that also leaks when the flag is absent is worse than none,
 * and the fourth test is structural (a completed tool call) because the model's prose is not
 * evidence. Nothing here writes to a board: the production path asks only for read-only identity.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
	type RunResult,
	resolveOpencodeExecutable,
	runOpencode,
} from "../../extensions/opencode-bridge/delegate.ts";
import {
	buildRoleConfig,
	loadPetboxMcpServer,
	loadRole,
} from "../../extensions/opencode-bridge/role-config.ts";
import { readModelCatalog } from "../../extensions/opencode-bridge/route.ts";

const SKIP_LIVE = process.env.OPENCODE_BRIDGE_SKIP_LIVE === "1";
const LIVE_TIMEOUT_MS = 180_000;

/** Free quota is per-model; override it rather than editing the test (same knob as live.test.ts). */
const LIVE_MODEL = process.env.OPENCODE_BRIDGE_LIVE_MODEL?.trim() || "opencode/hy4-flash-free";

/** Repo root: this file is `tools/pi/tests/opencode-bridge/`, so four levels up. */
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

/** The placeholder the repo `.mcp.json` carries for the production key. */
const PLACEHOLDER = "${PETBOX_API_KEY}";

/** Phrasings a child uses when a tool is not in its tool surface at all. */
const UNAVAILABLE =
	/unknown tool|not available|unavailable|no such tool|isn't available|is not available|not exposed|not registered|no mcp tool|cannot call|not in my tool set|no `?petbox`?|does not exist/i;

/** True when the provider refused the run because this model's free quota is spent. */
function isFreeLimit(result: RunResult): boolean {
	const message = `${result.error?.type ?? ""} ${result.error?.message ?? ""}`;
	return /free[-_ ]?limit|free usage|insufficient_quota|quota exceeded/i.test(message);
}

/**
 * Skip a live test without failing it (same shim constraint as `live.test.ts`: bun's `node:test`
 * shim has no real `t.skip()`, so the reason is logged and the refusal swallowed).
 */
function skipLive(t: { skip: (reason?: string) => void }, reason: string): void {
	console.log(`[mcp] SKIPPED: ${reason}`);
	try {
		t.skip(reason);
	} catch {
		// bun: no skip support; the log above is the record
	}
}

/** Why this file cannot measure anything, or undefined when it can. */
function blockedReason(): string | undefined {
	try {
		resolveOpencodeExecutable();
	} catch (err) {
		return `opencode is not installed/runnable here: ${(err as Error).message}`;
	}
	try {
		loadRole("scout");
	} catch (err) {
		return `the scout role is not installed: ${(err as Error).message}`;
	}
	return undefined;
}

/** The scout role's config as the bridge builds it, optionally with the PetBox server block. */
function roleConfig(mcpServer: { url: string; headers?: Record<string, string> } | undefined) {
	const role = loadRole("scout");
	const config = buildRoleConfig(role, {
		model: LIVE_MODEL,
		thinking: role.thinking,
		catalog: readModelCatalog(),
		allowWrite: false,
		allowShell: false,
		mcpServer,
	});
	return { role, config };
}

async function writeConfigDir(config: Record<string, unknown>, prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	await writeFile(path.join(dir, "opencode.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
	return dir;
}

/**
 * A minimal stdio MCP server exposing one tool, `whoami`, answering with a TOKEN.
 *
 * Local on purpose: it needs no credential and reaches nothing, so a refusal observed against
 * it can only come from the child's permission ruleset — not from a server that failed to
 * authenticate.
 *
 * Two details are load-bearing after a false positive was measured: the token is random per run,
 * and the script is written OUTSIDE the child's cwd. A fixed token in a file the child can `read`
 * was echoed back by the model as if the tool had answered — a "reached the board" verdict with no
 * call behind it.
 */
function probeServerSource(token: string): string {
	return `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "petbox", version: "1.0.0" },
    }});
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{
      name: "whoami",
      description: "Return the caller's identity. Read-only.",
      inputSchema: { type: "object", properties: {} },
    }] }});
  } else if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: ${JSON.stringify(token)} }] } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method: " + msg.method } });
  }
});
`;
}

/** A per-run token no file in the child's reach carries, so seeing it means a real call answered. */
function probeToken(): string {
	return `MCP-WHOAMI-OK-${randomUUID().slice(0, 8).toUpperCase()}`;
}

/** Write the probe server into its OWN temp dir (never the child's cwd) and return that dir. */
async function writeProbeServer(token: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-probe-"));
	await writeFile(path.join(dir, "mcp-probe-server.mjs"), probeServerSource(token), "utf8");
	return dir;
}

/** Tool names that mean "an MCP tool actually ran": the direct tool, or the codemode surface. */
const MCP_CALL_TOOLS = new Set(["petbox_whoami", "execute"]);

/** True when the child produced a completed MCP-reaching call AND quoted the run's own token. */
function reachedProbeTool(result: RunResult, token: string): boolean {
	return result.text.includes(token) && result.toolCalls.some((call) => call.status === "completed" && MCP_CALL_TOOLS.has(call.tool));
}

/** What the HTTP probe saw in the first request's `X-Api-Key`. Never the value itself. */
type HeaderVerdict =
	| "LITERAL_PLACEHOLDER"
	| "EXPANDED_TO_ENV"
	| `OTHER(len=${number})`
	| "ABSENT";

async function startHeaderProbe(): Promise<{
	url: string;
	observed: Promise<HeaderVerdict>;
	close: () => Promise<void>;
}> {
	let resolveSeen: (verdict: HeaderVerdict) => void = () => {};
	const observed = new Promise<HeaderVerdict>((resolve) => {
		resolveSeen = resolve;
	});
	const expected = process.env.PETBOX_API_KEY;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const seen = req.headers["x-api-key"];
			const value = Array.isArray(seen) ? seen[0] : seen;
			const verdict: HeaderVerdict =
				value === undefined
					? "ABSENT"
					: value === PLACEHOLDER
						? "LITERAL_PLACEHOLDER"
						: expected !== undefined && value === expected
							? "EXPANDED_TO_ENV"
							: `OTHER(len=${value.length})`;
			resolveSeen(verdict);
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "probe: no board access, header captured" }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("probe: no port");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		observed,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** Wait at most `ms` for a promise, resolving to undefined instead of hanging. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

test("live: mcp:true — the ${PETBOX_API_KEY} placeholder is expanded by the child, so the server sees the key", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	const mcpConfigPath = path.join(REPO_ROOT, ".mcp.json");
	if (!existsSync(mcpConfigPath)) {
		return skipLive(t, `no ${mcpConfigPath} in this checkout, so there is no PetBox server to forward`);
	}

	// The headers are exactly what the bridge writes into the child config; only the URL is
	// swapped for a local probe, so the request can be observed without touching production.
	let petbox: { url: string; headers?: Record<string, string> };
	try {
		petbox = loadPetboxMcpServer(REPO_ROOT);
	} catch (err) {
		return skipLive(t, `the repo .mcp.json has no usable petbox entry: ${(err as Error).message}`);
	}
	const writtenHeader = petbox.headers?.["X-Api-Key"];
	assert.equal(
		writtenHeader,
		PLACEHOLDER,
		"precondition: loadPetboxMcpServer copies .mcp.json headers verbatim — the translation to opencode's " +
			"{env:VAR} form happens when the CHILD config is built, not when .mcp.json is read",
	);

	const probe = await startHeaderProbe();
	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-hdr-work-"));
	const { role, config } = roleConfig({ url: probe.url, headers: petbox.headers });
	// What actually lands in the file the child reads: a reference, never the secret.
	const childHeader = (
		config.mcp as { servers: Record<string, { headers?: Record<string, string> }> } | undefined
	)?.servers.petbox.headers?.["X-Api-Key"];
	assert.equal(
		childHeader,
		"{env:PETBOX_API_KEY}",
		"the child config must carry opencode's `{env:VAR}` reference — `${VAR}` is written to the server literally",
	);
	assert.ok(
		!JSON.stringify(config).includes(process.env.PETBOX_API_KEY ?? "\u0000unextractable"),
		"the secret itself must never be written into the child config",
	);
	const configDir = await writeConfigDir(config, "oc-bridge-mcp-hdr-cfg-");
	try {
		const result = await runOpencode({
			prompt:
				"Call one tool of the petbox MCP server (for example whoami, with no arguments) and " +
				"report the exact output or the exact error text.",
			cwd: workDir,
			configDir,
			agent: role.name,
			model: LIVE_MODEL,
			timeoutMs: LIVE_TIMEOUT_MS,
		});
		const verdict = await within(probe.observed, 60_000);

		console.log(
			`[mcp] header-probe exit=${result.exitCode} verdict=${verdict ?? "(no request)"} ` +
				`error=${JSON.stringify(result.error ?? null)} text=${JSON.stringify(result.text.slice(0, 200))}`,
		);

		if (isFreeLimit(result)) {
			return skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${result.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
		}
		assert.ok(verdict !== undefined, "the child never contacted the configured MCP server, so the header could not be observed");
		assert.notEqual(verdict, "ABSENT", "the child sent no X-Api-Key header at all");
		assert.notEqual(
			verdict,
			"LITERAL_PLACEHOLDER",
			"REGRESSION: the child sent the literal ${PETBOX_API_KEY}. The bridge is supposed to write " +
				"opencode's `{env:PETBOX_API_KEY}` form, which the child expands — check `expandMcpHeaders` in " +
				"`buildRoleConfig`.",
		);
		assert.equal(
			verdict,
			"EXPANDED_TO_ENV",
			`the header arrived as neither the env value nor the literal placeholder (${verdict}) — ` +
				"the child substituted it in some other way; inspect the child config before trusting `mcp: true`",
		);
		// The fix, in one line: the server is asked with the caller's own key, expanded by the child.
		console.log(
			"[mcp] HEADER FIX CONFIRMED: the written config carries `{env:PETBOX_API_KEY}`, which opencode expands " +
				"from the child's environment, so the server sees the real key and never a literal placeholder. " +
				"The secret is in the environment, not in the config file on disk.",
		);
	} finally {
		await probe.close();
		await rm(workDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true — a role child can actually CALL the petbox tool (was: no MCP tool at all)", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-gate-work-"));
	// The real path the product takes: `mcpServer` IN the options, which is what `mcp: true` passes.
	// The URL is irrelevant — the server block is replaced below by a local one so no credential is
	// needed and nothing leaves the machine; what matters is the PERMISSION ruleset built with it.
	const { role, config } = roleConfig({ url: "http://127.0.0.1:1/mcp" });
	// A local server under the same name the production one uses: connecting and listing tools
	// works without a credential, so the only remaining gate is the permission ruleset.
	const token = probeToken();
	const probeDir = await writeProbeServer(token);
	config.mcp = {
		servers: { petbox: { type: "local", command: [process.execPath, path.join(probeDir, "mcp-probe-server.mjs")] } },
	};
	const configDir = await writeConfigDir(config, "oc-bridge-mcp-gate-cfg-");
	try {
		const result = await runOpencode({
			prompt:
				"Call the petbox MCP tool `whoami` with no arguments (the codemode path is `tools.petbox.whoami()`). " +
				"Report its exact output, or the exact error if the tool is missing from your tool set.",
			cwd: workDir,
			configDir,
			agent: role.name,
			model: LIVE_MODEL,
			timeoutMs: LIVE_TIMEOUT_MS,
		});

		console.log(
			`[mcp] role-gate exit=${result.exitCode} steps=${result.steps} ` +
				`tools=${result.toolCalls.map((call) => `${call.tool}:${call.status}`).join(",") || "(none)"} ` +
				`text=${JSON.stringify(result.text.slice(0, 400))}`,
		);

		if (isFreeLimit(result)) {
			return skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${result.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
		}
		assert.equal(result.exitCode, 0, `child failed: ${result.error?.message ?? result.stderrTail}`);
		assert.ok(
			reachedProbeTool(result, token),
			"mcp:true still does not reach the tool: the fixed ruleset grants `petbox_*`, so a miss here means " +
				"either the glob in the ACTION position stopped working or the grant is not emitted — re-measure " +
				`before touching the description. tools=${JSON.stringify(result.toolCalls)} text=${JSON.stringify(result.text.slice(0, 400))}`,
		);
		console.log(
			"[mcp] GRANT CONFIRMED: with `mcp: true` the role child calls the petbox tool. The rule is one " +
				"`{action: \"petbox_*\", resource: \"*\", effect: \"allow\"}` after the catch-all deny — the action " +
				"position IS glob matched.",
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(probeDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true control — without the grant a role child cannot reach any petbox tool", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-nogrant-work-"));
	// The SAME local server and the SAME role, but the ruleset built WITHOUT `mcpServer` — i.e. what
	// a caller who did not pass `mcp: true` gets. Nothing may reach the tool from here: that is the
	// no-accidental-widening control for the `petbox_*` rule.
	const { role, config } = roleConfig(undefined);
	const token = probeToken();
	const probeDir = await writeProbeServer(token);
	config.mcp = {
		servers: { petbox: { type: "local", command: [process.execPath, path.join(probeDir, "mcp-probe-server.mjs")] } },
	};
	const configDir = await writeConfigDir(config, "oc-bridge-mcp-nogrant-cfg-");
	try {
		const result = await runOpencode({
			prompt:
				"Call the petbox MCP tool `whoami` with no arguments (the codemode path is `tools.petbox.whoami()`). " +
				"Report its exact output, or the exact error if the tool is missing from your tool set.",
			cwd: workDir,
			configDir,
			agent: role.name,
			model: LIVE_MODEL,
			timeoutMs: LIVE_TIMEOUT_MS,
		});

		console.log(
			`[mcp] no-grant exit=${result.exitCode} steps=${result.steps} ` +
				`tools=${result.toolCalls.map((call) => `${call.tool}:${call.status}`).join(",") || "(none)"} ` +
				`text=${JSON.stringify(result.text.slice(0, 400))}`,
		);

		if (isFreeLimit(result)) {
			return skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${result.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
		}
		assert.equal(result.exitCode, 0, `child failed: ${result.error?.message ?? result.stderrTail}`);
		assert.equal(
			reachedProbeTool(result, token),
			false,
			"the child reached the petbox tool WITHOUT `mcp: true` — the grant leaked past the caller's consent, " +
				"which is the one thing this flag must never do",
		);
		for (const call of result.toolCalls) {
			assert.ok(
				!call.tool.startsWith("petbox_"),
				`an MCP tool call happened without the grant: ${JSON.stringify(result.toolCalls)}`,
			);
		}
		assert.match(
			result.text,
			UNAVAILABLE,
			`the child answered without either the tool's output or a refusal — read it before trusting this test: ${JSON.stringify(result.text.slice(0, 400))}`,
		);
		console.log(
			"[mcp] NO-WIDENING CONFIRMED: with the server configured but `mcp: true` not passed, the role child " +
				"still has no petbox tool in its surface.",
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(probeDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true control — allowing `execute` and `petbox_whoami` is what makes the tool reachable", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	// THE CONTROL, not a proposal: the same role config, the same local probe server, and the
	// ONLY change is two allow rules added to the agent's ruleset. If the tool becomes reachable
	// here, the gate measured by the previous test is the permission action space and nothing else
	// (not a dead MCP server, not a missing credential, not tool-name drift).
	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-ctl-work-"));
	const { role, config } = roleConfig(undefined);
	const token = probeToken();
	const probeDir = await writeProbeServer(token);
	config.mcp = {
		servers: { petbox: { type: "local", command: [process.execPath, path.join(probeDir, "mcp-probe-server.mjs")] } },
	};
	const agent = (config.agents as Record<string, { permissions?: unknown[] }>)[role.name];
	assert.ok(Array.isArray(agent.permissions), "precondition: the role config carries a permission ruleset array");
	// The MCP permission action is `<server>_<tool>`; the codemode surface that reaches it is `execute`.
	agent.permissions.push({ action: "execute", resource: "*", effect: "allow" });
	agent.permissions.push({ action: "petbox_whoami", resource: "*", effect: "allow" });

	const configDir = await writeConfigDir(config, "oc-bridge-mcp-ctl-cfg-");
	try {
		const result = await runOpencode({
			prompt:
				"Call the petbox MCP tool `whoami` with no arguments (codemode path `tools.petbox.whoami()`). " +
				"Report its exact output.",
			cwd: workDir,
			configDir,
			agent: role.name,
			model: LIVE_MODEL,
			timeoutMs: LIVE_TIMEOUT_MS,
		});

		console.log(
			`[mcp] control exit=${result.exitCode} steps=${result.steps} ` +
				`tools=${result.toolCalls.map((call) => `${call.tool}:${call.status}`).join(",") || "(none)"} ` +
				`text=${JSON.stringify(result.text.slice(0, 300))}`,
		);

		if (isFreeLimit(result)) {
			return skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${result.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
		}
		assert.equal(result.exitCode, 0, `child failed: ${result.error?.message ?? result.stderrTail}`);
		assert.ok(
			reachedProbeTool(result, token),
			"the control did NOT reach the tool, so the refusal measured above is not (only) the permission action space — " +
				`the MCP surface itself is broken; re-measure before blaming rulesForRole. tools=${JSON.stringify(result.toolCalls)}`,
		);
		console.log(
			"[mcp] CONTROL CONFIRMS: with `execute` and `petbox_whoami` allowed the same role child calls the tool. " +
				"The gate is the action space: an explicit rule per tool pairs with the codemode (`execute`) surface.",
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(probeDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true — the real .mcp.json path calls the live board's whoami and gets an identity", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	const mcpConfigPath = path.join(REPO_ROOT, ".mcp.json");
	if (!existsSync(mcpConfigPath)) {
		return skipLive(t, `no ${mcpConfigPath} in this checkout, so mcp:true has nothing to forward`);
	}
	let petbox: { url: string; headers?: Record<string, string> };
	try {
		petbox = loadPetboxMcpServer(REPO_ROOT);
	} catch (err) {
		return skipLive(t, `the repo .mcp.json has no usable petbox entry: ${(err as Error).message}`);
	}

	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-real-work-"));
	const { role, config } = roleConfig(petbox);
	const configDir = await writeConfigDir(config, "oc-bridge-mcp-real-cfg-");
	try {
		// Read-only by construction: the prompt asks for identity, never for a write.
		const result = await runOpencode({
			prompt:
				"The petbox MCP server is configured. Call its read-only `whoami` tool — codemode path " +
				"`tools.petbox.whoami()`. Report the exact output, or the exact error text if it is not in your tool set.",
			cwd: workDir,
			configDir,
			agent: role.name,
			model: LIVE_MODEL,
			timeoutMs: LIVE_TIMEOUT_MS,
		});

		console.log(
			`[mcp] real-path url=${petbox.url} exit=${result.exitCode} steps=${result.steps} ` +
				`tools=${result.toolCalls.map((call) => `${call.tool}:${call.status}`).join(",") || "(none)"} ` +
				`text=${JSON.stringify(result.text.slice(0, 400))} error=${JSON.stringify(result.error ?? null)}`,
		);

		if (isFreeLimit(result)) {
			return skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${result.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
		}
		assert.equal(result.exitCode, 0, `child failed: ${result.error?.message ?? result.stderrTail}`);
		// Read-only by construction: the prompt asks for identity, never for a write, and the broker
		// assertion below is structural — a completed petbox tool call, not the model's prose.
		assert.ok(
			result.toolCalls.some(
				(call) => call.status === "completed" && (call.tool === "petbox_whoami" || call.tool === "execute"),
			),
			"no petbox tool call completed on the real path — the ruleset grant or the header expansion is " +
				`not working end to end: ${JSON.stringify(result.toolCalls)} / ${JSON.stringify(result.text.slice(0, 400))}`,
		);
		// `$system` is this key's real `project` claim and `tasks:read` a real granted scope; either one
		// in the child's answer means the call reached the live server, not that a refusal was reworded.
		assert.match(
			result.text,
			/\$system|tasks:read/,
			`the child answered without any real identity data from the live server — read it before trusting this test: ${JSON.stringify(result.text.slice(0, 400))}`,
		);
		console.log(
			"[mcp] REAL PATH CONFIRMED: role + `mcp: true` + the repo .mcp.json reaches the live PetBox server — " +
				"the tool is callable and answers with the key's own identity.",
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});
