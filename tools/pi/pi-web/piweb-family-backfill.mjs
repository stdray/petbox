#!/usr/bin/env node
/**
 * piweb-family-backfill — one shot: declare the children @tintinweb/pi-subagents has
 * already spawned, so pi-web shows them inside their parent's family instead of as
 * forks or orphans.
 *
 * What it reads: the `subagents:record` custom entry the engine appends to the PARENT's
 * session when a top-level run finishes (`agent-record-entry.ts`). Those entries carry the
 * child's `sessionFile`, status, result and error — everything the marker and the lifecycle
 * entry need — and they sit anywhere in the parent file, so each file is scanned for the
 * raw token and only the matching lines are parsed.
 *
 * What it writes (only with `--write`), into the CHILD's file, appended as complete lines:
 *   pi-web:subagent         { version: 1, parentSessionId, parentSessionPath, profile,
 *                             description, runInBackground, createdAt }
 *   pi-web:subagent-result  { status, completedAt, result?, error? }  (terminal records only)
 * That is exactly what the live extension (`piweb-family.ts`) and pi-web's own built-in
 * engine write; `readSubagentRun()` in pi-web is the reader.
 *
 * Why not the SDK: this runs under plain `node`, where pi's virtual module table (which is
 * what makes `@earendil-works/pi-coding-agent` importable from an extension) does not exist.
 * Appending the two JSON lines by hand keeps the script dependency-free; ids are generated
 * the way pi does (`randomUUID().slice(0, 8)`), checked against the file's own ids, and each
 * new entry chains off the child's current leaf.
 *
 * Safety: dry run by default, nothing is ever rewritten or truncated, a file that cannot be
 * parsed is skipped and never touched, and a child that already carries a marker is left
 * alone (so a second run reports 0 candidates).
 *
 * Usage:
 *   node piweb-family-backfill.mjs                       # dry run on ~/.pi/agent/sessions
 *   node piweb-family-backfill.mjs --write               # do it
 *   node piweb-family-backfill.mjs --root <dir> [--write]  # another tree (tests, fixtures)
 */

import { appendFileSync, closeSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const MARKER_TYPE = "pi-web:subagent";
const RESULT_TYPE = "pi-web:subagent-result";
const RECORD_TYPE = "subagents:record";
/** pi-web's discovery log: the layout-independent way to make a child visible (lib/session-discovery.ts). */
const DISCOVERY_FILE = "pi-web-session-discovery.jsonl";
/** A session header is one short line. */
const HEADER_MAX_BYTES = 64 * 1024;
const EXAMPLES = 3;
const DESCRIPTION_MAX = 60;

const args = process.argv.slice(2);

function argValue(name) {
  const index = args.indexOf(`--${name}`);
  if (index !== -1) return args[index + 1];
  const inline = args.find((argument) => argument.startsWith(`--${name}=`));
  return inline === undefined ? undefined : inline.slice(name.length + 3);
}

const write = args.includes("--write");
const root = resolve(argValue("root") ?? join(homedir(), ".pi", "agent", "sessions"));
// The log sits beside the sessions tree, where pi-web looks for it (`getAgentDir()`).
const logPath = join(resolve(root, ".."), DISCOVERY_FILE);

function samePath(left, right) {
  if (typeof left !== "string" || !left) return false;
  if (process.platform !== "win32") return left === right;
  return left.toLowerCase().replaceAll("/", "\\") === right.toLowerCase().replaceAll("/", "\\");
}

/** Paths as `sessionPathKey()` compares them in pi-web: one key per file. */
function sessionKey(filePath) {
  const value = String(filePath ?? "");
  return process.platform === "win32" ? value.toLowerCase().replaceAll("/", "\\") : value;
}

/** The child paths the log already declares: re-declaring one is not a write. */
function readDiscoveryLog() {
  let text;
  try {
    text = readFileSync(logPath, "utf8");
  } catch {
    return new Set();
  }
  const declared = new Set();
  for (const lineText of text.split("\n")) {
    if (!lineText) continue;
    try {
      const entry = JSON.parse(lineText);
      if (entry && entry.version === 1 && typeof entry.childSessionPath === "string") declared.add(sessionKey(entry.childSessionPath));
    } catch {
      // A torn or foreign line is not ours to fix.
    }
  }
  return declared;
}

function readFirstLine(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HEADER_MAX_BYTES);
    const bytesRead = readSync(fd, buffer, 0, HEADER_MAX_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } finally {
    closeSync(fd);
  }
}

function readHeader(filePath) {
  try {
    const header = JSON.parse(readFirstLine(filePath));
    return header && header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

function* jsonlFiles(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) yield* jsonlFiles(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield full;
  }
}

/** Every parseable `subagents:record` entry of one parent file. */
function readRecords(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const token = new RegExp(`"customType"\\s*:\\s*"${RECORD_TYPE}"`, "g");
  const records = [];
  let match;
  while ((match = token.exec(text)) !== null) {
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const newline = text.indexOf("\n", match.index + match[0].length);
    // A torn trailing line is left exactly as it is.
    if (newline === -1) continue;
    try {
      const entry = JSON.parse(text.slice(lineStart, newline));
      if (entry?.type === "custom" && entry.customType === RECORD_TYPE && entry.data && typeof entry.data === "object") {
        records.push(entry.data);
      }
    } catch {
      // Not JSON we can read: skip the line, never rewrite the file.
    }
  }
  return records;
}

/** The child file as the reader sees it: its entries, its marker's parent, whether it is settled, and its leaf. */
function readChildState(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const marked = new RegExp(`"customType"\\s*:\\s*"${MARKER_TYPE}"`).test(text);
  const ids = new Set();
  let leafId = null;
  let markerParentId = null;
  let settled = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.id === "string") {
        ids.add(entry.id);
        leafId = entry.id;
      }
      if (entry?.type !== "custom") continue;
      if (entry.customType === MARKER_TYPE && markerParentId === null) {
        // A marker with no readable parent id claims nothing: it is a mismatch, not a skip.
        markerParentId = typeof entry.data?.parentSessionId === "string" ? entry.data.parentSessionId : "";
      }
      if (entry.customType === RESULT_TYPE) settled = true;
    } catch {
      // A malformed line is not ours to fix.
    }
  }
  return { marked, markerParentId, settled, ids, leafId };
}

function nextId(taken) {
  for (let index = 0; index < 100; index += 1) {
    const id = randomUUID().slice(0, 8);
    if (!taken.has(id)) return id;
  }
  return randomUUID();
}

function isoOf(value) {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) return new Date().toISOString();
  return new Date(time).toISOString();
}

/** `readSubagentRun` reads completed / failed / aborted; anything else settles as interrupted. */
function resultStatus(status) {
  if (status === "completed" || status === "steered") return "completed";
  if (status === "aborted" || status === "stopped") return "aborted";
  if (status === "error") return "failed";
  return null;
}

/** The `pi-web:subagent-result` entry `readSubagentRun` settles a run with, or null when the status is not one it reads. */
function buildResultEntry({ record, parentId, taken }) {
  const status = resultStatus(record.status);
  if (!status) return null;
  return {
    type: "custom",
    customType: RESULT_TYPE,
    data: {
      status,
      completedAt: isoOf(record.completedAt),
      ...(typeof record.result === "string" && record.result ? { result: record.result } : {}),
      ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
    },
    id: nextId(taken),
    parentId,
    timestamp: new Date().toISOString(),
  };
}

function buildEntries({ record, parentPath, parentId, state }) {
  const taken = new Set(state.ids);
  const timestamp = new Date().toISOString();
  const entries = [];

  const markerId = nextId(taken);
  taken.add(markerId);
  entries.push({
    type: "custom",
    customType: MARKER_TYPE,
    data: {
      version: 1,
      parentSessionId: parentId,
      parentSessionPath: parentPath,
      profile: typeof record.type === "string" && record.type ? record.type : "general-purpose",
      description: typeof record.description === "string" && record.description ? record.description : "Subagent",
      // The record carries no spawn mode; the built-in engine writes false for a foreground run.
      runInBackground: false,
      createdAt: isoOf(record.startedAt),
    },
    id: markerId,
    parentId: state.leafId,
    timestamp,
  });

  const status = resultStatus(record.status);
  if (status) {
    const resultEntry = buildResultEntry({ record, parentId: markerId, taken });
    if (resultEntry) entries.push(resultEntry);
  }
  return entries;
}

function truncate(text) {
  const value = String(text ?? "");
  return value.length > DESCRIPTION_MAX ? `${value.slice(0, DESCRIPTION_MAX - 1)}…` : value;
}

const counts = { files: 0, records: 0, candidates: 0, noSessionFile: 0, missingFile: 0, parentMismatch: 0, marked: 0, wrote: 0, logLines: 0, logDeclared: 0, logWritten: 0 };
/** The repair pass' own counts: a marked child with no result entry reads as interrupted. */
const repair = { repairable: 0, settled: 0, noMarker: 0, parentMismatch: 0, wrote: 0, unmapped: [] };
const examples = [];
/** One candidate per child: several records may describe the same (resumed) agent. */
const byChild = new Map();

console.log(`piweb-family-backfill · ${write ? "WRITE" : "dry run"} · ${root}`);
console.log(`discovery log:   ${logPath}`);
const declaredKeys = readDiscoveryLog();

for (const parentPath of jsonlFiles(root)) {
  counts.files += 1;
  const records = readRecords(parentPath);
  counts.records += records.length;
  if (records.length === 0) continue;

  const parentHeader = readHeader(parentPath);
  const parentId = typeof parentHeader?.id === "string" ? parentHeader.id : undefined;
  if (!parentId) {
    counts.parentMismatch += records.length;
    continue;
  }

  for (const record of records) {
    const childFile = typeof record.sessionFile === "string" && record.sessionFile ? record.sessionFile : undefined;
    if (!childFile) {
      counts.noSessionFile += 1;
      continue;
    }
    const existing = byChild.get(childFile);
    if (existing) {
      // Keep the settled record over an earlier unsettled one.
      if (!existing.settled && resultStatus(record.status)) byChild.set(childFile, { record, parentPath, parentId, settled: true });
      continue;
    }
    byChild.set(childFile, { record, parentPath, parentId, settled: Boolean(resultStatus(record.status)) });
  }
}

for (const [childFile, candidate] of byChild) {
  // The repair pass first: a child stamped by an older build of the live extension carries
  // the marker and a `running` status but no result entry, so pi-web reads it as
  // `interrupted` forever while the parent's own record says the run finished. One entry,
  // and only where the marker names the parent the record was found in.
  const before = readChildState(childFile);
  if (before) {
    if (!before.marked) {
      repair.noMarker += 1;
    } else if (before.settled) {
      repair.settled += 1;
    } else if (before.markerParentId !== candidate.parentId) {
      repair.parentMismatch += 1;
    } else if (!resultStatus(candidate.record.status)) {
      repair.unmapped.push(`${childFile} · status ${String(candidate.record.status)}`);
    } else {
      repair.repairable += 1;
      if (write) {
        try {
          const entry = buildResultEntry({ record: candidate.record, parentId: before.leafId, taken: new Set(before.ids) });
          appendFileSync(childFile, `${JSON.stringify(entry)}\n`);
          repair.wrote += 1;
        } catch (error) {
          console.error(`  ! ${childFile}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  const state = readChildState(childFile);
  if (!state) {
    counts.missingFile += 1;
    continue;
  }
  const childHeader = readHeader(childFile);
  if (!childHeader || typeof childHeader.id !== "string" || !childHeader.id || !samePath(childHeader.parentSession, candidate.parentPath)) {
    counts.parentMismatch += 1;
    continue;
  }

  // The discovery log, independent of the marker: a child in a layout pi-web's directory
  // walk cannot see needs the declaration whether or not the marker is already there.
  const key = sessionKey(childFile);
  if (declaredKeys.has(key)) {
    counts.logDeclared += 1;
  } else {
    counts.logLines += 1;
    if (write) {
      try {
        appendFileSync(logPath, `${JSON.stringify({
          version: 1,
          parentSessionId: candidate.parentId,
          parentSessionPath: candidate.parentPath,
          childSessionId: childHeader.id,
          childSessionPath: childFile,
          createdAt: new Date().toISOString(),
        })}\n`);
        declaredKeys.add(key);
        counts.logWritten += 1;
      } catch (error) {
        console.error(`  ! ${logPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (state.marked) {
    counts.marked += 1;
    continue;
  }
  counts.candidates += 1;
  if (examples.length < EXAMPLES) {
    examples.push(`  ${childFile}  profile=${truncate(candidate.record.type || "general-purpose")}  description=${truncate(candidate.record.description || "Subagent")}`);
  }
  if (!write) continue;
  try {
    const entries = buildEntries({ record: candidate.record, parentPath: candidate.parentPath, parentId: candidate.parentId, state });
    // One append of complete lines: nothing already in the file is touched.
    appendFileSync(childFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    counts.wrote += 1;
  } catch (error) {
    console.error(`  ! ${childFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log(`files scanned:   ${counts.files}`);
console.log(`records found:   ${counts.records}`);
console.log(`candidates:      ${counts.candidates}`);
console.log(`skipped:         no session file ${counts.noSessionFile} · missing child file ${counts.missingFile} · parent mismatch ${counts.parentMismatch} · already marked ${counts.marked}`);
console.log(`log lines:       ${counts.logLines} to add · ${counts.logDeclared} already declared`);
console.log(`repairable:      ${repair.repairable}`);
console.log(`repair skipped:  already settled ${repair.settled} · no marker ${repair.noMarker} · parent mismatch ${repair.parentMismatch}`);
if (repair.unmapped.length > 0) {
  console.log(`status not mapped: ${repair.unmapped.length} (no result written; pi-web reads them as interrupted)`);
  for (const item of repair.unmapped.slice(0, EXAMPLES)) console.log(`  ${item}`);
}
if (write) console.log(`written:         ${counts.wrote} marker sets, ${counts.logWritten} log lines, ${repair.wrote} result entries`);
if (examples.length > 0) {
  console.log(write ? "wrote (first examples):" : "would write (first examples):");
  for (const line of examples) console.log(line);
}
