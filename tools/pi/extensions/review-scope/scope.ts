/**
 * review-scope — scope computed for the reviewer, and its coverage ledger checked against it.
 *
 * The reviewer role (`agents/reviewer.md`, `## Coverage`) computes its own scope and closes with a
 * ledger: one line per changed file, `path: reviewed` or `path: skipped(<reason>)`. Both halves were
 * prose, so nothing checked the ledger against the diff and a file could quietly fall out. This
 * module is the mechanical half; `index.ts` registers it as two READ-ONLY tools:
 *
 *   review_scope    { base? }            -> the diff, classified: in_scope / excluded(reason)
 *   review_coverage { ledger, base? }    -> the ledger parsed and compared with that same scope
 *
 * Neither tool writes, fetches or stages anything: `git --no-pager diff` and `git merge-base` only.
 * Everything pure lives here (no SDK, no typebox import) so `tests/review-scope/` can import it.
 *
 * The classification policy is this repo's own, not another tool's defaults:
 *
 *   IN  tests — a test file is exactly where a regression gets caught, so it is never skipped for
 *       being "just tests";
 *   IN  markdown — docs and role/rule files are reviewed prose here, not generated paper;
 *   OUT generated — `doc/api/*.json` is regenerated at build time (`src/PetBox.Web/Program.cs`
 *       `OpenApiGenerateDocuments`; `doc/` says so in overview.md) and
 *       `src/clients-ts/petbox-wire/src/default-agents.json` is a GENERATED copy (AGENTS.md,
 *       "Delegating to workers"); plus build output (`obj/`, `artifacts/`, and `bin/Debug` /
 *       `bin/Release` — NOT `bin/` as a bare segment: `src/clients-ts/petbox-wire/bin/petbox-wire.js`
 *       is a HANDWRITTEN launcher tracked in git) and the usual `*.g.cs` / `*.min.js` /
 *       source-map shapes;
 *   OUT snapshots — a recorded expectation, not behaviour; including `research/<topic>/02-snapshot*.md`,
 *       the dated measurement chapter (`research/flow-control/02-snapshot-2026-08-27.md`), which
 *       records what a measurement pass saw, not a claim to review;
 *   OUT lockfiles — the package manager resolves those, not a reader;
 *   OUT vendored — third-party copies (`node_modules/`, `vendor/`, `ExternalAnnotations/`);
 *   OUT binary — nothing reviewable in the bytes;
 *   OUT `data/` — the instance's runtime volume (`/app/data`, AGENTS.md "Target stack"), not source.
 *
 * An OUT reason is `<token>: <why>` where the token is one of ACCEPTED_SKIP_REASONS — the same
 * token the reviewer's ledger has to use in `skipped(...)` for that file.
 */

import { execFileSync } from "node:child_process";

/** The only reasons a coverage ledger's `skipped(...)` may carry. */
export const ACCEPTED_SKIP_REASONS = [
	"generated",
	"snapshot",
	"lockfile",
	"vendored",
	"binary",
	"out-of-policy",
] as const;

export type SkipReason = (typeof ACCEPTED_SKIP_REASONS)[number];

export type Classification =
	| { readonly inScope: true; readonly kind: "test" | "markdown" | "source" }
	| { readonly inScope: false; readonly reason: SkipReason; readonly why: string };

const BINARY_EXTENSIONS = new Set([
	"png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "avif",
	"pdf", "zip", "gz", "tar", "7z",
	"dll", "exe", "so", "dylib", "pdb",
	"woff", "woff2", "ttf", "otf", "eot",
	"mp3", "mp4", "webm", "wav",
	"sqlite", "db",
]);

const LOCKFILES = new Set([
	"bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json",
	"yarn.lock", "pnpm-lock.yaml", "packages.lock.json", "Cargo.lock", "poetry.lock",
	"packages.lock", "packages.config",
]);

const VENDORED_SEGMENTS = new Set([
	"node_modules", "vendor", "vendored", "third_party", "third-party", "thirdparty",
	"ExternalAnnotations",
]);

const BUILD_SEGMENTS = new Set(["obj", "artifacts"]);

/** The only `bin/` subdirectories that are build output rather than tracked source. */
const BUILD_BIN_CONFIGURATIONS = new Set(["debug", "release"]);

/** A git path as the diff prints it: forward slashes, no `./`, no trailing slash. */
export function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

function segments(path: string): string[] {
	return normalizePath(path).split("/");
}

function baseName(path: string): string {
	const all = segments(path);
	return all[all.length - 1] ?? "";
}

function extName(path: string): string {
	const name = baseName(path);
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function excluded(reason: SkipReason, why: string): Classification {
	return { inScope: false, reason, why };
}

/**
 * Is this a test file? Path-segment shapes (`tests/`, `test/`, `__tests__/`) and file-name shapes
 * (`*.test.ts`, `*.spec.ts`, `*Tests.cs`) — the three styles this repo uses.
 */
export function isTestPath(path: string): boolean {
	if (segments(path).some((segment) => /^(tests?|__tests__)$/.test(segment))) return true;
	const name = baseName(path);
	return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /(?:Test|Tests)\.cs$/.test(name);
}

/**
 * Is this path build output?
 *
 * `bin/` is NOT build output on its own: `src/clients-ts/petbox-wire/bin/petbox-wire.js` is a
 * HANDWRITTEN CLI launcher tracked in git, and a blanket segment match dropped it out of every
 * review scope with a reason (`build output, not tracked source`) that was simply false. So `bin`
 * counts only in the .NET layout that really is output — `bin/Debug`, `bin/Release` and their
 * `bin/<cfg>/net10.0/…` children — while `obj/` and `artifacts/` are build directories by
 * definition (`node_modules/` is handled as vendored, before this).
 */
function isBuildOutput(parts: readonly string[]): boolean {
	for (let i = 0; i < parts.length; i += 1) {
		const segment = (parts[i] ?? "").toLowerCase();
		if (BUILD_SEGMENTS.has(segment)) return true;
		if (segment === "bin" && BUILD_BIN_CONFIGURATIONS.has((parts[i + 1] ?? "").toLowerCase())) return true;
	}
	return false;
}

/**
 * A research topic's dated measurement chapter: `research/<topic>/02-snapshot.md` (or
 * `02-snapshot-2026-08-27.md` when one topic recorded more than one pass). It is a snapshot, not
 * prose: the analysis chapters beside it (`10-…`, `20-…`) stay IN scope and are what a reviewer
 * reads for the argument.
 */
function isResearchSnapshot(path: string): boolean {
	const parts = segments(path);
	return parts[0] === "research" && /^02-snapshot[^/]*\.md$/i.test(baseName(path));
}

export function isMarkdownPath(path: string): boolean {
	return /\.(md|mdx)$/i.test(baseName(path));
}

/**
 * The repo's review-scope policy, first match wins. Tests and markdown are never excluded: they
 * fall through to the in-scope default, which is the point of the two named checks.
 */
export function classifyPath(path: string): Classification {
	const parts = segments(path);
	const name = baseName(path);
	const ext = extName(path);

	// `/app/data` is the container's runtime volume (AGENTS.md "Target stack") — state, not source.
	if (parts[0] === "data") {
		return excluded("out-of-policy", "data/ is the runtime volume (/app/data), not source");
	}
	// Regenerated at build time: Program.cs's OpenApiGenerateDocuments writes both files.
	if (parts[0] === "doc" && parts[1] === "api") {
		return excluded("generated", "doc/api is regenerated at build time (OpenApiGenerateDocuments)");
	}
	// AGENTS.md, "Delegating to workers": a GENERATED copy, never edited by hand.
	if (path === "src/clients-ts/petbox-wire/src/default-agents.json") {
		return excluded("generated", "generated copy of the role basis (AGENTS.md), never hand-edited");
	}
	if (isBuildOutput(parts)) {
		return excluded("generated", "build output, not tracked source");
	}
	if (
		/\.g\.cs$/i.test(name) ||
		/\.designer\.cs$/i.test(name) ||
		/\.generated\.[a-z0-9]+$/i.test(name) ||
		/\.min\.(?:js|css)$/i.test(name) ||
		/\.(?:js|css)\.map$/i.test(name)
	) {
		return excluded("generated", "generated by a tool; the input is what a reviewer reads");
	}
	if (isResearchSnapshot(path)) {
		return excluded("snapshot", "a dated measurement table recorded for a research topic, not behaviour");
	}
	if (
		parts.some((segment) => segment === "__snapshots__" || /-snapshots$/.test(segment)) ||
		/\.snap(?:\.txt)?$/i.test(name) ||
		/\.(?:approved|received)(?:\.[a-z0-9]+)?$/i.test(name)
	) {
		return excluded("snapshot", "recorded expectation, not behaviour");
	}
	if (LOCKFILES.has(name) || /\.lock$/.test(name)) {
		return excluded("lockfile", "dependency graph resolved by the package manager");
	}
	if (parts.some((segment) => VENDORED_SEGMENTS.has(segment))) {
		return excluded("vendored", "third-party copy; reviewed upstream, not here");
	}
	if (BINARY_EXTENSIONS.has(ext)) {
		return excluded("binary", "binary content: no reviewable text");
	}

	if (isTestPath(path)) return { inScope: true, kind: "test" };
	if (isMarkdownPath(path)) return { inScope: true, kind: "markdown" };
	return { inScope: true, kind: "source" };
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

export type InScopeEntry = {
	readonly path: string;
	readonly status: string;
	readonly additions?: number;
	readonly deletions?: number;
};

export type ExcludedEntry = { readonly path: string; readonly reason: string };

export type Scope = {
	readonly base: string;
	readonly in_scope: readonly InScopeEntry[];
	readonly excluded: readonly ExcludedEntry[];
	readonly counts: { readonly changed: number; readonly in_scope: number; readonly excluded: number };
};

export type ScopeResult = { readonly ok: true; readonly scope: Scope } | { readonly ok: false; readonly error: string };

type GitResult = { readonly ok: true; readonly out: string } | { readonly ok: false; readonly error: string };

function git(args: readonly string[], cwd: string): GitResult {
	try {
		const out = execFileSync("git", ["--no-pager", ...args], {
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, out };
	} catch (error) {
		const stderr = (error as { stderr?: string | Buffer }).stderr;
		const message = stderr ? String(stderr).trim() : error instanceof Error ? error.message : String(error);
		return { ok: false, error: message };
	}
}

type Change = { readonly path: string; readonly from?: string; readonly status: string };

/**
 * `git diff --name-status -z` records: `<status>\0<path>\0`, or `<status>\0<old>\0<new>\0` for a
 * rename/copy. The NEW path is the one that exists to review; the old one is kept only so a ledger
 * that names it is not reported as unknown.
 */
export function parseNameStatus(out: string): Change[] {
	const fields = out.split("\0");
	const changes: Change[] = [];
	for (let i = 0; i < fields.length; i++) {
		const status = fields[i];
		if (status === undefined || status.length === 0) continue;
		const renamed = /^[RC]/.test(status);
		if (!renamed) {
			const path = fields[i + 1];
			if (path === undefined) break;
			changes.push({ status, path: normalizePath(path) });
			i += 1;
			continue;
		}
		const from = fields[i + 1];
		const to = fields[i + 2];
		if (from === undefined || to === undefined) break;
		changes.push({ status, path: normalizePath(to), from: normalizePath(from) });
		i += 2;
	}
	return changes;
}

/**
 * `git diff --numstat -z` records: `<add>\t<del>\t<path>\0`, or `<add>\t<del>\t\0<old>\0<new>\0` for
 * a rename. A binary file's counts are `-` and stay absent rather than becoming a fake 0.
 */
export function parseNumstat(out: string): Map<string, { additions: number; deletions: number }> {
	const fields = out.split("\0");
	const counts = new Map<string, { additions: number; deletions: number }>();
	for (let i = 0; i < fields.length; i++) {
		const record = fields[i];
		if (record === undefined || record.length === 0) continue;
		const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(record);
		if (!match) continue;
		let path = match[3];
		if (path === "") {
			// rename: the path fields follow as their own NUL-separated records
			const from = fields[i + 1];
			const to = fields[i + 2];
			if (from === undefined || to === undefined) break;
			path = to;
			i += 2;
		}
		const additions = match[1] === "-" ? undefined : Number(match[1]);
		const deletions = match[2] === "-" ? undefined : Number(match[2]);
		if (additions !== undefined && deletions !== undefined) {
			counts.set(normalizePath(path), { additions, deletions });
		}
	}
	return counts;
}

/** `git merge-base origin/main HEAD`, the default base — the reviewer brief may name another. */
export function defaultBase(cwd: string): { readonly ok: true; readonly base: string } | { readonly ok: false; readonly error: string } {
	const merged = git(["merge-base", "origin/main", "HEAD"], cwd);
	if (merged.ok && merged.out.trim().length > 0) return { ok: true, base: merged.out.trim() };
	// No `origin/main` (or no shared history): name the ref rather than guessing a commit.
	return { ok: false, error: merged.ok ? "git merge-base origin/main HEAD returned nothing" : merged.error };
}

/** Build the scope for `<base>..HEAD`. Git failures come back as data, never as a throw. */
export function computeScope(options: { readonly base?: string; readonly cwd: string }): ScopeResult {
	const cwd = options.cwd;
	let base = options.base?.trim();
	if (!base) {
		const resolved = defaultBase(cwd);
		if (!resolved.ok) return { ok: false, error: resolved.error };
		base = resolved.base;
	}
	const target = base;

	// Echo the commit the scope was actually computed from, not the ref the caller typed.
	const pinned = git(["rev-parse", "--verify", "--quiet", `${target}^{commit}`], cwd);
	if (!pinned.ok) return { ok: false, error: `cannot resolve ${target}: ${pinned.error || "not a commit"}` };
	base = pinned.out.trim();
	const range = `${base}..HEAD`;

	const names = git(["diff", "--name-status", "-z", range], cwd);
	if (!names.ok) return { ok: false, error: names.error };
	const changes = parseNameStatus(names.out);

	// Counts are decoration: a diff that cannot produce them still has a usable scope.
	const stats = git(["diff", "--numstat", "-z", range], cwd);
	const counts = stats.ok ? parseNumstat(stats.out) : new Map<string, { additions: number; deletions: number }>();

	const inScope: InScopeEntry[] = [];
	const excludedEntries: ExcludedEntry[] = [];
	for (const change of changes) {
		const verdict = classifyPath(change.path);
		if (!verdict.inScope) {
			excludedEntries.push({ path: change.path, reason: `${verdict.reason}: ${verdict.why}` });
			continue;
		}
		const count = counts.get(change.path);
		inScope.push({
			path: change.path,
			status: change.status,
			...(count ? { additions: count.additions, deletions: count.deletions } : {}),
		});
	}

	return {
		ok: true,
		scope: {
			base,
			in_scope: inScope,
			excluded: excludedEntries,
			counts: { changed: changes.length, in_scope: inScope.length, excluded: excludedEntries.length },
		},
	};
}

/** Every path the diff names, renames' old names included — the "outside the diff" test. */
export function diffPaths(cwd: string, base: string): Set<string> | undefined {
	const names = git(["diff", "--name-status", "-z", `${base}..HEAD`], cwd);
	if (!names.ok) return undefined;
	const paths = new Set<string>();
	for (const change of parseNameStatus(names.out)) {
		paths.add(change.path);
		if (change.from !== undefined) paths.add(change.from);
	}
	return paths;
}

// ---------------------------------------------------------------------------
// coverage ledger
// ---------------------------------------------------------------------------

export type LedgerEntry = { readonly path: string; readonly verdict: "reviewed" | "skipped"; readonly reason?: string };

export type LedgerParse = { readonly entries: readonly LedgerEntry[]; readonly problems: readonly string[] };

const LEDGER_LINE = /^(?<path>.+?):\s*(?<verdict>reviewed|skipped)\b(?<tail>.*)$/i;

function cleanPath(raw: string): string {
	const path = raw.trim().replace(/^[`'"]+/, "").replace(/[`'"]+$/, "").trim();
	// A path pasted out of `git diff` carries its a/ or b/ prefix; strip it so the ledger matches.
	return normalizePath(path.replace(/^[ab]\//, ""));
}

/**
 * Parse a reviewer's ledger. Every line that mentions `reviewed`/`skipped` is held to the shape;
 * other lines are prose (headings, the "## Coverage" title) and ignored. Nothing here throws: a
 * ledger that does not parse comes back with entries it did produce plus `problems`.
 */
export function parseLedger(text: string): LedgerParse {
	const entries: LedgerEntry[] = [];
	const problems: string[] = [];
	const seen = new Map<string, number>();

	for (const rawLine of String(text ?? "").split(/\r?\n/)) {
		const line = rawLine.trim().replace(/^[-*+]\s+/, "").trim();
		if (line.length === 0 || line.startsWith("#")) continue;

		const match = LEDGER_LINE.exec(line);
		if (!match?.groups) {
			if (/reviewed|skipped/i.test(line)) problems.push(`not a ledger line: ${line}`);
			continue;
		}

		const path = cleanPath(match.groups.path ?? "");
		if (path.length === 0) {
			problems.push(`ledger line names no file: ${line}`);
			continue;
		}
		const verdict = (match.groups.verdict ?? "").toLowerCase() as "reviewed" | "skipped";
		const tail = (match.groups.tail ?? "").trim();

		let reason: string | undefined;
		if (verdict === "skipped") {
			const skip = /^\((?<reason>[^)]*)\)(?:[.\s]*)$/.exec(tail);
			if (!skip) {
				problems.push(`skipped without a (reason): ${line}`);
				continue;
			}
			reason = (skip.groups?.reason ?? "").trim();
			if (reason.length === 0) {
				problems.push(`skipped with an empty reason: ${line}`);
				continue;
			}
		} else if (tail.length > 0) {
			problems.push(`unexpected text after reviewed: ${line}`);
			continue;
		}

		const previous = seen.get(path);
		if (previous !== undefined) {
			problems.push(`duplicate ledger line for ${path} (line ${previous}); the later one wins`);
			entries[previous] = { path, verdict, ...(reason === undefined ? {} : { reason }) };
			continue;
		}
		seen.set(path, entries.length);
		entries.push({ path, verdict, ...(reason === undefined ? {} : { reason }) });
	}

	return { entries, problems };
}

export function isAcceptedSkipReason(reason: string): boolean {
	const token = reason.trim().toLowerCase();
	return (ACCEPTED_SKIP_REASONS as readonly string[]).includes(token);
}

export type CoverageReport = {
	readonly coverage: string;
	readonly reviewed: number;
	readonly total: number;
	readonly missing: readonly string[];
	readonly unknown: readonly string[];
	readonly bad_reason: readonly { readonly path: string; readonly reason: string }[];
	readonly problems: readonly string[];
};

/**
 * The ledger against the scope. `total` is the in-scope count and `reviewed` counts in-scope files
 * whose ledger line says `reviewed`; a skip is present-but-not-reviewed, exactly as the reviewer's
 * rule reads. `known` is every path the diff names, so an excluded file may be skipped in the
 * ledger without being called unknown.
 */
export function crossCheck(scope: Scope, parsed: LedgerParse, known?: ReadonlySet<string>): CoverageReport {
	const knownPaths = known ?? new Set<string>([...scope.in_scope.map((e) => e.path), ...scope.excluded.map((e) => e.path)]);
	const byPath = new Map(parsed.entries.map((entry) => [entry.path, entry] as const));

	const missing: string[] = [];
	let reviewed = 0;
	for (const entry of scope.in_scope) {
		const line = byPath.get(entry.path);
		if (!line) {
			missing.push(entry.path);
			continue;
		}
		if (line.verdict === "reviewed") reviewed += 1;
	}

	const unknown = parsed.entries.filter((entry) => !knownPaths.has(entry.path)).map((entry) => entry.path);
	const badReason = parsed.entries
		.filter((entry) => entry.verdict === "skipped" && !isAcceptedSkipReason(entry.reason ?? ""))
		.map((entry) => ({ path: entry.path, reason: entry.reason ?? "" }));

	return {
		coverage: `${reviewed}/${scope.in_scope.length}`,
		reviewed,
		total: scope.in_scope.length,
		missing,
		unknown,
		bad_reason: badReason,
		problems: [...parsed.problems],
	};
}
