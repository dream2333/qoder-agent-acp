import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { mockedPermissionDiscovery, msg } from "./harness.js";

const sdk = vi.hoisted(() => ({ getSessionMessages: vi.fn<() => Promise<unknown[]>>() }));
vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  getSessionInfo: () => Promise.resolve({ sessionId, cwd: "/tmp" }),
  getSessionMessages: sdk.getSessionMessages,
  listSubagents: () => Promise.resolve([]),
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

afterEach(() => connection.close());

function resume() {
  return connection.agent.request(v2.methods.agent.session.resume, params);
}

describe("session replay", () => {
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
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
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
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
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
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(sdk.getSessionMessages).toHaveBeenCalledTimes(1);
  });
});
