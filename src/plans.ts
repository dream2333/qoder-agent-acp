import { isDeepStrictEqual } from "node:util";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

const PLAN_TOOLS = new Set(["TodoWrite", "update_plan", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
type Fields = Record<string, unknown>;
type Call = { name: string; input: Fields };

function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

function entry(raw: unknown): v2.PlanEntry | undefined {
  const item = object(raw);
  if (!item) return;
  const content = item.step ?? item.subject ?? item.content ?? item.description;
  if (typeof content !== "string" || !content.trim()) return;
  const status = item.status;
  return {
    content,
    priority: item.priority === "high" || item.priority === "low" ? item.priority : "medium",
    status: status === "in_progress" || status === "completed" || status === "cancelled" ? status : "pending",
  };
}

function parseOutput(text: string): Fields | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    // Historical transcripts may retain only the CLI's human-readable result.
    const created = /^Task #([^\s]+) created successfully: (.+)$/s.exec(text);
    if (created) return { task: { id: created[1], subject: created[2] } };
    const task = /^Task #([^:]+): (.+)\r?\nStatus: (\w+)/.exec(text);
    if (task) return { task: { id: task[1], subject: task[2], status: task[3] } };
    if (text === "No tasks found") return { tasks: [] };
    const tasks = text.split(/\r?\n/).map((line) => /^#(\S+) \[(\w+)\] (.+)$/.exec(line));
    if (tasks.every(Boolean)) return { tasks: tasks.map((m) => ({ id: m?.[1], status: m?.[2], subject: m?.[3] })) };
    return undefined;
  }
}

/** One tracker per ACP session, shared by the live and transcript mappers. */
export class PlanTracker {
  private readonly calls = new Map<string, Call | undefined>();
  private tasks = new Map<string, v2.PlanEntry>();
  private readonly published = new Map<string, v2.PlanEntry[]>();

  begin(id: string, name: string, input: Fields): boolean {
    if (!PLAN_TOOLS.has(name)) return false;
    if (!this.calls.has(id)) this.calls.set(id, { name, input });
    return true;
  }

  finish(id: string, raw: unknown, text: string, failed: boolean): v2.SessionUpdate[] | undefined {
    if (!this.calls.has(id)) return;
    const call = this.calls.get(id);
    if (!call) return [];
    this.calls.set(id, undefined);
    const structured = object(raw);
    const data =
      structured && Object.keys(structured).length
        ? structured
        : parseOutput((typeof raw === "string" ? raw : text).trim());
    const rejected = failed || data?.success === false || data?.ok === false || Boolean(data?.error);
    const updates = rejected ? undefined : this.apply(call, data);
    if (updates) return updates;
    // Never swallow failed or unrecognized tool results.
    const output = typeof data?.error === "string" ? data.error : text;
    return [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        name: call.name,
        title: call.name,
        kind: "think",
        status: rejected ? "failed" : "completed",
        ...(output ? { content: [{ type: "content", content: { type: "text", text: output } }] } : {}),
      },
    ];
  }

  private apply({ name, input }: Call, data?: Fields): v2.SessionUpdate[] | undefined {
    if (name === "TodoWrite" || name === "update_plan") {
      const list = name === "TodoWrite" ? (data?.todos ?? data?.newTodos ?? input.todos) : input.plan;
      if (!Array.isArray(list)) return;
      const entries = list.map(entry).filter((item) => item !== undefined);
      if (entries.length !== list.length) return;
      const key = input.planId ?? input.plan_id;
      const planId =
        name === "TodoWrite" ? "todos" : typeof key === "string" && key ? `update_plan:${key}` : "update_plan";
      return this.publish(planId, entries);
    }
    if (name === "TaskList") {
      if (!Array.isArray(data?.tasks)) return;
      const tasks = new Map<string, v2.PlanEntry>();
      for (const raw of data.tasks) {
        const id = object(raw)?.id;
        const item = entry(raw);
        if (typeof id !== "string" || !item) return;
        tasks.set(id, item);
      }
      this.tasks = tasks;
    } else if (name === "TaskUpdate") {
      const id = input.taskId;
      if (typeof id !== "string") return;
      const old = this.tasks.get(id);
      const task = object(data?.task);
      const status = object(data?.statusChange)?.to ?? task?.status ?? input.status ?? old?.status;
      const item = entry({
        subject: task?.subject ?? input.subject ?? old?.content,
        status,
        priority: task?.priority ?? old?.priority,
      });
      if (status === "deleted") this.tasks.delete(id);
      else if (item) this.tasks.set(id, item);
      else return;
    } else {
      const task = object(data?.task);
      const item = entry(task);
      if (item && typeof task?.id === "string") this.tasks.set(task.id, item);
      else if (name === "TaskGet" && data?.task === null && typeof input.taskId === "string")
        this.tasks.delete(input.taskId);
      else return;
    }
    return this.publish("tasks", [...this.tasks.values()]);
  }

  finishTurn(): void {
    this.calls.clear();
  }

  private publish(planId: string, entries: v2.PlanEntry[]): v2.SessionUpdate[] {
    if (isDeepStrictEqual(this.published.get(planId) ?? [], entries)) return [];
    if (!entries.length) {
      this.published.delete(planId);
      return [{ sessionUpdate: "plan_removed", planId }];
    }
    this.published.set(planId, entries);
    return [{ sessionUpdate: "plan_update", plan: { type: "items", planId, entries } }];
  }
}
