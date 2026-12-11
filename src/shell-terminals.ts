import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  isBashToolBackgroundLaunchResult,
  type SDKTaskNotificationMessage,
  type SDKToolProgressMessage,
} from "@qoder-ai/qoder-agent-sdk";

type TerminalUpdate = v2.TerminalUpdate & { sessionUpdate: "terminal_update" };

interface ShellCall {
  command?: string;
  announced?: boolean;
  attached?: boolean;
  executionId?: string;
  sequence?: number;
  output?: string;
  ended?: boolean;
  exited?: boolean;
  parent?: string;
}

function terminalOutput(text: string): v2.TerminalOutput {
  return { data: Buffer.from(text).toString("base64") };
}

async function readOutputTail(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return undefined;
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length));
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export class ShellTerminals {
  private readonly calls = new Map<string, ShellCall>();
  private readonly byTask = new Map<string, string>();
  private readonly backgroundIds = new Set<string>();

  noteCall(id: string, command: unknown, updates: v2.SessionUpdate[], parent?: string): v2.Terminal | undefined {
    const call = this.calls.get(id) ?? {};
    this.calls.set(id, call);
    if (parent) call.parent = parent;
    const needsAnchor = call.attached && !call.announced;
    call.announced = true;
    if (typeof command === "string" && command !== call.command) {
      call.command = command;
      if (call.attached) updates.push({ sessionUpdate: "terminal_update", terminalId: id, command });
    }
    return needsAnchor ? { terminalId: id } : undefined;
  }

  progress(message: SDKToolProgressMessage): v2.SessionUpdate[] {
    if (message.tool_name !== "Bash" || (typeof message.output !== "string" && message.phase !== "ended")) return [];
    const id = message.tool_use_id;
    const call = this.calls.get(id) ?? {};
    this.calls.set(id, call);
    if (message.parent_tool_use_id) call.parent = message.parent_tool_use_id;
    if (call.exited) return [];
    if (message.execution_id !== undefined && message.execution_id !== call.executionId) {
      call.executionId = message.execution_id;
      call.sequence = undefined;
      call.ended = false;
    }
    const sequence = message.progress_sequence;
    if (sequence !== undefined && call.sequence !== undefined && sequence <= call.sequence) return [];
    call.sequence = sequence ?? call.sequence;
    if (message.phase === "ended") call.ended = true;
    const exit = this.backgroundIds.has(id) && call.ended ? {} : undefined;
    const output = message.output ?? call.output ?? "";
    if (output === call.output && !exit) return [];
    const updates: v2.SessionUpdate[] = [];
    if (!call.attached && call.announced) {
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        content: [{ type: "terminal", terminalId: id }],
      });
    }
    updates.push(this.update(id, call, output, exit));
    return updates;
  }

  finish(
    id: string,
    text: string,
    failed: boolean,
    result: unknown,
    updates: v2.SessionUpdate[],
  ): v2.ToolCallContent | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    const anchor: v2.ToolCallContent = { type: "terminal", terminalId: id };
    if (call.exited) return call.attached ? anchor : undefined;

    if (isBashToolBackgroundLaunchResult(result)) {
      this.noteTask(result.taskId, id);
      this.backgroundIds.add(id);
      const output = call.output || result.initialOutput;
      if (!call.attached || call.output !== output || call.ended) {
        updates.push(this.update(id, call, output, call.ended ? {} : undefined));
      }
      return anchor;
    }
    if (this.backgroundIds.has(id)) return anchor;

    const details = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    if (!call.attached && (details.processStarted === false || (failed && details.processStarted !== true))) {
      call.exited = true;
      return undefined;
    }
    const stdout = typeof details.stdout === "string" ? details.stdout : undefined;
    const stderr = typeof details.stderr === "string" ? details.stderr : undefined;
    const output =
      stdout === undefined && stderr === undefined
        ? text || call.output || ""
        : [stdout, stderr].filter(Boolean).join(stdout?.endsWith("\n") ? "" : "\n");
    const exit: v2.TerminalExitStatus = {};
    if (typeof details.exitCode === "number") exit.exitCode = details.exitCode;
    if (typeof details.signal === "string") exit.signal = details.signal;
    updates.push(this.update(id, call, output, exit));
    return anchor;
  }

  noteTask(taskId: string, toolUseId?: string | null): void {
    if (toolUseId) this.byTask.set(taskId, toolUseId);
  }

  startBackgroundTasks(
    tasks: Array<{ task_id: string; task_type: string }>,
  ): Array<{ parent?: string; update: TerminalUpdate }> {
    const updates: Array<{ parent?: string; update: TerminalUpdate }> = [];
    for (const task of tasks) {
      if (task.task_type !== "local_bash") continue;
      const id = this.byTask.get(task.task_id);
      const call = id ? this.calls.get(id) : undefined;
      if (!id || !call || call.exited || this.backgroundIds.has(id)) continue;
      this.backgroundIds.add(id);
      updates.push({
        parent: call.parent,
        update: this.update(id, call, call.output ?? "", call.ended ? {} : undefined),
      });
    }
    return updates;
  }

  background(parent?: string): v2.BackgroundWork[] {
    const terminals: v2.BackgroundWork[] = [];
    for (const terminalId of this.backgroundIds) {
      if (this.calls.get(terminalId)?.parent === parent) terminals.push({ type: "terminal", terminalId });
    }
    return terminals;
  }

  async taskFinished(
    message: SDKTaskNotificationMessage,
  ): Promise<{ parent?: string; update: TerminalUpdate } | undefined> {
    const id = this.byTask.get(message.task_id);
    const call = id ? this.calls.get(id) : undefined;
    if (!id || !call || call.exited) return undefined;
    const output = await readOutputTail(message.output_file);
    if (call.exited) return undefined;
    return {
      parent: call.parent,
      update: this.update(id, call, output ?? call.output ?? "", message.status === "completed" ? { exitCode: 0 } : {}),
    };
  }

  closeBackground(): Array<{ parent?: string; update: TerminalUpdate }> {
    const updates: Array<{ parent?: string; update: TerminalUpdate }> = [];
    for (const id of this.backgroundIds) {
      const call = this.calls.get(id);
      if (call) updates.push({ parent: call.parent, update: this.update(id, call, call.output ?? "", {}) });
    }
    return updates;
  }

  private update(id: string, call: ShellCall, output: string, exitStatus?: v2.TerminalExitStatus): TerminalUpdate {
    const command = call.attached ? undefined : call.command;
    call.attached = true;
    call.output = output;
    if (exitStatus) {
      call.exited = true;
      this.backgroundIds.delete(id);
    }
    return {
      sessionUpdate: "terminal_update",
      terminalId: id,
      ...(command !== undefined ? { command } : {}),
      output: terminalOutput(output),
      ...(exitStatus ? { exitStatus } : {}),
    };
  }
}
