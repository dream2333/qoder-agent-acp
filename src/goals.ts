import { isDeepStrictEqual } from "node:util";
import type { Query, SDKGoalUpdatedMessage } from "@qoder-ai/qoder-agent-sdk";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

type Goal = SDKGoalUpdatedMessage["goal"];

function progress(goal: Goal): string {
  const turns =
    goal.max_turns == null
      ? goal.turns_used
      : `${goal.turns_used}/${goal.max_turns === -1 ? "unlimited" : goal.max_turns}`;
  const credits =
    goal.credits_budget != null ? `${goal.credits_used ?? "?"}/${goal.credits_budget}` : goal.credits_used;
  const usage = [`${turns} turns`, `${goal.time_used_seconds}s`];
  if (credits != null) usage.push(`${credits} credits`);
  return `${goal.status.replaceAll("_", " ")} · ${usage.join(" · ")}`;
}

function summary(goal: Goal | null): string {
  return goal ? `${goal.objective}\n${progress(goal)}` : "No active goal.";
}

function budget(value: string): number {
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0)
    throw new Error("Specify a positive credit budget.");
  return Number(value);
}

function parseObjective(args: string) {
  let turns: number | undefined;
  let creditsBudget: number | undefined;
  // Qoder accepts --turns before or after the objective.
  const objective = args
    .replace(/^set(?:\s+|$)/, "")
    .replace(/(^|\s)--(turns|credits)(?:=|\s+)(\S+)/g, (_match, _space: string, name: string, value: string) => {
      if (name === "turns") {
        if (
          turns !== undefined ||
          (value !== "-1" && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0))
        )
          throw new Error("Specify one positive integer or -1 for --turns.");
        turns = Number(value);
      } else {
        if (creditsBudget !== undefined) throw new Error("Specify --credits only once.");
        creditsBudget = budget(value);
      }
      return "";
    })
    .trim();
  if (
    !objective ||
    /^(?:status|pause|resume|clear|take)$/.test(objective) ||
    /(?:^|\s)--(?:turns|credits)(?:[=\s]|$)/.test(objective)
  ) {
    throw new Error("Use /goal <objective> [--turns N] [--credits N].");
  }
  return { objective, turns, creditsBudget };
}

/** The CLI owns execution. ACP clients receive a separate plan per goal. */
export class SessionGoals {
  private current: Goal | null = null;
  private turnAllowance: number | undefined;
  private revision = 0;

  constructor(
    private readonly sessionId: string,
    private readonly emitter: Pick<Emitter, "send">,
  ) {}

  get active(): boolean {
    return this.current?.status === "active";
  }

  update(goal: Goal | null, reason?: string): void {
    const previous = this.current;
    if (isDeepStrictEqual(previous, goal)) return;
    if (goal && previous?.id === goal.id && previous.updated_at > goal.updated_at) return;
    if (previous?.id !== goal?.id) this.turnAllowance = goal?.max_turns;
    this.revision++;
    this.current = goal;
    if (previous && previous.id !== goal?.id) {
      this.emitter.send(this.sessionId, { sessionUpdate: "plan_removed", planId: `goal:${previous.id}` });
    }
    if (goal) {
      const status = goal.status === "complete" ? "completed" : goal.status === "active" ? "in_progress" : "pending";
      this.emitter.send(this.sessionId, {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: `goal:${goal.id}`,
          entries: [
            {
              content: `${goal.objective} · ${progress(goal)}`,
              priority: "high",
              status,
            },
          ],
          _meta: { qoder: { goal } },
        },
      });
    }
    if (previous?.status !== goal?.status || previous?.id !== goal?.id) {
      this.emitter.send(this.sessionId, {
        sessionUpdate: "notice",
        severity: goal && ["blocked", "usage_limited", "budget_limited"].includes(goal.status) ? "warning" : "info",
        title: goal ? `Goal ${goal.status.replaceAll("_", " ")}` : "Goal cleared",
        description: [goal?.objective ?? previous?.objective, reason].filter(Boolean).join(" · "),
      });
    }
  }

  async command(
    query: Query,
    capabilities: ReadonlySet<string>,
    args: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const revision = this.revision;
    const result = await runGoalCommand(query, capabilities, args, signal, this.turnAllowance);
    signal.throwIfAborted();
    // Newer stream notifications can arrive before the control response.
    if (this.revision === revision) this.update(result.goal);
    return result.reply;
  }

  clear(id: string, reason?: string): void {
    if (this.current?.id === id) this.update(null, reason);
  }
}

export function goalArgs(text: string): string | undefined {
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? (match[1]?.trim() ?? "") : undefined;
}

export function isGoalControl(args: string): boolean {
  return /^(?:status|pause|clear|budget(?:\s.*)?)?$/.test(args);
}

// A failed reset is scoped to the worker that received the override.
const pendingResets = new WeakSet<Query>();

// A kickoff produces its own SDK result. Read-only and management operations
// return a local reply instead, without injecting another user prompt.
async function runGoalCommand(
  query: Query,
  capabilities: ReadonlySet<string>,
  args: string,
  signal: AbortSignal,
  allowance?: number,
): Promise<{ goal: Goal | null; reply?: string }> {
  if (!query.getGoal || !query.setGoal) throw new Error("Goal controls are unavailable.");
  if (!args || args === "status") {
    const goal = await query.getGoal();
    return { goal, reply: summary(goal) };
  }
  if (args === "clear") {
    if (!query.clearGoal) throw new Error("Clearing goals is unavailable.");
    const cleared = await query.clearGoal();
    return { goal: null, reply: cleared ? "Goal cleared." : "No active goal." };
  }
  if (args === "pause" || args === "resume" || /^budget(?:\s|$)/.test(args)) {
    const current = await query.getGoal();
    signal.throwIfAborted();
    if (!current) return { goal: null, reply: summary(null) };
    if (args === "resume") {
      if (!capabilities.has("goal_resume_v1") || !query.resumeGoal) throw new Error("This CLI cannot resume goals.");
      if (current.status === "active" || current.status === "complete")
        return { goal: current, reply: summary(current) };
      const exhausted = current.max_turns != null && current.max_turns > 0 && current.turns_used >= current.max_turns;
      const turns = exhausted ? (allowance ?? current.max_turns) : undefined;
      return kickoff(turns, () => query.resumeGoal!());
    }
    const value = args.slice("budget".length).trim();
    const goal = await query.setGoal(
      args === "pause" ? { status: "paused" } : { creditsBudget: value === "clear" ? null : budget(value) },
    );
    return { goal, reply: summary(goal) };
  }
  const { objective, turns, creditsBudget } = parseObjective(args);
  return kickoff(turns, () =>
    query.setGoal!({
      objective,
      status: "active",
      ...(creditsBudget !== undefined ? { creditsBudget } : {}),
    }),
  );

  async function kickoff(limit: number | undefined, start: () => Promise<Goal | null>) {
    if (limit !== undefined) {
      if (!capabilities.has("goal_max_turns_v1") || !query.setGoalMaxTurns)
        throw new Error("This CLI cannot limit goal turns.");
      if (limit === -1 && !capabilities.has("goal_max_turns_unlimited_v1"))
        throw new Error("This CLI cannot remove the goal turn limit.");
    }
    if (pendingResets.has(query)) {
      await query.setGoalMaxTurns!(null);
      pendingResets.delete(query);
      signal.throwIfAborted();
    }
    try {
      if (limit !== undefined && (await query.setGoalMaxTurns!(limit)) !== limit)
        throw new Error("Qoder did not accept the requested turn limit.");
      signal.throwIfAborted();
      const goal = await start();
      return goal?.status === "active" ? { goal } : { goal, reply: summary(goal) };
    } finally {
      // A failed reset must not turn an already-started goal into a failed command.
      if (limit !== undefined)
        await query.setGoalMaxTurns!(null).catch(() => {
          pendingResets.add(query);
          log("goal turn limit reset failed");
        });
    }
  }
}
