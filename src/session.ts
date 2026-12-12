import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  ProcessTransport,
  qodercliAuth,
  query,
  type ModelInfo,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@qoder-ai/qoder-agent-sdk";
import { pushable, type Pushable } from "it-pushable";
import type { AnnouncedChildren } from "./child-guard.js";
import { turnError } from "./service-errors.js";
import { resolveCliPath } from "./cli-path.js";
import { SessionConfig, type ModelParameters } from "./config-options.js";
import { makeOnElicitation } from "./elicitation.js";
import { convertMcpServers } from "./mcp-bridge.js";
import { makeCanUseTool } from "./permissions.js";
import { PlanTracker } from "./plans.js";
import { SessionReports } from "./reports.js";
import { mapMessage } from "./sdk-to-acp.js";
import { ShellTerminals } from "./shell-terminals.js";
import { StreamLedger } from "./stream.js";
import { Subagents } from "./subagents.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

interface SessionOptions {
  config?: SessionConfig;
  resumeId?: string;
  mcpServers?: v2.McpServer[];
  additionalDirectories?: string[];
  systemPromptAppend?: string;
  onTurnEnd?: () => void;
  onAuthExpired?: () => void;
}

type SDKContentBlock = { type: string; [key: string]: unknown };

interface ActiveQuery {
  query: Query;
  input: Pushable<SDKUserMessage>;
  model: string | undefined;
  modelParameters: ModelParameters;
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
  private readonly plans: PlanTracker;
  private readonly reports: SessionReports;
  private readonly promptKeys = new Map<string, Promise<v2.PromptResponse>>();
  private readonly queue: Array<{
    params: v2.PromptRequest;
    resolve: (response: v2.PromptResponse) => void;
    reject: (error: unknown) => void;
  }> = [];
  private active: ActiveQuery | undefined;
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
    private readonly settings: SessionOptions = {},
  ) {
    this.additionalDirectories = settings.additionalDirectories?.slice();
    this.subagents = new Subagents(sessionId, emitter, children);
    this.plans = new PlanTracker(sessionId, emitter);
    this.reports = new SessionReports(sessionId, emitter);
    this.config = settings.config ?? new SessionConfig();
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
    const { promise, resolve, reject } = Promise.withResolvers<v2.PromptResponse>();
    this.queue.push({ params, resolve, reject });
    if (key) this.promptKeys.set(key, promise);
    this.startNextPrompt();
    return promise;
  }

  private startNextPrompt(): void {
    if (this.disposed || this.stopping || this.lastState.state === "running") return;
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
    const run = this.ensureQuery();
    this.reports.promptStarted(text);
    this.startTurn();
    run.input.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    return messageId;
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    try {
      await this.active?.query.interrupt();
    } catch (error) {
      log("interrupt failed", error);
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
    this.reports.close();
    this.pendingRestart = false;
    this.promptKeys.clear();
    for (const { reject } of this.queue.splice(0)) {
      reject(RequestError.invalidParams("Session is closed"));
    }
    await this.stopQuery();
  }

  private ensureQuery(): ActiveQuery {
    if (this.active) return this.active;
    const input = pushable<SDKUserMessage>({ objectMode: true });
    const permissionMode = this.config.permissionMode();
    const model = this.config.modelOverride();
    const modelParameters = this.config.modelParameters();
    const { contextWindow, thinking, effort } = modelParameters;
    const extraArgs = {
      ...(contextWindow !== undefined ? { "context-window": String(contextWindow) } : {}),
      ...(thinking !== undefined ? { thinking: thinking ? "enabled" : "disabled" } : {}),
      ...(effort !== undefined ? { "reasoning-effort": effort } : {}),
    };
    const { mcpServers, resumeId, systemPromptAppend } = this.settings;
    const options: Options = {
      auth: qodercliAuth(),
      transport: ProcessTransport.default,
      cwd: this.cwd,
      ...(resumeId || this.hasStarted ? { resume: resumeId ?? this.sessionId } : { sessionId: this.sessionId }),
      ...(permissionMode ? { permissionMode } : {}),
      ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(model ? { model } : {}),
      includePartialMessages: true,
      includeShellProgress: true,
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
    const cliPath = resolveCliPath();
    if (cliPath) options.pathToQoderCLIExecutable = cliPath;
    log(
      "starting query",
      this.sessionId,
      "cli:",
      cliPath ?? "(default)",
      "mode:",
      permissionMode,
      "effort:",
      effort ?? "(default)",
      "mcp:",
      Object.keys(options.mcpServers ?? {}),
    );
    const run = { query: query({ prompt: input, options }), input, model, modelParameters };
    this.active = run;
    this.authExpired = false;
    this.subagents.cancelTask = (taskId) => {
      void this.active?.query.stopTask(taskId).catch((error) => log("stopTask failed", error));
    };
    void run.query
      .initializationResult()
      .then((init) => {
        if (this.active !== run) return;
        this.hasStarted = true;
        this.config.seed(
          init.models ?? this.config.modelCatalog(),
          init.models?.find((m) => m.isDefault)?.value,
          init.permissionMode,
          init.permissionPolicy,
        );
        this.publishConfigOptions();
        this.reports.commands(init.commands ?? []);
        void this.syncQueryOptions();
      })
      .catch((error) => {
        if (this.active === run) log("initializationResult failed", error);
      });
    void this.runPump(run);
    return run;
  }

  private async runPump(run: ActiveQuery): Promise<void> {
    let failure = "Qoder query ended before completing the turn";
    try {
      for await (const message of run.query) {
        if (this.active !== run) return;
        this.hasStarted = true;
        await this.handle(message);
      }
    } catch (error) {
      if (this.active !== run) return;
      log("query pump failed", error);
      failure = error instanceof Error ? error.message : String(error);
    }
    if (this.active !== run) return;
    void this.stopQuery({ unexpected: true });
    if (this.lastState.state === "running") {
      this.closeTurn(
        this.cancelled
          ? { state: "idle", stopReason: "cancelled" }
          : {
              state: "idle",
              stopReason: "error",
              error: turnError(failure, this.authExpired),
            },
      );
    }
  }

  private async handle(message: SDKMessage): Promise<void> {
    switch (message.type) {
      case "stream_event": {
        // Child traffic is delivered by its consolidated messages; the ledger
        // only tracks the root conversation's API message ids.
        if (message.parent_tool_use_id) break;
        this.startTurn();
        const updates = this.ledger.event(
          message.event as Record<string, unknown>,
          this.ledger.messageId() ?? message.uuid ?? this.sessionId,
        );
        for (const update of updates) this.emitter.send(this.sessionId, update);
        break;
      }
      case "assistant":
      case "user": {
        const parent = message.parent_tool_use_id;
        if (message.type === "assistant") {
          if (!parent) this.startTurn();
          this.noteLaunches(message);
        }
        if (message.type === "user") this.noteResults(message);
        const ledger = message.type === "assistant" && !parent ? this.ledger : undefined;
        const updates = mapMessage(message, this.sessionId, this.emitted, {
          ledger,
          cwd: this.cwd,
          isSuppressed: this.plans.ownsToolCall,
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
          this.emitter.send(this.sessionId, update);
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
        if (message.subtype === "task_started") {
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
          this.config.updateModels((message as { models?: ModelInfo[] }).models ?? []);
          this.publishConfigOptions();
          void this.syncQueryOptions();
        } else if (message.subtype === "permission_policy") {
          this.config.updatePermissionPolicy(message.permissionPolicy);
          this.publishConfigOptions();
        } else if (message.subtype === "compact_boundary") {
          this.reports.compaction(message.uuid ?? "compaction");
        } else if (message.subtype === "init") {
          log("session init", message.session_id, message.model);
        }
        break;
      }
      case "result": {
        if (this.lastState.state === "idle") break;
        this.reports.turnEnded(
          message,
          this.active?.query,
          this.config.modelCatalog(),
          this.active?.modelParameters.contextWindow,
        );
        const usage = this.reports.idleUsage(message);
        if (this.cancelled) {
          this.closeTurn({ state: "idle", stopReason: "cancelled" });
        } else if (message.subtype === "success") {
          this.closeTurn({ state: "idle", stopReason: "end_turn", ...(usage ? { usage } : {}) });
        } else if (message.subtype === "error_max_turns") {
          this.closeTurn({ state: "idle", stopReason: "max_turn_requests", ...(usage ? { usage } : {}) });
        } else {
          const text =
            "errors" in message && message.errors.length > 0 ? message.errors.join("; ") : "The agent turn failed";
          this.closeTurn({ state: "idle", stopReason: "error", error: turnError(text, this.authExpired) });
        }
        break;
      }
      default:
        break;
    }
  }

  private noteLaunches(message: Extract<SDKMessage, { type: "assistant" }>): void {
    const content = message.message.content;
    if (!Array.isArray(content) || message.parent_tool_use_id) return;
    for (const block of content) {
      if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      const input = (block.input ?? {}) as Record<string, unknown>;
      this.plans.noteToolUse(block.id, block.name, input);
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
      this.plans.noteToolResult(block.tool_use_id, block.content);
      this.subagents.handleLaunchResult(
        block.tool_use_id,
        block.content,
        block.is_error === true,
        content.length === 1 ? message.tool_use_result : undefined,
      );
    }
  }

  private closeTurn(state: v2.StateUpdate): void {
    this.plans.finishTurn();
    if (state.state === "idle" && state.stopReason === "cancelled") {
      this.subagents.cancelUnfinished();
    }
    this.publishState(state);
    this.settings.onTurnEnd?.();
    if (this.pendingRestart) {
      this.pendingRestart = false;
      void this.stopQuery();
    }
    this.startNextPrompt();
  }
}
