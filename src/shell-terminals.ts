import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { isBashToolBackgroundLaunchResult, type SDKToolProgressMessage } from "@qoder-ai/qoder-agent-sdk";

type TerminalUpdate = v2.TerminalUpdate & { sessionUpdate: "terminal_update" };

interface ShellCall {
  command?: string;
  announced?: boolean;
  attached?: boolean;
  executionId?: string;
  sequence?: number;
  output?: string;
  ended?: boolean;
  background?: boolean;
  exited?: boolean;
}

function terminalOutput(text: string): v2.TerminalOutput {
  return { data: Buffer.from(text).toString("base64") };
}

export class ShellTerminals {
  private readonly calls = new Map<string, ShellCall>();

  noteCall(id: string, command: unknown, updates: v2.SessionUpdate[]): v2.Terminal | undefined {
    const call = this.calls.get(id) ?? {};
    this.calls.set(id, call);
    const needsAnchor = call.attached && !call.announced;
    call.announced = true;
    if (typeof command === "string" && command !== call.command) {
      call.command = command;
      if (call.attached) updates.push({ sessionUpdate: "terminal_update", terminalId: id, command });
    }
    return needsAnchor ? { terminalId: id } : undefined;
  }

  progress(message: SDKToolProgressMessage): v2.SessionUpdate[] {
    if (message.tool_name !== "Bash" || typeof message.output !== "string") return [];
    const id = message.tool_use_id;
    const call = this.calls.get(id) ?? {};
    this.calls.set(id, call);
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
    const exit = call.background && call.ended ? {} : undefined;
    if (message.output === call.output && !exit) return [];
    const updates: v2.SessionUpdate[] = [];
    if (!call.attached && call.announced) {
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        content: [{ type: "terminal", terminalId: id }],
      });
    }
    updates.push(this.update(id, call, message.output, exit));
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
      call.background = true;
      updates.push(this.update(id, call, call.output ?? result.initialOutput, call.ended ? {} : undefined));
      return anchor;
    }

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

  private update(id: string, call: ShellCall, output: string, exitStatus?: v2.TerminalExitStatus): TerminalUpdate {
    const command = call.attached ? undefined : call.command;
    call.attached = true;
    call.output = output;
    if (exitStatus) call.exited = true;
    return {
      sessionUpdate: "terminal_update",
      terminalId: id,
      ...(command !== undefined ? { command } : {}),
      output: terminalOutput(output),
      ...(exitStatus ? { exitStatus } : {}),
    };
  }
}
