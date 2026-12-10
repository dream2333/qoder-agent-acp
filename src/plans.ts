import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Emitter } from "./emitter.js";

const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

interface Entry {
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** Task tools and TodoWrite traffic as ACP plan updates. */
export class PlanTracker {
  private readonly toolCalls = new Map<string, string | undefined>();
  private entries = new Map<string, Entry>();
  private todoEntries: Entry[] | undefined;
  private hadEntries = false;

  constructor(
    private readonly sessionId: string,
    private readonly emitter: Emitter,
  ) {}

  readonly ownsToolCall = (id: string): boolean => this.toolCalls.has(id);

  noteToolUse(id: string, name: string, input: Record<string, unknown>): void {
    if (!PLAN_TOOLS.has(name) || this.toolCalls.has(id)) return;
    this.toolCalls.set(id, name);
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

  noteToolResult(id: string, output: unknown): void {
    const name = this.toolCalls.get(id);
    if (name === undefined) return;
    // Keep ownership until the turn ends so duplicate results stay hidden.
    this.toolCalls.set(id, undefined);
    if ((name !== "TaskCreate" && name !== "TaskList") || typeof output !== "string") return;
    let data: Record<string, unknown>;
    try {
      data = (JSON.parse(output) ?? {}) as Record<string, unknown>;
    } catch {
      return;
    }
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

  finishTurn(): void {
    this.toolCalls.clear();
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
