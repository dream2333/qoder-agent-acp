import { describe, expect, it, vi } from "vite-plus/test";
import { msg, runScenario, transcript } from "./harness.js";
import { PlanTracker } from "../plans.js";

vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => {
  const harness = await import("./harness.js");
  return {
    ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
    query: harness.mockedQuery,
    startDaemon: harness.mockedStartDaemon,
    getSessionInfo: harness.mockedGetSessionInfo,
    getSessionMessages: harness.mockedGetSessionMessages,
    listSubagents: harness.mockedListSubagents,
    getSubagentMessages: harness.mockedGetSubagentMessages,
  };
});

describe("checklists", () => {
  it("keeps tasks, TodoWrite, and named update_plan lists independent and only commits successful changes", () => {
    const tracker = new PlanTracker();
    function apply(id: string, name: string, input: Record<string, unknown>, data: unknown = {}, error = false) {
      expect(tracker.begin(id, name, input)).toBe(true);
      return tracker.finish(id, data, "", error);
    }
    const task = { id: "1", subject: "Read code" };
    const expected = (planId: string, content: string, status: string) => [
      { sessionUpdate: "plan_update", plan: { planId, entries: [{ content, status }] } },
    ];
    expect(apply("t1", "TaskCreate", task, { task })).toMatchObject(expected("tasks", "Read code", "pending"));
    expect(apply("t2", "TodoWrite", { todos: [{ description: "Run tests", status: "in_progress" }] })).toMatchObject(
      expected("todos", "Run tests", "in_progress"),
    );
    expect(
      apply("t3", "TaskUpdate", { taskId: "1", status: "completed" }, { success: false, error: "denied" }),
    ).toMatchObject([{ sessionUpdate: "tool_call_update", status: "failed" }]);
    expect(apply("t4", "TaskGet", { taskId: "1" }, { task: { ...task, status: "pending" } })).toEqual([]);
    expect(apply("t5", "TaskGet", { taskId: "1" }, { task: { ...task, status: "in_progress" } })).toMatchObject(
      expected("tasks", "Read code", "in_progress"),
    );
    expect(
      apply(
        "t6",
        "TaskUpdate",
        { taskId: "1", status: "pending" },
        { success: true, statusChange: { to: "completed" } },
      ),
    ).toMatchObject(expected("tasks", "Read code", "completed"));
    expect(apply("t7", "TaskUpdate", { taskId: "1", status: "deleted" })).toEqual([
      { sessionUpdate: "plan_removed", planId: "tasks" },
    ]);
    const plan = [
      { step: "Build", status: "completed" },
      { step: "Ship", status: "pending" },
    ];
    expect(apply("t8", "update_plan", { plan, plan_id: "launch" })).toMatchObject([
      {
        plan: {
          planId: "update_plan:launch",
          entries: [
            { content: "Build", status: "completed" },
            { content: "Ship", status: "pending" },
          ],
        },
      },
    ]);
    expect(apply("t9", "update_plan", { plan: [], plan_id: "launch" }, {}, true)).toMatchObject([
      { sessionUpdate: "tool_call_update", status: "failed" },
    ]);
    expect(apply("t10", "update_plan", { plan: [], plan_id: "launch" })).toEqual([
      { sessionUpdate: "plan_removed", planId: "update_plan:launch" },
    ]);
    expect(apply("t11", "TodoWrite", { todos: [] })).toEqual([{ sessionUpdate: "plan_removed", planId: "todos" }]);
  });

  it("decodes structured tool results and array content, including a separate child checklist", async () => {
    const events: Record<string, unknown>[] = [];
    await runScenario({
      onUpdate: ({ sessionId, update }) => {
        if (update.sessionUpdate === "plan_update") events.push({ sessionId, plan: update.plan });
      },
      script: async (ctx) => {
        await ctx.promptReceived(1);
        ctx.emit(msg.toolUse("a", "a", "TaskCreate", { subject: "Root" }));
        ctx.emit({ ...msg.toolResult("r", "a", "created"), tool_use_result: { task: { id: "1", subject: "Root" } } });
        ctx.emit(msg.toolUse("b", "b", "Agent", { prompt: "Child job" }));
        ctx.emit(msg.taskStarted("task", "b", "Child job", "Child job"));
        ctx.emit(msg.toolUse("c", "c", "TaskList", {}, "b"));
        ctx.emit({
          ...msg.toolResult("u", "c", "", "b"),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "c",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ tasks: [{ id: "1", subject: "Child", status: "completed" }] }),
                  },
                ],
              },
            ],
          },
        });
        ctx.emit(msg.toolResult("r2", "b", "done"));
        ctx.emit(msg.taskNotification("task", "completed"));
        ctx.emit(msg.toolUse("d", "d", "TaskUpdate", { taskId: "1", status: "in_progress" }));
        ctx.emit(msg.toolResult("u2", "d", "updated"));
        ctx.emit(msg.result());
      },
    });
    expect(events).toMatchObject([
      { plan: { entries: [{ content: "Root", status: "pending" }] } },
      { plan: { entries: [{ content: "Child", status: "completed" }] } },
      { plan: { entries: [{ content: "Root", status: "in_progress" }] } },
    ]);
    expect(events[0]?.sessionId).toBe(events[2]?.sessionId);
    expect(events[0]?.sessionId).not.toBe(events[1]?.sessionId);
  });

  it("reconstructs root and child plans from historical CLI text without duplicate tool cards", async () => {
    const sessionId = "history";
    transcript.info = { sessionId, cwd: "/tmp/harness" };
    transcript.messages = [
      msg.toolUse("a1", "t1", "TaskCreate", { subject: "Design" }),
      msg.toolResult("r1", "t1", "Task #1 created successfully: Design"),
      msg.toolUse("a2", "launch", "Agent", { prompt: "Check" }),
      msg.toolResult("r2", "launch", "done"),
      msg.toolUse("a3", "t2", "TaskList", {}),
      msg.toolResult("r3", "t2", "#1 [completed] Design"),
    ];
    transcript.subagents = [
      {
        agentId: "child",
        messages: [
          msg.toolUse("c1", "ct", "update_plan", { plan: [{ step: "Inspect", status: "in_progress" }] }, "launch"),
          msg.toolResult("cr", "ct", "ok", "launch"),
        ],
      },
    ];
    try {
      const output = await runScenario({ resume: { sessionId } });
      const lines = output
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).params);
      expect(lines.filter((p) => p.update.sessionUpdate === "plan_update")).toMatchObject([
        { sessionId, update: { plan: { entries: [{ content: "Design", status: "pending" }] } } },
        { sessionId: "replay-child", update: { plan: { entries: [{ content: "Inspect", status: "in_progress" }] } } },
        { sessionId, update: { plan: { entries: [{ content: "Design", status: "completed" }] } } },
      ]);
      expect(output).not.toContain('"toolCallId":"t1"');
    } finally {
      transcript.info = undefined;
      transcript.messages = [];
      transcript.subagents = [];
    }
  });
});
