import { setImmediate } from "node:timers/promises";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { mockedPermissionDiscovery, mockedQuery, mockedStartDaemon, msg, setScript } from "./harness.js";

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
let app: ReturnType<typeof qoderAgentApp>;
let client: v2.ClientConnection;
let finish: PromiseWithResolvers<void>;

beforeEach(() => {
  sdk.query.mockReset().mockImplementation(mockedQuery);
  sdk.startDaemon.mockReset().mockImplementation(mockedStartDaemon);
  sdk.shutdownDaemon.mockReset().mockResolvedValue(undefined);
  finish = Promise.withResolvers<void>();
  setScript(() => finish.promise);
  app = qoderAgentApp(mockedPermissionDiscovery);
});

afterEach(async () => {
  finish.resolve();
  await app.shutdown();
  client?.close();
  setScript(undefined);
  vi.restoreAllMocks();
});

async function connect() {
  client = v2.client().connect(app);
  await client.agent.request(v2.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "shutdown", version: "0" },
    capabilities: {},
  });
  return client.agent;
}

async function startSession() {
  const { sessionId } = await client.agent.request(methods.new, { cwd });
  await client.agent.request(methods.prompt, { sessionId, prompt: [{ type: "text", text: "start" }] });
  const query = sdk.query.mock.results.at(-1)!.value as ReturnType<typeof mockedQuery>;
  return { sessionId, query };
}

function delayClose(query: ReturnType<typeof mockedQuery>) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = query.close.bind(query);
  const close = vi.spyOn(query, "close").mockImplementation(async () => {
    started.resolve();
    await release.promise;
    await original();
  });
  return { started: started.promise, release: release.resolve, close };
}

describe("adapter shutdown", () => {
  it("is safe before any v2 connection and stops the daemon only once", async () => {
    await Promise.all([app.shutdown(), app.shutdown()]);
    expect(sdk.startDaemon).not.toHaveBeenCalled();
    expect(sdk.shutdownDaemon).toHaveBeenCalledTimes(1);
  });

  it.each(["open", "closed"])("reports an initialization error only for a live query (%s)", async (state) => {
    const init = Promise.withResolvers<Record<string, unknown>>();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    sdk.query.mockImplementationOnce((params) =>
      Object.assign(mockedQuery(params), { initializationResult: () => init.promise }),
    );
    await connect();
    await startSession();
    if (state === "closed") await app.shutdown();
    const error = new Error("Transport closed");
    init.reject(error);
    await setImmediate();
    expect(
      stderr.mock.calls.some(([, message, cause]) => message === "initializationResult failed" && cause === error),
    ).toBe(state === "open");
  });

  it("closes idle and running queries in parallel and waits for both before stopping the daemon", async () => {
    const agent = await connect();
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
      await finish.promise;
    });
    const idle = await startSession();
    await vi.waitFor(async () => {
      expect(await agent.request(methods.status, { sessionId: idle.sessionId })).toMatchObject({
        state: { state: "idle" },
      });
    });
    setScript(() => finish.promise);
    const running = await startSession();
    const first = delayClose(idle.query);
    const second = delayClose(running.query);
    const queued = expect(
      agent.request(methods.prompt, { sessionId: running.sessionId, prompt: [{ type: "text", text: "queued" }] }),
    ).rejects.toMatchObject({ code: -32602, data: "Session is closed" });
    await agent.request(methods.status, { sessionId: running.sessionId });

    try {
      const shutdown = app.shutdown();
      expect(app.shutdown()).toBe(shutdown);
      await Promise.all([first.started, second.started, queued]);
      second.release();
      await setImmediate();
      expect(sdk.shutdownDaemon).not.toHaveBeenCalled();
      first.release();
      await shutdown;
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(second.close).toHaveBeenCalledTimes(1);
      expect(sdk.query).toHaveBeenCalledTimes(2);
      expect(sdk.shutdownDaemon).toHaveBeenCalledTimes(1);
    } finally {
      first.release();
      second.release();
    }
  });

  it("waits for an in-flight session/close even after the session was removed from the open list", async () => {
    const agent = await connect();
    const { sessionId, query } = await startSession();
    const slow = delayClose(query);
    try {
      const closing = agent.request(methods.close, { sessionId });
      await slow.started;
      const shutdown = app.shutdown();
      await setImmediate();
      expect(sdk.shutdownDaemon).not.toHaveBeenCalled();
      slow.release();
      await Promise.all([closing, shutdown]);
      expect(slow.close).toHaveBeenCalledTimes(1);
      expect(sdk.shutdownDaemon).toHaveBeenCalledTimes(1);
    } finally {
      slow.release();
    }
  });

  it("closes the query when a background Bash completion starts a follow-up turn", async () => {
    const agent = await connect();
    const complete = Promise.withResolvers<void>();
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.toolUse("a1", "bash", "Bash", { command: "sleep 5", run_in_background: true }));
      ctx.emit({
        ...msg.toolResult("u1", "bash", "running in the background"),
        tool_use_result: { kind: "backgrounded", pid: 42, taskId: "task", command: "sleep 5", initialOutput: "" },
      });
      ctx.emit(msg.result());
      await complete.promise;
      ctx.emit(msg.taskNotification("task", "completed"));
      ctx.emit(msg.assistantText("a2", "The background task finished."));
      await finish.promise;
    });
    const { sessionId, query } = await startSession();
    const status = () => agent.request(methods.status, { sessionId });
    const close = vi.spyOn(query, "close");
    try {
      await vi.waitFor(async () => {
        expect(await status()).toMatchObject({
          state: { state: "idle", background: [{ type: "terminal", terminalId: "bash" }] },
        });
      });
      complete.resolve();
      await vi.waitFor(async () => {
        expect(await status()).toMatchObject({ state: { state: "running", background: [] } });
      });
      client.close();
      await app.shutdown();
      expect(close).toHaveBeenCalledExactlyOnceWith();
      expect(close).toHaveBeenCalledBefore(sdk.shutdownDaemon);
    } finally {
      complete.resolve();
    }
  });

  it("waits for daemon startup and prevents a late session/new from accepting work", async () => {
    const agent = await connect();
    const daemon = await mockedStartDaemon();
    const getModels = vi.spyOn(daemon, "getModels");
    const ready = Promise.withResolvers<Awaited<ReturnType<typeof mockedStartDaemon>>>();
    sdk.startDaemon.mockReturnValueOnce(ready.promise);
    const opening = expect(agent.request(methods.new, { cwd })).rejects.toMatchObject({
      code: -32602,
      data: "Agent is shutting down",
    });
    await vi.waitFor(() => expect(sdk.startDaemon).toHaveBeenCalledOnce());
    try {
      const shutdown = app.shutdown();
      await setImmediate();
      expect(sdk.shutdownDaemon).not.toHaveBeenCalled();
      ready.resolve(daemon);
      await Promise.all([opening, shutdown]);
      expect(getModels).not.toHaveBeenCalled();
      expect(sdk.query).not.toHaveBeenCalled();
      expect(sdk.shutdownDaemon).toHaveBeenCalledOnce();
    } finally {
      ready.resolve(daemon);
    }
  });
});
