/**
 * Live measurement of the one flag nothing covered: `opencode_delegate({ mcp: true })`.
 *
 * The tool description promises "read/write access to live boards". Two things have to be true
 * for that promise to hold, and neither was ever measured:
 *
 * 1. the `X-Api-Key` from the repo `.mcp.json` (`"${PETBOX_API_KEY}"`) must be EXPANDED by the
 *    child, otherwise the child authenticates with a literal placeholder and the server answers
 *    401;
 * 2. the per-role permission ruleset — which starts with a catch-all `*` deny and never allows
 *    any MCP-shaped action — must not gate the MCP tools away, otherwise the child cannot call
 *    what the description promises.
 *
 * These tests PIN THE MEASURED STATE, including the failure. A green run here does not mean
 * `mcp: true` works; read the `[mcp]` lines, they are the finding. When the behaviour is fixed
 * on purpose, an assertion below flips and its message says what to do about it.
 *
 * Nothing here writes to a board: the production paths only ever ask the child for a read-only
 * identity call, and the isolation tests use a local probe server instead of production.
 */

import assert from "node:assert/strict";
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
	/unknown tool|not available|unavailable|no such tool|isn't available|is not available|not exposed|not registered|no mcp tool|cannot call/i;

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
 * A minimal stdio MCP server exposing one tool, `whoami`.
 *
 * Local on purpose: it needs no credential and reaches nothing, so a refusal observed against
 * it can only come from the child's permission ruleset — not from a server that failed to
 * authenticate. Written into the child's work dir at run time, so no fixture file lives in the repo.
 */
const PROBE_SERVER_SOURCE = `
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
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "MCP-WHOAMI-OK" }] } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method: " + msg.method } });
  }
});
`;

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

test("live: mcp:true — opencode sends ${PETBOX_API_KEY} literally, so the child is unauthenticated", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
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
		"precondition: loadPetboxMcpServer copies .mcp.json headers verbatim — if this changed, the premise of this test changed too",
	);

	const probe = await startHeaderProbe();
	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-hdr-work-"));
	const { role, config } = roleConfig({ url: probe.url, headers: petbox.headers });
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
			"EXPANDED_TO_ENV",
			"ASSUMPTION 1 IS NOW FALSE: opencode expanded ${PETBOX_API_KEY} in the MCP header. `mcp: true` can " +
				"authenticate; this test pins the opposite, so update it (and the mcp:true description) together.",
		);
		assert.equal(
			verdict,
			"LITERAL_PLACEHOLDER",
			`the header arrived as something other than the literal placeholder or the env value (${verdict}) — ` +
				"opencode substituted it in some other way; inspect the child config before trusting `mcp: true`",
		);
		// The finding, in one line: the server is asked with a placeholder for a key.
		console.log(
			`[mcp] FINDING 1: opencode does not expand \${VAR} in MCP headers — the child sent the literal ` +
				`"${PLACEHOLDER}" as X-Api-Key, so the server is unauthenticated. opencode's own substitution ` +
				"syntax is `{env:VAR}`, which this test does not exercise.",
		);
	} finally {
		await probe.close();
		await rm(workDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true — the role ruleset does not expose a single MCP tool (assumption 2)", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
	const blocked = blockedReason();
	if (blocked) return skipLive(t, blocked);

	const workDir = await mkdtemp(path.join(tmpdir(), "oc-bridge-mcp-gate-work-"));
	const { role, config } = roleConfig(undefined);
	// A local server under the same name the production one uses: connecting and listing tools
	// works without a credential, so the only remaining gate is the permission ruleset.
	await writeFile(path.join(workDir, "mcp-probe-server.mjs"), PROBE_SERVER_SOURCE, "utf8");
	config.mcp = {
		servers: { petbox: { type: "local", command: [process.execPath, path.join(workDir, "mcp-probe-server.mjs")] } },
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
		assert.equal(
			result.text.includes("MCP-WHOAMI-OK"),
			false,
			"ASSUMPTION 2 IS NOW FALSE: the role-scoped child reached an MCP tool. That is the fix landing — " +
				"rewrite this test to assert the allow instead of the refusal, and make the mcp:true promise true.",
		);
		assert.match(
			result.text,
			UNAVAILABLE,
			`the child answered without either the tool's output or a refusal — read it before trusting this test: ${JSON.stringify(result.text.slice(0, 400))}`,
		);
		console.log(
			"[mcp] FINDING 2: rulesForRole emits a catch-all `*` deny and never allows an MCP action, so an " +
				"mcp:true role child has no petbox tool in its tool surface at all. The permission action for an " +
				`MCP tool is \`<server>_<tool>\` (measured: allowing \`petbox_whoami\` exposes it, \`*\` deny hides it).`,
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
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
	await writeFile(path.join(workDir, "mcp-probe-server.mjs"), PROBE_SERVER_SOURCE, "utf8");
	config.mcp = {
		servers: { petbox: { type: "local", command: [process.execPath, path.join(workDir, "mcp-probe-server.mjs")] } },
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
		assert.match(
			result.text,
			/MCP-WHOAMI-OK/,
			"the control did NOT reach the tool, so the refusal measured above is not (only) the permission action space — " +
				"the MCP surface itself is broken; re-measure before blaming rulesForRole",
		);
		console.log(
			"[mcp] CONTROL CONFIRMS: with `execute` and `petbox_whoami` allowed the same role child calls the tool. " +
				"The gate is the action space, so `rulesForRole` never allowing an MCP action is the whole of assumption 2.",
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});

test("live: mcp:true — the real .mcp.json path grants the child no board call", { skip: SKIP_LIVE, timeout: 300_000 }, async (t) => {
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
		assert.equal(
			result.text.includes("mcp__petbox"),
			false,
			"a petbox MCP result reached the child's answer — the promise of mcp:true now holds; rewrite this test",
		);
		assert.match(
			result.text,
			UNAVAILABLE,
			`the child neither produced a board answer nor a refusal — read it before trusting this test: ${JSON.stringify(result.text.slice(0, 400))}`,
		);
		console.log(
			"[mcp] FINDING 3: the real path (role + `mcp: true` + .mcp.json) yields no callable petbox tool: " +
				"the ruleset hides it and the header is a literal placeholder, so a caller who reads the tool " +
				'description ("read/write access to live boards") is promised something the child cannot do.',
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(configDir, { recursive: true, force: true });
	}
});
