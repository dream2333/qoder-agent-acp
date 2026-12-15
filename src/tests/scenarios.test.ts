import { describe, expect, it, vi } from "vite-plus/test";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { account, modeCalls, modelCalls, msg, runScenario, sessionList, transcript } from "./harness.js";

vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>();
  const harness = await import("./harness.js");
  return {
    ...actual,
    query: harness.mockedQuery,
    getSessionInfo: harness.mockedGetSessionInfo,
    getSessionMessages: harness.mockedGetSessionMessages,
    listSubagents: harness.mockedListSubagents,
    getSubagentMessages: harness.mockedGetSubagentMessages,
    listSessions: harness.mockedListSessions,
    renameSession: harness.mockedRenameSession,
    startDaemon: harness.mockedStartDaemon,
  };
});

const snapshot = (name: string, output: string) => expect(output).toMatchFileSnapshot(`__snapshots__/${name}.jsonl`);

async function expectError(promise: Promise<unknown>, detail: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const text = `${error instanceof Error ? error.message : String(error)} ${JSON.stringify((error as { data?: unknown }).data ?? {})}`;
    expect(text).toMatch(detail);
    return;
  }
  throw new Error("expected request to fail");
}

describe("acp scenarios", () => {
  it("text-and-thinking", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.thinking("a1", "considering"));
        ctx.emit(msg.assistantText("a2", "hello world"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("text-and-thinking", output);
  });

  it("gateway-timeout-failure", async () => {
    const output = await runScenario({
      script: async () => {
        throw new Error(
          'inference.remoteChat.stream failed (504): <html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n<body bgcolor="white">\r\n<center><h1>504 Gateway Time-out</h1></center>\r\n<hr><center>alibaba-ga</center>\r\n</body>\r\n</html>',
        );
      },
    });
    await snapshot("gateway-timeout-failure", output);
  });

  it("tool-lifecycle", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_read1", "Read", { file_path: "/tmp/x.txt" }));
        ctx.emit(msg.toolResult("u1", "call_read1", "file contents"));
        ctx.emit(msg.assistantText("a2", "done"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("tool-lifecycle", output);
  });

  it("passes stdio and HTTP MCP servers from session/new to Qoder", async () => {
    let servers: unknown;
    await runScenario({
      mcpServers: [
        {
          type: "stdio",
          name: "local",
          command: process.execPath,
          args: ["test-server.js"],
          env: [{ name: "MCP_TEST", value: "enabled" }],
        },
        {
          type: "http",
          name: "remote",
          url: "https://mcp.example.test",
          headers: [{ name: "X-Test", value: "fixture" }],
        },
      ],
      script: async (ctx) => {
        servers = ctx.options.mcpServers;
        await ctx.promptReceived(1);
        ctx.emit(msg.result());
      },
    });
    expect(servers).toEqual({
      local: { type: "stdio", command: process.execPath, args: ["test-server.js"], env: { MCP_TEST: "enabled" } },
      remote: { type: "http", url: "https://mcp.example.test", headers: { "X-Test": "fixture" } },
    });
  });

  it("permission-allow", async () => {
    const output = await runScenario({
      permission: "allow-once",
      script: async (ctx) => {
        await ctx.promptReceived(1);
        const decision = await ctx.canUseTool("Bash", { command: "ls" }, "call_bash1");
        expect(decision).toMatchObject({ behavior: "allow" });
        ctx.emit(msg.toolUse("a1", "call_bash1", "Bash", { command: "ls" }));
        ctx.emit(msg.toolResult("u1", "call_bash1", "file1"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("permission-allow", output);
  });

  it("permission-deny", async () => {
    const output = await runScenario({
      permission: "deny",
      script: async (ctx) => {
        await ctx.promptReceived(1);
        const decision = await ctx.canUseTool("Bash", { command: "rm -rf /" }, "call_bash1");
        expect(decision).toMatchObject({ behavior: "deny" });
        ctx.emit(msg.toolUse("a1", "call_bash1", "Bash", { command: "rm -rf /" }));
        ctx.emit(msg.toolResult("u1", "call_bash1", "denied", null, true));
        ctx.emit(msg.result());
      },
    });
    await snapshot("permission-deny", output);
  });

  it("cancel", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.assistantText("a1", "working"));
        await ctx.interrupted;
        ctx.emit(msg.result());
      },
      afterPrompt: async (ctx, sessionId) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        await ctx.notify(v2.methods.agent.session.cancel, { sessionId });
      },
    });
    expect(output).toContain('"stopReason":"cancelled"');
    await snapshot("cancel", output);
  });

  it("subagent-foreground", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_agent1", "Agent", { description: "count files", prompt: "count them" }));
        ctx.emit(msg.taskStarted("task1", "call_agent1", "count files", "count them"));
        ctx.emit(msg.assistantText("c1", "child working", "call_agent1"));
        ctx.emit(msg.toolUse("c2", "call_bash_child", "Bash", { command: "ls" }, "call_agent1"));
        ctx.emit(msg.toolProgress("call_bash_child", "5 files", { parent: "call_agent1" }));
        ctx.emit(msg.toolResult("c3", "call_bash_child", "5 files", "call_agent1"));
        ctx.emit(msg.taskNotification("task1", "completed"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "5 files found"));
        ctx.emit(msg.assistantText("a2", "report: 5 files"));
        ctx.emit(msg.result());
      },
    });
    expect(output).toContain('"sessionUpdate":"subagent_update"');
    expect(output).toContain("call_agent1:reply");
    await snapshot("subagent-foreground", output);
  });

  it("subagent-terminal-before-result", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_agent1", "Agent", { description: "d", prompt: "p" }));
        ctx.emit(msg.taskStarted("task1", "call_agent1", "d", "p"));
        ctx.emit(msg.taskNotification("task1", "completed"));
        // The reply must wait for the launch result even though the task ended.
        await new Promise((resolve) => setTimeout(resolve, 30));
        ctx.emit(msg.toolResult("u1", "call_agent1", "the answer"));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const replyIndex = lines.findIndex((e) => JSON.stringify(e).includes("call_agent1:reply"));
    const idleIndex = lines.findIndex(
      (e) => e.params?.update?.sessionUpdate === "subagent_update" && e.params?.update?.state?.state === "idle",
    );
    expect(replyIndex).toBeGreaterThan(-1);
    expect(idleIndex).toBeGreaterThan(replyIndex);
    await snapshot("subagent-terminal-before-result", output);
  });

  it("prompt-queue", async () => {
    const output = await runScenario({
      turns: 2,
      prompts: [{ text: "first" }, { text: "second" }],
      script: async (ctx) => {
        ctx.emit(msg.assistantText("a1", "answer one"));
        ctx.emit(msg.result("r1"));
        await ctx.promptReceived(2);
        ctx.emit(msg.assistantText("a2", "answer two"));
        ctx.emit(msg.result("r2"));
      },
    });
    expect(output).toContain("answer two");
    await snapshot("prompt-queue", output);
  });

  it("idempotency-key", async () => {
    const output = await runScenario({
      prompts: [{ text: "once", idempotencyKey: "key-1" }],
      script: async (ctx) => {
        ctx.emit(msg.assistantText("a1", "only once"));
        ctx.emit(msg.result());
      },
      afterPrompt: async (ctx, sessionId) => {
        const again = await ctx.request(v2.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "once" }],
          idempotencyKey: "key-1",
        });
        expect(again.messageId).toBeTruthy();
      },
    });
    const userMessages = output.split("\n").filter((l) => l.includes('"sessionUpdate":"user_message"'));
    expect(userMessages.length).toBe(1);
    await snapshot("idempotency-key", output);
  });

  it("streaming-dedup", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.stream("s1", { type: "message_start", message: { id: "api-1" } }));
        ctx.emit(msg.stream("s2", { type: "content_block_start", index: 0, content_block: { type: "thinking" } }));
        ctx.emit(
          msg.stream("s3", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "think" },
          }),
        );
        ctx.emit(msg.stream("s4", { type: "content_block_stop", index: 0 }));
        ctx.emit(msg.thinking("a1", "think"));
        ctx.emit(msg.stream("s5", { type: "content_block_start", index: 1, content_block: { type: "text" } }));
        ctx.emit(
          msg.stream("s6", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hel" } }),
        );
        ctx.emit(
          msg.stream("s7", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } }),
        );
        ctx.emit(msg.stream("s8", { type: "content_block_stop", index: 1 }));
        ctx.emit(msg.assistantText("a2", "hello"));
        ctx.emit(msg.stream("s9", { type: "message_stop" }));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const thoughts = lines.filter((e) => e.params?.update?.sessionUpdate === "agent_thought_chunk");
    const texts = lines.filter((e) => e.params?.update?.sessionUpdate === "agent_message_chunk");
    expect(thoughts.length).toBe(1);
    expect(texts.map((e) => e.params.update.content.text)).toEqual(["hel", "lo"]);
    expect(thoughts[0].params.update.messageId).toBe("api-1");
    await snapshot("streaming-dedup", output);
  });

  it.each([
    { block: "text", updateType: "agent_message_chunk", consolidated: msg.assistantText },
    { block: "thinking", updateType: "agent_thought_chunk", consolidated: msg.thinking },
  ])("delivers the missing tail when consolidated $block arrives after block stop", async (fixture) => {
    const chunks: unknown[] = [];
    await runScenario({
      onUpdate: ({ update }) => {
        if (update.sessionUpdate === fixture.updateType) chunks.push(update.content);
      },
      script: async (ctx) => {
        ctx.emit(msg.stream("s1", { type: "message_start", message: { id: "api-1" } }));
        ctx.emit(msg.stream("s2", { type: "content_block_start", index: 0, content_block: { type: fixture.block } }));
        ctx.emit(
          msg.stream("s3", {
            type: "content_block_delta",
            index: 0,
            delta: { type: `${fixture.block}_delta`, [fixture.block]: "hel" },
          }),
        );
        ctx.emit(msg.stream("s4", { type: "content_block_stop", index: 0 }));
        ctx.emit(fixture.consolidated("a1", "hello"));
        ctx.emit(msg.result());
      },
    });
    expect(chunks).toEqual([
      { type: "text", text: "hel" },
      { type: "text", text: "lo" },
    ]);
  });

  it("streaming-consolidated-before-stop", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.stream("s1", { type: "message_start", message: { id: "api-1" } }));
        ctx.emit(msg.stream("s2", { type: "content_block_start", index: 0, content_block: { type: "text" } }));
        ctx.emit(
          msg.stream("s3", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } }),
        );
        // Consolidated frame arrives before content_block_stop.
        ctx.emit(msg.assistantText("a1", "hello"));
        ctx.emit(
          msg.stream("s4", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
        );
        ctx.emit(msg.stream("s5", { type: "content_block_stop", index: 0 }));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const texts = lines
      .filter((e) => e.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((e) => e.params.update.content.text);
    expect(texts).toEqual(["hel", "lo"]);
    await snapshot("streaming-consolidated-before-stop", output);
  });

  it("model-switch", async () => {
    modelCalls.length = 0;
    modeCalls.length = 0;
    let finish!: () => void;
    const canFinish = new Promise<void>((resolve) => (finish = resolve));
    const output = await runScenario({
      script: async (ctx) => {
        await canFinish;
        ctx.emit(msg.assistantText("a1", "ok"));
        ctx.emit(msg.result());
      },
      afterPrompt: async (ctx, sessionId) => {
        const response = await ctx.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "model",
          type: "id",
          value: "model-b",
        });
        expect(response.configOptions.find((o: { configId: string }) => o.configId === "model")).toMatchObject({
          currentValue: "model-b",
        });
        await ctx.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "mode",
          type: "id",
          value: "acceptEdits",
        });
        finish();
      },
    });
    expect(modelCalls).toContain("model-b");
    expect(modeCalls).toContain("acceptEdits");
    expect(output).toContain('"sessionUpdate":"config_option_update"');
    await snapshot("model-switch", output);
  });

  it("permission-always", async () => {
    const output = await runScenario({
      permission: "allow-always",
      script: async (ctx) => {
        await ctx.promptReceived(1);
        const decision = (await ctx.canUseTool("Bash", { command: "ls" }, "call_bash1", {
          suggestions: [
            {
              type: "addRules",
              behavior: "allow",
              destination: "session",
              rules: [{ toolName: "Bash", ruleContent: "ls" }],
            },
          ],
        })) as { behavior: string; updatedPermissions?: unknown[] };
        expect(decision.behavior).toBe("allow");
        expect(decision.updatedPermissions).toHaveLength(1);
        ctx.emit(msg.toolUse("a1", "call_bash1", "Bash", { command: "ls" }));
        ctx.emit(msg.toolResult("u1", "call_bash1", "ok"));
        ctx.emit(msg.result());
      },
    });
    expect(output).toContain('"kind":"allow_always"');
    expect(output).toContain('"type":"command"');
    await snapshot("permission-always", output);
  });

  it("edit-diff-preview", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(
          msg.toolUse("a1", "call_write1", "Write", { file_path: "/tmp/harness/new-file.txt", content: "hello" }),
        );
        ctx.emit(msg.toolResult("u1", "call_write1", "written"));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const call = lines.find(
      (e) => e.params?.update?.sessionUpdate === "tool_call_update" && e.params?.update?.toolCallId === "call_write1",
    );
    const content = call.params.update.content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("diff");
    expect(content[0].changes).toEqual([{ operation: "add", path: "/tmp/harness/new-file.txt" }]);
    expect(content[0].patch.format).toBe("git_patch");
    expect(content[0].patch.text).toContain("+hello");
    await snapshot("edit-diff-preview", output);
  });

  it("plan-tasks", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_tc1", "TaskCreate", { subject: "step one", description: "d" }));
        ctx.emit(msg.toolResult("u1", "call_tc1", JSON.stringify({ task: { id: "1", subject: "step one" } })));
        ctx.emit(msg.toolResult("duplicate", "call_tc1", JSON.stringify({ task: { id: "1", subject: "step one" } })));
        ctx.emit(msg.toolUse("a2", "call_tu1", "TaskUpdate", { taskId: "1", status: "in_progress" }));
        ctx.emit(msg.toolResult("u2", "call_tu1", JSON.stringify({ ok: true })));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const plans = lines.filter((e) => e.params?.update?.sessionUpdate === "plan_update");
    expect(plans.length).toBe(2);
    expect(plans[1].params.update.plan.entries).toEqual([
      { content: "step one", priority: "medium", status: "in_progress" },
    ]);
    const toolCalls = lines.filter(
      (e) => e.params?.update?.sessionUpdate === "tool_call_update" && e.params?.update?.toolCallId === "call_tc1",
    );
    expect(toolCalls.length).toBe(0);
    await snapshot("plan-tasks", output);
  });

  it("resume-replay", async () => {
    const sessionId = "11111111-2222-3333-4444-555555555555";
    transcript.info = { sessionId, cwd: "/tmp/harness" };
    transcript.messages = [
      {
        type: "user",
        uuid: "up1",
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text: "count files" }] },
      },
      msg.toolUse("a1", "call_agent1", "Agent", { description: "count", prompt: "count them" }),
      msg.toolResult("u1", "call_agent1", "5 files"),
      msg.assistantText("a2", "there are 5 files"),
    ];
    transcript.subagents = [
      {
        agentId: "agent-x",
        messages: [
          msg.assistantText("c1", "counting", "call_agent1"),
          msg.toolUse("c2", "call_bash_child", "Bash", { command: "ls" }, "call_agent1"),
          msg.toolResult("c3", "call_bash_child", "5", "call_agent1"),
          msg.assistantText("c4", "5 files found", "call_agent1"),
        ],
      },
      { agentId: "unlinked", messages: [msg.assistantText("u2", "no launch metadata")] },
    ];
    try {
      const output = await runScenario({ script: async () => {}, resume: { sessionId } });
      const lines = output
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const updates = lines.map((e) => e.params?.update).filter(Boolean);
      expect(updates.some((u) => u.sessionUpdate === "user_message_chunk")).toBe(true);
      const announce = updates.find((u) => u.sessionUpdate === "subagent_update" && u.state?.state === "running");
      expect(announce).toBeTruthy();
      expect(announce.title).toBe("count");
      const childTexts = lines.filter(
        (e) => e.params.sessionId === announce.sessionId && e.params.update.sessionUpdate === "agent_message_chunk",
      );
      expect(childTexts.length).toBe(2);
      expect(updates).toContainEqual({
        sessionUpdate: "terminal_update",
        terminalId: "call_bash_child",
        command: "ls",
        output: { data: Buffer.from("5").toString("base64") },
        exitStatus: {},
      });
      expect(updates.some((u) => u.sessionUpdate === "session_message" && u.messageId === "call_agent1:reply")).toBe(
        true,
      );
      expect(updates.some((u) => u.sessionUpdate === "subagent_update" && u.state?.state === "idle")).toBe(true);
      await snapshot("resume-replay", output);
    } finally {
      transcript.info = undefined;
      transcript.messages = [];
      transcript.subagents = [];
    }
  });

  it("elicitation-form", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        await ctx.promptReceived(1);
        const result = (await ctx.elicit({
          serverName: "qoder",
          message: "Proceed?",
          mode: "form",
          requestedSchema: { type: "object", properties: { q0: { type: "string", enum: ["yes", "no"] } } },
        })) as { action: string; content?: Record<string, unknown> };
        expect(result.action).toBe("accept");
        expect(result.content).toEqual({ q0: "yes" });
        ctx.emit(msg.assistantText("a1", "proceeding"));
        ctx.emit(msg.result());
      },
    });
    expect(output).toContain('"method":"elicitation/create"');
    await snapshot("elicitation-form", output);
  });

  it.each([false, true])("sends one delegation pair (task_started first: %s)", async (taskFirst) => {
    const events: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    await runScenario({
      onUpdate: (event) => events.push(event),
      script: async (ctx) => {
        const start = msg.taskStarted("task1", "call_agent1", "inspect", "");
        const launch = msg.toolUse("a1", "call_agent1", "Agent", { prompt: "Inspect the project" });
        for (const message of taskFirst ? [start, launch, launch] : [launch, start, launch]) ctx.emit(message);
        ctx.emit(msg.assistantText("child", "Inspected", "call_agent1"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "done"));
        ctx.emit(msg.taskNotification("task1", "completed"));
        ctx.emit(msg.result());
      },
    });
    const announcement = events.find(({ update }) => update.sessionUpdate === "subagent_update");
    const pair = events.filter(
      ({ update }) => update.sessionUpdate === "session_message" && update.messageId === "call_agent1",
    );
    expect(announcement).toBeDefined();
    const parentId = announcement?.sessionId;
    const childId = announcement?.update.sessionId;
    expect(pair).toMatchObject([
      {
        sessionId: parentId,
        update: { senderSessionId: parentId, recipientSessionId: childId, recipientMessageId: "call_agent1" },
      },
      {
        sessionId: childId,
        update: { senderSessionId: parentId, recipientSessionId: childId, senderMessageId: "call_agent1" },
      },
    ]);
    const childReply = events.find(
      ({ sessionId, update }) =>
        sessionId === parentId &&
        update.sessionUpdate === "session_message" &&
        update.messageId === "call_agent1:reply",
    );
    expect(childReply?.update).toMatchObject({ senderSessionId: childId, recipientSessionId: parentId });
    for (const event of pair) {
      expect(event.update.content).toEqual([{ type: "text", text: "Inspect the project" }]);
      expect(events.indexOf(event)).toBeGreaterThan(announcement ? events.indexOf(announcement) : -1);
    }
  });

  it("subagent-background", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(
          msg.toolUse("a1", "call_agent1", "Agent", { description: "bg task", prompt: "p", run_in_background: true }),
        );
        ctx.emit(msg.taskStarted("task1", "call_agent1", "bg task", "p"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "started in background"));
        ctx.emit(msg.result());
        ctx.emit(msg.taskNotification("task1", "completed"));
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const updates = lines.map((e) => e.params?.update).filter(Boolean);
    const launchCompletedIdx = updates.findIndex(
      (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "call_agent1" && u.status === "completed",
    );
    const rootIdleIdx = updates.findIndex((u) => u.sessionUpdate === "state_update" && u.state === "idle");
    const childIdleIdx = updates.findIndex((u) => u.sessionUpdate === "subagent_update" && u.state?.state === "idle");
    expect(launchCompletedIdx).toBeGreaterThanOrEqual(0);
    expect(launchCompletedIdx).toBeLessThan(rootIdleIdx);
    expect(childIdleIdx).toBeGreaterThan(rootIdleIdx);
    expect(updates[rootIdleIdx].background).toEqual([{ type: "subagent", sessionId: "$CHILD1" }]);
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "state_update", state: "idle", background: [] });
    expect(updates.some((u) => u.sessionUpdate === "session_message" && u.messageId === "call_agent1:reply")).toBe(
      true,
    );
    await snapshot("subagent-background", output);
  });

  it("subagent-requires-action", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_agent1", "Agent", { description: "d", prompt: "p" }));
        ctx.emit(msg.taskStarted("task1", "call_agent1", "d", "p"));
        await new Promise((resolve) => setTimeout(resolve, 10));
        await ctx.canUseTool("Bash", { command: "ls" }, "call_bash_child", { agentID: "task1" });
        ctx.emit(msg.toolUse("c1", "call_bash_child", "Bash", { command: "ls" }, "call_agent1"));
        ctx.emit(msg.toolResult("c2", "call_bash_child", "ok", "call_agent1"));
        ctx.emit(msg.taskNotification("task1", "completed"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "done"));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const updates = lines.map((e) => e.params?.update).filter(Boolean);
    const reqIdx = updates.findIndex(
      (u) => u.sessionUpdate === "subagent_update" && u.state?.state === "requires_action",
    );
    const runIdx = updates.findIndex(
      (u, i) => i > reqIdx && u.sessionUpdate === "subagent_update" && u.state?.state === "running",
    );
    expect(reqIdx).toBeGreaterThan(-1);
    expect(runIdx).toBeGreaterThan(reqIdx);
    const permSession = lines.find((e) => e.method === "session/request_permission");
    expect(permSession.params.sessionId).not.toBe("$ROOT");
    await snapshot("subagent-requires-action", output);
  });

  it("context-usage", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.assistantText("a1", "ok"));
        ctx.emit(msg.result());
      },
    });
    const lines = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const usage = lines.find((e) => e.params?.update?.sessionUpdate === "usage_update");
    expect(usage.params.update).toMatchObject({ used: 4000, size: 200000, cost: { amount: 3, currency: "credits" } });
    await snapshot("context-usage", output);
  });

  it("effort-switch", async () => {
    let finishFirst!: () => void;
    const firstCanFinish = new Promise<void>((resolve) => (finishFirst = resolve));
    const output = await runScenario({
      turns: 2,
      prompts: [{ text: "first" }, { text: "next" }],
      script: async (ctx) => {
        await ctx.promptReceived(1);
        if (ctx.options.resume === undefined) {
          await firstCanFinish;
          ctx.emit(msg.result("r1"));
          return;
        }
        expect(ctx.options.extraArgs).toEqual({ "reasoning-effort": "high" });
        ctx.emit(msg.assistantText("a1", "with effort"));
        ctx.emit(msg.result("r2"));
      },
      afterPrompt: async (ctx, sessionId) => {
        const response = await ctx.request(v2.methods.agent.session.setConfigOption, {
          sessionId,
          configId: "effort",
          type: "id",
          value: "high",
        });
        expect(response.configOptions.find((o: { configId: string }) => o.configId === "effort")).toMatchObject({
          currentValue: "high",
        });
        finishFirst();
      },
    });
    expect(output).toContain("with effort");
    await snapshot("effort-switch", output);
  });

  it("subagent-cancel", async () => {
    let childSessionId = "";
    let cancelSent: (() => void) | undefined;
    const cancelled = new Promise<void>((resolve) => (cancelSent = resolve));
    const output = await runScenario({
      onUpdate: (params) => {
        const update = params.update as { sessionUpdate?: string; sessionId?: string };
        if (update.sessionUpdate === "subagent_update" && update.sessionId) {
          childSessionId = update.sessionId;
        }
      },
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_agent1", "Agent", { description: "d", prompt: "p" }));
        ctx.emit(msg.taskStarted("task1", "call_agent1", "d", "p"));
        const taskId = await ctx.stopped;
        expect(taskId).toBe("task1");
        ctx.emit(msg.taskNotification("task1", "stopped"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "stopped work", null, true));
        ctx.emit(msg.result());
        cancelSent?.();
      },
      afterPrompt: async (ctx) => {
        while (!childSessionId) await new Promise((resolve) => setTimeout(resolve, 5));
        await ctx.notify(v2.methods.agent.session.cancel, { sessionId: childSessionId });
      },
    });
    await cancelled;
    expect(output).toContain('"stopReason":"cancelled"');
    await snapshot("subagent-cancel", output);
  });

  it("image-prompt", async () => {
    const output = await runScenario({
      promptBlocks: [
        { type: "text", text: "what is in this image?" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "image", data: "", mimeType: "image/png", uri: "https://example.com/pic.png" },
      ],
      script: async (ctx) => {
        await ctx.promptReceived(1);
        const message = ctx.promptMessages[0]?.message as { content: Array<Record<string, unknown>> } | undefined;
        expect(message).toBeDefined();
        expect(message?.content).toEqual([
          { type: "text", text: "what is in this image?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
          { type: "image", source: { type: "url", url: "https://example.com/pic.png" } },
        ]);
        ctx.emit(msg.assistantText("a1", "a picture"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("image-prompt", output);
  });

  it("additional-directories", async () => {
    const output = await runScenario({
      additionalDirectories: ["/tmp/extra-root"],
      script: async (ctx) => {
        expect(ctx.options.additionalDirectories).toEqual(["/tmp/extra-root"]);
        ctx.emit(msg.assistantText("a1", "ok"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("additional-directories", output);
  });

  it("auth-status-login-logout", async () => {
    await runScenario({
      skipPrompt: true,
      afterPrompt: async (ctx) => {
        const status = await ctx.request(v2.methods.agent.auth.status, {});
        expect(status).toMatchObject({
          state: "authenticated",
          accounts: [{ label: "Fixture User", email: "fixture@example.com", active: true }],
        });
        await expectError(ctx.request(v2.methods.agent.auth.login, { methodId: "qoder-login" }), /terminal login/);
        await expectError(ctx.request(v2.methods.agent.auth.logout, {}), /no logout command/);
      },
    });
  });

  it("quota-status", async () => {
    account.usage = {
      userQuota: { total: 1000, used: 900, remaining: 100, percentage: 90, unit: "credits" },
      isQuotaExceeded: false,
      session: { total_credits: 7, model_usage: {} },
    };
    try {
      await runScenario({
        skipPrompt: true,
        afterPrompt: async (ctx) => {
          const status = await ctx.request(v2.methods.agent.quota.status, {});
          expect(status).toMatchObject({
            pools: [
              {
                poolId: "plan",
                state: "available",
                meters: [
                  { meterId: "usage", used: 900, limit: 1000, remaining: 100, usedPercent: 90, status: "warning" },
                ],
              },
              { poolId: "session", meters: [{ meterId: "credits", used: 7, unit: "credits" }] },
            ],
          });
        },
      });
    } finally {
      account.usage = null;
    }
  });

  it("quota-update-after-turn", async () => {
    account.usage = { session: { total_credits: 3, model_usage: {} } };
    try {
      const output = await runScenario({
        script: async (ctx) => {
          ctx.emit(msg.assistantText("a1", "done"));
          ctx.emit(msg.result());
        },
      });
      expect(output).toContain('"quota/status_update"');
      await snapshot("quota-update-after-turn", output);
    } finally {
      account.usage = null;
    }
  });

  it("providers-list-set-disable", async () => {
    account.configs = [
      {
        providerId: "my-gateway",
        displayName: "My Gateway",
        baseUrl: "https://old.example.com",
        providerType: "openai-compatible",
        protocol: "openai",
        authType: "bearer",
        defaultModelId: "m1",
        models: [],
      },
      {
        key: "anthropic/claude-x",
        displayName: "Claude X",
        provider: "anthropic",
        model: "claude-x",
        vision: true,
        reasoning: true,
        maxInputTokens: 200000,
        style: "anthropic",
        baseUrl: "https://api.anthropic.com",
      },
    ];
    account.updates.length = 0;
    account.deletes.length = 0;
    try {
      await runScenario({
        skipPrompt: true,
        afterPrompt: async (ctx) => {
          const list = await ctx.request(v2.methods.agent.providers.list, {});
          expect(list.providers).toMatchObject([
            {
              providerId: "my-gateway",
              supported: ["openai"],
              current: { apiType: "openai", baseUrl: "https://old.example.com" },
            },
            { providerId: "anthropic/claude-x", supported: ["anthropic"] },
          ]);
          await ctx.request(v2.methods.agent.providers.set, {
            providerId: "my-gateway",
            apiType: "anthropic",
            baseUrl: "https://new.example.com",
            headers: { Authorization: "Bearer sk-test" },
          });
          expect(account.updates).toEqual([
            {
              providerId: "my-gateway",
              baseUrl: "https://new.example.com",
              protocol: "anthropic",
              apiKey: "sk-test",
              authType: "bearer",
            },
          ]);
          await ctx.request(v2.methods.agent.providers.disable, { providerId: "my-gateway" });
          expect(account.deletes).toEqual([{ providerId: "my-gateway" }]);
          await expectError(
            ctx.request(v2.methods.agent.providers.set, {
              providerId: "nope",
              apiType: "openai",
              baseUrl: "https://x",
            }),
            /Unknown provider/,
          );
        },
      });
    } finally {
      account.configs = [];
      account.updates.length = 0;
      account.deletes.length = 0;
    }
  });

  it("set-title", async () => {
    account.renames.length = 0;
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.assistantText("a1", "done"));
        ctx.emit(msg.result());
      },
      afterPrompt: async (ctx, sessionId) => {
        const response = await ctx.request(v2.methods.agent.session.setTitle, { sessionId, title: "My title" });
        expect(response).toMatchObject({ title: "My title" });
      },
    });
    expect(account.renames).toEqual([{ sessionId: expect.any(String), title: "My title" }]);
    expect(output).toContain('"session_info_update"');
    await snapshot("set-title", output);
  });

  it("session-status-options-list", async () => {
    await runScenario({
      skipPrompt: true,
      additionalDirectories: ["/tmp/extra-root"],
      afterPrompt: async (ctx, sessionId) => {
        const status = await ctx.request(v2.methods.agent.session.status, { sessionId });
        expect(status).toMatchObject({ status: "open", state: { state: "idle" } });
        const options = await ctx.request(v2.methods.agent.session.options, { cwd: "/tmp/harness" });
        expect(options.configOptions).toMatchObject([
          { configId: "model", category: "model", currentValue: "model-a" },
          { configId: "effort", category: "thought_level", currentValue: "low" },
          { configId: "mode", category: "mode" },
          { configId: "planMode", category: "collaboration_mode", currentValue: "default" },
        ]);
        await expectError(ctx.request(v2.methods.agent.session.status, { sessionId: "missing" }), /not found/);
        sessionList.infos = [{ sessionId, cwd: "/tmp/harness", lastModified: 1, summary: "fixture" }];
        const list = await ctx.request(v2.methods.agent.session.list, {});
        expect(list.sessions).toMatchObject([{ sessionId, additionalDirectories: ["/tmp/extra-root"] }]);
        sessionList.infos = [];
      },
    });
  });

  it("system-prompt-append", async () => {
    const output = await runScenario({
      systemPrompt: { mode: "append", content: [{ type: "text", text: "extra rules" }] },
      script: async (ctx) => {
        expect(ctx.options.systemPrompt).toEqual({ type: "preset", preset: "qodercli", append: "extra rules" });
        ctx.emit(msg.assistantText("a1", "ok"));
        ctx.emit(msg.result());
      },
    });
    await snapshot("system-prompt-append", output);
  });

  it("tool-progress-replacement", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolProgress("call_bash1", "hello ", { seq: 1 }));
        ctx.emit(msg.toolUse("a1", "call_bash1", "Bash", { command: "long-task" }));
        ctx.emit(msg.toolProgress("call_bash1", "hello world", { seq: 2 }));
        ctx.emit(msg.toolProgress("call_bash1", "hello world", { seq: 4 }));
        ctx.emit(msg.toolProgress("call_bash1", "stale", { seq: 3 }));
        ctx.emit(msg.toolProgress("call_bash1", "…尾部", { seq: 5, phase: "ended" }));
        ctx.emit({
          ...msg.toolResult("u1", "call_bash1", "Exit code 3", null, true),
          tool_use_result: { stdout: "hello world\n尾部\n", stderr: "error", exitCode: 3, processStarted: true },
        });
        ctx.emit(msg.toolProgress("call_bash1", "late frame", { seq: 6 }));
        ctx.emit(msg.result());
      },
    });
    expect(output).not.toContain("terminal_output_chunk");
    const updates = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).params?.update);
    const previews = updates.filter((update) => update?.sessionUpdate === "terminal_update");
    expect(previews.map((update) => update.command).filter(Boolean)).toEqual(["long-task"]);
    expect(
      previews.filter((update) => update.output).map((update) => Buffer.from(update.output.data, "base64").toString()),
    ).toEqual(["hello ", "hello world", "…尾部", "hello world\n尾部\nerror"]);
    expect(previews.at(-1)?.exitStatus).toEqual({ exitCode: 3 });
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_bash1",
        status: "failed",
        content: [{ type: "terminal", terminalId: "call_bash1" }],
      }),
    );
    await snapshot("tool-progress-replacement", output);
  });

  it("keeps a background Bash terminal running after its tool call completes", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "background-bash", "Bash", { command: "long-task", run_in_background: true }));
        ctx.emit({
          ...msg.toolResult("u1", "background-bash", "running in the background"),
          tool_use_result: {
            kind: "backgrounded",
            pid: 1024,
            taskId: "task-bash",
            command: "long-task",
            initialOutput: "",
          },
        });
        ctx.emit(msg.toolProgress("background-bash", "done", { phase: "ended" }));
        ctx.emit(msg.result());
      },
    });
    const lines = output.trim().split("\n");
    const completed = lines.findIndex((line) => line.includes('"toolCallId":"background-bash","status":"completed"'));
    const exited = lines.findIndex((line) => line.includes('"exitStatus":{}'));
    expect(completed).toBeGreaterThan(-1);
    expect(exited).toBeGreaterThan(completed);
    expect(lines[exited]).toContain(Buffer.from("done").toString("base64"));
  });

  it("publishes the native Bash task across idle and clears it after the SDK completion notice", async () => {
    const idle = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const work = [{ type: "terminal", terminalId: "background-bash" }];
    const output = await runScenario({
      onUpdate: ({ update }) => {
        if (
          update.sessionUpdate === "state_update" &&
          update.state === "idle" &&
          Array.isArray(update.background) &&
          update.background.length
        ) {
          idle.resolve();
        }
      },
      afterPrompt: async (client, sessionId) => {
        await idle.promise;
        try {
          const status = await client.request(v2.methods.agent.session.status, { sessionId });
          expect(status).toMatchObject({ status: "open", state: { state: "idle", background: work } });
        } finally {
          complete.resolve();
        }
      },
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "background-bash", "Bash", { command: "long-task", run_in_background: true }));
        ctx.emit({ ...msg.taskStarted("task-bash", "background-bash", "monitor", ""), task_type: "local_bash" });
        ctx.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "task-bash", task_type: "local_bash", description: "monitor" }],
        });
        ctx.emit(msg.toolResult("u1", "background-bash", "running in the background"));
        ctx.emit(msg.result());
        await complete.promise;
        ctx.emit(msg.taskNotification("task-bash", "completed"));
        ctx.emit(msg.taskNotification("task-bash", "completed"));
        ctx.emit({
          type: "user",
          uuid: "u2",
          parent_tool_use_id: null,
          origin: { kind: "task-notification" },
          message: { role: "user", content: [{ type: "text", text: "internal task notification" }] },
        });
        ctx.emit(msg.assistantText("a2", "The background task finished."));
        ctx.emit(msg.result("r2"));
      },
    });
    const updates = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).params.update)
      .filter(Boolean);
    expect(updates.some((update) => update.sessionUpdate === "subagent_update")).toBe(false);
    expect(output).not.toContain("internal task notification");
    expect(
      updates
        .filter((update) => update.sessionUpdate === "state_update")
        .map((update) => [update.state, update.background]),
    ).toEqual([
      ["running", []],
      ["running", work],
      ["idle", work],
      ["idle", []],
      ["running", []],
      ["idle", []],
    ]);
    const exit = updates.findIndex((update) => update.sessionUpdate === "terminal_update" && update.exitStatus);
    const empty = updates.findIndex(
      (update) => update.sessionUpdate === "state_update" && update.state === "idle" && !update.background.length,
    );
    expect(exit).toBeGreaterThan(-1);
    expect(updates[exit].exitStatus).toEqual({ exitCode: 0 });
    expect(empty).toBeGreaterThan(exit);
  });

  it("plan-removed", async () => {
    const output = await runScenario({
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_todo1", "TodoWrite", { todos: [{ content: "step", status: "pending" }] }));
        ctx.emit(msg.toolResult("u1", "call_todo1", "ok"));
        ctx.emit(msg.toolUse("a2", "call_todo2", "TodoWrite", { todos: [] }));
        ctx.emit(msg.toolResult("u2", "call_todo2", "ok"));
        ctx.emit(msg.result());
      },
    });
    expect(output).toContain('"plan_removed"');
    await snapshot("plan-removed", output);
  });

  it("tool-call-cancel", async () => {
    let cancellable = false;
    const output = await runScenario({
      onUpdate: (params) => {
        const update = params.update as {
          sessionUpdate?: string;
          toolCallId?: string;
          capabilities?: { cancel?: unknown };
        };
        if (
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "call_agent1" &&
          update.capabilities?.cancel
        ) {
          cancellable = true;
        }
      },
      script: async (ctx) => {
        ctx.emit(msg.toolUse("a1", "call_agent1", "Agent", { description: "d", prompt: "p" }));
        ctx.emit(msg.taskStarted("task1", "call_agent1", "d", "p"));
        const taskId = await ctx.stopped;
        expect(taskId).toBe("task1");
        ctx.emit(msg.taskNotification("task1", "stopped"));
        ctx.emit(msg.toolResult("u1", "call_agent1", "stopped work", null, true));
        ctx.emit(msg.result());
      },
      afterPrompt: async (ctx, sessionId) => {
        await expectError(
          ctx.request(v2.methods.agent.toolCall.cancel, { sessionId, toolCallId: "unknown-call" }),
          /not cancellable/,
        );
        while (!cancellable) await new Promise((resolve) => setTimeout(resolve, 5));
        await ctx.request(v2.methods.agent.toolCall.cancel, { sessionId, toolCallId: "call_agent1" });
      },
    });
    expect(output).toContain('"capabilities":{"cancel":{}}');
    expect(output).toContain('"status":"cancelled"');
    await snapshot("tool-call-cancel", output);
  });
});
