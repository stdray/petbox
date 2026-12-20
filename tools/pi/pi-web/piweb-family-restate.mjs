#!/usr/bin/env node
/**
 * Restates a child's `pi-web:subagent` marker when the original has drifted out of
 * BOTH bounded scan windows pi-web reads (head 256 KiB, tail 256 KiB).
 *
 * A long child writes the marker once, near its start; by the time it is 800 lines of
 * transcript the marker sits in the middle and pi-web classifies the session as a plain
 * `fork` even though the marker is perfectly valid. Newer children are covered by the
 * identity beacon the extension heartbeats every 45 s — this script repairs the ones
 * that finished before that existed.
 *
 * Append-only and idempotent: it appends one copy of the marker at the end (the tail
 * window) and skips any file whose tail already carries one. It never rewrites, never
 * touches a file without a marker, and never invents parentage the marker does not
 * already state.
 *
 *   node piweb-family-restate.mjs             # dry run (default)
 *   node piweb-family-restate.mjs --write     # append the markers
 *   node piweb-family-restate.mjs --root DIR  # other sessions root (tests)
 */
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const MARKER_TYPE = "pi-web:subagent";
const WINDOW = 256 * 1024;
const RESULT_TYPE = "pi-web:subagent-result";
const MARKER_TOKEN = new RegExp(`"customType"\\s*:\\s*"${MARKER_TYPE}"`);
const RESULT_TOKEN = new RegExp(`"customType"\\s*:\\s*"${RESULT_TYPE}"`);

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const rootIndex = args.indexOf("--root");
const SESSIONS_ROOT =
  rootIndex >= 0 && args[rootIndex + 1]
    ? args[rootIndex + 1]
    : join(homedir(), ".pi", "agent", "sessions");
const LOG_PATH =
  rootIndex >= 0
    ? join(args[rootIndex + 1], "..", "pi-web-session-discovery.jsonl")
    : join(homedir(), ".pi", "agent", "pi-web-session-discovery.jsonl");

/** Read a byte range; both ends of a big file are what pi-web's scanner sees. */
function readRange(path, start, length) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function windows(path, size) {
  const head = readRange(path, 0, Math.min(WINDOW, size));
  const tailStart = Math.max(0, size - WINDOW);
  const tail = tailStart === 0 ? head : readRange(path, tailStart, size - tailStart);
  return { head, tail };
}

/** The newest entry of one custom type, found by a full scan — offline repair only. */
function findNewest(text, token, type) {
  let found = null;
  for (const line of text.split("\n")) {
    if (!token.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === "custom" && entry.customType === type && entry.data && typeof entry.data === "object") {
      found = entry;
    }
  }
  return found;
}

/** Kept for the marker: the FIRST one is the declaration the reader would honour. */
function findMarker(text) {
  for (const line of text.split("\n")) {
    if (!MARKER_TOKEN.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === "custom" && entry.customType === MARKER_TYPE && entry.data && typeof entry.data === "object") {
      return entry;
    }
  }
  return null;
}

function lastEntryId(text) {
  const lines = text.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]);
      if (typeof entry?.id === "string") return entry.id;
    } catch {
      // A torn last line is exactly why we walk backwards.
    }
  }
  return undefined;
}

function declarations() {
  if (!existsSync(LOG_PATH)) return [];
  const paths = new Set();
  for (const line of readFileSync(LOG_PATH, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.childSessionPath === "string" && entry.childSessionPath) paths.add(entry.childSessionPath);
    } catch {
      // A torn log line is tolerated the same way the reader tolerates it.
    }
  }
  return [...paths];
}

const counts = { declared: 0, small: 0, visible: 0, noMarker: 0, restated: 0, resultsRestored: 0, written: 0 };
const examples = [];

for (const path of declarations()) {
  counts.declared += 1;
  if (!existsSync(path)) continue;
  const size = statSync(path).size;
  if (size <= 2 * WINDOW) {
    counts.small += 1;
    continue;
  }
  const { head, tail } = windows(path, size);
  const markerVisible = MARKER_TOKEN.test(head) || MARKER_TOKEN.test(tail);
  const resultVisible = RESULT_TOKEN.test(tail);
  const text = markerVisible && resultVisible ? "" : readFileSync(path, "utf8");
  const marker = markerVisible ? null : findMarker(text);
  // A finished long child keeps its result in the MIDDLE: the marker is not enough, the
  // reader settles the run from a lifecycle entry and must find one in the tail too.
  const result = resultVisible ? null : findNewest(text, RESULT_TOKEN, RESULT_TYPE);
  if (!marker && !result) {
    counts.visible += 1;
    continue;
  }
  if (!marker && !markerVisible && !findMarker(text)) {
    counts.noMarker += 1;
    continue;
  }
  if (marker) counts.restated += 1;
  if (result) counts.resultsRestored += 1;
  if (examples.length < 3) examples.push(`${path} (${size} B)`);
  if (!WRITE) continue;
  const leaf = lastEntryId(text);
  let parentId = leaf;
  const append = (customType, data) => {
    const id = randomUUID().slice(0, 8);
    appendFileSync(
      path,
      `${JSON.stringify({ type: "custom", customType, data, id, ...(parentId ? { parentId } : {}), timestamp: new Date().toISOString() })}\n`,
    );
    parentId = id;
  };
  if (marker) append(MARKER_TYPE, marker.data);
  if (result) append(RESULT_TYPE, result.data);
  counts.written += 1;
}

console.log(`piweb-family-restate · ${WRITE ? "WRITE" : "dry run"} · ${SESSIONS_ROOT}`);
console.log(`declared children: ${counts.declared}`);
console.log(`  small enough for one window: ${counts.small}`);
console.log(`  marker and result visible:   ${counts.visible}`);
console.log(`  no marker at all:            ${counts.noMarker}`);
console.log(`  marker outside both windows: ${counts.restated}`);
console.log(`  result outside the tail:     ${counts.resultsRestored}`);
if (WRITE) console.log(`  files repaired:              ${counts.written}`);
if (examples.length) console.log(`examples:\n  ${examples.join("\n  ")}`);
