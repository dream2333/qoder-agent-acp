import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Daemon } from "@qoder-ai/qoder-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AnnouncedChildren } from "../child-guard.js";
import { SessionConfig } from "../config-options.js";
import { QoderSession } from "../session.js";
import { msg, permissionModes, setScript, setTitleGenerator } from "./harness.js";

vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  query: (await import("./harness.js")).mockedQuery,
}));

const sessionId = "lifecycle-test";
const updates: v2.SessionUpdate[] = [];
let session: QoderSession | undefined;

function open(): QoderSession {
  session = new QoderSession(
    sessionId,
    "/tmp",
    {
      send: (_id, update) => updates.push(update),
      requestPermission: vi.fn(),
      requestElicitation: vi.fn(),
    },
    new AnnouncedChildren(),
    { config: new SessionConfig([], permissionModes), getDaemon: () => Promise.resolve({ state: "ready" } as Daemon) },
  );
  return session;
}

function prompt(text: string, idempotencyKey?: string): v2.PromptRequest {
  return { sessionId, idempotencyKey, prompt: [{ type: "text", text }] };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

afterEach(async () => {
  await session?.dispose();
  session = undefined;
  updates.length = 0;
  setScript(undefined);
  setTitleGenerator();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("session lifecycle", () => {
  it.each(["resolved", "rejected"])("ignores a title request that %s after close", async (outcome) => {
    const current = open();
    const title = Promise.withResolvers<string>();
    const generate = vi.fn(() => title.promise);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    setTitleGenerator(generate);
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
    });

    await current.prompt(prompt("first"));
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith("first"));
    await current.dispose();
    if (outcome === "resolved") title.resolve("Late title");
    else title.reject(new Error("Transport closed"));
    await title.promise.catch(() => {});

    expect(updates.some((update) => update.sessionUpdate === "session_info_update")).toBe(false);
    expect(stderr.mock.calls.some(([, message]) => message === "title generation failed")).toBe(false);
  });

  it("logs a title failure while the session is open", async () => {
    const current = open();
    const titleError = new Error("Transport closed");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    setTitleGenerator(() => Promise.reject(titleError));
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
    });

    await current.prompt(prompt("first"));
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith("[qoder-agent-acp]", "title generation failed", titleError),
    );
  });

  it("retries on the active query when an effort restart interrupts title generation", async () => {
    const current = open();
    const title = Promise.withResolvers<string>();
    const finish = gate();
    const generate = vi.fn(() => Promise.resolve("New title")).mockReturnValueOnce(title.promise);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    setTitleGenerator(generate);
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      ctx.emit(msg.result());
      if (ctx.options.resume === undefined) await finish.promise;
    });

    try {
      await current.prompt(prompt("first"));
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
      await current.setConfigOption({ sessionId, configId: "effort", type: "id", value: "high" });
      title.reject(new Error("Transport closed"));
      await current.prompt(prompt("after restart"));
      await vi.waitFor(() =>
        expect(updates).toContainEqual({ sessionUpdate: "session_info_update", title: "New title" }),
      );
      expect(generate.mock.calls).toHaveLength(2);
      expect(stderr.mock.calls.some(([, message]) => message === "title generation failed")).toBe(false);
    } finally {
      finish.release();
    }
  });

  it("rejects queued prompts on close and never emits another running state", async () => {
    const current = open();
    const finish = gate();
    setScript(async (ctx) => {
      await finish.promise;
      ctx.emit(msg.result());
    });
    try {
      await current.prompt(prompt("first"));
      const error = { code: -32602, data: "Session is closed" };
      const pending = expect(current.prompt(prompt("queued"))).rejects.toMatchObject(error);

      await current.dispose();
      await pending;
      await expect(current.prompt(prompt("after close"))).rejects.toMatchObject(error);
      expect(updates.filter((update) => update.sessionUpdate === "user_message")).toHaveLength(1);
    } finally {
      finish.release();
    }
  });

  it("uses one message and one SDK input for matching keys while queued", async () => {
    const current = open();
    const finish = gate();
    const received: unknown[] = [];
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      await finish.promise;
      ctx.emit(msg.result("r1"));
      await ctx.promptReceived(2);
      received.push(...ctx.promptMessages);
      ctx.emit(msg.result("r2"));
    });
    await current.prompt(prompt("first"));
    const one = current.prompt(prompt("second", "same-key"));
    const two = current.prompt(prompt("second", "same-key"));
    finish.release();

    const expected = await one;
    await expect(two).resolves.toEqual(expected);
    await expect(current.prompt(prompt("second", "same-key"))).resolves.toEqual(expected);
    await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle" }));
    expect(received).toHaveLength(2);
    expect(updates.filter((update) => update.sessionUpdate === "user_message")).toHaveLength(2);
  });

  it("preserves the selected permission mode at launch and on an effort restart", async () => {
    vi.stubEnv("QODER_ACP_PERMISSION_MODE", "bypassPermissions");
    const current = open();
    const launches: unknown[] = [];
    setScript(async (ctx) => {
      launches.push(ctx.options.permissionMode);
      await ctx.promptReceived(1);
      ctx.emit(msg.result(ctx.options.resume === undefined ? "r1" : "r2"));
    });
    await current.setConfigOption({ sessionId, configId: "mode", type: "id", value: "default" });
    await current.prompt(prompt("first"));
    await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "end_turn" }));
    await current.setConfigOption({ sessionId, configId: "effort", type: "id", value: "high" });
    await current.prompt(prompt("second"));
    await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "end_turn" }));
    expect(launches).toEqual(["default", "default"]);
  });

  it("restarts without the old reasoning flag when the next model does not support it", async () => {
    const current = open();
    const launches: Array<{ model: unknown; extraArgs: unknown }> = [];
    const finish = gate();
    setScript(async (ctx) => {
      const launch = launches.push({ model: ctx.options.model, extraArgs: ctx.options.extraArgs });
      await ctx.promptReceived(1);
      if (launch === 2) await finish.promise;
      ctx.emit(msg.result());
    });
    const set = (configId: string, value: string) =>
      current.setConfigOption({ sessionId, configId, type: "id", value });
    try {
      await current.prompt(prompt("first"));
      await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "end_turn" }));
      await set("effort", "high");
      await current.prompt(prompt("with high effort"));
      const options = await set("model", "model-b");
      expect(options.configOptions.some((option) => option.configId === "effort")).toBe(false);
      const next = current.prompt(prompt("without high effort"));
      expect(launches).toHaveLength(2);
      finish.release();
      await next;
      expect(launches).toEqual([
        { model: undefined, extraArgs: undefined },
        { model: "model-a", extraArgs: { "reasoning-effort": "high" } },
        { model: "model-b", extraArgs: undefined },
      ]);
    } finally {
      finish.release();
    }
  });

  it("does not let a retired query's EOF end a newly queued turn", async () => {
    const current = open();
    const firstReceived = gate();
    const finishFirst = gate();
    const finishSecond = gate();
    const secondReceived = gate();
    setScript(async (ctx) => {
      await ctx.promptReceived(1);
      if (ctx.options.resume === undefined) {
        firstReceived.release();
        await finishFirst.promise;
        ctx.emit(msg.result("r1"));
      } else {
        secondReceived.release();
        await finishSecond.promise;
        ctx.emit(msg.result("r2"));
      }
    });
    try {
      await current.prompt(prompt("first"));
      await firstReceived.promise;
      await current.setConfigOption({ sessionId, configId: "effort", type: "id", value: "high" });
      const second = current.prompt(prompt("second"));
      finishFirst.release();
      await second;
      await secondReceived.promise;
      expect(current.currentState()).toMatchObject({ state: "running" });
      expect(
        updates.filter((update) => update.sessionUpdate === "state_update" && update.state === "idle"),
      ).toHaveLength(1);
      finishSecond.release();
      await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "end_turn" }));
    } finally {
      finishFirst.release();
      finishSecond.release();
    }
  });

  it("reports an unexpected EOF and launches a fresh query for the next prompt", async () => {
    const current = open();
    let launches = 0;
    const models: unknown[] = [];
    setScript(async (ctx) => {
      const launch = ++launches;
      models.push(ctx.options.model);
      await ctx.promptReceived(1);
      if (launch === 2) ctx.emit(msg.result("recovered"));
    });

    await current.prompt(prompt("first"));
    await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "error" }));
    await current.setConfigOption({ sessionId, configId: "model", type: "id", value: "model-b" });
    await current.prompt(prompt("second"));
    await vi.waitFor(() => expect(current.currentState()).toMatchObject({ state: "idle", stopReason: "end_turn" }));
    expect(launches).toBe(2);
    expect(models).toEqual([undefined, "model-b"]);
    expect(current.configOptions().find((option) => option.configId === "model")).toMatchObject({
      currentValue: "model-b",
    });
  });
});
