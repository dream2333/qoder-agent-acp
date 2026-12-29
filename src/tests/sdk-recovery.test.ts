import { setTimeout as delay } from "node:timers/promises";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import {
  mockedPermissionDiscovery,
  mockedQuery,
  mockedStartDaemon,
  msg,
  setScript,
  type ScriptContext,
} from "./harness.js";

const sdk = vi.hoisted(() => ({
  query: vi.fn<typeof mockedQuery>(),
  startDaemon: vi.fn<typeof mockedStartDaemon>(),
  shutdownDaemon: vi.fn<() => Promise<void>>(),
}));
vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  ...sdk,
}));

const methods = v2.methods.agent.session;
const cwd = "/tmp";
const updates: v2.SessionUpdate[] = [];
const inputs: ScriptContext["promptMessages"][] = [];
let app: ReturnType<typeof qoderAgentApp>;
let connection: v2.ClientConnection;

beforeEach(async () => {
  sdk.query.mockReset().mockImplementation(mockedQuery);
  sdk.startDaemon.mockReset().mockImplementation(mockedStartDaemon);
  sdk.shutdownDaemon.mockReset().mockResolvedValue(undefined);
  app = qoderAgentApp(mockedPermissionDiscovery);
  connection = v2
    .client()
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .connect(app);
  await connection.agent.request(v2.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "recovery", version: "0" },
    capabilities: {},
  });
  setScript(async (ctx) => {
    inputs.push(ctx.promptMessages);
    await ctx.promptReceived(1);
    ctx.emit(msg.result());
  });
});

afterEach(async () => {
  await app.shutdown();
  connection.close();
  setScript(undefined);
  inputs.length = 0;
  updates.length = 0;
  vi.restoreAllMocks();
});

function failInitialization(error: unknown) {
  sdk.query.mockImplementationOnce((params) =>
    Object.assign(mockedQuery(params), {
      initializationResult: () => Promise.reject(error),
    }),
  );
}

const prompt = (sessionId: string, key = "same") =>
  connection.agent.request(methods.prompt, { sessionId, idempotencyKey: key, prompt: [{ type: "text", text: key }] });

const notices = () => updates.filter((update) => update.sessionUpdate === "notice");
const idle = () => updates.filter((update) => update.sessionUpdate === "state_update" && update.state === "idle");

describe("safe SDK recovery", () => {
  it("closes a failed query and hands the original input to its replacement once", async () => {
    failInitialization(new Error("Transport closed"));
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    const first = await prompt(sessionId);
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(await prompt(sessionId)).toEqual(first);
    await vi.waitFor(() => expect(idle()).toHaveLength(1));
    expect(idle()[0]).toMatchObject({ stopReason: "end_turn" });
    expect(updates.filter((u) => u.sessionUpdate === "user_message")).toHaveLength(1);
    expect(inputs.map((messages) => messages.length)).toEqual([0, 1]);
    expect(inputs[1]?.[0]?.uuid).toBe(first.messageId);
    expect(sdk.query.mock.calls.map(([p]) => p.options?.sessionId)).toEqual([sessionId, sessionId]);
    expect(sdk.startDaemon).toHaveBeenCalledOnce();
  });

  it("limits startup retries and lets a queued prompt run after exhaustion", async () => {
    for (let n = 0; n < 3; n++)
      failInitialization(Object.assign(new Error("Worker died"), { code: "QODER_CLI_PROCESS_ERROR" }));
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    await prompt(sessionId);
    const second = await prompt(sessionId, "second");
    await vi.waitFor(() => expect(idle()).toHaveLength(2));
    expect(notices()).toHaveLength(2);
    expect(idle()[0]).toMatchObject({
      stopReason: "error",
      error: {
        message: expect.stringContaining("prompt was not sent"),
        data: { reason: "sdk_disconnected" },
      },
    });
    expect(idle()[1]).toMatchObject({ stopReason: "end_turn" });
    expect(inputs.flat().map((input) => input.uuid)).toEqual([second.messageId]);
  });

  it.each(["cancel", "close"])("stops backoff on %s", async (action) => {
    failInitialization(new Error("Daemon connection closed"));
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    await prompt(sessionId);
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    if (action === "cancel") {
      await connection.agent.notify(methods.cancel, { sessionId });
      await vi.waitFor(() => expect(idle()[0]).toMatchObject({ stopReason: "cancelled" }));
    } else await connection.agent.request(methods.close, { sessionId });
    await delay(350);
    expect(sdk.query).toHaveBeenCalledOnce();
    expect(inputs.flat()).toEqual([]);
  });

  it.each([
    Object.assign(new Error("Login expired"), { code: 401 }),
    Object.assign(new Error("Transport closed"), { retryable: false }),
    new Error("Unsupported CLI protocol"),
    new DOMException("Transport closed", "AbortError"),
    Object.assign(new Error("fetch failed"), { code: "CERT_HAS_EXPIRED" }),
  ])("does not retry permanent or explicitly rejected startup failures (%s)", async (error) => {
    failInitialization(error);
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    await prompt(sessionId);
    await vi.waitFor(() => expect(idle()[0]).toMatchObject({ stopReason: "error" }));
    expect(notices()).toEqual([]);
    expect(sdk.query).toHaveBeenCalledOnce();
    expect(inputs.flat()).toEqual([]);
  });

  it("never resends a delivered prompt on process failure and resumes only for new input", async () => {
    setScript(async (ctx) => {
      inputs.push(ctx.promptMessages);
      await ctx.promptReceived(1);
      if (inputs.length === 1) {
        ctx.emit(msg.toolUse("a1", "write", "Write", { file_path: "/tmp/out" }));
        ctx.emit({
          type: "result",
          subtype: "error_during_execution",
          errors: ["Worker exited"],
          error_code: "QODER_CLI_PROCESS_ERROR",
        });
      } else ctx.emit(msg.result());
    });
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    const first = await prompt(sessionId);
    await vi.waitFor(() =>
      expect(idle()[0]).toMatchObject({ stopReason: "error", error: { data: { reason: "sdk_disconnected" } } }),
    );
    expect(await prompt(sessionId)).toEqual(first);
    expect(sdk.query).toHaveBeenCalledOnce();
    const second = await prompt(sessionId, "second");
    await vi.waitFor(() => expect(idle()).toHaveLength(2));
    expect(sdk.query.mock.calls[1]?.[0].options?.resume).toBe(sessionId);
    expect(inputs.flat().map((input) => input.uuid)).toEqual([first.messageId, second.messageId]);
    expect(notices()).toEqual([]);
  });

  it("replaces a failed daemon once across concurrent discovery and session startup", async () => {
    const daemon = await mockedStartDaemon();
    const stop = vi.spyOn(daemon, "stop");
    const replacement = await mockedStartDaemon();
    sdk.startDaemon.mockResolvedValueOnce(daemon).mockResolvedValueOnce(replacement);
    const { sessionId } = await connection.agent.request(methods.new, { cwd });
    daemon.state = "failed";
    await Promise.all([connection.agent.request(methods.options, { cwd }), prompt(sessionId)]);
    await vi.waitFor(() => expect(idle()[0]).toMatchObject({ stopReason: "end_turn" }));
    expect(sdk.startDaemon).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    expect(sdk.query.mock.calls[0]?.[0].options?.daemon).toBe(replacement);
    expect(sdk.shutdownDaemon).not.toHaveBeenCalled();
  });

  it("does not hand the next prompt to an idle query whose daemon has died before EOF", async () => {
    const daemon = await mockedStartDaemon();
    sdk.startDaemon.mockResolvedValueOnce(daemon);
    const release = Promise.withResolvers<void>();
    setScript(async (ctx) => {
      inputs.push(ctx.promptMessages);
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
      await release.promise;
    });
    try {
      const { sessionId } = await connection.agent.request(methods.new, { cwd });
      const first = await prompt(sessionId);
      await vi.waitFor(() => expect(idle()).toHaveLength(1));
      daemon.state = "failed";
      const second = await prompt(sessionId, "second");
      await vi.waitFor(() => expect(idle()).toHaveLength(2));
      expect(inputs.map((messages) => messages.map((m) => m.uuid))).toEqual([[first.messageId], [second.messageId]]);
      expect(sdk.query.mock.calls[1]?.[0].options?.resume).toBe(sessionId);
      expect(sdk.startDaemon).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
    }
  });

  it("retries transient model discovery on the healthy daemon", async () => {
    const daemon = await mockedStartDaemon();
    const models = vi.spyOn(daemon, "getModels").mockRejectedValueOnce(new Error("read ECONNRESET"));
    sdk.startDaemon.mockResolvedValueOnce(daemon);
    const options = await connection.agent.request(methods.options, { cwd });
    expect(options.configOptions?.[0]?.configId).toBe("model");
    expect(models).toHaveBeenCalledTimes(2);
    expect(sdk.startDaemon).toHaveBeenCalledOnce();
  });

  it("uses the daemon for account operations while retaining live session credits", async () => {
    const daemon = await mockedStartDaemon();
    sdk.startDaemon.mockResolvedValueOnce(daemon);
    const info = vi.spyOn(daemon, "accountInfo");
    const list = vi.spyOn(daemon, "listByokConfigs");
    const usage = vi.spyOn(daemon, "getUsageInfo");
    const release = Promise.withResolvers<void>();
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
      await release.promise;
    });
    sdk.query.mockImplementationOnce((params) => {
      const query = mockedQuery(params);
      vi.spyOn(query, "getUsageInfo").mockResolvedValue({ session: { total_credits: 7 } });
      return query;
    });
    try {
      const { sessionId } = await connection.agent.request(methods.new, { cwd });
      await prompt(sessionId);
      await vi.waitFor(() => expect(idle()).toHaveLength(1));
      await connection.agent.request(v2.methods.agent.auth.status, {});
      await connection.agent.request(v2.methods.agent.providers.list, {});
      expect(info).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledOnce();
      expect(await connection.agent.request(v2.methods.agent.quota.status, {})).toMatchObject({
        pools: [{ poolId: "session", meters: [{ used: 7 }] }],
      });
      expect(usage).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
  });

  it("recovers a daemon startup failure and never retries a provider mutation", async () => {
    const daemon = await mockedStartDaemon();
    sdk.startDaemon
      .mockRejectedValueOnce(new Error("Qoder CLI daemon did not initialize within 30000ms"))
      .mockResolvedValueOnce(daemon);
    vi.spyOn(daemon, "listByokConfigs").mockResolvedValue([{ key: "example", style: "anthropic" }]);
    const remove = vi.spyOn(daemon, "deleteByokConfig").mockRejectedValue(new Error("Transport closed"));
    await connection.agent.request(v2.methods.agent.providers.list, {});
    expect(sdk.startDaemon).toHaveBeenCalledTimes(2);
    await expect(
      connection.agent.request(v2.methods.agent.providers.disable, { providerId: "example" }),
    ).rejects.toThrow();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("distinguishes exhausted connection errors from invalid credentials", async () => {
    const daemon = await mockedStartDaemon();
    sdk.startDaemon.mockResolvedValueOnce(daemon);
    const info = vi.spyOn(daemon, "accountInfo").mockRejectedValue(new Error("fetch failed"));
    const status = () => connection.agent.request(v2.methods.agent.auth.status, {});
    expect(await status()).toEqual({ state: "unknown" });
    expect(info).toHaveBeenCalledTimes(3);
    info.mockRejectedValue(new Error("Authentication required"));
    expect(await status()).toEqual({ state: "unauthenticated" });
    expect(info).toHaveBeenCalledTimes(4);
  });
});
