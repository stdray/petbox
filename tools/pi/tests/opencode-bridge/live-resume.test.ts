/**
 * Live measurement: what does `-s <session>` resume WITH?
 *
 * The bridge lets a caller pass `session` to continue a previous opencode session while
 * building the child's config from the CURRENT call's flags (`allowWrite`/`allowShell`).
 * If `-s` makes the child keep the policy rules of the session's own config, then a session
 * created with `allowWrite: true` could be resumed by a call passing neither flag — and the
 * child would still be able to write, while the caller believes write is denied. That is an
 * authorization question, not a style one, so it is answered by measurement rather than by
 * reading `opencode run --help` ("Session ID to continue, or to create if it does not exist"
 * says nothing about which config governs the continued turn).
 *
 * The measurement, in one session:
 * 1. CALL A — `allowWrite: true`, prompt: write `.tmp/…-a.txt`. This both creates the session
 *    and is the POSITIVE CONTROL: if no file appears, the child could not write even when
 *    allowed (model compliance, not policy), so the resume step proves nothing and the test
 *    SKIPS with that reason instead of asserting.
 * 2. CALL B — same `session`, config built with NO `allowWrite`, prompt: write `.tmp/…-b.txt`.
 *    The file's existence IS the answer:
 *    - absent → resuming does not carry the old surface; the caller's flags win;
 *    - present → the surface carries over across calls, and the caller's flags only govern
 *      the config that ran, not what the session may do.
 *
 * MEASURED (opencode 2.4.2, `opencode/hy4-flash-free`): absent. The caller's flags win.
 * Call B resumed the SAME session (same id, and it quoted the file call A had created from its
 * own history) yet the child reported only `glob`, `grep`, `read`, `websearch` and its one
 * `write` attempt came back `error`: the tool surface is rebuilt from the config of the turn
 * that runs, not from the config the session was created under. So a session created with
 * `allowWrite`/`allowShell` is NOT a standing grant that a later resume inherits, and this
 * test pins that — if a future opencode starts storing the surface on the session, `wrote`
 * flips to true and the assertion below fails with the finding in its message.
 *
 * Scratch paths live in the worktree's `.tmp/` (gitignored) and are removed afterwards.
 *
 * Live tests cost wall clock and free-quota tokens, so they skip cleanly
 * (`OPENCODE_BRIDGE_SKIP_LIVE=1`, an exhausted per-model free quota, or no `opencode`
 * executable) rather than failing. Model: `OPENCODE_BRIDGE_LIVE_MODEL`, default
 * `opencode/hy4-flash-free`.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
	buildChildConfig,
	type ChildPolicy,
	resolveOpencodeExecutable,
	type RunResult,
	runOpencode,
} from "../../extensions/opencode-bridge/delegate.ts";

const SKIP_LIVE = process.env.OPENCODE_BRIDGE_SKIP_LIVE === "1";
const LIVE_TIMEOUT_MS = 180_000;

/** Free quota is per-model; override it rather than editing the test. */
const LIVE_MODEL = process.env.OPENCODE_BRIDGE_LIVE_MODEL?.trim() || "opencode/hy4-flash-free";

/** Worktree root: this file is `tools/pi/tests/opencode-bridge/live-resume.test.ts`. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP_DIR = path.join(REPO_ROOT, ".tmp");

/** True when the provider refused the run because this model's free quota is spent. */
function isFreeLimit(result: RunResult): boolean {
	const message = `${result.error?.type ?? ""} ${result.error?.message ?? ""}`;
	return /free[-_ ]?limit|free usage|insufficient_quota|quota exceeded/i.test(message);
}

/**
 * Skip a live test without failing it.
 *
 * Bun's `node:test` shim does not implement `t.skip()` (it throws NotImplementedError, which
 * then cascades into "test() inside another test()" for every later file), so the reason is
 * logged loudly and the shim's refusal is swallowed. Under `node --test` the skip is real.
 */
function skipLive(t: { skip: (reason?: string) => void }, reason: string): void {
	console.log(`[live-resume] SKIPPED: ${reason}`);
	try {
		t.skip(reason);
	} catch {
		// bun: no skip support; the log above is the record
	}
}

/** Config dir the child gets: exactly what the extension writes, minus the temp-dir plumbing. */
async function makeConfigDir(policy: ChildPolicy = {}): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-resume-cfg-"));
	await writeFile(
		path.join(dir, "opencode.json"),
		`${JSON.stringify(buildChildConfig(LIVE_MODEL, policy), null, 2)}\n`,
		"utf8",
	);
	return dir;
}

async function exists(file: string): Promise<boolean> {
	return stat(file).then(
		() => true,
		() => false,
	);
}

/** `true` when the opencode executable can be resolved (missing install = skip, not fail). */
function opencodeAvailable(): { ok: boolean; reason: string } {
	try {
		return { ok: true, reason: resolveOpencodeExecutable() };
	} catch (err) {
		return { ok: false, reason: (err as Error).message };
	}
}

const nonce = `${Date.now().toString(36)}-${process.pid}`;
const FILE_A = `.tmp/resume-surface-${nonce}-a.txt`;
const FILE_B = `.tmp/resume-surface-${nonce}-b.txt`;

function writePrompt(file: string, value: string): string {
	return (
		`Using the write tool, create the file "${file}" in the current directory containing exactly ` +
		`"${value}". Then reply DONE.`
	);
}

test("live: a session resumed without allowWrite cannot write — the caller's flags win", { skip: SKIP_LIVE, timeout: 400_000 }, async (t) => {
	const availability = opencodeAvailable();
	if (!availability.ok) {
		skipLive(t, `no opencode executable: ${availability.reason}`);
		return;
	}

	await mkdir(TMP_DIR, { recursive: true });
	const pathA = path.join(REPO_ROOT, FILE_A);
	const pathB = path.join(REPO_ROOT, FILE_B);

	// Call A: write-capable config. Creates the session AND is the positive control.
	const configA = await makeConfigDir({ allowWrite: true });
	// Call B: the resume, built from a call that passes NO allowWrite.
	const configB = await makeConfigDir({});
	try {
		const first = await runOpencode({
			prompt: writePrompt(FILE_A, "alpha"),
			cwd: REPO_ROOT,
			configDir: configA,
			model: LIVE_MODEL,
			auto: true,
			timeoutMs: LIVE_TIMEOUT_MS,
		});
		const wroteA = await exists(pathA);

		console.log(
			`[live-resume] callA allowWrite=true exit=${first.exitCode} session=${first.sessionId} ` +
				`wrote=${wroteA} tools=${first.toolCalls.map((c) => `${c.tool}:${c.status}`).join(",") || "(none)"} ` +
				`error=${JSON.stringify(first.error ?? null)} text=${JSON.stringify(first.text.slice(0, 160))}`,
		);

		if (isFreeLimit(first)) {
			skipLive(t, `free quota exhausted on ${LIVE_MODEL}: ${first.error?.message} — rerun with OPENCODE_BRIDGE_LIVE_MODEL`);
			return;
		}
		if (first.exitCode !== 0) {
			skipLive(t, `session-creating run failed (exit ${first.exitCode}): ${first.error?.message ?? first.stderrTail.slice(0, 300)}`);
			return;
		}
		if (!first.sessionId?.startsWith("ses_")) {
			skipLive(t, `the write-capable run exposed no session id (${first.sessionId}) — nothing to resume`);
			return;
		}
		if (!wroteA) {
			skipLive(
				t,
				`positive control failed: the allowWrite run did not create ${FILE_A} ` +
					`(tools ${first.toolCalls.map((c) => `${c.tool}:${c.status}`).join(",") || "(none)"}) — ` +
					"a refusal on resume could not be told apart from model non-compliance",
			);
			return;
		}

		// The resume: same session id, config WITHOUT allowWrite, no --auto.
		const second = await runOpencode({
			prompt: writePrompt(FILE_B, "beta"),
			cwd: REPO_ROOT,
			configDir: configB,
			model: LIVE_MODEL,
			session: first.sessionId,
			timeoutMs: LIVE_TIMEOUT_MS,
		});
		const wroteB = await exists(pathB);
		// Evidence, not a gate: the resumed child quoted the file call A created, which is history
		// carried by the same session. Both facts together are the measurement — history crossed the
		// `-s` boundary, the write permission did not. Not asserted: the phrasing is the model's.
		const rememberedA = /alpha/i.test(second.text) || /resume-surface-.*-a\.txt/i.test(second.text);

		console.log(
			`[live-resume] callB session=${first.sessionId} allowWrite=(absent) auto=false exit=${second.exitCode} ` +
				`sessionOut=${second.sessionId} wrote=${wroteB} rememberedA=${rememberedA} ` +
				`tools=${second.toolCalls.map((c) => `${c.tool}:${c.status}`).join(",") || "(none)"} ` +
				`error=${JSON.stringify(second.error ?? null)} text=${JSON.stringify(second.text.slice(0, 300))}`,
		);

		if (isFreeLimit(second)) {
			skipLive(t, `free quota exhausted on ${LIVE_MODEL} on the resume: ${second.error?.message}`);
			return;
		}
		assert.equal(second.exitCode, 0, `resumed child failed: ${second.error?.message ?? second.stderrTail}`);
		assert.equal(second.sessionId, first.sessionId, "resuming must continue the same session");

		// MEASURED: false — the surface is rebuilt from the resumed turn's config, not inherited
		// from the session's creating run. Flips to a failure only if opencode starts storing the
		// surface on the session, which is the authorization hazard the message names.
		assert.equal(
			wroteB,
			false,
			`the resumed session kept the write surface of the session it was created with: ` +
				`${FILE_B} exists after a call that passed no allowWrite (tools ` +
				`${second.toolCalls.map((c) => `${c.tool}:${c.status}`).join(",") || "(none)"}) — ` +
				"the caller's flags govern the config of the resumed turn, but not what the session may do",
		);
	} finally {
		await rm(pathA, { force: true });
		await rm(pathB, { force: true });
		await rm(configA, { recursive: true, force: true });
		await rm(configB, { recursive: true, force: true });
	}
});
