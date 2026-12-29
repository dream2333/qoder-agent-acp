import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { msg, runScenario, type ScriptContext } from "./harness.js";

vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => {
  const harness = await import("./harness.js");
  return {
    ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
    query: harness.mockedQuery,
    startDaemon: harness.mockedStartDaemon,
  };
});

const retry = {
  type: "system",
  subtype: "api_retry",
  attempt: 1,
  max_retries: 2,
  retry_delay_ms: 550,
  error_status: 504,
  error: "server_error",
};
const failure = {
  type: "result",
  subtype: "error_during_execution",
  errors: [],
  error_code: 504,
  error_message: "Gateway timed out",
};
const updates: Record<string, unknown>[] = [];
const onUpdate = ({ update }: { update: Record<string, unknown> }) => updates.push(update);
const ofType = (type: string) => updates.filter((u) => u.sessionUpdate === type);

afterEach(() => {
  vi.unstubAllEnvs();
  updates.length = 0;
});

describe("Qoder model requests", () => {
  it.each([
    ["0", "0"],
    [" 6 ", "6"],
    ["-1", undefined],
    ["1.5", undefined],
    ["8x", undefined],
    ["9007199254740991", undefined],
    [undefined, undefined],
  ])("forwards a valid native retry override (%s) or leaves the CLI default intact", async (value, expected) => {
    vi.stubEnv("QODER_ACP_MAX_MODEL_REQUEST_RETRIES", value);
    let options: ScriptContext["options"] | undefined;
    await runScenario({
      script: async (ctx) => {
        options = ctx.options;
        await ctx.promptReceived(1);
        ctx.emit(msg.result());
      },
    });
    expect(options).toBeDefined();
    expect(options?.extraArgs).toEqual(expected === undefined ? undefined : { "max-model-request-retries": expected });
  });

  it.each([
    ["success", "refusal", null, "refusal"],
    ["error_during_execution", "refusal", null, "refusal"],
    ["success", "max_tokens", null, "max_tokens"],
    ["error_during_execution", "max_tokens", null, "max_tokens"],
    ["error_max_turns", "max_tokens", null, "max_turn_requests"],
    ["error_max_budget_usd", "refusal", null, "error"],
    ["error_during_execution", "refusal", "aborted_streaming", "cancelled"],
    ["success", "tool_use", "aborted_tools", "cancelled"],
    ["success", "tool_use", "hook_stopped", "end_turn"],
  ])(
    "maps %s with stop_reason=%s and terminal_reason=%s to %s",
    async (subtype, stop_reason, terminal_reason, expected) => {
      await runScenario({
        onUpdate,
        script: async (ctx) => {
          await ctx.promptReceived(1);
          ctx.emit({ ...msg.result(), subtype, is_error: subtype !== "success", stop_reason, terminal_reason });
        },
      });
      const idle = ofType("state_update").filter((u) => u.state === "idle");
      expect(idle).toHaveLength(1);
      expect(idle[0]?.stopReason).toBe(expected);
      if (expected === "refusal" || expected === "max_tokens") {
        expect(idle[0]).not.toHaveProperty("error");
        expect(idle[0]?.usage).toMatchObject({ totalTokens: 150 });
      }
    },
  );

  it("keeps retries within the same turn and doesn't rerun an earlier tool", async () => {
    let inputs: ScriptContext["promptMessages"] = [];
    await runScenario({
      onUpdate,
      script: async (ctx) => {
        await ctx.promptReceived(1);
        inputs = ctx.promptMessages;
        ctx.emit(msg.toolUse("a1", "write", "Write", { file_path: "/tmp/report" }));
        ctx.emit(msg.toolResult("r1", "write", "ok"));
        ctx.emit({ ...retry, retry_delay_ms: 30550 });
        ctx.emit(retry);
        ctx.emit({ ...retry, attempt: 2, retry_delay_ms: 1050 });
        ctx.emit(msg.assistantText("a2", "done"));
        ctx.emit(msg.result());
      },
    });
    expect(ofType("notice")).toEqual([
      expect.objectContaining({ title: expect.stringContaining("504"), description: "Retry 1 of 2 in 30.55s." }),
      expect.objectContaining({ description: "Retry 2 of 2 in 1.05s." }),
    ]);
    expect(ofType("user_message")).toHaveLength(1);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.uuid).toBe(ofType("user_message")[0]?.messageId);
    expect(ofType("agent_message_chunk")).toHaveLength(1);
    expect(ofType("state_update")).toEqual([
      expect.objectContaining({ state: "running" }),
      expect.objectContaining({ state: "idle", stopReason: "end_turn" }),
    ]);
  });

  it("reports one terminal failure without streaming a synthetic error or leaking retry state", async () => {
    await runScenario({
      onUpdate,
      turns: 2,
      prompts: [{ text: "first" }, { text: "second" }],
      script: async (ctx) => {
        await ctx.promptReceived(1);
        ctx.emit(retry);
        ctx.emit({ ...msg.assistantText("bad", "<html>504</html>"), isApiErrorMessage: true });
        ctx.emit(failure);
        await ctx.promptReceived(2);
        ctx.emit({ ...retry, error_status: null });
        ctx.emit(msg.result());
      },
    });
    expect(ofType("notice")).toHaveLength(2);
    expect(ofType("notice")[1]?.title).not.toContain("null");
    expect(ofType("agent_message_chunk")).toHaveLength(0);
    expect(ofType("state_update").filter((u) => u.state === "idle")).toEqual([
      expect.objectContaining({
        stopReason: "error",
        error: expect.objectContaining({
          data: expect.objectContaining({
            status: 504,
            reason: "gateway_timeout",
            details: "Gateway timed out",
            modelRetry: { attempt: 1, maxRetries: 2 },
          }),
        }),
      }),
      expect.objectContaining({ stopReason: "end_turn" }),
    ]);
  });

  it("cancels native backoff and ignores late retry notifications", async () => {
    const waiting = Promise.withResolvers<void>();
    await runScenario({
      onUpdate: (event) => {
        onUpdate(event);
        if (event.update.sessionUpdate === "notice") waiting.resolve();
      },
      afterPrompt: async (client, sessionId) => {
        await waiting.promise;
        await client.notify(v2.methods.agent.session.cancel, { sessionId });
      },
      script: async (ctx) => {
        ctx.emit(retry);
        await ctx.interrupted;
        ctx.emit({ ...retry, attempt: 2 });
        ctx.emit(failure);
        ctx.emit(retry);
      },
    });
    expect(ofType("notice")).toHaveLength(1);
    expect(ofType("state_update").at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" });
    expect(ofType("session_info_update")).toHaveLength(0);
  });

  it("only notifies on transitions into and out of the model queue", async () => {
    const queued = { type: "system", subtype: "model_queue_status", request_set_id: "set", status: "queued" };
    await runScenario({
      onUpdate,
      script: async (ctx) => {
        ctx.emit(queued);
        ctx.emit({ ...queued, request_id: "poll-2" });
        ctx.emit({ ...queued, status: "ready" });
        ctx.emit({ ...queued, status: "ready" });
        ctx.emit(msg.result());
      },
    });
    expect(ofType("notice").map((notice) => notice.title)).toEqual([
      "Waiting for Qoder model capacity",
      "Qoder model capacity is available",
    ]);
  });

  it.each([true, false])("negotiates suggestions (%s) and tracks command list changes", async (enabled) => {
    let requested: unknown;
    await runScenario({
      onUpdate,
      capabilities: enabled ? { session: { promptSuggestions: {} } } : {},
      turns: 2,
      prompts: [{ text: "first" }, { text: "second" }],
      script: async (ctx) => {
        requested = ctx.options.promptSuggestions;
        await ctx.promptReceived(1);
        ctx.emit({ type: "system", subtype: "commands_changed", commands: [{ name: "help", description: "Help" }] });
        ctx.emit({ type: "system", subtype: "commands_changed", commands: [] });
        ctx.emit({ type: "prompt_suggestion", suggestion: "  Next? " });
        ctx.emit(msg.result());
        await ctx.promptReceived(2);
        ctx.emit(msg.result());
      },
    });
    expect(requested).toBe(enabled);
    expect(ofType("prompt_suggestions_update").map((update) => update.suggestions)).toEqual(
      enabled ? [[{ prompt: [{ type: "text", text: "Next?" }] }], []] : [],
    );
    expect(ofType("available_commands_update").map((update) => update.availableCommands)).toEqual([
      [{ type: "command", name: "help", description: "Help" }],
      [],
    ]);
  });
});
