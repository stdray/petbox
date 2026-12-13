// Unit tests for the opencode v2 chain runtime hooks (opencode-plugin.ts phase 7):
// prompt reset to chain[0], retry advance + switchModel, variant filtering.
// Run: node --test src/opencode-plugin-chains.test.ts (via the package test script).

import assert from "node:assert/strict";
import { test } from "node:test";
import { registerOpencodeChainHooks, type ChainHookContext } from "./opencode-plugin.ts";
import type { ChainRuntimeFile } from "./chains.ts";

type Recorded = {
  hooks: Map<string, (event: any) => Promise<void>>;
  switches: Array<{ sessionID: string; model: any }>;
};

function mockCtx(opts: {
  sessionModel?: any;
  sessionAgent?: string;
  modelList?: any[];
}): { ctx: ChainHookContext; rec: Recorded } {
  const rec: Recorded = { hooks: new Map(), switches: [] };
  const ctx: ChainHookContext = {
    session: {
      hook: async (name: string, cb: any) => {
        rec.hooks.set(name, cb);
        return {};
      },
      switchModel: async (input: any) => {
        rec.switches.push(input);
      },
      get: async () => ({ agent: opts.sessionAgent ?? "petbox-worker", model: opts.sessionModel }),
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
