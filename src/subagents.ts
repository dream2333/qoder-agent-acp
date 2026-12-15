import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AnnouncedChildren } from "./child-guard.js";
import { sendSessionMessage, type Emitter } from "./emitter.js";
import { log } from "./log.js";
import { textOf } from "./sdk-to-acp.js";
import { PlanTracker } from "./plans.js";
import { turnError } from "./service-errors.js";

interface Child {
  plans: PlanTracker;
  sessionId: string;
  taskId?: string;
  launchId?: string;
  title?: string;
  description?: string;
  prompt?: string;
  background: boolean;
  openRequests: number;
  announced: boolean;
  promptSent: boolean;
  terminal?: { stopReason: "end_turn" | "error" | "cancelled"; error?: string };
  summary?: string;
  replyText?: string;
  resultArrived: boolean;
  finished: boolean;
  state: v2.StateUpdate;
  terminals: v2.BackgroundWork[];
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
      if (!existing.prompt) existing.prompt = identity.prompt;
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
        plans: new PlanTracker(),
        sessionId: randomUUID(),
        background: false,
        openRequests: 0,
        announced: false,
        promptSent: false,
        resultArrived: false,
        finished: false,
        state: { state: "running" },
        terminals: [],
        buffer: [],
      };
      this.byTask.set(message.task_id, child);
      this.bySession.set(child.sessionId, child);
    }
    child.taskId = message.task_id;
    child.description ??= message.description;
    if (!child.prompt) child.prompt = message.prompt;
    const launchId = message.tool_use_id ?? undefined;
    if (launchId) {
      child.launchId = launchId;
      this.byLaunch.set(launchId, child);
      const pending = this.pendingLaunches.get(launchId);
      if (pending) {
        child.title ??= pending.title;
        if (!child.prompt) child.prompt = pending.prompt;
        child.background = child.background || pending.background === true;
        this.pendingLaunches.delete(launchId);
      }
    }
    this.maybeAnnounce(child);
  }

  handleTaskUpdated(message: { task_id: string; patch?: { status?: string; is_backgrounded?: boolean } }): void {
    const child = this.byTask.get(message.task_id);
    if (child && message.patch?.is_backgrounded) child.background = true;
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
  handleLaunchResult(launchId: string, content: unknown, failed: boolean, result: unknown): void {
    const child = this.byLaunch.get(launchId);
    if (!child) {
      this.pendingLaunches.delete(launchId);
      return;
    }
    const text = textOf(content);
    if (result && typeof result === "object" && "status" in result && result.status === "async_launched") {
      child.background = true;
    }
    child.replyText = text;
    child.resultArrived = true;
    if (failed && !child.terminal) child.terminal = { stopReason: "error", error: text };
    if (child.background && child.announced && !child.finished && !child.terminal) {
      // A background launch settles its call at once; the child keeps working.
      this.emitter.send(this.rootSessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: launchId,
        status: failed ? "failed" : "completed",
        capabilities: { cancel: null },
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
    child.state = state;
    const snapshot = { ...state, background: child.terminals };
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      state: snapshot,
    });
    this.emitter.send(child.sessionId, { sessionUpdate: "state_update", ...snapshot });
  }

  syncBackground(terminalsFor: (launchId: string) => v2.BackgroundWork[]): v2.BackgroundWork[] {
    const background: v2.BackgroundWork[] = [];
    for (const child of this.bySession.values()) {
      if (!child.announced || !child.launchId) continue;
      const terminals = terminalsFor(child.launchId);
      if (!isDeepStrictEqual(terminals, child.terminals)) {
        child.terminals = terminals;
        this.reportState(child, child.state);
      }
      if ((child.background && !child.finished) || (child.finished && terminals.length > 0)) {
        background.push({ type: "subagent", sessionId: child.sessionId });
      }
    }
    return background;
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
  cancelUnfinished({ includeBackground = false } = {}): void {
    for (const child of this.bySession.values()) {
      if (child.finished || !child.announced || (child.background && !includeBackground)) continue;
      child.terminal ??= { stopReason: "cancelled" };
      child.resultArrived = true;
      this.maybeFinish(child);
    }
  }

  private maybeAnnounce(child: Child): void {
    if (child.announced) {
      this.sendLaunchPrompt(child);
      return;
    }
    if (!child.taskId || !child.launchId) return;
    child.announced = true;
    const title = child.title ?? child.description ?? "Subagent";
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "subagent_update",
      sessionId: child.sessionId,
      title,
      description: child.description ?? null,
      capabilities: { cancel: {} },
      state: { ...child.state, background: child.terminals },
    });
    this.children.add(child.sessionId, this.rootSessionId);
    // The launch tool call becomes cancellable once its task is known.
    this.emitter.send(this.rootSessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: child.launchId,
      capabilities: { cancel: {} },
    });
    this.emitter.send(child.sessionId, { sessionUpdate: "state_update", ...child.state, background: child.terminals });
    this.sendLaunchPrompt(child);
    for (const update of child.buffer.splice(0)) this.emitter.send(child.sessionId, update);
    this.maybeFinish(child);
  }

  private sendLaunchPrompt(child: Child): void {
    if (!child.announced || child.promptSent || !child.launchId || !child.prompt) return;
    child.promptSent = true;
    sendSessionMessage(this.emitter, this.rootSessionId, child.sessionId, child.launchId, child.prompt);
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
    if (child.finished || !child.announced || !child.terminal || !child.launchId) {
      return;
    }
    if (!child.background && !child.resultArrived) {
      return;
    }
    child.finished = true;
    child.plans.finishTurn();
    const replyId = `${child.launchId}:reply`;
    const text = child.background ? child.summary || child.replyText || "" : (child.replyText ?? "");
    if (text) sendSessionMessage(this.emitter, child.sessionId, this.rootSessionId, replyId, text);
    const idle: v2.StateUpdate =
      child.terminal.stopReason === "error"
        ? {
            state: "idle",
            stopReason: "error",
            error: turnError(child.terminal.error ?? "Subagent failed", false),
          }
        : child.terminal.stopReason === "cancelled"
          ? { state: "idle", stopReason: "cancelled" }
          : { state: "idle", stopReason: "end_turn" };
    this.reportState(child, idle);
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
