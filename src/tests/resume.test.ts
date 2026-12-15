import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { mockedPermissionDiscovery, msg, setScript } from "./harness.js";

const sdk = vi.hoisted(() => ({ getSessionMessages: vi.fn<() => Promise<unknown[]>>() }));
vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  getSessionInfo: () => Promise.resolve({ sessionId, cwd: "/tmp" }),
  forkSession: () => Promise.resolve({ sessionId: "forked" }),
  renameSession: () => Promise.resolve(),
  getSessionMessages: sdk.getSessionMessages,
  listSubagents: () => Promise.resolve([]),
  query: (await import("./harness.js")).mockedQuery,
  startDaemon: (await import("./harness.js")).mockedStartDaemon,
}));

const sessionId = "resume-test";
const params = { sessionId, cwd: "/tmp" };
const onUpdate = vi.fn();
const connect = () =>
  v2
    .client()
    .onNotification(v2.methods.client.session.update, onUpdate)
    .connect(qoderAgentApp(mockedPermissionDiscovery));
let connection: ReturnType<typeof connect>;

beforeEach(async () => {
  onUpdate.mockClear();
  sdk.getSessionMessages.mockReset();
  connection = connect();
  await connection.agent.request(v2.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "test", version: "0" },
    capabilities: {},
  });
});

afterEach(() => {
  setScript(undefined);
  connection.close();
});

function resume() {
  return connection.agent.request(v2.methods.agent.session.resume, { ...params, replayFrom: { type: "start" } });
}

describe("session replay", () => {
  it("rejects session/load on v2 without reading history", async () => {
    await expect(connection.agent.request("session/load", params)).rejects.toMatchObject({ code: -32601 });
    expect(sdk.getSessionMessages).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("holds live updates on an open session until the replay is complete", async () => {
    const methods = v2.methods.agent.session;
    await connection.agent.request(methods.resume, params);
    onUpdate.mockClear();
    const read = Promise.withResolvers<unknown[]>();
    sdk.getSessionMessages.mockReturnValueOnce(read.promise);
    const replaying = resume();
    await vi.waitFor(() => expect(sdk.getSessionMessages).toHaveBeenCalledOnce());
    await connection.agent.request(methods.setTitle, { sessionId, title: "New title" });
    expect(onUpdate).not.toHaveBeenCalled();
    read.resolve([msg.assistantText("a1", "saved answer")]);
    await replaying;
    expect(onUpdate.mock.calls.map(([event]) => event.params.update.sessionUpdate)).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "session_info_update",
      "state_update",
    ]);
  });

  it("resumes without history by default and can then replay an open session", async () => {
    const methods = v2.methods.agent.session;
    await connection.agent.request(methods.resume, params);
    expect(sdk.getSessionMessages).not.toHaveBeenCalled();
    const state = { sessionUpdate: "state_update", state: "idle", background: [] };
    expect(onUpdate.mock.calls.map(([event]) => event.params.update)).toEqual([state]);
    sdk.getSessionMessages.mockResolvedValueOnce([]);
    await resume();
    expect(onUpdate.mock.calls.map(([event]) => event.params.update)).toEqual([
      state,
      { sessionUpdate: "replay_complete" },
      state,
    ]);
    await expect(
      connection.agent.request(methods.resume, { ...params, replayFrom: { type: "_unsupported" } }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(sdk.getSessionMessages).toHaveBeenCalledTimes(1);
  });

  it("continues the replayed task list on the first live turn", async () => {
    sdk.getSessionMessages.mockResolvedValueOnce([
      msg.toolUse("a1", "t1", "TaskCreate", { subject: "Verify" }),
      msg.toolResult("r1", "t1", "Task #1 created successfully: Verify"),
    ]);
    await resume();
    onUpdate.mockClear();
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.toolUse("a2", "t2", "TaskUpdate", { taskId: "1", status: "completed" }));
      ctx.emit(msg.toolResult("r2", "t2", "ok"));
      ctx.emit(msg.result());
    });
    await connection.agent.request(v2.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "Continue" }],
    });
    await vi.waitFor(() =>
      expect(
        onUpdate.mock.calls.map(([e]) => e.params.update).filter((u) => u.sessionUpdate === "plan_update"),
      ).toMatchObject([{ plan: { planId: "tasks", entries: [{ content: "Verify", status: "completed" }] } }]),
    );
  });

  it("forks without unsolicited history and replays when requested", async () => {
    const methods = v2.methods.agent.session;
    const fork = await connection.agent.request(methods.fork, params);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(sdk.getSessionMessages).not.toHaveBeenCalled();
    sdk.getSessionMessages.mockResolvedValueOnce([msg.assistantText("a1", "saved answer")]);
    await connection.agent.request(methods.resume, {
      ...params,
      sessionId: fork.sessionId,
      replayFrom: { type: "start" },
    });
    expect(onUpdate.mock.calls.map(([event]) => event.params.update.sessionUpdate)).toEqual([
      "agent_message_chunk",
      "replay_complete",
      "state_update",
    ]);
  });

  it("retries a failed read and publishes history on the successful attempt", async () => {
    sdk.getSessionMessages
      .mockRejectedValueOnce(new Error("temporary read error"))
      .mockResolvedValueOnce([msg.assistantText("a1", "saved answer")]);

    await expect(resume()).rejects.toThrow();
    await expect(connection.agent.request(v2.methods.agent.session.status, { sessionId })).resolves.toEqual({
      status: "saved",
    });
    await expect(resume()).resolves.toMatchObject({
      configOptions: expect.arrayContaining([expect.objectContaining({ configId: "model", currentValue: "model-a" })]),
    });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(3));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "a1",
            content: { type: "text", text: "saved answer" },
          },
        },
      }),
    );
    expect(sdk.getSessionMessages).toHaveBeenCalledTimes(2);
  });

  it("does not publish partial history when mapping fails after a valid message", async () => {
    const saved = msg.assistantText("a1", "saved answer");
    sdk.getSessionMessages.mockResolvedValueOnce([saved, { type: "assistant", message: { content: null } }]);
    sdk.getSessionMessages.mockResolvedValueOnce([saved]);

    await expect(resume()).rejects.toThrow();
    expect(onUpdate).not.toHaveBeenCalled();
    await expect(resume()).resolves.toHaveProperty("configOptions");
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(3));
  });

  it("shares one replay across concurrent resume calls", async () => {
    let release!: (messages: unknown[]) => void;
    sdk.getSessionMessages.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const one = resume();
    let secondDone = false;
    const two = resume().then((response) => {
      secondDone = true;
      return response;
    });
    await connection.agent.request(v2.methods.agent.session.status, { sessionId });
    expect(secondDone).toBe(false);
    release([msg.assistantText("a1", "saved answer")]);

    const [first, second] = await Promise.all([one, two]);
    expect(first).toHaveProperty("configOptions");
    expect(second).toEqual(first);
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(3));
    expect(sdk.getSessionMessages).toHaveBeenCalledTimes(1);
  });
});
