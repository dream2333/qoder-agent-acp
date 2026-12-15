import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { getSessionInfo, type DaemonSessionInfo } from "@qoder-ai/qoder-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { mockedPermissionDiscovery, mockedQuery, mockedStartDaemon, msg, setScript } from "./harness.js";

// Keep the SDK's on-disk session readers real. Only the CLI and daemon are fixtures.
const daemonList = vi.hoisted(() => vi.fn<() => Promise<DaemonSessionInfo[]>>());
vi.mock("@qoder-ai/qoder-agent-sdk", async (original) => ({
  ...(await original<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  startDaemon: async () => ({ ...(await mockedStartDaemon()), listSessions: daemonList }),
  query: (params: Parameters<typeof mockedQuery>[0]) => mockedQuery(params),
}));

const methods = v2.methods.agent.session;
const updates: v2.SessionUpdate[] = [];
let home: string;
let cwd: string;
let directory: string;
let app: ReturnType<typeof qoderAgentApp>;
let client: v2.ClientConnection;
let candidates: DaemonSessionInfo[];

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "acp-history-")));
  vi.stubEnv("QODER_CONFIG_DIR", home);
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  directory = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(directory, { recursive: true });
  candidates = [];
  daemonList.mockReset().mockResolvedValue(candidates);
  app = qoderAgentApp(mockedPermissionDiscovery);
  client = v2
    .client()
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .connect(app);
  await client.agent.request(v2.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "test", version: "0" },
    capabilities: {},
  });
});

afterEach(async () => {
  await app.shutdown();
  client.close();
  setScript(undefined);
  vi.unstubAllEnvs();
  updates.length = 0;
  rmSync(home, { recursive: true, force: true });
});

function fixture(kind: "goal" | "prefix" | "normal" | "empty" | "sidechain" | "invalid") {
  const sessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const shared = { sessionId, timestamp, cwd, isSidechain: kind === "sidechain" };
  const user = randomUUID();
  const text = kind === "prefix" ? "<t3_code_instructions>Internal</t3_code_instructions>\n\nHello" : "Hello";
  const rows = [
    {
      ...shared,
      uuid: user,
      parentUuid: null,
      type: "user",
      isMeta: kind === "goal",
      message: { role: "user", content: [{ type: "text", text }] },
    },
    {
      ...shared,
      uuid: randomUUID(),
      parentUuid: user,
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Saved answer" }] },
    },
  ];
  const path = join(directory, sessionId + ".jsonl");
  writeFileSync(
    path,
    kind === "empty" ? "" : kind === "invalid" ? "not JSON" : rows.map((x) => JSON.stringify(x)).join("\n") + "\n",
  );
  candidates.push({
    localSessionId: sessionId,
    cwd,
    title: "Empty conversation",
    state: "inactive",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return { sessionId, path };
}

describe("untitled Qoder sessions", () => {
  it.each(["goal", "prefix"] as const)("can reopen and replay %s history without writing a title", async (kind) => {
    const { sessionId, path } = fixture(kind);
    const { agent } = client;
    const before = readFileSync(path, "utf8");
    expect(await getSessionInfo(sessionId, { dir: cwd })).toBeUndefined();
    await expect(agent.request(methods.status, { sessionId })).resolves.toEqual({ status: "saved" });
    await expect(agent.request(methods.options, { sessionId, cwd })).resolves.toHaveProperty("configOptions");
    await agent.request(methods.resume, { sessionId, cwd, replayFrom: { type: "start" } });
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      ...(kind === "prefix" ? ["user_message_chunk"] : []),
      "agent_message_chunk",
      "replay_complete",
      "state_update",
    ]);
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Saved answer" },
      }),
    );
    expect(readFileSync(path, "utf8")).toBe(before);
    await agent.request(methods.close, { sessionId });
    updates.length = 0;
    await agent.request(methods.resume, { sessionId, cwd });
    expect(updates.map((u) => u.sessionUpdate)).toEqual(["state_update"]);
    let resumed: unknown;
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      resumed = ctx.options.resume;
      ctx.emit(msg.result());
    });
    await agent.request(methods.prompt, { sessionId, prompt: [{ type: "text", text: "Continue" }] });
    await vi.waitFor(() => expect(resumed).toBe(sessionId));
  });

  it("does not turn unknown IDs, other workspaces, sidechains or unreadable history into sessions", async () => {
    const { agent } = client;
    const { sessionId } = fixture("goal");
    await expect(agent.request(methods.resume, { sessionId, cwd: home })).rejects.toMatchObject({ code: -32002 });
    for (const id of [
      randomUUID(),
      fixture("empty").sessionId,
      fixture("invalid").sessionId,
      fixture("sidechain").sessionId,
    ]) {
      await expect(agent.request(methods.resume, { sessionId: id, cwd })).rejects.toMatchObject({ code: -32002 });
    }
    expect(updates).toHaveLength(0);
    const { sessions } = await agent.request(methods.list, { cwd });
    expect(sessions.map((s) => s.sessionId)).toEqual([sessionId]);
  });

  it("rejects malformed message records even if their session IDs are indexed by the daemon", async () => {
    const { sessionId, path } = fixture("empty");
    writeFileSync(
      path,
      JSON.stringify({ sessionId, type: "assistant", uuid: randomUUID(), message: { content: null } }) + "\n",
    );
    await expect(client.agent.request(methods.resume, { cwd, sessionId })).rejects.toMatchObject({ code: -32002 });
    expect((await client.agent.request(methods.list, {})).sessions).toEqual([]);
  });

  it("merges and deduplicates before paginating, and keeps the SDK list if the daemon fails", async () => {
    const { agent } = client;
    const named = Array.from({ length: 50 }, () => fixture("normal").sessionId);
    const { sessionId } = fixture("goal");
    candidates.at(-1)!.updatedAt = "2099-01-01T00:00:00.000Z";
    const first = await agent.request(methods.list, { cwd });
    expect(first.sessions[0]).toMatchObject({ sessionId, cwd, title: null });
    expect(first.sessions[1]?.title).toBe("Hello");
    expect(first.sessions).toHaveLength(50);
    expect(first.nextCursor).toBe("50");
    const last = await agent.request(methods.list, { cwd, cursor: first.nextCursor });
    expect(last.nextCursor).toBeUndefined();
    expect([...first.sessions, ...last.sessions].map((s) => s.sessionId).sort()).toEqual([...named, sessionId].sort());
    daemonList.mockRejectedValueOnce(new Error("CLI unavailable"));
    const local = await agent.request(methods.list, { cwd });
    expect(local.sessions.map((s) => s.sessionId).sort()).toEqual(named.sort());
  });

  it("deletes a resumed untitled transcript instead of treating it as a discovery session", async () => {
    const { sessionId } = fixture("goal");
    const { agent } = client;
    await agent.request(methods.resume, { sessionId, cwd });
    await agent.request(methods.delete, { sessionId });
    await expect(agent.request(methods.resume, { sessionId, cwd })).rejects.toMatchObject({ code: -32002 });
  });
});
