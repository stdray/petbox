// PetBox-layer gate — does the HARNESS CONFIG declare the petbox MCP server?
// (card role-prose-petbox-layer-split, design point 3; pi precedent: declaresPetbox in
// tools/pi/extensions/agent-rules.ts, keyed on the same config files.)
//
// The gate reads CONFIG, never the project registry: a registered PetBox project whose
// harness config does not declare `petbox` gets the generic role prose only, and the
// SessionStart banners stay off. Shapes mirror exactly what wire.ts's
// writeProjectMcpFiles writes:
//
//   claude-code  project <dir>/.mcp.json            mcpServers.petbox
//                home    ~/.claude.json            mcpServers.petbox
//                        (+ projects[<dir>].mcpServers.petbox — cc's local-scope nesting)
//   opencode     project <dir>/.opencode/opencode.json   mcp.petbox   (writer's shape)
//                home    ~/.config/opencode/opencode.json  mcp.petbox
//                        (mcpServers.petbox also accepted — defensive legacy spelling;
//                        an entry with enabled:false does NOT declare)
//   pi           project <dir>/.pi/mcp.json        mcpServers.petbox
//                home    ~/.pi/agent/mcp.json      mcpServers.petbox
//
// Effective-config semantics: the project file is checked first, then the home file — a
// server declared at either scope reaches the harness session. User-scope callers pass no
// projectDir and check the home file only. A broken/unreadable config NEVER throws and
// never hard-fails: it contributes no declaration and is reported in `broken` (doctor
// prints it; hooks simply stay off).
//
// Plain TS for native node type-stripping: zero deps.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessId } from "./harness-capabilities.ts";

export type PetboxGateResult = {
  /** True when some checked config declares a `petbox` MCP server for this harness. */
  readonly declared: boolean;
  /** The config file that declared it (first hit, project before home), else null. */
  readonly source: string | null;
  /** Config files that exist but could not be read/parsed — gate contribution: none. */
  readonly broken: ReadonlyArray<{ readonly path: string; readonly message: string }>;
  /** Every config file consulted, in order. */
  readonly checked: ReadonlyArray<string>;
};

type JsonRead =
  | { readonly kind: "ok"; readonly value: Record<string, unknown> }
  | { readonly kind: "missing" }
  | { readonly kind: "broken"; readonly message: string };

function readJsonObject(path: string): JsonRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    // ENOENT = simply not declared there; anything else (EACCES, EISDIR…) is "broken".
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "broken", message: e instanceof Error ? e.message : String(e) };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "broken", message: "config is not a JSON object" };
    }
    return { kind: "ok", value: parsed as Record<string, unknown> };
  } catch (e) {
    return { kind: "broken", message: e instanceof Error ? e.message : String(e) };
  }
}

function asServerMap(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function declaresIn(value: Record<string, unknown>, key: string): boolean {
  const entry = asServerMap(value[key])?.["petbox"];
  if (!entry || typeof entry !== "object") return false;
  // opencode honours `enabled`; the writer sets it true. enabled:false = not declared.
  if ((entry as Record<string, unknown>)["enabled"] === false) return false;
  return true;
}

function claudeDeclares(value: Record<string, unknown>, projectDir: string | undefined): boolean {
  if (declaresIn(value, "mcpServers")) return true;
  if (!projectDir) return false;
  // cc local scope nests per-project servers under projects[<abs path>].mcpServers — the
  // key is the path as cc recorded it; try it raw and with windows separators flipped.
  const projects = asServerMap(value["projects"]);
  if (!projects) return false;
  for (const key of new Set([projectDir, projectDir.replace(/\\/g, "/")])) {
    const scoped = asServerMap(projects[key]);
    if (scoped && declaresIn(scoped, "mcpServers")) return true;
  }
  return false;
}

function opencodeDeclares(value: Record<string, unknown>): boolean {
  // Writer shape is `mcp.petbox` (wire.ts writeProjectMcpFiles, serversKey "mcp");
  // `mcpServers.petbox` accepted defensively for hand-written/legacy configs.
  return declaresIn(value, "mcp") || declaresIn(value, "mcpServers");
}

/** Config paths consulted for a harness, project relative to `projectDir`, home to `homeDir`. */
export function petboxMcpConfigPaths(
  harness: string,
  opts: { readonly projectDir?: string; readonly homeDir: string },
): string[] {
  const paths: string[] = [];
  const project = opts.projectDir;
  switch (harness as HarnessId) {
    case "claude-code":
      if (project) paths.push(join(project, ".mcp.json"));
      paths.push(join(opts.homeDir, ".claude.json"));
      break;
    case "opencode":
      if (project) paths.push(join(project, ".opencode", "opencode.json"));
      paths.push(join(opts.homeDir, ".config", "opencode", "opencode.json"));
      break;
    case "pi":
      if (project) paths.push(join(project, ".pi", "mcp.json"));
      paths.push(join(opts.homeDir, ".pi", "agent", "mcp.json"));
      break;
    default:
      break; // unknown harness: no known config home — never invent a declaration
  }
  return paths;
}

/**
 * The petbox-layer gate for one harness against a project dir (optional) and a home dir.
 * Never throws: unreadable/broken configs are reported in `broken` and contribute nothing.
 */
export function declaresPetboxMcp(
  harness: string,
  opts: { readonly projectDir?: string; readonly homeDir: string },
): PetboxGateResult {
  const checked = petboxMcpConfigPaths(harness, opts);
  const broken: Array<{ path: string; message: string }> = [];
  let source: string | null = null;
  for (const path of checked) {
    const read = readJsonObject(path);
    if (read.kind === "missing") continue;
    if (read.kind === "broken") {
      broken.push({ path, message: read.message });
      continue;
    }
    const hit =
      harness === "opencode"
        ? opencodeDeclares(read.value)
        : harness === "claude-code"
          ? claudeDeclares(read.value, opts.projectDir)
          : declaresIn(read.value, "mcpServers");
    if (hit && source === null) source = path;
  }
  return { declared: source !== null, source, broken, checked };
}
