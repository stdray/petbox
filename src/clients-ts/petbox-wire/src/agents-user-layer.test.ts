// Tests for the `agents-user` delivery component (card: wire-profile-declares-roles §23):
//   - unit: the source is found in the profile catalog (atom layers local > overlay > public,
//     `agents/` subdir), an absent/empty dir has no opinion;
//   - unit: materialization copies the layer's OWN documents only (layer.json + petbox-*),
//     verbatim, idempotently, leaving destination documents the source does not carry in place;
//   - unit: a present-but-broken source refuses BEFORE any write (nothing materialized);
//   - e2e: `apply --harness <list> --only agents-user` materializes ~/.petbox/agents from the
//     overlay catalog, a second run is a true no-op, and a machine with no source at all exits
//     4 (incomplete) naming every path it looked at.
//
// Run: node --test src/agents-user-layer.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AGENTS_USER_SOURCE_SUBDIR,
  agentsUserDestDir,
  agentsUserLayerChars,
  agentsUserSourceCandidates,
  findAgentsUserLayerSource,
  materializeAgentsUserLayer,
} from "./agents-user-layer.ts";
import { LayerSourceError, layerDocumentFiles } from "./layer-cascade.ts";
import { makeGitWorkingTree } from "./test-git-tree.ts";
import { WIRE_EXIT } from "./wire-exit.ts";

const WIRE_TS = join(import.meta.dirname, "wire.ts");

function freshDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function runWire(
  args: string[],
  homeDir: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ out: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WIRE_TS, ...args], {
      cwd,
      env: {
        ...process.env,
        USERPROFILE: homeDir,
        HOME: homeDir,
        HOMEDRIVE: undefined,
        HOMEPATH: undefined,
        ...extraEnv,
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ out, status }));
  });
}

/** A minimal, VALID user definition layer: a prose override for the shipped `worker` role. */
function writeLayer(dir: string, prose = "Custom prose for the worker role.\n"): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "layer.json"), JSON.stringify({ name: "user", mode: "overlay" }, null, 2), "utf8");
  writeFileSync(join(dir, "petbox-worker.md"), prose, "utf8");
}

test("findAgentsUserLayerSource: the catalog's agents/ dir, local > overlay > public precedence", () => {
  const home = freshDir("petbox-wire-agents-user-home-");
  const local = join(home, "atoms");
  const overlay = join(home, "overlay");
  try {
    const env = { PETBOX_ATOMS_DIR: local, PETBOX_OVERLAY_DIR: overlay, PETBOX_CATALOG_DIR: join(home, "public") };
    // Nothing anywhere = no opinion, never an error.
    assert.equal(findAgentsUserLayerSource(home, env), undefined);
    // An EMPTY agents/ dir states nothing either (isLayerDirectory's rule).
    mkdirSync(join(overlay, AGENTS_USER_SOURCE_SUBDIR), { recursive: true });
    assert.equal(findAgentsUserLayerSource(home, env), undefined);
    // overlay carries one → it wins.
    writeLayer(join(overlay, AGENTS_USER_SOURCE_SUBDIR));
    const viaOverlay = findAgentsUserLayerSource(home, env);
    assert.equal(viaOverlay?.source, "overlay");
    assert.equal(viaOverlay?.dir, join(overlay, AGENTS_USER_SOURCE_SUBDIR));
    // local carrying one outranks overlay (the atom registry's own precedence).
    writeLayer(join(local, AGENTS_USER_SOURCE_SUBDIR), "Local prose.\n");
    const viaLocal = findAgentsUserLayerSource(home, env);
    assert.equal(viaLocal?.source, "local");
    assert.deepEqual(
      agentsUserSourceCandidates(home, env).map((c) => c.source),
      ["local", "overlay", "public"],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("materialize: copies the layer's own documents verbatim, ignores non-documents, is idempotent, keeps foreign dest files", () => {
  const src = freshDir("petbox-wire-agents-src-");
  const dest = freshDir("petbox-wire-agents-dest-");
  try {
    writeLayer(src, "Prose from the profile catalog.\n");
    // Non-layer files must never travel: they are not documents, they are desktop litter.
    writeFileSync(join(src, "README.md"), "# notes\n", "utf8");
    writeFileSync(join(src, ".DS_Store"), "junk", "utf8");
    assert.deepEqual(layerDocumentFiles(src), ["layer.json", "petbox-worker.md"]);

    // A destination document the source does not carry — reported, never deleted.
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "petbox-scout.md"), "owner's own scout prose\n", "utf8");

    const first = materializeAgentsUserLayer({ sourceDir: src, destDir: dest });
    assert.deepEqual(
      first.files.map((f) => [f.file, f.outcome]),
      [
        ["layer.json", "new"],
        ["petbox-worker.md", "new"],
      ],
    );
    assert.deepEqual(first.kept, ["petbox-scout.md"]);
    assert.equal(readFileSync(join(dest, "petbox-worker.md"), "utf8"), "Prose from the profile catalog.\n");
    assert.equal(existsSync(join(dest, "README.md")), false, "non-documents never travel");
    assert.equal(existsSync(join(dest, ".DS_Store")), false);
    assert.equal(readFileSync(join(dest, "petbox-scout.md"), "utf8"), "owner's own scout prose\n");

    // Second run: byte-identical → unchanged, nothing rewritten.
    const second = materializeAgentsUserLayer({ sourceDir: src, destDir: dest });
    assert.deepEqual(
      second.files.map((f) => f.outcome),
      ["unchanged", "unchanged"],
    );

    // A dry run computes the same outcomes and writes nothing (proved on a fresh dest).
    const dryDest = freshDir("petbox-wire-agents-dry-");
    const dry = materializeAgentsUserLayer({ sourceDir: src, destDir: dryDest, dryRun: true });
    assert.deepEqual(
      dry.files.map((f) => f.outcome),
      ["new", "new"],
    );
    assert.deepEqual(layerDocumentFiles(dryDest), []);
    rmSync(dryDest, { recursive: true, force: true });
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("materialize: a present-but-broken source refuses and writes NOTHING", () => {
  const src = freshDir("petbox-wire-agents-broken-");
  const dest = freshDir("petbox-wire-agents-dest-");
  try {
    writeLayer(src);
    writeFileSync(join(src, "petbox-worker.json"), "{not json", "utf8");
    assert.throws(
      () => materializeAgentsUserLayer({ sourceDir: src, destDir: dest }),
      (err: unknown) => err instanceof LayerSourceError && /petbox-worker\.json/.test(err.message),
    );
    assert.deepEqual(layerDocumentFiles(dest), [], "a broken source must not leave a half-copied layer behind");
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("agentsUserLayerChars: counts only the layer documents; an absent source is 0 chars", () => {
  const src = freshDir("petbox-wire-agents-chars-");
  try {
    assert.equal(agentsUserLayerChars(undefined), 0);
    writeLayer(src, "12345");
    assert.equal(
      agentsUserLayerChars(src),
      readFileSync(join(src, "layer.json"), "utf8").length + 5,
    );
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
});

test("apply --only agents-user materializes ~/.petbox/agents from the overlay catalog; the second run is a no-op", async () => {
  const home = freshDir("petbox-wire-agents-user-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-agents-user-proj-"));
  const overlay = freshDir("petbox-wire-agents-user-overlay-");
  try {
    writeLayer(join(overlay, AGENTS_USER_SOURCE_SUBDIR), "Overlay prose for worker.\n");
    const env = { PETBOX_OVERLAY_DIR: overlay };
    const dest = agentsUserDestDir(home);

    const first = await runWire(
      ["apply", "--harness", "claude-code", "--offline", "--only", "agents-user"],
      home,
      project,
      env,
    );
    assert.equal(first.status, WIRE_EXIT.ok, first.out);
    assert.equal(readFileSync(join(dest, "petbox-worker.md"), "utf8"), "Overlay prose for worker.\n");
    assert.equal(
      JSON.parse(readFileSync(join(dest, "layer.json"), "utf8")).mode,
      "overlay",
    );
    assert.match(first.out, /apply \[agents-user\]: user layer .* 2 new, 0 updated, 0 unchanged/);
    assert.match(first.out, /source overlay=/);
    // The delivery summary states the component's fate — it was selected, so the token is there.
    assert.match(first.out, /agents-user=delivered/);

    const second = await runWire(
      ["apply", "--harness", "claude-code", "--offline", "--only", "agents-user"],
      home,
      project,
      env,
    );
    assert.equal(second.status, WIRE_EXIT.ok, second.out);
    assert.match(second.out, /0 new, 0 updated, 2 unchanged/);
    assert.match(second.out, /agents-user=delivered/);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  }
});

test("the delivery summary mentions agents-user ONLY when the component was selected", async () => {
  const home = freshDir("petbox-wire-agents-user-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-agents-user-proj-"));
  try {
    const run = await runWire(["apply", "--harness", "claude-code", "--offline"], home, project);
    assert.equal(run.status, WIRE_EXIT.ok, run.out);
    assert.match(run.out, /apply: summary .* protocol=skipped gitignore=delivered/);
    assert.ok(
      !/agents-user=/.test(run.out),
      `a run that never selected agents-user must not talk about it in the summary:\n${run.out}`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("apply --only agents-user with no catalog source anywhere exits 4 (incomplete) and names every path checked", async () => {
  const home = freshDir("petbox-wire-agents-user-home-");
  const project = makeGitWorkingTree(freshDir("petbox-wire-agents-user-proj-"));
  try {
    const run = await runWire(
      ["apply", "--harness", "claude-code", "--offline", "--only", "agents-user"],
      home,
      project,
    );
    assert.equal(run.status, WIRE_EXIT.incomplete, run.out);
    assert.match(run.out, /apply \[agents-user\]: no user-layer source found — nothing materialized/);
    assert.match(run.out, /local=.*atoms.*agents/);
    assert.match(run.out, /overlay=.*overlay.*agents/);
    assert.match(run.out, /public=.*catalogs.*public.*agents/);
    assert.equal(existsSync(agentsUserDestDir(home)), false, "nothing was created");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
