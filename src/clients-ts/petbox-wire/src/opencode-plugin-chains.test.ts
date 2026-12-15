// Unit tests for the opencode v2 chain runtime hooks (opencode-plugin.ts phase 7):
// prompt reset to chain[0], retry advance + switchModel, variant filtering.
// Run: node --test src/opencode-plugin-chains.test.ts (via the package test script).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { petboxPluginV2Setup, registerOpencodeChainHooks, type ChainHookContext } from "./opencode-plugin.ts";
import type { ChainRuntimeFile } from "./chains.ts";

type Recorded = {
  hooks: Map<string, (event: any) => Promise<void>>;
  switches: Array<{ sessionID: string; model: any }>;
  setSessionModel: (model: any) => void;
};

function mockCtx(opts: {
  sessionModel?: any;
  sessionAgent?: string;
  modelList?: any[];
}): { ctx: ChainHookContext; rec: Recorded } {
  // Mutable session model: switchModel updates it (like opencode), setSessionModel simulates
  // a manual user switch between turns.
  let sessionModel = opts.sessionModel;
  const rec: Recorded = {
    hooks: new Map(),
    switches: [],
    setSessionModel: (model: any) => {
      sessionModel = model;
    },
  };
  const ctx: ChainHookContext = {
    session: {
      hook: async (name: string, cb: any) => {
        rec.hooks.set(name, cb);
        return {};
      },
      switchModel: async (input: any) => {
        rec.switches.push(input);
        sessionModel = input.model;
      },
      get: async () => ({ agent: opts.sessionAgent ?? "petbox-worker", model: sessionModel }),
    },
    model: {
      list: async () => opts.modelList ?? [],
    },
  };
  return { ctx, rec };
}

const RUNTIME: ChainRuntimeFile = {
  version: 1,
  agents: {
    worker: {
      chainId: "fast",
      candidates: [
        { providerID: "opencode-go", id: "m1", variant: "low" },
        { providerID: "other", id: "m2", variant: "high" },
        { providerID: "opencode-go", id: "m3" },
      ],
    },
  },
};

const ALL_MODELS = [
  { providerID: "opencode-go", id: "m1", variants: [{ id: "low" }] },
  { providerID: "other", id: "m2", variants: [{ id: "high" }] },
  { providerID: "opencode-go", id: "m3", variants: [] },
];

test("retry hook: retryable failure on candidate 1 switches to candidate 2 (cross-provider) and forces retry", async () => {
  const { ctx, rec } = mockCtx({ modelList: ALL_MODELS });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  const retry = rec.hooks.get("retry")!;
  const event: any = {
    sessionID: "ses_1",
    agent: "petbox-worker", // emitted name; runtime key is the slug "worker"
    model: { providerID: "opencode-go", id: "m1" },
    error: { status: 429, message: "slow down" },
    attempt: 1,
    decision: { retry: false },
  };
  await retry(event);
  assert.deepEqual(rec.switches, [
    { sessionID: "ses_1", model: { providerID: "other", id: "m2", variant: "high" } },
  ]);
  assert.deepEqual(event.decision, { retry: true, delay: 0 });
});

test("retry hook: last candidate, non-retryable error, unknown agent/model all leave the decision alone", async () => {
  const { ctx, rec } = mockCtx({ modelList: ALL_MODELS });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  const retry = rec.hooks.get("retry")!;

  const atLast: any = {
    sessionID: "s",
    agent: "worker",
    model: { providerID: "opencode-go", id: "m3" },
    error: { status: 503 },
    attempt: 3,
    decision: { retry: true, delay: 5000 },
  };
  await retry(atLast);
  assert.deepEqual(atLast.decision, { retry: true, delay: 5000 }); // untouched sentinel

  const badRequest: any = {
    sessionID: "s",
    agent: "worker",
    model: { providerID: "opencode-go", id: "m1" },
    error: { status: 400 },
    attempt: 1,
    decision: { retry: false },
  };
  await retry(badRequest);
  assert.deepEqual(badRequest.decision, { retry: false });

  const stranger: any = {
    sessionID: "s",
    agent: "scout",
    model: { providerID: "opencode-go", id: "m1" },
    error: { status: 429 },
    attempt: 1,
    decision: { retry: false },
  };
  await retry(stranger);
  assert.deepEqual(stranger.decision, { retry: false });
  assert.equal(rec.switches.length, 0);
});

test("retry hook: a candidate whose declared variants lack the thinking level loses the variant", async () => {
  const { ctx, rec } = mockCtx({
    modelList: [
      { providerID: "opencode-go", id: "m1", variants: [] },
      { providerID: "other", id: "m2", variants: [{ id: "medium" }] }, // "high" NOT declared
      { providerID: "opencode-go", id: "m3", variants: [] },
    ],
  });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  const event: any = {
    sessionID: "s",
    agent: "worker",
    model: { providerID: "opencode-go", id: "m1", variant: "low" },
    error: { status: 404 },
    attempt: 1,
    decision: { retry: false },
  };
  await rec.hooks.get("retry")!(event);
  assert.deepEqual(rec.switches, [{ sessionID: "s", model: { providerID: "other", id: "m2" } }]); // no variant key
});

test("prompt hook: new user turn resets a fallen-back session to chain[0]; already-first is a no-op", async () => {
  const fallen = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "other", id: "m2", variant: "high" },
    modelList: ALL_MODELS,
  });
  await registerOpencodeChainHooks(fallen.ctx, RUNTIME);
  await fallen.rec.hooks.get("prompt")!({ sessionID: "ses_9" });
  assert.deepEqual(fallen.rec.switches, [
    { sessionID: "ses_9", model: { providerID: "opencode-go", id: "m1", variant: "low" } },
  ]);

  const fresh = mockCtx({
    sessionAgent: "worker",
    sessionModel: { providerID: "opencode-go", id: "m1", variant: "low" },
    modelList: ALL_MODELS,
  });
  await registerOpencodeChainHooks(fresh.ctx, RUNTIME);
  await fresh.rec.hooks.get("prompt")!({ sessionID: "ses_10" });
  assert.equal(fresh.rec.switches.length, 0);
});

test("prompt hook: missing session.get or unknown agent never throws and never switches", async () => {
  const { ctx, rec } = mockCtx({ sessionAgent: "nobody", modelList: ALL_MODELS });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  await rec.hooks.get("prompt")!({ sessionID: "s" });
  assert.equal(rec.switches.length, 0);
});

test("v2 setup gate: unregistered project gets NO prompt/retry chain hooks even with non-empty per-project files (loud refusal, legacy ignored)", async () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-chains-gate-home-"));
  const projectDir = mkdtempSync(join(tmpdir(), "petbox-chains-gate-proj-")); // no projects.json entry: unregistered
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  const errorLines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errorLines.push(args.map(String).join(" "));
  };
  try {
    // Per-project schema (card wire-chains-runtime-per-project): another project's file
    // exists, there is NO user.json fallback, and the legacy global file is still lying
    // around. An unregistered directory must register no hooks — and must SAY why
    // (loud refusal), never quietly pick the other project's file or read the legacy one.
    mkdirSync(join(home, ".petbox", "wire-chains"), { recursive: true });
    const runtimeJson = JSON.stringify({
      version: 1,
      agents: { worker: { chainId: "fast", candidates: [{ providerID: "p", id: "m1" }, { providerID: "p", id: "m2" }] } },
    });
    writeFileSync(join(home, ".petbox", "wire-chains", "other-proj.json"), runtimeJson, "utf8");
    writeFileSync(join(home, ".petbox", "wire-chains.json"), runtimeJson, "utf8"); // legacy global: ignored, not migrated
    const hookNames: string[] = [];
    const ctx: any = {
      location: { directory: projectDir },
      session: {
        hook: async (name: string) => {
          hookNames.push(name);
          return { dispose: async () => {} };
        },
        context: async () => [],
        get: async () => ({ agent: "worker", model: { providerID: "p", id: "m2" } }),
        switchModel: async () => {
          throw new Error("switchModel must never be reached in an unregistered project");
        },
      },
      model: { list: async () => [] },
      event: { subscribe: async function* () {} },
    };
    await petboxPluginV2Setup(ctx);
    assert.ok(hookNames.includes("context"), "plugin loads and registers its normal context hook");
    assert.ok(!hookNames.includes("prompt"), "no prompt chain hook in an unregistered project");
    assert.ok(!hookNames.includes("retry"), "no retry chain hook in an unregistered project");
    const joined = errorLines.join("\n");
    assert.ok(
      joined.includes("cannot choose a project file") && joined.includes("other-proj"),
      `loud cannot-choose refusal naming the ignored project file(s), got: ${joined}`,
    );
    assert.ok(
      joined.includes("legacy chain runtime") && joined.includes("IGNORED"),
      `legacy global file logged + ignored (never migrated/read), got: ${joined}`,
    );
  } finally {
    console.error = origError;
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    rmSync(home, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("prompt hook debug: PETBOX_CHAIN_DEBUG logs the reset switch", async () => {
  const { ctx, rec } = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "other", id: "m2", variant: "high" },
    modelList: ALL_MODELS,
  });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  process.env["PETBOX_CHAIN_DEBUG"] = "1";
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_debug" });
  } finally {
    console.error = origError;
    if (prevDebug === undefined) delete process.env["PETBOX_CHAIN_DEBUG"];
    else process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
  assert.equal(rec.switches.length, 1);
  assert.ok(
    lines.some((l) => l.includes("[petbox-chains] prompt reset") && l.includes("ses_debug") && l.includes("opencode-go/m1")),
    `expected a prompt-reset debug line, got: ${lines.join(" | ")}`,
  );
});

test("triggers gate: a retry-only chain does not reset on prompt", async () => {
  const runtime: ChainRuntimeFile = {
    version: 1,
    agents: { worker: { ...RUNTIME.agents["worker"]!, triggers: ["retry"] } },
  };
  const { ctx, rec } = mockCtx({
    sessionAgent: "worker",
    sessionModel: { providerID: "other", id: "m2" },
    modelList: ALL_MODELS,
  });
  await registerOpencodeChainHooks(ctx, runtime);
  await rec.hooks.get("prompt")!({ sessionID: "s" });
  assert.equal(rec.switches.length, 0);
});

test("manual override: a model outside the chain survives the next prompt turn (no switchModel, debug line)", async () => {
  const { ctx, rec } = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "manual", id: "gpt-x" }, // user switched by hand, outside the chain
    modelList: ALL_MODELS,
  });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  process.env["PETBOX_CHAIN_DEBUG"] = "1";
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_manual" });
  } finally {
    console.error = origError;
    if (prevDebug === undefined) delete process.env["PETBOX_CHAIN_DEBUG"];
    else process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
  assert.equal(rec.switches.length, 0, "manual override must not be clobbered back to chain[0]");
  assert.ok(
    lines.some((l) => l.includes("manual override respected") && l.includes("ses_manual") && l.includes("manual/gpt-x")),
    `expected a manual-override debug line, got: ${lines.join(" | ")}`,
  );
});

test("manual override: returning to a candidate resumes prompt reset to chain[0] and retry advance", async () => {
  const { ctx, rec } = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "other", id: "m2", variant: "high" }, // candidate 2 (fallen back)
    modelList: ALL_MODELS,
  });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  await rec.hooks.get("prompt")!({ sessionID: "s1" }); // in-chain → reset to chain[0]
  assert.deepEqual(rec.switches, [
    { sessionID: "s1", model: { providerID: "opencode-go", id: "m1", variant: "low" } },
  ]);

  rec.setSessionModel({ providerID: "manual", id: "gpt-x" }); // user overrides by hand
  await rec.hooks.get("prompt")!({ sessionID: "s2" });
  assert.equal(rec.switches.length, 1, "outside the chain the prompt hook must no-op");

  rec.setSessionModel({ providerID: "other", id: "m2", variant: "high" }); // user returns to a candidate
  await rec.hooks.get("prompt")!({ sessionID: "s3" });
  assert.equal(rec.switches.length, 2, "back on a candidate, the reset resumes");
  assert.deepEqual(rec.switches[1], {
    sessionID: "s3",
    model: { providerID: "opencode-go", id: "m1", variant: "low" },
  });

  const retryEvent: any = {
    sessionID: "s3",
    agent: "worker",
    model: { providerID: "opencode-go", id: "m1" }, // current candidate fails retryably
    error: { status: 429 },
    attempt: 1,
    decision: { retry: false },
  };
  await rec.hooks.get("retry")!(retryEvent);
  assert.equal(rec.switches.length, 3, "back on a candidate, the retry advance resumes");
  assert.deepEqual(rec.switches[2], {
    sessionID: "s3",
    model: { providerID: "other", id: "m2", variant: "high" },
  });
  assert.deepEqual(retryEvent.decision, { retry: true, delay: 0 });
});

test("retry hook: a failing model outside the chain leaves opencode's decision alone", async () => {
  const { ctx, rec } = mockCtx({ modelList: ALL_MODELS });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  const event: any = {
    sessionID: "s",
    agent: "worker", // known chain agent, but the current model is a manual override
    model: { providerID: "manual", id: "gpt-x" },
    error: { status: 429, message: "slow down" },
    attempt: 1,
    decision: { retry: false, delay: 5000 },
  };
  await rec.hooks.get("retry")!(event);
  assert.equal(rec.switches.length, 0);
  assert.deepEqual(event.decision, { retry: false, delay: 5000 }); // untouched sentinel
});
