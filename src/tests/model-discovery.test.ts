import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { models, msg, setScript } from "./harness.js";

const sdk = vi.hoisted(() => ({ deleteSession: vi.fn(), getModels: vi.fn(), query: vi.fn() }));
vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  deleteSession: sdk.deleteSession,
  getSessionInfo: () => Promise.resolve(undefined),
  startDaemon: () => Promise.resolve({ getModels: sdk.getModels }),
  query: sdk.query.mockImplementation((await import("./harness.js")).mockedQuery),
}));

const methods = v2.methods.agent.session;
const cwd = "/tmp";
const modelOption = (value: string) => ({ configId: "model", type: "id" as const, value });
const connect = () => v2.client().connect(qoderAgentApp());
let connection: ReturnType<typeof connect>;

beforeEach(async () => {
  sdk.deleteSession.mockClear();
  sdk.getModels.mockReset().mockResolvedValue(models);
  sdk.query.mockClear();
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

it("discovers models before the first prompt and launches that prompt with the selected model", async () => {
  const { agent } = connection;
  const discovered = await agent.request(methods.options, { cwd });
  expect(discovered.configOptions?.[0]).toMatchObject({
    configId: "model",
    currentValue: "model-a",
    options: [
      { value: "model-a", name: "Model A" },
      { value: "model-b", name: "Model B" },
    ],
  });
  expect(sdk.getModels).toHaveBeenCalledWith({ fetchStrategy: "live" });

  const opened = await agent.request(methods.new, { cwd });
  expect(opened.configOptions).toEqual(discovered.configOptions);
  await agent.request(methods.setConfigOption, { sessionId: opened.sessionId, ...modelOption("model-b") });

  const other = await agent.request(methods.new, { cwd, configOptions: [modelOption("model-a")] });
  expect(other.configOptions).toEqual(discovered.configOptions);
  await expect(agent.request(methods.delete, { sessionId: other.sessionId })).resolves.toEqual({});
  expect(sdk.deleteSession).not.toHaveBeenCalled();
  await expect(agent.request(methods.options, { cwd, sessionId: opened.sessionId })).resolves.toMatchObject({
    configOptions: [expect.objectContaining({ configId: "model", currentValue: "model-b" }), expect.anything()],
  });
  expect(sdk.query).not.toHaveBeenCalled();

  setScript(async (ctx) => {
    await ctx.promptReceived(1);
    ctx.emit(msg.result());
  });
  await agent.request(methods.prompt, { sessionId: opened.sessionId, prompt: [{ type: "text", text: "hello" }] });
  expect(sdk.query).toHaveBeenCalledWith(
    expect.objectContaining({ options: expect.objectContaining({ model: "model-b" }) }),
  );
  await agent.request(methods.close, { sessionId: opened.sessionId });
});

it("retries discovery after an unavailable catalog and applies the initial model", async () => {
  const { agent } = connection;
  sdk.getModels.mockRejectedValueOnce(new Error("catalog unavailable"));
  const unavailable = await agent.request(methods.options, { cwd });
  expect(unavailable.configOptions?.map((option) => option.configId)).toEqual(["mode"]);

  const opened = await agent.request(methods.new, { cwd, configOptions: [modelOption("model-b")] });
  expect(opened.configOptions?.[0]).toMatchObject({ configId: "model", currentValue: "model-b" });
  expect(sdk.query).not.toHaveBeenCalled();
});
