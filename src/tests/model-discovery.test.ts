import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelInfo } from "@qoder-ai/qoder-agent-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { mockedQuery, models, msg, permissionModes, setScript } from "./harness.js";

const sdk = vi.hoisted(() => ({ deleteSession: vi.fn(), getModels: vi.fn(), query: vi.fn<typeof mockedQuery>() }));
vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  deleteSession: sdk.deleteSession,
  getSessionInfo: () => Promise.resolve(undefined),
  startDaemon: () => Promise.resolve({ state: "ready", getModels: sdk.getModels }),
  query: sdk.query,
}));

const methods = v2.methods.agent.session;
const cwd = "/tmp";
const modelOption = (value: string) => ({ configId: "model", type: "id" as const, value });
const onUpdate = vi.fn();
const readModes = vi.fn(() => Promise.resolve(permissionModes));
const connect = () =>
  v2.client().onNotification(v2.methods.client.session.update, onUpdate).connect(qoderAgentApp(readModes));
let connection: ReturnType<typeof connect>;

beforeEach(async () => {
  sdk.deleteSession.mockClear();
  sdk.getModels.mockReset().mockResolvedValue(models);
  sdk.query.mockReset().mockImplementation(mockedQuery);
  readModes.mockClear();
  onUpdate.mockClear();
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
  expect(readModes).toHaveBeenCalledWith(cwd);
  expect(discovered.configOptions?.find((item) => item.configId === "mode")).toMatchObject({
    currentValue: permissionModes.currentMode,
    options: permissionModes.options,
  });

  const opened = await agent.request(methods.new, { cwd });
  expect(opened.configOptions).toEqual(discovered.configOptions);
  await agent.request(methods.setConfigOption, { sessionId: opened.sessionId, ...modelOption("model-b") });

  const other = await agent.request(methods.new, { cwd, configOptions: [modelOption("model-a")] });
  expect(other.configOptions).toEqual(discovered.configOptions);
  await expect(agent.request(methods.delete, { sessionId: other.sessionId })).resolves.toEqual({});
  expect(sdk.deleteSession).not.toHaveBeenCalled();
  await expect(agent.request(methods.options, { cwd, sessionId: opened.sessionId })).resolves.toMatchObject({
    configOptions: [
      expect.objectContaining({ configId: "model", currentValue: "model-b" }),
      expect.anything(),
      expect.objectContaining({ configId: "planMode" }),
    ],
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
  expect(unavailable.configOptions?.map((option) => option.configId)).toEqual(["mode", "planMode"]);

  const opened = await agent.request(methods.new, { cwd, configOptions: [modelOption("model-b")] });
  expect(opened.configOptions?.[0]).toMatchObject({ configId: "model", currentValue: "model-b" });
  expect(sdk.query).not.toHaveBeenCalled();
});

it("launches with the advertised fallback and applies parameter changes between turns", async () => {
  const { agent } = connection;
  const catalog: ModelInfo[] = [
    { value: "auto", displayName: "Auto", description: "", isDefault: true, isEnabled: false },
    {
      value: "enterprise-model",
      displayName: "Enterprise model",
      description: "",
      source: "organization",
      isEnabled: true,
      availableContextWindows: [200_000, 400_000],
      defaultContextWindow: 200_000,
      supportsDisabled: true,
      efforts: ["low", "high"],
    },
    ...models.slice(1),
  ];
  sdk.getModels.mockResolvedValue(catalog);
  sdk.query.mockImplementation((params) => mockedQuery(params, catalog));
  const { sessionId, configOptions } = await agent.request(methods.new, {
    cwd,
    configOptions: [
      { configId: "contextWindow", type: "id", value: "400000" },
      { configId: "effort", type: "id", value: "high" },
      { configId: "thinking", type: "boolean", value: false },
    ],
  });
  expect(configOptions?.map((option) => option.configId)).toEqual([
    "model",
    "contextWindow",
    "thinking",
    "mode",
    "planMode",
  ]);

  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let turn = 0;
  setScript(async (ctx) => {
    const currentTurn = ++turn;
    await ctx.promptReceived(1);
    if (currentTurn === 1) await first.promise;
    if (currentTurn === 2) await second.promise;
    ctx.emit({ ...msg.result(), usage: { input_tokens: 50, context_usage_ratio: 0.02 } });
  });
  const prompt = (text: string) => agent.request(methods.prompt, { sessionId, prompt: [{ type: "text", text }] });
  try {
    await prompt("first");
    const toggled = await agent.request(methods.setConfigOption, {
      sessionId,
      configId: "thinking",
      type: "boolean",
      value: true,
    });
    expect(toggled.configOptions.find((option) => option.configId === "effort")).toMatchObject({
      currentValue: "high",
    });
    const next = prompt("second");
    expect(sdk.query).toHaveBeenCalledTimes(1);
    first.resolve();
    await next;

    const switched = await agent.request(methods.setConfigOption, { sessionId, ...modelOption("model-b") });
    expect(switched.configOptions.map((option) => option.configId)).toEqual(["model", "mode"]);
    const last = prompt("third");
    expect(sdk.query).toHaveBeenCalledTimes(2);
    second.resolve();
    await last;

    const [initial, resumed, changedModel] = sdk.query.mock.calls.map(([{ options }]) => options);
    expect(initial).toMatchObject({
      sessionId,
      model: "enterprise-model",
      extraArgs: { "context-window": "400000", thinking: "disabled" },
    });
    expect(initial?.extraArgs).toEqual({ "context-window": "400000", thinking: "disabled" });
    expect(resumed).toMatchObject({
      resume: sessionId,
      model: "enterprise-model",
      extraArgs: { "context-window": "400000", thinking: "enabled", "reasoning-effort": "high" },
    });
    expect(changedModel).toMatchObject({ resume: sessionId, model: "model-b" });
    expect(changedModel?.extraArgs).toBeUndefined();
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          sessionId,
          update: expect.objectContaining({ sessionUpdate: "usage_update", size: 400_000, used: 8_000 }),
        },
      }),
    );
  } finally {
    first.resolve();
    second.resolve();
    await agent.request(methods.close, { sessionId });
  }
});
