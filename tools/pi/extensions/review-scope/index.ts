/**
 * `review-scope` — directory extension: `index.ts` registers two read-only tools, `scope.ts` holds
 * the pure scope/ledger logic (and no SDK or typebox import, so the tests can import it).
 *
 *   review_scope    { base? }           — compute the diff scope and classify every changed file;
 *   review_coverage { ledger, base? }   — parse the reviewer's coverage ledger and compare it with
 *                                         the SAME scope.
 *
 * Why: the reviewer's `## Coverage` rule (agents/reviewer.md) was prose on both ends — it decided
 * its own scope and graded its own ledger, so a changed file could vanish from both without a
 * symptom. The policy (tests and markdown IN; generated, snapshot, lockfile, vendored, binary and
 * `data/` OUT with a stated reason) is the repo's own and documented at the top of `scope.ts`.
 *
 * Read-only: `git merge-base` and `git --no-pager diff` only. No staging, no writes, no network.
 */

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { computeScope, crossCheck, diffPaths, parseLedger } from "./scope.ts";

function cwdOf(ctx?: ExtensionToolContext): string {
	const cwd = ctx?.cwd;
	return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
}

export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: "review_scope",
		label: "Review scope",
		description:
			"Compute the review scope deterministically: `git diff --name-status <base>..HEAD` with base = the given ref " +
			"else `git merge-base origin/main HEAD`, every changed file classified against this repo's policy (tests and " +
			"markdown IN; generated, snapshot, lockfile, vendored, binary and `data/` OUT with the reason stated). " +
			"Read-only. Returns compact JSON: base, in_scope[{path,status,additions,deletions}], excluded[{path,reason}], counts.",
		promptSnippet: "Compute the mechanical review scope of the current branch",
		promptGuidelines: [
			"Call review_scope once before reviewing; its in_scope list is the diff, and a file missing from the ledger is the gap.",
			"An excluded entry's reason begins with the token (`generated`, `snapshot`, `lockfile`, `vendored`, `binary`, `out-of-policy`) that `skipped(...)` in the ledger must use.",
		],
		parameters: Type.Object({
			base: Type.Optional(
				Type.String({
					description: "Ref to diff against. Default: `git merge-base origin/main HEAD`.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const result = computeScope({ base: params.base, cwd: cwdOf(ctx) });
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `review_scope: git failed: ${result.error}` }],
					details: { error: result.error } as unknown,
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: JSON.stringify(result.scope) }],
				details: result.scope as unknown,
			};
		},
	});

	pi.registerTool({
		name: "review_coverage",
		label: "Review coverage",
		description:
			"Cross-check a reviewer's coverage ledger against the scope review_scope computes from the SAME diff. Parses " +
			"`<path>: reviewed` / `<path>: skipped(<reason>)` lines and reports `missing` (in-scope files with no ledger " +
			"line), `unknown` (ledger paths outside the diff), `bad_reason` (skips whose reason is not one of generated / " +
			"snapshot / lockfile / vendored / binary / out-of-policy), `coverage` as reviewed/total, and `problems` (ledger " +
			"lines that did not parse). Read-only; never throws on malformed input.",
		promptSnippet: "Check a coverage ledger against the actual diff",
		promptGuidelines: [
			"Pass the ledger closing a review to review_coverage; a non-empty `missing` or `unknown` means the review has not accounted for the diff.",
		],
		parameters: Type.Object({
			ledger: Type.String({
				description:
					"The reviewer's coverage text: one `<path>: reviewed` or `<path>: skipped(<reason>)` line per changed file. Markdown bullets and headings are tolerated; other prose is ignored.",
			}),
			base: Type.Optional(
				Type.String({
					description: "Ref to diff against. Default: `git merge-base origin/main HEAD`.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const cwd = cwdOf(ctx);
			const parsed = parseLedger(params.ledger);
			const result = computeScope({ base: params.base, cwd });
			if (!result.ok) {
				// A ledger that parsed is still worth returning: the scope is what failed.
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								error: `git failed: ${result.error}`,
								parsed: parsed.entries.length,
								problems: [...parsed.problems],
							}),
						},
					],
					details: { error: result.error, problems: parsed.problems } as unknown,
					isError: true,
				};
			}
			// Old names of renames count as inside the diff, so a ledger naming either side is known.
			const known = diffPaths(cwd, result.scope.base) ?? undefined;
			const report = crossCheck(result.scope, parsed, known);
			return {
				content: [{ type: "text", text: JSON.stringify({ base: result.scope.base, ...report }) }],
				details: { base: result.scope.base, ...report } as unknown,
			};
		},
	});
}
