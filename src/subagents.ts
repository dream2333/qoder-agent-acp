import { randomUUID } from "node:crypto";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AnnouncedChildren } from "./child-guard.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

interface Child {
  sessionId: string;
  taskId?: string;
  launchId?: string;
  title?: string;
  description?: string;
  prompt?: string;
  background: boolean;
  openRequests: number;
  announced: boolean;
  terminal?: { stopReason: "end_turn" | "error" | "cancelled"; error?: string };
  summary?: string;
  replyText?: string;
  resultArrived: boolean;
  finished: boolean;
  buffer: v2.SessionUpdate[];
}

type IdleStop = "end_turn" | "error" | "cancelled";

/**
 * Native subagent sessions: each Agent launch becomes a child session,
 * announced on the parent before any of its traffic (ACP subagents RFD).
 */
export class Subagents {
  private readonly byTask = new Map<string, Child>();
  private readonly byLaunch = new Map<string, Child>();
  private readonly bySession = new Map<string, Child>();
  /** Agent tool_use seen, waiting for its task_started (or vice versa). */
  private readonly pendingLaunches = new Map<string, { title?: string; prompt?: string; background?: boolean }>();

  constructor(
    private readonly rootSessionId: string,
    private readonly emitter: Emitter,
    private readonly children: AnnouncedChildren,
  ) {}

  childOfSession(sessionId: string): Child | undefined {
    return this.bySession.get(sessionId);
  }

  childOfAgent(agentId: string): Child | undefined {
    return this.byTask.get(agentId) ?? this.byLaunch.get(agentId);
  }

  childOfLaunch(launchId: string): Child | undefined {
    return this.byLaunch.get(launchId);
  }

  /** An Agent/Task tool_use on the parent: remember its identity, maybe announce. */
  handleLaunchToolUse(toolUseId: string, input: Record<string, unknown>): void {
    const identity = {
      title: typeof input.description === "string" ? input.description : undefined,
      prompt: typeof input.prompt === "string" ? input.prompt : undefined,
      background: input.run_in_background === true,
    };
    const existing = this.byLaunch.get(toolUseId);
    if (existing) {
      existing.title ??= identity.title;
      existing.prompt ??= identity.prompt;
      existing.background = existing.background || identity.background === true;
      this.maybeAnnounce(existing);
      return;
    }
    this.pendingLaunches.set(toolUseId, identity);
  }

  /** system/task_started: the child's task identity; link it to its launch. */
  handleTaskStarted(message: {
    task_id: string;
    tool_use_id?: string | null;
    description?: string;
    subagent_type?: string;
    prompt?: string;
  }): void {
    let child = this.byTask.get(message.task_id);
    if (!child) {
      child = {
        sessionId: randomUUID(),
        background: false,
        openRequests: 0,
        announced: false,
        resultArrived: false,
        finished: false,
        buffer: [],
      };
      this.byTask.set(message.task_id, child);
      this.bySession.set(child.sessionId, child);
    }
    child.taskId = message.task_id;
    child.description ??= message.description;
    child.prompt ??= message.prompt;
    const launchId = message.tool_use_id ?? undefined;
    if (launchId) {
      child.launchId = launchId;
      this.byLaunch.set(launchId, child);
      const pending = this.pendingLaunches.get(launchId);
      if (pending) {
        child.title ??= pending.title;
        child.prompt ??= pending.prompt;
        child.background = child.background || pending.background === true;
        this.pendingLaunches.delete(launchId);
      }
    }
    this.maybeAnnounce(child);
  }

  handleTaskUpdated(message: { task_id: string; patch?: { status?: string } }): void {
    const status = message.patch?.status;
    if (!status) return;
    if (status === "completed") this.setTerminal(message.task_id, "end_turn");
    else if (status === "failed") this.setTerminal(message.task_id, "error");
    else if (status === "killed") this.setTerminal(message.task_id, "cancelled");
  }

  handleTaskNotification(message: { task_id: string; status: string; summary?: string }): void {
    const stop: IdleStop =
      message.status === "completed" ? "end_turn" : message.status === "stopped" ? "cancelled" : "error";
    this.setTerminal(message.task_id, stop, message.summary);
  }

  /** Route one update of a child's traffic; buffer until announced. */
  routeChildUpdate(launchId: string, update: v2.SessionUpdate): void {
    const child = this.byLaunch.get(launchId);
    if (!child) {
      log("child traffic for unknown launch, dropped", launchId, update.sessionUpdate);
      return;
    }
    if (!child.announced) {
      child.buffer.push(update);
      return;
    }
    this.emitter.send(child.sessionId, update);
  }

  /** The Agent tool_result on the parent carries the child's answer. */
  handleLaunchResult(launchId: string, text: string, failed: boolean): void {
    const child = this.byLaunch.get(launchId);
    if (!child) return;
    child.replyText = text;
    child.resultArrived = true;
    if (failed && !child.terminal) child.terminal = { stopReason: "error", error: text };
    if (child.background && child.announced && !child.finished) {
      // A background launch settles its call at once; the child keeps working.
      this.emitter.send(this.rootSessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: launchId,
        status: failed ? "failed" : "completed",
        capabilities: { cancel: null },
        _meta: { claudeCode: { toolResponse: { isAsync: true } } },
      });
      return;
    }
    this.maybeFinish(child);
  }

  /** Permission traffic of a child mirrors requires_action onto both sessions. */
  requestOpened(agentId: string): void {
    const child = this.childOfAgent(agentId);
    if (!child?.announced || child.finished) return;
    child.openRequests++;
    if (child.openRequests === 1) this.reportState(child, { state: "requires_action" });
  }

  requestClosed(agentId: string): void {
    const child = this.childOfAgent(agentId);
    if (!child?.announced || child.finished) return;
    child.openRequests = Math.max(0, child.openRequests - 1);
    if (child.openRequests === 0 && !child.terminal) this.reportState(child, { state: "running" });
  }

  private reportState(child: Child, state: v2.StateUpdate): void {
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      state,
    });
    this.emitter.send(child.sessionId, { sessionUpdate: "state_update", ...state });
  }

  async cancelChild(sessionId: string): Promise<void> {
    const child = this.bySession.get(sessionId);
    if (!child?.taskId || child.finished) return;
    this.cancelTask?.(child.taskId);
  }

  /** tool_call/cancel on a launch call: stop its task. False when not cancellable. */
  cancelLaunch(launchId: string): boolean {
    const child = this.byLaunch.get(launchId);
    if (!child?.taskId || child.finished) return false;
    this.cancelTask?.(child.taskId);
    return true;
  }

  /** Wired by the session once its query exists. */
  cancelTask: ((taskId: string) => void) | undefined;

  /** A cancelled parent turn ends every foreground child that has not finished. */
  cancelUnfinished(): void {
    for (const child of this.bySession.values()) {
      if (child.finished || !child.announced || child.background) continue;
      child.terminal ??= { stopReason: "cancelled" };
      child.resultArrived = true;
      this.maybeFinish(child);
    }
  }

  private maybeAnnounce(child: Child): void {
    if (child.announced || !child.taskId || !child.launchId) return;
    child.announced = true;
    const title = child.title ?? child.description ?? "Subagent";
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      title,
      description: child.description ?? null,
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    this.children.add(child.sessionId, this.rootSessionId);
    // The launch tool call becomes cancellable once its task is known.
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: child.launchId,
      capabilities: { cancel: {} },
    });
    this.emitter.send(child.sessionId, { sessionUpdate: "state_update", state: "running" });
    if (child.prompt) {
      // The launch prompt in both transcripts, linked by the launch's id.
      this.emitter.send(this.rootSessionId, {
        sessionUpdate: "session_message",
        messageId: child.launchId,
        senderSessionId: this.rootSessionId,
        recipientSessionId: child.sessionId,
        recipientMessageId: child.launchId,
        content: [{ type: "text", text: child.prompt }],
      });
      this.emitter.send(child.sessionId, {
        sessionUpdate: "session_message",
        messageId: child.launchId,
        senderSessionId: this.rootSessionId,
        recipientSessionId: child.sessionId,
        senderMessageId: child.launchId,
        content: [{ type: "text", text: child.prompt }],
      });
    }
    for (const update of child.buffer.splice(0)) this.emitter.send(child.sessionId, update);
    this.maybeFinish(child);
  }

  private setTerminal(taskId: string, stopReason: IdleStop, summary?: string): void {
    const child = this.byTask.get(taskId);
    if (!child || child.terminal) return;
    child.summary = summary;
    child.terminal = { stopReason, ...(stopReason === "error" && summary ? { error: summary } : {}) };
    this.maybeFinish(child);
  }

  /** End sequence once the terminal state and the launch result are both known. */
  private maybeFinish(child: Child): void {
    const settled = child.background ? child.resultArrived || child.terminal !== undefined : child.resultArrived;
    if (child.finished || !child.announced || !child.terminal || !settled || !child.launchId) {
      return;
    }
    child.finished = true;
    const replyId = `${child.launchId}:reply`;
    const text = child.background ? child.summary || child.replyText || "" : (child.replyText ?? "");
    if (text.length > 0) {
      this.emitter.send(child.sessionId, {
        sessionUpdate: "session_message",
        messageId: replyId,
        senderSessionId: child.sessionId,
        recipientSessionId: this.rootSessionId,
        recipientMessageId: replyId,
        content: [{ type: "text", text }],
      });
      this.emitter.send(this.rootSessionId, {
        sessionUpdate: "session_message",
        messageId: replyId,
        senderSessionId: child.sessionId,
        recipientSessionId: this.rootSessionId,
        senderMessageId: replyId,
        content: [{ type: "text", text }],
      });
    }
    const idle: v2.StateUpdate =
      child.terminal.stopReason === "error"
        ? {
            state: "idle",
            stopReason: "error",
            error: { code: -32603, message: child.terminal.error ?? "Subagent failed" },
          }
        : child.terminal.stopReason === "cancelled"
          ? { state: "idle", stopReason: "cancelled" }
          : { state: "idle", stopReason: "end_turn" };
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      state: idle,
    });
    this.emitter.send(child.sessionId, { sessionUpdate: "state_update", ...idle });
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: child.launchId,
      status:
        child.terminal.stopReason === "end_turn"
          ? "completed"
          : child.terminal.stopReason === "cancelled"
            ? "cancelled"
            : "failed",
      capabilities: { cancel: null },
      ...(text.length > 0 ? { content: [{ type: "content", content: { type: "text", text } }] } : {}),
    });
  }
}
