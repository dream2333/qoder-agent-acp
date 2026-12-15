import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Daemon, SDKGoalUpdatedMessage } from "@qoder-ai/qoder-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AnnouncedChildren } from "../child-guard.js";
import { SessionConfig } from "../config-options.js";
import { QoderSession } from "../session.js";
import { mockedQuery, msg, permissionModes, setScript, type ScriptContext } from "./harness.js";

const sdk = vi.hoisted(() => ({ query: vi.fn<typeof mockedQuery>() }));
vi.mock("@qoder-ai/qoder-agent-sdk", async (original) => ({
  ...(await original<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  query: sdk.query,
}));

type Goal = SDKGoalUpdatedMessage["goal"];
const initial: Goal = {
  id: "g",
  objective: "Check",
  status: "active",
  turns_used: 0,
  max_turns: 2,
  time_used_seconds: 0,
  credits_used: 0,
  credits_budget: 3,
  created_at: 1,
  updated_at: 1,
};
const sessionId = "test";
const updates: v2.SessionUpdate[] = [];
let session: QoderSession;
let context: ScriptContext;
let finish: PromiseWithResolvers<void>;
let goal: Goal | null;
const setGoal = vi.fn(async (value: { status?: Goal["status"]; creditsBudget?: number | null }) => {
  goal = { ...(goal ?? initial), status: value.status ?? goal?.status ?? "active" };
  if (value.creditsBudget !== undefined) goal.credits_budget = value.creditsBudget ?? undefined;
  return goal;
});
const setGoalMaxTurns = vi.fn(async (turns: number | null) => turns ?? 100);
const resumeGoal = vi.fn(async () => (goal = { ...goal!, status: "active" as const, max_turns: 4 }));
const setPlanMode = vi.fn(async (active: boolean) => ({ active }));
const send = (text: string, idempotencyKey?: string) =>
  session.prompt({ sessionId, idempotencyKey, prompt: [{ type: "text", text }] });
const ofType = (type: string) => updates.filter((u) => u.sessionUpdate === type);
const idle = () => vi.waitFor(() => expect(session.currentState().state).toBe("idle"));
const system = (subtype: string, data: Record<string, unknown>) => context.emit({ type: "system", subtype, ...data });
function change(fields: Partial<Goal>) {
  goal = { ...goal!, ...fields, updated_at: goal!.updated_at + 1 };
  system("goal_updated", { goal });
}

beforeEach(() => {
  finish = Promise.withResolvers<void>();
  goal = null;
  setScript(async (ctx) => {
    context = ctx;
    await finish.promise;
  });
  sdk.query.mockImplementation((params) => {
    const query = mockedQuery(params);
    const initialize = query.initializationResult.bind(query);
    return Object.assign(query, {
      initializationResult: async () => ({
        ...(await initialize()),
        capabilities: ["plan_mode_v1", "goal_v1", "goal_max_turns_v1", "goal_resume_v1"],
        commands: [{ name: "goal", description: "Set a goal" }],
      }),
      getPlanMode: async () => ({ active: false }),
      setPlanMode,
      getGoal: async () => goal,
      setGoal,
      setGoalMaxTurns,
      resumeGoal,
      clearGoal: async () => {
        const hadGoal = !!goal;
        goal = null;
        return hadGoal;
      },
    });
  });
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
});
afterEach(async () => {
  finish.resolve();
  await session.dispose();
  setScript(undefined);
  updates.length = 0;
  vi.clearAllMocks();
});

describe("Qoder commands", () => {
  it("supports the T3 plan selector before input, follows CLI changes and keeps permissions separate", async () => {
    const select = (value: string) => session.setConfigOption({ sessionId, configId: "planMode", type: "id", value });
    expect(session.configOptions()).toContainEqual(
      expect.objectContaining({ configId: "planMode", category: "collaboration_mode", currentValue: "default" }),
    );
    await select("plan");
    await send("/plan");
    await vi.waitFor(() => expect(setPlanMode).toHaveBeenCalledWith(true));
    await context.promptReceived(1);
    system("plan_mode_changed", { plan_mode: { active: false } });
    context.emit(msg.result());
    await idle();
    expect(ofType("agent_message_chunk")).toMatchObject([{ content: { text: "Plan Mode is off." } }]);
    expect(session.configOptions()).toContainEqual(
      expect.objectContaining({ configId: "planMode", currentValue: "default" }),
    );
    await select("plan");
    expect(setPlanMode).toHaveBeenCalledTimes(2);
    expect(session.configOptions()).toContainEqual(
      expect.objectContaining({ configId: "mode", currentValue: "default" }),
    );
  });

  it("does not deliver the prompt in execution mode if the CLI cannot plan", async () => {
    sdk.query.mockImplementation(mockedQuery);
    await session.setConfigOption({ sessionId, configId: "planMode", type: "id", value: "plan" });
    await send("Review only");
    await idle();
    expect(session.currentState()).toMatchObject({
      stopReason: "error",
      error: { message: expect.stringContaining("does not support Plan Mode") },
    });
    expect(context.promptMessages).toHaveLength(0);
    expect(session.configOptions().some((option) => option.configId === "planMode")).toBe(false);
  });

  it("forwards legacy slash commands and only fills a missing response once", async () => {
    sdk.query.mockImplementation(mockedQuery);
    await send("/goal status");
    await vi.waitFor(() => expect(sdk.query).toHaveBeenCalledOnce());
    await context.promptReceived(1);
    context.emit({ ...msg.result(), result: "No goal" });
    await idle();
    expect(session.configOptions().some((option) => option.configId === "planMode")).toBe(false);
    await send("/other");
    await context.promptReceived(2);
    context.emit(msg.assistantText("a", "Already shown"));
    context.emit({ ...msg.result(), result: "Already shown" });
    await idle();
    expect(ofType("agent_message_chunk")).toMatchObject([
      { content: { text: "No goal" } },
      { content: { text: "Already shown" } },
    ]);
    await send("/goal Test --credits 4");
    await idle();
    expect(session.currentState()).toMatchObject({ stopReason: "error" });
    expect(context.promptMessages).toHaveLength(2);
  });

  it("waits for automatic turns, reports limits, resumes within the original allowance and clears only the goal", async () => {
    await send("/goal Check --turns 2 --credits 3");
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(1));
    expect(setGoal).toHaveBeenCalledWith({ objective: "Check", status: "active", creditsBudget: 3 });
    expect(setGoalMaxTurns.mock.calls).toEqual([[2], [null]]);
    system("session_state_changed", { state: "running" });
    context.emit(msg.result());
    system("session_state_changed", { state: "requires_action" });
    await vi.waitFor(() => expect(session.currentState().state).toBe("requires_action"));
    expect(ofType("state_update")).not.toContainEqual(expect.objectContaining({ state: "idle" }));
    system("session_state_changed", { state: "running" });
    context.emit(msg.assistantText("a", "Checking"));
    change({ status: "paused", turns_used: 2, credits_used: 1 });
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(2));
    expect(session.currentState().state).toBe("running");
    context.emit(msg.result("r2"));
    await idle();
    await send("/goal status");
    await idle();
    expect(ofType("agent_message_chunk").at(-1)).toMatchObject({
      content: { text: expect.stringContaining("2/2 turns · 0s · 1/3 credits") },
    });
    await send("/goal budget 4");
    await idle();
    expect(setGoal).toHaveBeenCalledWith({ creditsBudget: 4 });
    await send("/goal resume");
    await vi.waitFor(() => expect(resumeGoal).toHaveBeenCalledOnce());
    expect(setGoalMaxTurns.mock.calls).toEqual([[2], [null], [2], [null]]);
    change({ status: "budget_limited", credits_used: 4 });
    context.emit(msg.result("r3"));
    await idle();
    expect(ofType("notice")).toContainEqual(
      expect.objectContaining({ severity: "warning", title: "Goal budget limited" }),
    );
    expect(ofType("plan_update").at(-1)).toMatchObject({
      plan: { planId: "goal:g", _meta: { qoder: { goal } }, entries: [{ status: "pending" }] },
    });
    await send("/goal clear");
    await idle();
    expect(ofType("plan_removed")).toEqual([{ sessionUpdate: "plan_removed", planId: "goal:g" }]);
    expect(context.promptMessages).toEqual([]);
  });

  it("accepts native leading turn limits and resets the override after a failed kickoff", async () => {
    setGoal.mockRejectedValueOnce(new Error("Could not set goal"));
    await send("/goal --turns 3 Check --credits 1.5");
    await idle();
    expect(setGoal).toHaveBeenCalledWith({ objective: "Check", status: "active", creditsBudget: 1.5 });
    expect(setGoalMaxTurns.mock.calls).toEqual([[3], [null]]);
    expect(session.currentState()).toMatchObject({ stopReason: "error" });
    expect(context.promptMessages).toHaveLength(0);
  });

  it("does not start a goal if the CLI returns a different limit", async () => {
    setGoalMaxTurns.mockResolvedValueOnce(100);
    await send("/goal Check --turns 2");
    await idle();
    expect(setGoalMaxTurns.mock.calls).toEqual([[2], [null]]);
    expect(setGoal).not.toHaveBeenCalled();
    expect(session.currentState()).toMatchObject({ stopReason: "error" });
  });

  it("does not carry a failed temporary limit reset into the next goal", async () => {
    setGoalMaxTurns
      .mockResolvedValueOnce(2)
      .mockRejectedValueOnce(new Error("reset failed"))
      .mockRejectedValueOnce(new Error("reset failed again"));
    await send("/goal Check --turns 2");
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(1));
    change({ status: "complete" });
    context.emit(msg.result());
    await idle();
    expect(session.currentState()).toMatchObject({ stopReason: "end_turn" });
    await send("/goal Another");
    await idle();
    expect(session.currentState()).toMatchObject({ stopReason: "error" });
    expect(setGoalMaxTurns.mock.calls).toEqual([[2], [null], [null]]);
    expect(setGoal).toHaveBeenCalledOnce();
  });

  it("pauses a kickoff cancelled before the control response arrives", async () => {
    const response = Promise.withResolvers<Goal>();
    setGoal.mockImplementationOnce(async () => {
      goal = initial;
      return response.promise;
    });
    await send("/goal Check");
    await vi.waitFor(() => expect(setGoal).toHaveBeenCalledOnce());
    await session.cancel();
    expect(setGoal).toHaveBeenLastCalledWith({ status: "paused" });
    response.resolve(initial);
    await idle();
    await send("/goal status");
    await idle();
    expect(ofType("agent_message_chunk")).toMatchObject([{ content: { text: expect.stringContaining("paused") } }]);
  });

  it("can pause a running goal without queueing another turn or repeating a control", async () => {
    await send("/goal Check");
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(1));
    system("session_state_changed", { state: "running" });
    context.emit(msg.result());
    await vi.waitFor(() => expect(ofType("usage_update")).toHaveLength(1));
    await Promise.all([send("/goal pause", "p"), send("/goal pause", "p")]);
    await idle();
    expect(setGoal.mock.calls).toEqual([[{ objective: "Check", status: "active" }], [{ status: "paused" }]]);
    expect(ofType("user_message")).toHaveLength(2);
    expect(context.promptMessages).toHaveLength(0);
  });

  it("pauses and interrupts an active goal on cancellation", async () => {
    await send("/goal Check");
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(1));
    await session.cancel();
    await context.interrupted;
    context.emit(msg.result());
    await idle();
    expect(setGoal).toHaveBeenCalledWith({ status: "paused" });
    expect(session.currentState()).toMatchObject({ stopReason: "cancelled" });
  });

  it("does not hold an idle turn just because a goal still exists", async () => {
    await send("/goal Check");
    await vi.waitFor(() => expect(ofType("plan_update")).toHaveLength(1));
    context.emit(msg.result());
    await idle();
    system("session_state_changed", { state: "running" });
    await vi.waitFor(() => expect(session.currentState().state).toBe("running"));
    context.emit(msg.result());
    system("session_state_changed", { state: "idle" });
    await idle();
    change({ status: "complete" });
    system("goal_cleared", { goal_id: "old" });
    await vi.waitFor(() =>
      expect(ofType("plan_update").at(-1)).toMatchObject({ plan: { entries: [{ status: "completed" }] } }),
    );
    expect(ofType("plan_removed")).toHaveLength(0);
  });

  it.each(["--turns 0", "--turns -1", "--credits -1", "--turns 2 --turns 3", "--credits", "--turns 1.2"])(
    "rejects invalid limits before kickoff (%s)",
    async (suffix) => {
      await send("/goal Check " + suffix);
      await idle();
      expect(session.currentState()).toMatchObject({ stopReason: "error" });
      expect(setGoal).not.toHaveBeenCalled();
      expect(setGoalMaxTurns).not.toHaveBeenCalled();
      expect(context.promptMessages).toHaveLength(0);
    },
  );
});
