import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  type Daemon,
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@qoder-ai/qoder-agent-sdk";
import { pushable, type Pushable } from "it-pushable";
import type { AnnouncedChildren } from "./child-guard.js";
import { sdkError, turnError } from "./service-errors.js";
import { recoverSdk } from "./sdk-recovery.js";
import { SessionConfig, type ModelParameters } from "./config-options.js";
import { makeOnElicitation } from "./elicitation.js";
import { convertMcpServers } from "./mcp-bridge.js";
import { makeCanUseTool } from "./permissions.js";
import { goalArgs, isGoalControl, SessionGoals } from "./goals.js";
import { PlanTracker } from "./plans.js";
import { SessionReports } from "./reports.js";
import { mapMessage } from "./sdk-to-acp.js";
import { ShellTerminals } from "./shell-terminals.js";
import { StreamLedger } from "./stream.js";
import { Subagents } from "./subagents.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

interface SessionOptions {
  getDaemon: () => Promise<Daemon>;
  config?: SessionConfig;
  resumeId?: string;
  mcpServers?: v2.McpServer[];
  additionalDirectories?: string[];
  systemPromptAppend?: string;
  promptSuggestions?: boolean;
  onTurnEnd?: () => void;
  onAuthExpired?: () => void;
}

type SDKContentBlock = { type: string; [key: string]: unknown };

interface ActiveQuery {
  capabilities: Set<string>;
  closed: AbortController;
  controls?: Promise<void>;
  daemon: Daemon;
  query: Query;
  input: Pushable<SDKUserMessage>;
  model: string | undefined;
  modelParameters: ModelParameters;
}

function modelRetryLimit(): string | undefined {
  const value = process.env.QODER_ACP_MAX_MODEL_REQUEST_RETRIES?.trim();
  if (!value) return;
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value) + 1)) return String(Number(value));
  log("Ignoring invalid QODER_ACP_MAX_MODEL_REQUEST_RETRIES; expected a non-negative integer");
  return undefined;
}

function promptImages(blocks: v2.ContentBlock[]): SDKContentBlock[] {
  const images: SDKContentBlock[] = [];
  for (const raw of blocks) {
    const block = raw as Record<string, unknown>;
    if (block.type !== "image") continue;
    if (typeof block.data === "string" && block.data.length > 0 && typeof block.mimeType === "string") {
      images.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
    } else if (typeof block.uri === "string" && /^https?:\/\//.test(block.uri)) {
      images.push({ type: "image", source: { type: "url", url: block.uri } });
    }
  }
  return images;
}

function promptText(blocks: v2.ContentBlock[]): string {
  const parts: string[] = [];
  for (const raw of blocks) {
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "resource_link" && typeof block.uri === "string") {
      const name = typeof block.name === "string" ? block.name : block.uri;
      parts.push(`[${name}](${block.uri})`);
    } else if (block.type === "resource") {
      const resource = block.resource as Record<string, unknown> | undefined;
      if (resource && typeof resource.text === "string") parts.push(resource.text);
    }
  }
  return parts.join("\n\n");
}

export class QoderSession {
  private readonly emitted = new Set<string>();
  private readonly subagents: Subagents;
  private readonly ledger = new StreamLedger();
  private readonly config: SessionConfig;
  private plans = new PlanTracker();
  private readonly goals: SessionGoals;
  private command: string | undefined;
  private answered = false;
  private goalRunning = false;
  private pendingGoalEnd: v2.StateUpdate | undefined;
  private goalCommand: AbortController | undefined;
  private readonly reports: SessionReports;
  private readonly promptKeys = new Map<string, Promise<v2.PromptResponse>>();
  private readonly queue: Array<{
    params: v2.PromptRequest;
    resolve: (response: v2.PromptResponse) => void;
    reject: (error: unknown) => void;
  }> = [];
  private active: ActiveQuery | undefined;
  private opening: AbortController | undefined;
  private stopping: Promise<void> | undefined;
  private disposed = false;
  private cancelled = false;
  private authExpired = false;
  private hasStarted = false;
  private pendingRestart = false;
  private lastState: v2.StateUpdate = { state: "idle", background: [] };
  private readonly shell = new ShellTerminals();

  readonly additionalDirectories: string[] | undefined;

  constructor(
    readonly sessionId: string,
    readonly cwd: string,
    private readonly emitter: Emitter,
    children: AnnouncedChildren,
    private readonly settings: SessionOptions,
  ) {
    this.additionalDirectories = settings.additionalDirectories?.slice();
    this.subagents = new Subagents(sessionId, emitter, children);
    this.goals = new SessionGoals(sessionId, emitter);
    this.reports = new SessionReports(sessionId, emitter);
    this.config = settings.config ?? new SessionConfig();
  }

  restorePlans(plans: PlanTracker): void {
    if (!this.hasStarted && !this.opening) this.plans = plans;
  }

  activeQuery(): Query | undefined {
    return this.active?.query;
  }

  currentState(): v2.StateUpdate {
    return this.lastState;
  }

  private publishState(state: v2.StateUpdate = this.lastState): void {
    const children = this.subagents.syncBackground((launchId) => this.shell.background(launchId));
    const snapshot = { ...state, background: [...this.shell.background(), ...children] };
    if (isDeepStrictEqual(snapshot, this.lastState)) return;
    this.lastState = snapshot;
    this.emitter.send(this.sessionId, { sessionUpdate: "state_update", ...snapshot });
  }

  private startTurn(): void {
    if (this.lastState.state !== "idle") return;
    this.cancelled = false;
    this.publishState({ state: "running" });
  }

  private sendToolUpdate(update: v2.SessionUpdate, parent?: string | null): void {
    if (parent) this.subagents.routeChildUpdate(parent, update);
    else this.emitter.send(this.sessionId, update);
  }

  configOptions(): v2.SessionConfigOption[] {
    return this.config.options();
  }

  private publishConfigOptions(): void {
    this.emitter.send(this.sessionId, { sessionUpdate: "config_option_update", configOptions: this.config.options() });
  }

  async setConfigOption(params: v2.SetSessionConfigOptionRequest): Promise<v2.SetSessionConfigOptionResponse> {
    const run = this.active;
    const changingModel = params.configId === "model";
    // Switch in place only when the worker carries no parameters from the old model.
    const query = changingModel && run && Object.keys(run.modelParameters).length > 0 ? undefined : run?.query;
    const configOptions = await this.config.set(params, query);
    if (changingModel && query && run) run.model = this.config.modelOverride();
    if (params.configId !== "mode") await this.syncQueryOptions();
    return { configOptions };
  }

  private syncQueryOptions(): Promise<void> | undefined {
    const run = this.active;
    if (!run) return;
    this.pendingRestart =
      run.model !== this.config.modelOverride() ||
      !isDeepStrictEqual(run.modelParameters, this.config.modelParameters());
    if (this.pendingRestart && this.lastState.state === "idle") {
      this.pendingRestart = false;
      return this.stopQuery();
    }
    return undefined;
  }

  private stopQuery({ unexpected = false } = {}): Promise<void> {
    const run = this.active;
    if (!run) return this.stopping ?? Promise.resolve();
    if (!unexpected) this.reports.retireQuery(run.query);
    this.active = undefined;
    run.closed.abort();
    this.goalCommand?.abort();
    this.goalCommand = undefined;
    this.goalRunning = false;
    this.pendingGoalEnd = undefined;
    run.input.end();
    this.stopping = Promise.resolve()
      .then(() => run.query.close())
      .catch((error) => log("query close failed", error))
      .finally(() => {
        for (const { parent, update } of this.shell.closeBackground()) this.sendToolUpdate(update, parent);
        this.subagents.cancelUnfinished({ includeBackground: true });
        this.publishState();
        this.stopping = undefined;
        this.startNextPrompt();
      });
    return this.stopping;
  }

  prompt(params: v2.PromptRequest, _signal?: AbortSignal): Promise<v2.PromptResponse> {
    if (this.disposed) return Promise.reject(RequestError.invalidParams("Session is closed"));
    const key = params.idempotencyKey;
    if (key) {
      const recorded = this.promptKeys.get(key);
      if (recorded) return recorded;
    }
    // Control messages must not wait behind the goal they are meant to pause.
    const run = this.active;
    const block = params.prompt.length === 1 ? params.prompt[0] : undefined;
    const args = block?.type === "text" && typeof block.text === "string" ? goalArgs(block.text) : undefined;
    if (
      args !== undefined &&
      isGoalControl(args) &&
      run?.capabilities.has("goal_v1") &&
      this.goals.active &&
      !this.opening &&
      !this.cancelled &&
      this.lastState.state !== "idle"
    ) {
      const messageId = randomUUID();
      const accepted = Promise.resolve({ messageId });
      if (key) this.promptKeys.set(key, accepted);
      this.emitter.send(this.sessionId, { sessionUpdate: "user_message", messageId, content: params.prompt });
      this.holdControl(
        run,
        (run.controls ?? Promise.resolve())
          .then(async () => {
            if (this.active !== run || this.cancelled) return;
            const reply = await this.goals.command(run.query, run.capabilities, args, run.closed.signal);
            if (this.active !== run || this.cancelled) return;
            if (reply)
              this.emitter.send(this.sessionId, {
                sessionUpdate: "notice",
                severity: "info",
                title: "Goal status",
                description: reply,
              });
            if (!this.goals.active) this.settleGoal();
          })
          .catch((error) => {
            if (this.active === run)
              this.emitter.send(this.sessionId, {
                sessionUpdate: "notice",
                severity: "error",
                title: "Goal command failed",
                description: sdkError(error).text,
              });
          }),
      );
      return accepted;
    }
    const { promise, resolve, reject } = Promise.withResolvers<v2.PromptResponse>();
    this.queue.push({ params, resolve, reject });
    if (key) this.promptKeys.set(key, promise);
    this.startNextPrompt();
    return promise;
  }

  // A result can arrive before the SDK acknowledges a control or restores
  // its temporary turn limit. Keep the next prompt behind that operation.
  private holdControl(run: ActiveQuery, operation: Promise<void>): void {
    const control = operation.finally(() => {
      if (run.controls === control) {
        run.controls = undefined;
        this.startNextPrompt();
      }
    });
    run.controls = control;
  }

  private startNextPrompt(): void {
    if (this.disposed || this.stopping || this.active?.controls || this.lastState.state !== "idle") return;
    // A daemon can fail while idle before its query iterator reports EOF.
    if (this.active && this.active.daemon.state !== "ready") {
      void this.stopQuery();
      return;
    }
    let pending: (typeof this.queue)[number] | undefined;
    while ((pending = this.queue.shift())) {
      try {
        const messageId = this.sendPrompt(pending.params);
        pending.resolve({ messageId });
        return;
      } catch (error) {
        if (pending.params.idempotencyKey) this.promptKeys.delete(pending.params.idempotencyKey);
        pending.reject(error);
      }
    }
  }

  private sendPrompt(params: v2.PromptRequest): string {
    this.config.assertModelAvailable();
    const messageId = randomUUID();
    const text = promptText(params.prompt);
    const content: SDKContentBlock[] = [{ type: "text", text }, ...promptImages(params.prompt)];
    this.emitter.send(this.sessionId, {
      sessionUpdate: "user_message",
      messageId,
      content: params.prompt,
    });
    this.command =
      params.prompt.length === 1 && params.prompt[0]?.type === "text" && text.trimStart().startsWith("/")
        ? text.trim()
        : undefined;
    this.answered = false;
    this.reports.promptStarted(text);
    this.startTurn();
    const message: SDKUserMessage = {
      type: "user",
      uuid: messageId,
      message: { role: "user", content },
      parent_tool_use_id: null,
    };
    if (this.active) this.deliver(this.active, message);
    else void this.openForPrompt(message);
    return messageId;
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    if (this.opening) {
      this.opening.abort();
      this.opening = undefined;
      void this.stopQuery();
      this.closeTurn({ state: "idle", stopReason: "cancelled" });
      return;
    }
    const run = this.active;
    const pending = this.goalCommand;
    pending?.abort();
    try {
      // The CLI may have started a goal before its control response or
      // goal_updated notification reaches us.
      if (run && pending && !this.goals.active && run.query.getGoal) {
        const current = await run.query.getGoal().catch(() => undefined);
        if (run !== this.active || !this.cancelled) return;
        if (current) this.goals.update(current);
      }
      if (run && this.goals.active && run.query.setGoal) {
        const goal = await run.query.setGoal({ status: "paused" }).catch((error) => {
          log("goal pause failed", sdkError(error).code);
          return undefined;
        });
        if (run !== this.active || !this.cancelled) return;
        if (goal !== undefined) this.goals.update(goal);
      }
      await run?.query.interrupt();
    } catch (error) {
      log("interrupt failed", error);
    } finally {
      if (
        this.active === run &&
        this.cancelled &&
        (pending || this.pendingGoalEnd) &&
        this.lastState.state !== "idle"
      ) {
        this.closeTurn({ state: "idle", stopReason: "cancelled" });
      }
    }
  }

  async cancelChild(childSessionId: string): Promise<void> {
    await this.subagents.cancelChild(childSessionId);
  }

  cancelToolCall(toolCallId: string): Record<string, never> {
    if (!this.subagents.cancelLaunch(toolCallId)) {
      throw RequestError.invalidParams(`Tool call is unknown, final or not cancellable: ${toolCallId}`);
    }
    return {};
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.opening?.abort();
    this.opening = undefined;
    this.reports.close();
    this.pendingRestart = false;
    this.promptKeys.clear();
    for (const { reject } of this.queue.splice(0)) {
      reject(RequestError.invalidParams("Session is closed"));
    }
    await this.stopQuery();
  }

  private async openForPrompt(message: SDKUserMessage): Promise<void> {
    const opening = new AbortController();
    this.opening = opening;
    this.authExpired = false;
    let run: ActiveQuery;
    let retries = 0;
    try {
      run = await recoverSdk(
        "session startup",
        opening.signal,
        () => this.initializeQuery(opening),
        (attempt, max, delayMs) => {
          retries = attempt;
          this.emitter.send(this.sessionId, {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Reconnecting to Qoder CLI",
            description: `Startup retry ${attempt} of ${max} in ${delayMs / 1000}s. The prompt has not been sent.`,
          });
        },
      );
    } catch (cause) {
      if (this.opening !== opening) return;
      this.opening = undefined;
      const { text, code } = sdkError(cause);
      const error = turnError(text, this.authExpired, code);
      const attempts = retries ? ` after ${retries} startup ${retries === 1 ? "retry" : "retries"}` : "";
      const guidance =
        error.data?.category === "connection" && error.data.actions.includes("retry")
          ? "Check the CLI and network connection, then retry."
          : error.message;
      error.message = `Qoder could not start the session${attempts}. The prompt was not sent. ${guidance}`;
      this.closeTurn({ state: "idle", stopReason: "error", error });
      return;
    }
    if (this.opening !== opening || this.active !== run) return;
    this.opening = undefined;
    this.hasStarted = true;
    // This is the only handoff. Once queued for the SDK, even a silent
    // disconnect cannot prove that the prompt or its tools did not run.
    this.deliver(run, message);
    void this.runPump(run);
  }

  private async initializeQuery(opening: AbortController): Promise<ActiveQuery> {
    const daemon = await this.settings.getDaemon();
    opening.signal.throwIfAborted();
    const run = this.createQuery(daemon);
    try {
      const init = await run.query.initializationResult();
      opening.signal.throwIfAborted();
      run.capabilities = new Set(init.capabilities);
      try {
        await this.config.bindPlanMode(run.query, run.capabilities);
      } catch (error) {
        if (this.active === run) this.publishConfigOptions();
        throw error;
      }
      opening.signal.throwIfAborted();
      if ((this.settings.resumeId || this.hasStarted) && run.capabilities.has("goal_v1") && run.query.getGoal) {
        const goal = await run.query.getGoal();
        opening.signal.throwIfAborted();
        this.goals.update(goal);
      }
      this.config.seed(
        init.models ?? this.config.modelCatalog(),
        init.models?.find((m) => m.isDefault)?.value,
        init.permissionMode,
        init.permissionPolicy,
      );
      this.publishConfigOptions();
      if (init.commands?.length) this.reports.commands(init.commands, run.capabilities);
      void this.syncQueryOptions();
      return run;
    } catch (error) {
      if (this.active !== run) throw error;
      log("initializationResult failed", sdkError(error).code ?? "unknown");
      await this.stopQuery();
      if (this.authExpired) opening.abort();
      throw error;
    }
  }

  private createQuery(daemon: Daemon): ActiveQuery {
    const input = pushable<SDKUserMessage>({ objectMode: true });
    const permissionMode = this.config.permissionMode();
    const model = this.config.modelOverride();
    const modelParameters = this.config.modelParameters();
    const { contextWindow, thinking, effort } = modelParameters;
    // Let the CLI retry individual inference requests. Replaying a prompt here
    // could repeat tools already executed earlier in the same turn.
    const retries = modelRetryLimit();
    const extraArgs = {
      ...(retries !== undefined ? { "max-model-request-retries": retries } : {}),
      ...(contextWindow !== undefined ? { "context-window": String(contextWindow) } : {}),
      ...(thinking !== undefined ? { thinking: thinking ? "enabled" : "disabled" } : {}),
      ...(effort !== undefined ? { "reasoning-effort": effort } : {}),
    };
    const { mcpServers, resumeId, systemPromptAppend } = this.settings;
    const options: Options = {
      daemon,
      cwd: this.cwd,
      ...(resumeId || this.hasStarted ? { resume: resumeId ?? this.sessionId } : { sessionId: this.sessionId }),
      ...(permissionMode ? { permissionMode } : {}),
      ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(model ? { model } : {}),
      includePartialMessages: true,
      includeShellProgress: true,
      promptSuggestions: this.settings.promptSuggestions ?? false,
      mcpServers: convertMcpServers(mcpServers),
      ...(this.additionalDirectories?.length ? { additionalDirectories: this.additionalDirectories } : {}),
      ...(systemPromptAppend
        ? {
            systemPrompt: {
              type: "preset" as const,
              preset: "qodercli" as const,
              append: systemPromptAppend,
            },
          }
        : {}),
      ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
      canUseTool: makeCanUseTool({
        rootSessionId: this.sessionId,
        cwd: this.cwd,
        emitter: this.emitter,
        subagents: this.subagents,
        emitted: this.emitted,
      }),
      onElicitation: makeOnElicitation({ sessionId: this.sessionId, channel: this.emitter }),
      onAuthExpired: () => {
        if (this.active?.input !== input) return;
        this.authExpired = true;
        log("auth expired", this.sessionId);
        this.settings.onAuthExpired?.();
      },
    };
    log(
      "starting query",
      this.sessionId,
      "mode:",
      permissionMode,
      "effort:",
      effort ?? "(default)",
      "mcp:",
      Object.keys(options.mcpServers ?? {}),
    );
    const run = {
      daemon,
      query: query({ prompt: input, options }),
      input,
      model,
      modelParameters,
      capabilities: new Set<string>(),
      closed: new AbortController(),
    };
    this.active = run;
    this.subagents.cancelTask = (taskId) => {
      void this.active?.query.stopTask(taskId).catch((error) => log("stopTask failed", error));
    };
    return run;
  }

  private sendRoot(update: v2.SessionUpdate): void {
    if (update.sessionUpdate === "agent_message_chunk") this.answered = true;
    this.emitter.send(this.sessionId, update);
  }

  private reply(text: string, messageId: string = randomUUID()): void {
    this.sendRoot({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  }

  private settleGoal(): void {
    this.goalRunning = false;
    if (this.pendingGoalEnd)
      this.closeTurn(this.cancelled ? { state: "idle", stopReason: "cancelled" } : this.pendingGoalEnd);
  }

  private deliver(run: ActiveQuery, message: SDKUserMessage): void {
    const args = this.command !== undefined ? goalArgs(this.command) : undefined;
    if (
      args !== undefined &&
      !run.capabilities.has("goal_v1") &&
      /(?:^budget(?:\s|$)|(?:^|\s)--(?:turns|credits)(?:[=\s]|$))/.test(args)
    ) {
      this.closeTurn({
        state: "idle",
        stopReason: "error",
        error: turnError("This Qoder CLI cannot enforce goal limits.", false),
      });
      return;
    }
    if (args === undefined || args === "take" || !run.capabilities.has("goal_v1")) {
      run.input.push(message);
      return;
    }
    const controller = new AbortController();
    this.goalCommand = controller;
    this.holdControl(
      run,
      this.goals
        .command(run.query, run.capabilities, args, controller.signal)
        .then((reply) => {
          if (this.active !== run || this.goalCommand !== controller || this.cancelled) return;
          this.goalCommand = undefined;
          // Active goals kick off a turn inside the CLI. Do not submit a second prompt.
          if (reply !== undefined) {
            this.reply(reply);
            this.closeTurn({ state: "idle", stopReason: "end_turn" });
          }
        })
        .catch((error) => {
          if (this.active !== run || this.goalCommand !== controller || this.cancelled) return;
          const { text, code } = sdkError(error);
          this.closeTurn({ state: "idle", stopReason: "error", error: this.requestError(text, code) });
        }),
    );
  }

  private async runPump(run: ActiveQuery): Promise<void> {
    let failure: unknown = "Qoder query ended before completing the turn";
    try {
      for await (const message of run.query) {
        if (this.active !== run) return;
        await this.handle(message);
      }
    } catch (error) {
      if (this.active !== run) return;
      log("query pump failed", sdkError(error).code ?? "unknown");
      failure = error;
    }
    if (this.active !== run) return;
    const { text, code } = sdkError(failure);
    void this.stopQuery({ unexpected: true });
    if (this.lastState.state !== "idle") {
      this.closeTurn(
        this.cancelled
          ? { state: "idle", stopReason: "cancelled" }
          : {
              state: "idle",
              stopReason: "error",
              error: this.requestError(text, code),
            },
      );
    }
  }

  private async handle(message: SDKMessage): Promise<void> {
    switch (message.type) {
      case "prompt_suggestion":
        if (this.settings.promptSuggestions && !this.cancelled) this.reports.suggestion(message.suggestion);
        break;
      case "stream_event": {
        // Child traffic is delivered by its consolidated messages; the ledger
        // only tracks the root conversation's API message ids.
        if (message.parent_tool_use_id) break;
        this.pendingGoalEnd = undefined;
        this.startTurn();
        if (message.event.type === "message_start") this.reports.resetModelWait();
        const updates = this.ledger.event(
          message.event as Record<string, unknown>,
          this.ledger.messageId() ?? message.uuid ?? this.sessionId,
        );
        for (const update of updates) this.sendRoot(update);
        break;
      }
      case "assistant":
      case "user": {
        const parent = message.parent_tool_use_id;
        if (message.type === "assistant") {
          // The terminal result carries the error. Never stream a synthetic
          // gateway page as a second assistant answer.
          if (message.isVisibleInTranscriptOnly || (!parent && message.isApiErrorMessage)) break;
          if (!parent) {
            this.pendingGoalEnd = undefined;
            this.startTurn();
            this.reports.resetModelWait();
          }
          this.noteLaunches(message);
        }
        if (message.type === "user") this.noteResults(message);
        const plans = parent ? this.subagents.childOfLaunch(parent)?.plans : this.plans;
        if (!plans) break;
        const ledger = message.type === "assistant" && !parent ? this.ledger : undefined;
        const updates = mapMessage(message, this.sessionId, this.emitted, {
          ledger,
          cwd: this.cwd,
          plans,
          shell: this.shell,
        });
        for (const update of updates) {
          if (parent) {
            this.subagents.routeChildUpdate(parent, update);
            continue;
          }
          // The subagent layer owns the launch call's final update.
          if (
            update.sessionUpdate === "tool_call_update" &&
            (update.status === "completed" || update.status === "failed") &&
            typeof update.toolCallId === "string" &&
            this.subagents.childOfLaunch(update.toolCallId)
          ) {
            continue;
          }
          this.sendRoot(update);
        }
        this.publishState();
        break;
      }
      case "tool_progress": {
        for (const update of this.shell.progress(message)) {
          this.sendToolUpdate(update, message.parent_tool_use_id);
        }
        if (message.tool_name === "Bash") this.publishState();
        break;
      }
      case "system": {
        if (message.subtype === "plan_mode_changed") {
          if (this.config.updatePlanMode(message.plan_mode.active)) this.publishConfigOptions();
        } else if (message.subtype === "goal_updated") {
          this.goals.update(message.goal, message.reason);
          if (!this.goals.active) this.settleGoal();
        } else if (message.subtype === "goal_cleared") {
          this.goals.clear(message.goal_id, message.reason);
          if (!this.goals.active) this.settleGoal();
        } else if (message.subtype === "session_state_changed" && (this.goals.active || this.goalRunning)) {
          if (message.state === "idle") this.settleGoal();
          else {
            this.goalRunning = true;
            this.startTurn();
            this.publishState(
              message.state === "requires_action" ? { state: "requires_action" } : { state: "running" },
            );
          }
        } else if (message.subtype === "api_retry" || message.subtype === "model_queue_status") {
          if (this.lastState.state === "running" && !this.cancelled) this.reports.modelWait(message);
        } else if (message.subtype === "commands_changed") {
          this.reports.commands(message.commands, this.active?.capabilities);
        } else if (message.subtype === "task_started") {
          if (message.task_type === "local_bash") this.shell.noteTask(message.task_id, message.tool_use_id);
          else this.subagents.handleTaskStarted(message);
          this.publishState();
        } else if (message.subtype === "task_updated") {
          this.subagents.handleTaskUpdated(message);
          this.publishState();
        } else if (message.subtype === "background_tasks_changed") {
          for (const { parent, update } of this.shell.startBackgroundTasks(message.tasks))
            this.sendToolUpdate(update, parent);
          this.publishState();
        } else if (message.subtype === "task_notification") {
          const terminal = await this.shell.taskFinished(message);
          if (terminal) this.sendToolUpdate(terminal.update, terminal.parent);
          this.subagents.handleTaskNotification(message);
          this.publishState();
        } else if (message.subtype === "available_models_update") {
          this.config.updateModels(message.models ?? []);
          this.publishConfigOptions();
          void this.syncQueryOptions();
        } else if (message.subtype === "permission_policy") {
          this.config.updatePermissionPolicy(message.permissionPolicy);
          this.publishConfigOptions();
        } else if (message.subtype === "compact_boundary") {
          this.reports.compaction(message.uuid ?? "compaction");
        } else if (message.subtype === "init") {
          log("session init", message.session_id, message.model, message.qodercli_version);
        }
        break;
      }
      case "result": {
        if (this.lastState.state === "idle") break;
        const cancelled =
          this.cancelled ||
          message.terminal_reason === "aborted_streaming" ||
          message.terminal_reason === "aborted_tools";
        const modelStop =
          message.stop_reason === "refusal"
            ? ({ stopReason: "refusal" } as const)
            : message.stop_reason === "max_tokens"
              ? ({ stopReason: "max_tokens" } as const)
              : undefined;
        this.reports.turnEnded(
          message,
          cancelled || this.command ? undefined : this.active?.query,
          this.config.modelCatalog(),
          this.active?.modelParameters.contextWindow,
        );
        const usage = this.reports.idleUsage(message);
        if (cancelled) {
          this.closeTurn({ state: "idle", stopReason: "cancelled" });
        } else if (message.subtype === "success" || (message.subtype === "error_during_execution" && modelStop)) {
          if (message.subtype === "success" && this.command && !this.answered) {
            const text = message.result?.trim()
              ? message.result
              : this.command === "/plan" && this.config.planMode() !== undefined
                ? `Plan Mode is ${this.config.planMode() ? "on" : "off"}.`
                : "";
            if (text) this.reply(text, message.uuid);
          }
          const end: v2.StateUpdate = {
            state: "idle",
            ...(modelStop ?? { stopReason: "end_turn" as const }),
            ...(usage ? { usage } : {}),
          };
          if (this.goals.active && this.goalRunning) this.pendingGoalEnd = end;
          else this.closeTurn(end);
        } else if (message.subtype === "error_max_turns") {
          this.closeTurn({ state: "idle", stopReason: "max_turn_requests", ...(usage ? { usage } : {}) });
        } else {
          const text = message.errors?.filter(Boolean).join("; ") || message.error_message || "The agent turn failed";
          const error = this.requestError(text, message.error_code);
          if (error.data) {
            log("model request failed", this.sessionId, {
              reason: error.data.reason,
              status: error.data.status,
              duration_ms: message.duration_ms,
              num_turns: message.num_turns,
            });
          }
          if (error.data?.reason === "sdk_disconnected" || this.authExpired) void this.stopQuery();
          this.closeTurn({ state: "idle", stopReason: "error", error });
        }
        break;
      }
      default:
        break;
    }
  }

  private requestError(text: string, code?: number | string): ReturnType<typeof turnError> {
    const error = turnError(text, this.authExpired, code);
    const retry = this.reports.modelRetry();
    if (retry && error.data) {
      error.data.modelRetry = retry;
      error.message += ` Qoder reported model retry ${retry.attempt} of ${retry.maxRetries}.`;
    }
    return error;
  }

  private noteLaunches(message: Extract<SDKMessage, { type: "assistant" }>): void {
    const content = message.message.content;
    if (!Array.isArray(content) || message.parent_tool_use_id) return;
    for (const block of content) {
      if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      const input = (block.input ?? {}) as Record<string, unknown>;
      if (block.name === "Agent" || block.name === "Task") {
        this.subagents.handleLaunchToolUse(block.id, input);
      }
    }
  }

  private noteResults(message: Extract<SDKMessage, { type: "user" }>): void {
    const content = message.message.content;
    if (!Array.isArray(content) || message.parent_tool_use_id) return;
    for (const raw of content) {
      const block = raw as Record<string, unknown>;
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      this.subagents.handleLaunchResult(
        block.tool_use_id,
        block.content,
        block.is_error === true,
        content.length === 1 ? message.tool_use_result : undefined,
      );
    }
  }

  private closeTurn(state: v2.StateUpdate): void {
    this.command = undefined;
    this.answered = false;
    this.pendingGoalEnd = undefined;
    this.goalRunning = false;
    this.goalCommand = undefined;
    this.reports.resetModelWait();
    this.plans.finishTurn();
    if (state.state === "idle" && state.stopReason === "cancelled") {
      this.subagents.cancelUnfinished();
    }
    this.publishState(state);
    if (this.active) this.settings.onTurnEnd?.();
    if (this.pendingRestart) {
      this.pendingRestart = false;
      void this.stopQuery();
    }
    this.startNextPrompt();
  }
}
