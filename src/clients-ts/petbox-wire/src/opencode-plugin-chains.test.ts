// Unit tests for the opencode v2 chain runtime hooks (opencode-plugin.ts phase 7):
// prompt reset to chain[0], retry advance + switchModel, variant filtering.
// Run: node --test src/opencode-plugin-chains.test.ts (via the package test script).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { petboxPluginV2Setup, registerOpencodeChainHooks, type ChainHookContext } from "./opencode-plugin.ts";
import type { ChainRuntimeFile } from "./chains.ts";
import { readWireLogTail } from "./wire-log.ts";

type Recorded = {
  hooks: Map<string, (event: any) => Promise<void>>;
  switches: Array<{ sessionID: string; model: any }>;
  setSessionModel: (model: any) => void;
};

function mockCtx(opts: {
  sessionModel?: any;
  sessionAgent?: any;
  modelList?: unknown;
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
      // `sessionAgent: null` / `sessionModel: null` are REAL opencode v2.5.1 readings (a plain
      // `opencode run` reports agent:null, model:null) — pass them through verbatim instead of
      // defaulting; an ABSENT sessionAgent key keeps the historical "petbox-worker" default.
      get: async () => ({
        agent: "sessionAgent" in opts ? opts.sessionAgent : "petbox-worker",
        model: sessionModel,
      }),
    },
    model: {
      list: async () => (opts.modelList === undefined ? [] : opts.modelList),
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
    agent: "petbox-worker",
    model: { providerID: "opencode-go", id: "m3" },
    error: { status: 503 },
    attempt: 3,
    decision: { retry: true, delay: 5000 },
  };
  await retry(atLast);
  assert.deepEqual(atLast.decision, { retry: true, delay: 5000 }); // untouched sentinel

  const badRequest: any = {
    sessionID: "s",
    agent: "petbox-worker",
    model: { providerID: "opencode-go", id: "m1" },
    error: { status: 400 },
    attempt: 1,
    decision: { retry: false },
  };
  await retry(badRequest);
  assert.deepEqual(badRequest.decision, { retry: false });

  const stranger: any = {
    sessionID: "s",
    agent: "petbox-scout",
    model: { providerID: "opencode-go", id: "m1" },
    error: { status: 429 },
    attempt: 1,
    decision: { retry: false },
  };
  await retry(stranger);
  assert.deepEqual(stranger.decision, { retry: false });
  assert.equal(rec.switches.length, 0);
});

test("retry hook: a candidate whose declared variants lack the thinking level loses the variant (loud: one line per dropped candidate)", async () => {
  const { ctx, rec } = mockCtx({
    modelList: [
      { providerID: "opencode-go", id: "m1", variants: [] },
      { providerID: "other", id: "m2", variants: [{ id: "medium" }] }, // "high" NOT declared
      { providerID: "opencode-go", id: "m3", variants: [] },
    ],
  });
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
  } finally {
    console.error = origError;
  }
  const event: any = {
    sessionID: "s",
    agent: "petbox-worker",
    model: { providerID: "opencode-go", id: "m1", variant: "low" },
    error: { status: 404 },
    attempt: 1,
    decision: { retry: false },
  };
  await rec.hooks.get("retry")!(event);
  assert.deepEqual(rec.switches, [{ sessionID: "s", model: { providerID: "other", id: "m2" } }]); // no variant key

  // Candidate 1 (m1, variant "low") is dropped too — two dropped candidates, two loud lines.
  const drops = lines.filter((l) => l.includes("[petbox-chains]") && l.includes("variant DROPPED"));
  assert.equal(drops.length, 2, `one line per dropped candidate, got: ${lines.join(" | ")}`);
  const m2Drops = drops.filter((l) => l.includes("candidate=other/m2") && l.includes("variant=high"));
  assert.equal(m2Drops.length, 1, `exactly one line names the m2/high drop, got: ${lines.join(" | ")}`);
  assert.ok(
    m2Drops[0]!.includes("agent=petbox-worker") && m2Drops[0]!.includes("chain=fast"),
    `line carries agent + chain, got: ${m2Drops[0]}`,
  );
  assert.equal(
    drops.filter((l) => l.includes("candidate=opencode-go/m1") && l.includes("variant=low")).length,
    1,
    `exactly one line names the m1/low drop, got: ${lines.join(" | ")}`,
  );
});

test("model list unreadable (list throws): one loud pass-through line, variants kept as declared", async () => {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const { ctx, rec } = mockCtx({
      sessionModel: { providerID: "other", id: "m2", variant: "high" },
      modelList: ALL_MODELS,
    });
    (ctx.model as any).list = async () => {
      throw new Error("provider catalog offline");
    };
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_unreadable" });
    // Pass-through: the first candidate keeps its declared variant.
    assert.deepEqual(rec.switches, [
      { sessionID: "ses_unreadable", model: { providerID: "opencode-go", id: "m1", variant: "low" } },
    ]);
  } finally {
    console.error = origError;
  }
  const unreadable = lines.filter((l) => l.includes("[petbox-chains] model list UNREADABLE"));
  assert.equal(unreadable.length, 1, `exactly one unreadable-list line, got: ${lines.join(" | ")}`);
  assert.ok(unreadable[0]!.includes("provider catalog offline"), `names the error: ${unreadable[0]}`);
  assert.equal(
    lines.filter((l) => l.includes("variant DROPPED")).length,
    0,
    "pass-through must not report drops",
  );
});

test("model list shape: bare array AND opencode v2.5 {location, data} object both restore the variant-DROPPED guard", async () => {
  const declared = [
    { providerID: "opencode-go", id: "m1", variants: [] },
    { providerID: "other", id: "m2", variants: [{ id: "medium" }] }, // "high" NOT declared
    { providerID: "opencode-go", id: "m3", variants: [] },
  ];
  const shapes: Array<[string, unknown]> = [
    ["array", declared],
    // observed live on opencode v2.5.1: isArray:false, keys ["location","data"]
    ["object {location, data}", { location: { directory: "/repo" }, data: declared }],
  ];
  for (const [label, modelList] of shapes) {
    const { ctx, rec } = mockCtx({ modelList });
    const lines: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await registerOpencodeChainHooks(ctx, RUNTIME);
    } finally {
      console.error = origError;
    }
    assert.equal(
      lines.filter((l) => l.includes("model list UNREADABLE")).length,
      0,
      `${label}: a readable list must not log UNREADABLE, got: ${lines.join(" | ")}`,
    );
    const event: any = {
      sessionID: "s",
      agent: "petbox-worker",
      model: { providerID: "opencode-go", id: "m1", variant: "low" },
      error: { status: 404 },
      attempt: 1,
      decision: { retry: false },
    };
    await rec.hooks.get("retry")!(event);
    // m2's undeclared variant "high" is DROPPED: the switch carries no variant key.
    assert.deepEqual(
      rec.switches,
      [{ sessionID: "s", model: { providerID: "other", id: "m2" } }],
      `${label}: variant-DROPPED guard must shape the switch`,
    );
    const drops = lines.filter((l) => l.includes("[petbox-chains]") && l.includes("variant DROPPED"));
    assert.equal(drops.length, 2, `${label}: one drop line per dropped candidate, got: ${lines.join(" | ")}`);
  }
});

test("model list unreadable (garbage shape): loud UNREADABLE line, variants pass through unvalidated", async () => {
  const garbageShapes: Array<[string, unknown]> = [
    ["empty object", {}],
    ["object with non-array data", { data: "not-an-array" }],
    ["null", null],
    ["number", 42],
  ];
  for (const [label, modelList] of garbageShapes) {
    const { ctx, rec } = mockCtx({
      sessionModel: { providerID: "other", id: "m2", variant: "high" },
      modelList,
    });
    const lines: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await registerOpencodeChainHooks(ctx, RUNTIME);
      await rec.hooks.get("prompt")!({ sessionID: `ses_garbage_${label}` });
    } finally {
      console.error = origError;
    }
    // Pass-through: the first candidate keeps its declared variant.
    assert.deepEqual(
      rec.switches,
      [{ sessionID: `ses_garbage_${label}`, model: { providerID: "opencode-go", id: "m1", variant: "low" } }],
      `${label}: unreadable list must pass candidates through unchanged`,
    );
    const unreadable = lines.filter((l) => l.includes("[petbox-chains] model list UNREADABLE"));
    assert.equal(unreadable.length, 1, `${label}: exactly one unreadable-list line, got: ${lines.join(" | ")}`);
    assert.equal(
      lines.filter((l) => l.includes("variant DROPPED")).length,
      0,
      `${label}: pass-through must not report drops`,
    );
  }
});

test("lookup: only emitted petbox-<slug> names match — bare role names never switch or touch the decision", async () => {
  for (const agent of ["worker", "scout"]) {
    const { ctx, rec } = mockCtx({
      sessionAgent: agent,
      sessionModel: { providerID: "other", id: "m2", variant: "high" },
      modelList: ALL_MODELS,
    });
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: `ses_bare_${agent}` });
    assert.equal(rec.switches.length, 0, `bare '${agent}' must not trigger a prompt reset`);
    const event: any = {
      sessionID: `ses_bare_${agent}`,
      agent,
      model: { providerID: "opencode-go", id: "m1", variant: "low" },
      error: { status: 429 },
      attempt: 1,
      decision: { retry: false, delay: 5000 },
    };
    await rec.hooks.get("retry")!(event);
    assert.equal(rec.switches.length, 0, `bare '${agent}' must not switch on retry`);
    assert.deepEqual(event.decision, { retry: false, delay: 5000 }, `bare '${agent}' leaves the decision untouched`);
  }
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
    sessionAgent: "petbox-worker",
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

test("v2 setup: an UNREGISTERED directory with the user-scope fallback (user.json) registers chain hooks — for a worker AND for the primary agent (card wire-chain-runtime-user-scope)", async () => {
  const home = mkdtempSync(join(tmpdir(), "petbox-chains-userscope-home-"));
  const projectDir = mkdtempSync(join(tmpdir(), "petbox-chains-userscope-proj-")); // no projects.json entry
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
    // Machine-wide fallback (written by `petbox-wire apply --harness opencode --roles=user`) plus
    // ANOTHER project's file, which an unregistered directory must still never borrow.
    mkdirSync(join(home, ".petbox", "wire-chains"), { recursive: true });
    const runtimeJson = JSON.stringify({
      version: 1,
      agents: {
        worker: { chainId: "fast", candidates: [{ providerID: "p", id: "m1" }, { providerID: "p", id: "m2" }] },
        orchestrator: { chainId: "fast", candidates: [{ providerID: "p", id: "m1" }, { providerID: "p", id: "m2" }] },
      },
    });
    writeFileSync(join(home, ".petbox", "wire-chains", "other-proj.json"), runtimeJson, "utf8");
    writeFileSync(join(home, ".petbox", "wire-chains", "user.json"), runtimeJson, "utf8");

    const hooks = new Map<string, (event: any) => Promise<void>>();
    const switches: Array<{ sessionID: string; model: any }> = [];
    let sessionAgent = "petbox-worker";
    let sessionModel: any = { providerID: "p", id: "m2" };
    const ctx: any = {
      location: { directory: projectDir },
      session: {
        hook: async (name: string, cb: any) => {
          hooks.set(name, cb);
          return { dispose: async () => {} };
        },
        context: async () => [],
        get: async () => ({ agent: sessionAgent, model: sessionModel }),
        switchModel: async (input: any) => {
          switches.push(input);
          sessionModel = input.model;
        },
      },
      model: { list: async () => [] },
      event: { subscribe: async function* () {} },
    };
    await petboxPluginV2Setup(ctx);
    assert.ok(hooks.has("prompt") && hooks.has("retry"), `user.json fallback registers the chain hooks, saw: ${[...hooks.keys()].join(",")}`);

    // A chain-bound worker session in the unregistered directory is reset to chain[0].
    await hooks.get("prompt")!({ sessionID: "ses_u" });
    assert.deepEqual(switches, [{ sessionID: "ses_u", model: { providerID: "p", id: "m1" } }]);

    // The PRIMARY agent (opencode's default_agent → `petbox-orchestrator`) is chain-governed the
    // same way: the lookup strips the emitted `petbox-` prefix and finds `orchestrator`.
    sessionAgent = "petbox-orchestrator";
    sessionModel = { providerID: "p", id: "m2" };
    await hooks.get("prompt")!({ sessionID: "ses_o" });
    assert.deepEqual(switches[1], { sessionID: "ses_o", model: { providerID: "p", id: "m1" } });

    // A session running some OTHER agent in the same unwired directory is never switched (and
    // never logged about): only emitted petbox-<slug> names are chain-governed.
    sessionAgent = "build";
    sessionModel = { providerID: "p", id: "m2" };
    await hooks.get("prompt")!({ sessionID: "ses_foreign" });
    assert.equal(switches.length, 2, "a foreign agent is never switched, even with the user fallback present");
    assert.ok(
      !errorLines.join("\n").includes("IGNORED") && !errorLines.join("\n").includes("cannot choose a project file"),
      `no cannot-choose refusal when the user fallback exists, got: ${errorLines.join(" | ")}`,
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

test("v2 setup: a throwing hook registration is loud (stderr + wire.log) and the plugin still loads; the healthy path stays quiet", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "petbox-chains-regfail-home-")));
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), "petbox-chains-regfail-proj-")));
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
    mkdirSync(join(home, ".petbox", "wire-chains"), { recursive: true });
    mkdirSync(join(home, ".petbox", "wire-preloads"), { recursive: true });
    writeFileSync(
      join(home, ".petbox", "projects.json"),
      JSON.stringify({
        entries: [{ prefix: projectDir, project: "regfail-proj", envVar: "PETBOX_REGFAIL_KEY", baseUrl: "http://127.0.0.1:9" }],
      }),
      "utf8",
    );
    writeFileSync(join(home, ".petbox", "keys.json"), JSON.stringify({ PETBOX_REGFAIL_KEY: "fake-key" }), "utf8");
    writeFileSync(
      join(home, ".petbox", "wire-chains", "regfail-proj.json"),
      JSON.stringify({ version: 1, agents: { worker: { chainId: "fast", candidates: [{ providerID: "prov", id: "m1" }] } } }),
      "utf8",
    );
    writeFileSync(
      join(home, ".petbox", "wire-preloads", "regfail-proj.json"),
      JSON.stringify({ version: 1, agents: { worker: { skills: ["marker-skill"] } } }),
      "utf8",
    );

    const makeCtx = (failingHooks: ReadonlySet<string>) => {
      const hookNames: string[] = [];
      const ctx: any = {
        location: { directory: projectDir },
        session: {
          hook: async (name: string) => {
            if (failingHooks.has(name)) throw new Error(`hook '${name}' refused by test ctx`);
            hookNames.push(name);
            return {};
          },
          context: async () => [],
          get: async () => ({ agent: "petbox-worker", model: { providerID: "prov", id: "m2" } }),
          switchModel: async () => {},
        },
        model: { list: async () => [] },
        skill: { list: async () => ({ data: [] }) },
        event: { subscribe: async function* () {} },
      };
      return { ctx, hookNames };
    };

    // Failing path: chains registration (prompt) and preload registration (compaction) both throw.
    const failing = makeCtx(new Set(["prompt", "retry", "compaction", "generate"]));
    await petboxPluginV2Setup(failing.ctx); // must not throw — the plugin still loads
    assert.ok(failing.hookNames.includes("context"), "the normal pull-memory context hook still registers");
    const joined = errorLines.join("\n");
    assert.ok(
      joined.includes("[petbox-chains] hook registration FAILED — chains inactive this session: hook 'prompt' refused by test ctx"),
      `loud chains registration failure, got: ${joined}`,
    );
    assert.ok(
      joined.includes("[petbox-preload] hook registration FAILED — preloads inactive this session: hook 'compaction' refused by test ctx"),
      `loud preload registration failure, got: ${joined}`,
    );
    const logLines = readWireLogTail(50, home);
    assert.ok(
      logLines.some(
        (l) =>
          l.includes("[opencode-plugin]") &&
          l.includes("[petbox-chains] hook registration FAILED") &&
          l.includes("refused by test ctx"),
      ),
      `wire.log traces the chain registration failure, got: ${logLines.join(" | ")}`,
    );
    assert.ok(
      logLines.some(
        (l) =>
          l.includes("[opencode-plugin]") &&
          l.includes("[petbox-preload] hook registration FAILED") &&
          l.includes("refused by test ctx"),
      ),
      `wire.log traces the preload registration failure, got: ${logLines.join(" | ")}`,
    );

    // Healthy path: every hook registers and no hidden-breakage line is emitted.
    errorLines.length = 0;
    const healthy = makeCtx(new Set());
    await petboxPluginV2Setup(healthy.ctx);
    assert.ok(
      ["context", "prompt", "retry", "compaction", "generate"].every((n) => healthy.hookNames.includes(n)),
      `all hooks registered, saw: ${healthy.hookNames.join(",")}`,
    );
    const noisy = errorLines.filter((l) => l.includes("FAILED") || l.includes("UNREADABLE") || l.includes("DROPPED"));
    assert.deepEqual(noisy, [], `healthy setup stays quiet, got: ${errorLines.join(" | ")}`);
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

test("context observation: a session whose Session.Info reports agent:null/model:null is governed from the pair the context hook observed", async () => {
  // Measured live on opencode v2.5.1 (card wire-live-opencode-verification): a plain
  // `opencode run` session reports `agent: null, model: null` before AND after a successful
  // turn, and the prompt event carries no agent/model at all. The context hook (before every
  // model request) carries both.
  const { ctx, rec } = mockCtx({ sessionAgent: null, sessionModel: null, modelList: ALL_MODELS });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    const context = rec.hooks.get("context");
    assert.ok(context !== undefined, "chain hooks register a context observer");

    // Before any observation: the session is untouched and nothing is claimed about an override.
    await rec.hooks.get("prompt")!({ sessionID: "ses_ctx" });
    assert.equal(rec.switches.length, 0, "no pair observed yet → no-op, exactly as before");
    assert.ok(
      !lines.some((l) => l.includes("manual override")),
      `no override claim without any model evidence, got: ${lines.join(" | ")}`,
    );

    // A model request happened: the context hook observed the real pair for this session.
    await context!({ sessionID: "ses_ctx", agent: "petbox-worker", model: { providerID: "other", id: "m2", variant: "high" } });

    // The next user turn: the prompt hook falls back to that pair and resets to chain[0].
    await rec.hooks.get("prompt")!({ sessionID: "ses_ctx" });
    assert.deepEqual(rec.switches, [
      { sessionID: "ses_ctx", model: { providerID: "opencode-go", id: "m1", variant: "low" } },
    ]);
    assert.ok(
      !lines.some((l) => l.includes("manual override")),
      `a chain-governed session must not print an override line, got: ${lines.join(" | ")}`,
    );
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
});

test("context observation: the retry hook falls back to the observed pair (no-op before it, advance after)", async () => {
  const { ctx, rec } = mockCtx({ sessionAgent: null, sessionModel: null, modelList: ALL_MODELS });
  await registerOpencodeChainHooks(ctx, RUNTIME);
  const context = rec.hooks.get("context")!;

  // No observation yet: the event carries no agent/model → untouched decision, no switch.
  const before: any = {
    sessionID: "ses_ctx_retry",
    error: { status: 429, message: "slow down" },
    attempt: 1,
    decision: { retry: false, delay: 5000 },
  };
  await rec.hooks.get("retry")!(before);
  assert.equal(rec.switches.length, 0);
  assert.deepEqual(before.decision, { retry: false, delay: 5000 });

  // The failed attempt's model request was observed in context → the retry advances the chain.
  await context({
    sessionID: "ses_ctx_retry",
    agent: "petbox-worker",
    model: { providerID: "opencode-go", id: "m1" },
  });
  const after: any = {
    sessionID: "ses_ctx_retry",
    error: { status: 429, message: "slow down" },
    attempt: 2,
    decision: { retry: false },
  };
  await rec.hooks.get("retry")!(after);
  assert.deepEqual(rec.switches, [
    { sessionID: "ses_ctx_retry", model: { providerID: "other", id: "m2", variant: "high" } },
  ]);
  assert.deepEqual(after.decision, { retry: true, delay: 0 });
});

test("context observation: an OUT-of-chain model observed in context still prints the INFO override, no switch", async () => {
  const { ctx, rec } = mockCtx({ sessionAgent: null, sessionModel: null, modelList: ALL_MODELS });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("context")!({
      sessionID: "ses_ctx_override",
      agent: "petbox-worker",
      model: { providerID: "manual", id: "gpt-x" },
    });
    await rec.hooks.get("prompt")!({ sessionID: "ses_ctx_override" });
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
  assert.equal(rec.switches.length, 0, "an out-of-chain model is left where the user put it");
  const line = lines.find((l) => l.includes("prompt manual override respected"));
  assert.ok(line !== undefined, `expected the INFO override line, got: ${lines.join(" | ")}`);
  for (const needle of ["ses_ctx_override", "agent=petbox-worker", "model=manual/gpt-x", "chain=fast"]) {
    assert.ok(line.includes(needle), `the override line must carry ${needle}: ${line}`);
  }
});

test("context observation is consumed by one admission: a second prompt turn with no new observation neither switches nor claims an override; a fresh one restores both", async () => {
  // Review P2 of wire-chain-agent-model-from-context: the observed model is the model of the
  // LAST request; a manual /model switch between turns is invisible until that turn's first
  // model request reaches the context hook. Deciding a second admission from the same
  // observation would silently clobber the user's switch back to chain[0].
  const { ctx, rec } = mockCtx({ sessionAgent: null, sessionModel: null, modelList: ALL_MODELS });
  // The live v2.5.1 reading this test models: Session.Info keeps reporting agent:null/model:null
  // even after the plugin's own switchModel (the mock's default get() would start echoing the
  // switched model back, which is the explicit-report path, not this one).
  (ctx.session as any).get = async () => ({ agent: null, model: null });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    const context = rec.hooks.get("context")!;
    const prompt = rec.hooks.get("prompt")!;

    // Turn 1: a fresh in-chain observation → the admission decides and resets to chain[0].
    await context({ sessionID: "ses_stale", agent: "petbox-worker", model: { providerID: "other", id: "m2", variant: "high" } });
    await prompt({ sessionID: "ses_stale" });
    assert.deepEqual(rec.switches, [
      { sessionID: "ses_stale", model: { providerID: "opencode-go", id: "m1", variant: "low" } },
    ]);

    // Turn 2 with NO new context observation: the record was consumed → no switch, no claim.
    lines.length = 0;
    await prompt({ sessionID: "ses_stale" });
    assert.equal(rec.switches.length, 1, "a stale observation must not decide a second admission");
    assert.ok(
      !lines.some((l) => l.includes("manual override")),
      `no override claim from a stale observation, got: ${lines.join(" | ")}`,
    );

    // A NEW in-chain observation (this turn's model request) restores governance.
    await context({ sessionID: "ses_stale", agent: "petbox-worker", model: { providerID: "other", id: "m2", variant: "high" } });
    await prompt({ sessionID: "ses_stale" });
    assert.equal(rec.switches.length, 2, "a fresh observation governs the next admission again");
    assert.deepEqual(rec.switches[1], {
      sessionID: "ses_stale",
      model: { providerID: "opencode-go", id: "m1", variant: "low" },
    });

    // A NEW out-of-chain observation (the user switched by hand and the next request used it)
    // → INFO override, NO switch.
    lines.length = 0;
    await context({ sessionID: "ses_stale", agent: "petbox-worker", model: { providerID: "manual", id: "gpt-x" } });
    await prompt({ sessionID: "ses_stale" });
    assert.equal(rec.switches.length, 2, "an observed out-of-chain model is never reset to chain[0]");
    const overrideLines = lines.filter((l) => l.includes("prompt manual override respected"));
    assert.equal(overrideLines.length, 1, `exactly one override INFO line, got: ${lines.join(" | ")}`);
    assert.ok(
      overrideLines[0]!.includes("model=manual/gpt-x") && overrideLines[0]!.includes("ses_stale"),
      `override line names session and model: ${overrideLines[0]}`,
    );

    // And that override observation is spent too: the next admission stays silent.
    lines.length = 0;
    await prompt({ sessionID: "ses_stale" });
    assert.equal(rec.switches.length, 2);
    assert.equal(
      lines.filter((l) => l.includes("manual override")).length,
      0,
      `the override observation is consumed too, got: ${lines.join(" | ")}`,
    );
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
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
    sessionAgent: "petbox-worker",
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

test("manual override: the INFO line is emitted WITHOUT PETBOX_CHAIN_DEBUG and says the session is OUT of the chain (card wire-chain-runtime-user-scope)", async () => {
  const { ctx, rec } = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "manual", id: "gpt-x" },
    modelList: ALL_MODELS,
  });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"]; // default operator setup: no debug env var
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_info" });
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
  assert.equal(rec.switches.length, 0, "the manual override is still respected (no switchModel)");
  const line = lines.find((l) => l.includes("manual override respected"));
  assert.ok(line !== undefined, `expected an unconditional INFO line, got: ${lines.join(" | ")}`);
  assert.ok(
    line.includes("ses_info") && line.includes("manual/gpt-x") && line.includes("OUT of chain:fast"),
    `the line names the session, the model and that it left the chain: ${line}`,
  );
});

test("manual override: an ABSENT session.model is NOT an override — no INFO claim, no switch (Session.Info.model is optional; review P2)", async () => {
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"]; // default operator setup: no debug env var
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    // session.model absent entirely (an opencode build that leaves the optional field unset)
    const { ctx, rec } = mockCtx({ sessionAgent: "petbox-worker", sessionModel: undefined, modelList: ALL_MODELS });
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_nomodel" });
    assert.equal(rec.switches.length, 0, "with no reported model the chain cannot be applied (unchanged behavior)");
    assert.deepEqual(lines, [], `nothing is claimed at INFO about a session whose model the report did not carry, got: ${lines.join(" | ")}`);

    // debug shows the honest reason instead of inventing an override
    process.env["PETBOX_CHAIN_DEBUG"] = "1";
    await rec.hooks.get("prompt")!({ sessionID: "ses_nomodel" });
    const dbg = lines.join("\n");
    assert.ok(
      dbg.includes("prompt chain NOT applied") && dbg.includes("carried no model") && dbg.includes("ses_nomodel"),
      `debug names the real reason (no model reported), got: ${dbg}`,
    );
    assert.ok(!dbg.includes("manual override"), `no override claim from a missing model, got: ${dbg}`);
  } finally {
    console.error = origError;
    if (prevDebug === undefined) delete process.env["PETBOX_CHAIN_DEBUG"];
    else process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
});

test("manual override: a session working UNDER its chain logs no override line (model present and a candidate)", async () => {
  const { ctx, rec } = mockCtx({
    sessionAgent: "petbox-worker",
    sessionModel: { providerID: "other", id: "m2", variant: "high" }, // candidate 2: in chain
    modelList: ALL_MODELS,
  });
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await registerOpencodeChainHooks(ctx, RUNTIME);
    await rec.hooks.get("prompt")!({ sessionID: "ses_under" });
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
  assert.equal(rec.switches.length, 1, "the in-chain session is reset to chain[0]");
  assert.ok(
    !lines.some((l) => l.includes("manual override")),
    `a chain-governed session must not print an override line, got: ${lines.join(" | ")}`,
  );
});

test("retry hook: an absent event.model makes no override claim (INFO reserved for a reported, out-of-chain model)", async () => {
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const { ctx, rec } = mockCtx({ modelList: ALL_MODELS });
    await registerOpencodeChainHooks(ctx, RUNTIME);
    const noModel: any = {
      sessionID: "ses_nomodel_retry",
      agent: "petbox-worker",
      model: undefined,
      error: { status: 429, message: "slow down" },
      attempt: 1,
      decision: { retry: false },
    };
    await rec.hooks.get("retry")!(noModel);
    assert.equal(rec.switches.length, 0);
    assert.deepEqual(noModel.decision, { retry: false }, "opencode's own decision stands untouched");
    assert.deepEqual(lines, [], `no override claim without a reported model, got: ${lines.join(" | ")}`);
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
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
    agent: "petbox-worker",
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
    agent: "petbox-worker", // known chain agent, but the current model is a manual override
    model: { providerID: "manual", id: "gpt-x" },
    error: { status: 429, message: "slow down" },
    attempt: 1,
    decision: { retry: false, delay: 5000 },
  };
  await rec.hooks.get("retry")!(event);
  assert.equal(rec.switches.length, 0);
  assert.deepEqual(event.decision, { retry: false, delay: 5000 }); // untouched sentinel
});

test("retry hook: an out-of-chain failing model prints the INFO 'retry manual override respected … OUT of chain' line (no PETBOX_CHAIN_DEBUG), and a chain candidate stays quiet (review P3)", async () => {
  const lines: string[] = [];
  const origError = console.error;
  const prevDebug = process.env["PETBOX_CHAIN_DEBUG"];
  delete process.env["PETBOX_CHAIN_DEBUG"]; // default operator setup: no debug env var
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const { ctx, rec } = mockCtx({ modelList: ALL_MODELS });
    await registerOpencodeChainHooks(ctx, RUNTIME);

    // 1) POSITIVE evidence: event.model is present and is NOT a candidate of chain 'fast'.
    const override: any = {
      sessionID: "ses_retry_override",
      agent: "petbox-worker",
      model: { providerID: "manual", id: "gpt-x" },
      error: { status: 429, message: "slow down" },
      attempt: 1,
      decision: { retry: false, delay: 5000 },
    };
    await rec.hooks.get("retry")!(override);
    assert.equal(rec.switches.length, 0, "an out-of-chain failure never advances the chain");
    assert.deepEqual(override.decision, { retry: false, delay: 5000 }, "opencode's own retry decision stands untouched");
    const line = lines.find((l) => l.includes("retry manual override respected"));
    assert.ok(line !== undefined, `expected the retry override INFO line, got: ${lines.join(" | ")}`);
    for (const needle of ["ses_retry_override", "agent=petbox-worker", "model=manual/gpt-x", "chain=fast", "OUT of chain:fast"]) {
      assert.ok(line.includes(needle), `the retry override line must carry ${needle}: ${line}`);
    }

    // 2) UNDER the chain: the failing model IS a candidate → the hook advances (switchModel +
    //    forced retry) and prints NO override claim.
    lines.length = 0;
    const underChain: any = {
      sessionID: "ses_retry_under",
      agent: "petbox-worker",
      model: { providerID: "opencode-go", id: "m1" },
      error: { status: 429, message: "slow down" },
      attempt: 1,
      decision: { retry: false },
    };
    await rec.hooks.get("retry")!(underChain);
    assert.deepEqual(rec.switches, [
      { sessionID: "ses_retry_under", model: { providerID: "other", id: "m2", variant: "high" } },
    ]);
    assert.deepEqual(underChain.decision, { retry: true, delay: 0 });
    assert.ok(
      !lines.some((l) => l.includes("manual override")),
      `a chain-governed retry must print no override line, got: ${lines.join(" | ")}`,
    );
  } finally {
    console.error = origError;
    if (prevDebug !== undefined) process.env["PETBOX_CHAIN_DEBUG"] = prevDebug;
  }
});
