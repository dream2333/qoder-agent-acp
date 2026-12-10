import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Emitter } from "./emitter.js";

export const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

interface Entry {
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** Task tools and TodoWrite traffic as ACP plan updates. */
export class PlanTracker {
  private entries = new Map<string, Entry>();
  private todoEntries: Entry[] | undefined;
  private hadEntries = false;

  constructor(
    private readonly sessionId: string,
    private readonly emitter: Emitter,
  ) {}

  noteToolUse(name: string, input: Record<string, unknown>): void {
    if (name === "TodoWrite" && Array.isArray(input.todos)) {
      this.todoEntries = input.todos.map((raw) => {
        const todo = raw as Record<string, unknown>;
        return {
          content: typeof todo.content === "string" ? todo.content : "",
          status: normalizeStatus(todo.status),
        };
      });
      this.publish();
    } else if (name === "TaskUpdate") {
      const taskId = input.taskId;
      if (typeof taskId !== "string") return;
      const entry = this.entries.get(taskId);
      if (!entry) return;
      if (typeof input.subject === "string") entry.content = input.subject;
      if (input.status === "deleted") entry.status = "cancelled";
      else if (typeof input.status === "string") entry.status = normalizeStatus(input.status);
      this.publish();
    }
  }

  noteToolResult(name: string, output: unknown): void {
    const data = (output ?? {}) as Record<string, unknown>;
    if (name === "TaskCreate") {
      const task = data.task as { id?: string; subject?: string } | undefined;
      if (task?.id) {
        this.entries.set(task.id, { content: task.subject ?? "", status: "pending" });
        this.publish();
      }
    } else if (name === "TaskList") {
      const tasks = data.tasks;
      if (Array.isArray(tasks)) {
        this.entries.clear();
        for (const raw of tasks) {
          const task = raw as Record<string, unknown>;
          if (typeof task.id !== "string") continue;
          this.entries.set(task.id, {
            content: typeof task.subject === "string" ? task.subject : "",
            status: normalizeStatus(task.status),
          });
        }
        this.publish();
      }
    }
  }

  private publish(): void {
    const entries: v2.PlanEntry[] = this.todoEntries
      ? this.todoEntries.map((e) => ({ content: e.content, priority: "medium", status: e.status }))
      : [...this.entries.values()]
          .filter((e) => e.status !== "cancelled")
          .map((e) => ({ content: e.content, priority: "medium", status: e.status }));
    if (entries.length === 0) {
      if (!this.hadEntries) return;
      this.hadEntries = false;
      this.emitter.send(this.sessionId, { sessionUpdate: "plan_removed", planId: "plan" });
      return;
    }
    this.hadEntries = true;
    this.emitter.send(this.sessionId, {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "plan", entries },
    });
  }
}

function normalizeStatus(value: unknown): Entry["status"] {
  if (value === "in_progress" || value === "completed" || value === "cancelled") return value;
  return "pending";
}
