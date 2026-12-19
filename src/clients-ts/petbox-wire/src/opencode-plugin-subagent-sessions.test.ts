// Subagent-session parity with the Claude Code path (card wire-opencode-subagent-sessions).
//
// The rule, identical on every harness: only the MAIN session's transcript is mirrored into
// PetBox; a subagent's own dialogue never is — its role + model ride the parent's
// X-PetBox-Session-Meta as `subagentRuns` (the same key and the same SubagentRun type the
// Claude Code Stop hook sends — see transcript.ts / push-session.ts).
//
// Before this, BOTH opencode plugin generations called pushSession for every session a turn
// finished in, so each subagent session (opencode v2 makes one session per subagent, its
// SessionInfo carrying parentID — measured in a real local opencode 2.5.1 DB 2026-12-19: 146 of
// 1316 session_v2 rows have parent_id) landed in PetBox as a standalone conversation.
//
// Both generations are driven through their real entry points (`petboxPluginV2Setup` via the v2
// event stream; `PetboxPlugin` via the v1 `event` hook) against a fake PetBox server, so what is
// asserted is what the plugin actually posts: which session ids reach /append, and what the
// X-PetBox-Session-Meta header carries.
//
// Run: node --test src/opencode-plugin-subagent-sessions.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PetboxPlugin, petboxPluginV2Setup } from "./opencode-plugin.ts";

type RecordedPush = { sessionId: string; body: string; meta: string | null };

// One fake PetBox per test: answers the incremental append route with a fixed cursor and records
// every request's session id (from the URL) + X-PetBox-Session-Meta header.
function startFakeServer(): Promise<{
  baseUrl: string;
  pushes: RecordedPush[];
  appendRequests: () => number;
  close: () => Promise<void>;
}> {
  const pushes: RecordedPush[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const match = /\/api\/sessions\/[^/]+\/([^/?]+)/.exec(url);
        const sessionId = match ? decodeURIComponent(match[1] ?? "") : "";
        const header = req.headers["x-petbox-session-meta"];
        pushes.push({ sessionId, body, meta: typeof header === "string" ? header : null });
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ lastOrdinal: body.split("\n").length, appended: body.split("\n").length }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        pushes,
        appendRequests: () => pushes.length,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function setupProject(baseUrl: string, tag: string): { home: string; projectDir: string; envVar: string } {
  const home = mkdtempSync(join(tmpdir(), `petbox-sub-${tag}-home-`));
  const projectDir = mkdtempSync(join(tmpdir(), `petbox-sub-${tag}-proj-`));
  const envVar = `FAKE_OC_SUBAGENT_${tag.toUpperCase()}_KEY`;
  mkdirSync(join(home, ".petbox"), { recursive: true });
  writeFileSync(
    join(home, ".petbox", "projects.json"),
    JSON.stringify({ entries: [{ prefix: projectDir, project: `subagent-${tag}`, envVar, baseUrl }] }),
    "utf8",
  );
  return { home, projectDir, envVar };
}

// --- v2 ------------------------------------------------------------------------------------

type V2SessionRow = {
  id: string;
  parentID?: string;
  fork?: { sessionID: string; boundary: { type: "before"; messageID: string } };
  agent?: string;
  model?: { id: string; providerID: string };
};

type V2Entries = readonly unknown[];

function v2MockContext(
  directory: string,
  opts: { sessions: Record<string, V2SessionRow>; entriesBySession: Record<string, V2Entries> },
): { ctx: any } {
  return {
    ctx: {
      location: { directory },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        context: async ({ sessionID }: { sessionID: string }) => opts.entriesBySession[sessionID] ?? [],
        get: async ({ sessionID }: { sessionID: string }) => {
          const row = opts.sessions[sessionID];
          if (!row) throw new Error(`session not found: ${sessionID}`);
          return row;
        },
      },
      event: { subscribe: async function* () {} },
    },
  };
}

const USER_MSG = { type: "user", id: "m1", time: { created: 1 }, text: "hi there" };
const ASSISTANT_MSG = {
  type: "assistant",
  id: "m2",
  time: { created: 2 },
  agent: "build",
  model: { providerID: "acme", id: "x" },
  content: [{ type: "text", text: "hello back" }],
};

test("opencode v2: a subagent session (parentID set) is NOT pushed; the main session IS", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v2-child");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_v2";
    const childID = "ses_child_v2";
    const { ctx } = v2MockContext(projectDir, {
      sessions: {
        [mainID]: { id: mainID, agent: "build", model: { id: "glm-5.3-flash", providerID: "opencode-go" } },
        [childID]: {
          id: childID,
          parentID: mainID,
          agent: "petbox-worker",
          model: { id: "glm-5.3-flash", providerID: "opencode-go" },
        },
      },
      entriesBySession: {
        [mainID]: [USER_MSG, ASSISTANT_MSG],
        [childID]: [USER_MSG, ASSISTANT_MSG],
      },
    });
    ctx.event.subscribe = async function* () {
      // What opencode really emits: the child session is created first (session.created carries
      // data.parentID), then both sessions finish their turns.
      yield { type: "session.created", data: { sessionID: childID, parentID: mainID } };
      yield { type: "session.execution.succeeded", data: { sessionID: childID } };
      yield { type: "session.execution.succeeded", data: { sessionID: mainID } };
    };

    await petboxPluginV2Setup(ctx);
    await new Promise((r) => setTimeout(r, 150));

    const pushedIds = pushes.map((p) => p.sessionId);
    assert.ok(pushedIds.includes(mainID), `the main session must be pushed. Got: ${JSON.stringify(pushedIds)}`);
    assert.ok(
      !pushedIds.includes(childID),
      `a subagent session (parentID set) must NEVER be pushed as a standalone session. Got: ${JSON.stringify(pushedIds)}`,
    );
    assert.equal(pushes.filter((p) => p.sessionId === childID).length, 0, "no request may name the child session");
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

test("opencode v2: the parent's push carries subagentRuns (role + actual model) in X-PetBox-Session-Meta", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v2-meta");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_meta";
    const childA = "ses_child_a";
    const childB = "ses_child_b";
    const forkID = "ses_fork";
    const { ctx } = v2MockContext(projectDir, {
      sessions: {
        [mainID]: { id: mainID, agent: "petbox-orchestrator" },
        [childA]: {
          id: childA,
          parentID: mainID,
          agent: "petbox-worker",
          model: { id: "glm-5.3-flash", providerID: "opencode-go" },
        },
        [childB]: { id: childB, parentID: mainID, agent: "petbox-explore", model: { id: "glm-5.3-flash", providerID: "opencode-go" } },
        // A user fork is parented too, but it is the user's OWN conversation: mirrored on its
        // own, and never reported as a subagent run.
        [forkID]: {
          id: forkID,
          parentID: mainID,
          fork: { sessionID: mainID, boundary: { type: "before", messageID: "m1" } },
          agent: "petbox-orchestrator",
        },
      },
      entriesBySession: {
        [mainID]: [USER_MSG, ASSISTANT_MSG],
        [childA]: [USER_MSG, ASSISTANT_MSG],
        [childB]: [USER_MSG, ASSISTANT_MSG],
        [forkID]: [USER_MSG, ASSISTANT_MSG],
      },
    });
    ctx.event.subscribe = async function* () {
      yield { type: "session.created", data: { sessionID: childA, parentID: mainID } };
      yield { type: "session.created", data: { sessionID: childB, parentID: mainID } };
      yield { type: "session.created", data: { sessionID: forkID, parentID: mainID } };
      yield { type: "session.execution.succeeded", data: { sessionID: childA } };
      yield { type: "session.execution.succeeded", data: { sessionID: mainID } };
      yield { type: "session.execution.succeeded", data: { sessionID: forkID } };
    };

    await petboxPluginV2Setup(ctx);
    await new Promise((r) => setTimeout(r, 150));

    const mainPush = pushes.find((p) => p.sessionId === mainID);
    assert.ok(mainPush, "the main session must have been pushed");
    assert.ok(mainPush.meta, "the parent's push must carry the X-PetBox-Session-Meta header");
    const meta = JSON.parse(mainPush.meta ?? "{}") as { subagentRuns?: unknown };
    assert.deepEqual(
      meta.subagentRuns,
      [
        { role: "petbox-worker", modelSource: "roster", actualModel: "glm-5.3-flash" },
        { role: "petbox-explore", modelSource: "roster", actualModel: "glm-5.3-flash" },
      ],
      "subagentRuns must name each subagent child's role + the model its own session row records, in creation order — and never the fork",
    );

    assert.ok(
      pushes.some((p) => p.sessionId === forkID),
      "a user FORK (parentID + fork marker) is the user's own conversation and keeps being mirrored",
    );
    assert.ok(!pushes.some((p) => p.sessionId === childA || p.sessionId === childB), "no subagent session is pushed");
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

// A spawn's tool result, the way opencode really writes it into the parent's own transcript
// (measured in a local opencode 2.5.1 DB 2026-12-19: `<task id="ses_…">` / `task_id: ses_…` on
// the `task` tool, `(sessionID: ses_…)` on the `subagent` tool). The plugin uses it as an
// event-independent child source — which is what this pair of tests covers.
function spawnResultMessage(childID: string): unknown {
  return {
    type: "assistant",
    id: "m2",
    time: { created: 2 },
    agent: "petbox-orchestrator",
    model: { providerID: "opencode-go", id: "glm-5.3-flash" },
    content: [
      {
        type: "tool",
        id: "call_1",
        name: "task",
        state: {
          status: "completed",
          input: { description: "d", prompt: "p", subagent_type: "petbox-worker" },
          content: [{ type: "text", text: `<task id="${childID}" state="completed"><task_result>ok</task_result></task>` }],
        },
      },
      { type: "text", text: "hello back" },
    ],
  };
}

test("opencode v2: no session.created event → the child is STILL not pushed, and its run is recovered from the parent's own transcript", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v2-noevent");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_noevent";
    const childID = "ses_child_noevent";
    // A stray session id in a tool's output (e.g. a session_search hit) must not be taken for a
    // child: every candidate is validated against its own row (parentID must be THIS session).
    const strangerID = "ses_stranger_main";
    const { ctx } = v2MockContext(projectDir, {
      sessions: {
        [mainID]: { id: mainID, agent: "petbox-orchestrator" },
        [childID]: {
          id: childID,
          parentID: mainID,
          agent: "petbox-worker",
          model: { id: "glm-5.3-flash", providerID: "opencode-go" },
        },
        [strangerID]: { id: strangerID, agent: "build" },
      },
      entriesBySession: {
        [mainID]: [
          USER_MSG,
          spawnResultMessage(childID),
          {
            type: "assistant",
            id: "m3",
            time: { created: 3 },
            agent: "petbox-orchestrator",
            content: [
              {
                type: "tool",
                id: "call_2",
                name: "bash",
                state: {
                  status: "completed",
                  input: { command: "true" },
                  content: [{ type: "text", text: `unrelated log line mentioning ${strangerID} and \`not_a_session\`` }],
                },
              },
            ],
          },
        ],
        [childID]: [USER_MSG, ASSISTANT_MSG],
      },
    });
    // NO session.created events at all — only the turn-completion signal.
    ctx.event.subscribe = async function* () {
      yield { type: "session.execution.succeeded", data: { sessionID: childID } };
      yield { type: "session.execution.succeeded", data: { sessionID: mainID } };
    };

    await petboxPluginV2Setup(ctx);
    await new Promise((r) => setTimeout(r, 150));

    const pushedIds = pushes.map((p) => p.sessionId);
    assert.ok(!pushedIds.includes(childID), `the child must not be pushed even without the event. Got: ${JSON.stringify(pushedIds)}`);
    const mainPush = pushes.find((p) => p.sessionId === mainID);
    assert.ok(mainPush, "the main session must have been pushed");
    const meta = JSON.parse(mainPush.meta ?? "{}") as { subagentRuns?: unknown };
    assert.deepEqual(
      meta.subagentRuns,
      [{ role: "petbox-worker", modelSource: "roster", actualModel: "glm-5.3-flash" }],
      "provenance must not depend on session.created: the child id recovered from the parent's transcript is validated against its row, and a stray id in another tool's output is not recorded",
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

test("opencode v2: a child that neither the event stream nor the parent's transcript names is STILL not pushed, but is omitted from subagentRuns (documented limitation)", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v2-unknown-child");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_unknown";
    const childID = "ses_child_unknown";
    const { ctx } = v2MockContext(projectDir, {
      sessions: {
        [mainID]: { id: mainID, agent: "petbox-orchestrator" },
        // The child row exists and really is a child (parentID set) — it is just invisible to
        // BOTH provenance sources (spawned before the plugin process started, spawn result gone
        // from the compacted context). There is no `list` on SessionDomain to enumerate it.
        [childID]: { id: childID, parentID: mainID, agent: "petbox-worker", model: { id: "glm-5.3-flash", providerID: "opencode-go" } },
      },
      entriesBySession: { [mainID]: [USER_MSG, ASSISTANT_MSG], [childID]: [USER_MSG, ASSISTANT_MSG] },
    });
    ctx.event.subscribe = async function* () {
      yield { type: "session.execution.succeeded", data: { sessionID: childID } };
      yield { type: "session.execution.succeeded", data: { sessionID: mainID } };
    };

    await petboxPluginV2Setup(ctx);
    await new Promise((r) => setTimeout(r, 150));

    const pushedIds = pushes.map((p) => p.sessionId);
    assert.ok(!pushedIds.includes(childID), "the push block never depends on provenance sources");
    const mainPush = pushes.find((p) => p.sessionId === mainID);
    assert.ok(mainPush, "the main session must have been pushed");
    assert.ok(
      !(mainPush.meta ?? "").includes("subagentRuns"),
      `an unrecoverable child is omitted (never guessed): key absent. Got: ${mainPush.meta}`,
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

test("opencode v2: no subagent children → no subagentRuns key on the wire (never an empty array)", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v2-empty");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_alone";
    const { ctx } = v2MockContext(projectDir, {
      sessions: { [mainID]: { id: mainID, agent: "build" } },
      entriesBySession: { [mainID]: [USER_MSG, ASSISTANT_MSG] },
    });
    ctx.event.subscribe = async function* () {
      yield { type: "session.execution.succeeded", data: { sessionID: mainID } };
    };

    await petboxPluginV2Setup(ctx);
    await new Promise((r) => setTimeout(r, 120));

    const mainPush = pushes.find((p) => p.sessionId === mainID);
    assert.ok(mainPush, "the main session must have been pushed");
    assert.ok(
      !(mainPush.meta ?? "").includes("subagentRuns"),
      `no children → the key must be omitted entirely. Got: ${mainPush.meta}`,
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

// --- v1 ------------------------------------------------------------------------------------

type V1Message = { info: { id: string; role: string; agent?: string; modelID?: string }; parts: Array<{ type: string; text?: string }> };
type V1Session = { id: string; parentID?: string };

function v1Client(opts: {
  sessions: Record<string, V1Session>;
  messagesBySession: Record<string, V1Message[]>;
  childrenBySession: Record<string, V1Session[]>;
}): any {
  return {
    session: {
      get: async ({ path }: { path: { id: string } }) => {
        const row = opts.sessions[path.id];
        if (!row) throw new Error(`session not found: ${path.id}`);
        return { data: row };
      },
      messages: async ({ path }: { path: { id: string } }) => ({ data: opts.messagesBySession[path.id] ?? [] }),
      children: async ({ path }: { path: { id: string } }) => ({ data: opts.childrenBySession[path.id] ?? [] }),
    },
  };
}

function v1Dialogue(agent: string, modelID: string): V1Message[] {
  return [
    { info: { id: "m1", role: "user", agent }, parts: [{ type: "text", text: "hi there" }] },
    { info: { id: "m2", role: "assistant", modelID }, parts: [{ type: "text", text: "hello back" }] },
  ];
}

test("opencode v1: a subagent session (client Session.parentID set) is NOT pushed; the main session IS", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v1-child");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_v1";
    const childID = "ses_child_v1";
    const client = v1Client({
      sessions: { [mainID]: { id: mainID }, [childID]: { id: childID, parentID: mainID } },
      messagesBySession: { [mainID]: v1Dialogue("build", "glm-5.3-flash"), [childID]: v1Dialogue("petbox-worker", "glm-5.3-flash") },
      childrenBySession: { [mainID]: [{ id: childID, parentID: mainID }] },
    });

    const hooks: any = await PetboxPlugin({ client, directory: projectDir } as any);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: childID } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: mainID } } });

    const pushedIds = pushes.map((p) => p.sessionId);
    assert.ok(pushedIds.includes(mainID), `the main session must be pushed. Got: ${JSON.stringify(pushedIds)}`);
    assert.ok(!pushedIds.includes(childID), `a subagent session must NEVER be pushed. Got: ${JSON.stringify(pushedIds)}`);

    const mainPush = pushes.find((p) => p.sessionId === mainID);
    const meta = JSON.parse(mainPush?.meta ?? "{}") as { subagentRuns?: unknown };
    assert.deepEqual(
      meta.subagentRuns,
      [{ role: "petbox-worker", modelSource: "roster", actualModel: "glm-5.3-flash" }],
      "the v1 path sends the same subagentRuns shape the Claude Code / v2 paths send",
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});

test("opencode v1: a missing session.get (old server / partial client) fails OPEN — the push still happens", async () => {
  const { baseUrl, pushes, close } = await startFakeServer();
  const { home, projectDir, envVar } = setupProject(baseUrl, "v1-open");
  const prevHome = process.env["HOME"];
  const prevUserProfile = process.env["USERPROFILE"];
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env[envVar] = "test-key";
  try {
    const mainID = "ses_main_v1_open";
    const client = {
      session: {
        messages: async () => ({ data: v1Dialogue("build", "glm-5.3-flash") }),
      },
    };
    const hooks: any = await PetboxPlugin({ client, directory: projectDir } as any);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: mainID } } });

    assert.ok(
      pushes.some((p) => p.sessionId === mainID),
      "when the child check cannot run, the session is pushed rather than silently dropped",
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    if (prevUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = prevUserProfile;
    delete process.env[envVar];
  }
});
