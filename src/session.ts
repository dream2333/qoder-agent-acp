import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  ProcessTransport,
  qodercliAuth,
  query,
  type ModelInfo,
  type Options,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@qoder-ai/qoder-agent-sdk";
import { pushable, type Pushable } from "it-pushable";
import type { AnnouncedChildren } from "./child-guard.js";
import { AUTH_REQUIRED_CODE, isAuthError } from "./auth.js";
import { SessionConfig } from "./config-options.js";
import { makeOnElicitation } from "./elicitation.js";
import { convertMcpServers, type McpBridgeDeps } from "./mcp-bridge.js";
import { makeCanUseTool } from "./permissions.js";
import { PLAN_TOOLS, PlanTracker } from "./plans.js";
import { SessionReports } from "./reports.js";
import { mapMessage } from "./sdk-to-acp.js";
import { StreamLedger } from "./stream.js";
import { Subagents } from "./subagents.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

function resolveCliPath(): string | undefined {
  if (process.env.QODERCLI_PATH) return process.env.QODERCLI_PATH;
  for (const name of ["qodercli", "qoder"]) {
    try {
      const found = execFileSync("which", [name], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch {
      // not on PATH
    }
  }
  return undefined;
}

interface SessionOptions {
  resumeId?: string;
  bridge?: Pick<McpBridgeDeps, "ctx" | "caller"> & { mcpServers?: v2.McpServer[] };
  additionalDirectories?: string[];
  systemPromptAppend?: string;
  onTurnEnd?: () => void;
  onAuthExpired?: () => void;
}

type SDKContentBlock = { type: string; [key: string]: unknown };

interface ActiveQuery {
  query: Query;
  input: Pushable<SDKUserMessage>;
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
  private readonly planToolIds = new Map<string, string>();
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
  private mcpToolUseId: string | undefined;
  private hasStarted = false;
  private pendingRestart = false;
  private lastState: v2.StateUpdate = { state: "idle" };
  private readonly progress = new Map<
    string,
    { executionId?: string; sequence: number; lastOutput: string; finalized: boolean }
  >();
  private readonly mcpDisposers: Array<() => Promise<void>> = [];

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
    this.config = new SessionConfig(
      (options) => this.emitter.send(this.sessionId, { sessionUpdate: "config_option_update", configOptions: options }),
      (process.env.QODER_ACP_PERMISSION_MODE ?? "default") as PermissionMode,
    );
  }

  activeQuery(): Query | undefined {
    return this.active?.query;
  }

  currentState(): v2.StateUpdate {
    return this.lastState;
  }

  configOptions(): v2.SessionConfigOption[] {
    return this.config.options();
  }

  async setConfigOption(params: v2.SetSessionConfigOptionRequest): Promise<v2.SetSessionConfigOptionResponse> {
    const configOptions = await this.config.set(params, this.active?.query);
    if (params.configId === "effort" && this.active) {
      // No runtime effort API: the flag applies at launch, so restart the
      // query on the same conversation once the turn is idle.
      if (this.lastState.state === "running") this.pendingRestart = true;
      else await this.stopQuery();
    }
    return { configOptions };
  }

  private stopQuery(): Promise<void> {
    const run = this.active;
    if (!run) return this.stopping ?? Promise.resolve();
    this.active = undefined;
    run.input.end();
    this.stopping = Promise.resolve()
      .then(() => run.query.close())
      .catch((error) => log("query close failed", error))
      .finally(() => {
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
    const messageId = randomUUID();
    const text = promptText(params.prompt);
    const content: SDKContentBlock[] = [{ type: "text", text }, ...promptImages(params.prompt)];
    this.emitter.send(this.sessionId, {
      sessionUpdate: "user_message",
      messageId,
      content: params.prompt,
    });
    const run = this.ensureQuery();
    this.cancelled = false;
    this.reports.promptStarted(text);
    this.lastState = { state: "running" };
    this.emitter.send(this.sessionId, { sessionUpdate: "state_update", state: "running" });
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
    const stopping = this.stopQuery();
    for (const disposer of this.mcpDisposers.splice(0)) {
      await disposer().catch(() => {});
    }
    await stopping;
  }

  private ensureQuery(): ActiveQuery {
    if (this.active) return this.active;
    const input = pushable<SDKUserMessage>({ objectMode: true });
    const permissionMode = this.config.permissionMode();
    const model = this.config.modelOverride();
    const effort = this.config.currentEffort();
    const { bridge, resumeId, systemPromptAppend } = this.settings;
    const options: Options = {
      auth: qodercliAuth(),
      transport: ProcessTransport.default,
      cwd: this.cwd,
      ...(resumeId || this.hasStarted ? { resume: resumeId ?? this.sessionId } : { sessionId: this.sessionId }),
      permissionMode,
      ...(model ? { model } : {}),
      includePartialMessages: true,
      includeShellProgress: true,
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
      ...(effort ? { extraArgs: { "reasoning-effort": effort } } : {}),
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
    if (bridge) {
      const deps: McpBridgeDeps = {
        ctx: bridge.ctx,
        caller: bridge.caller,
        sessionId: this.sessionId,
        currentToolUseId: () => this.mcpToolUseId,
        disposers: this.mcpDisposers,
      };
      options.mcpServers = convertMcpServers(bridge.mcpServers, deps);
      options.hooks = {
        PreToolUse: [
          {
            matcher: "mcp__.*",
            hooks: [
              async (_input, toolUseID) => {
                this.mcpToolUseId = toolUseID;
                return {};
              },
            ],
          },
        ],
      };
    }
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
    const run = { query: query({ prompt: input, options }), input };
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
        this.config.seed(init.models ?? [], init.models?.find((m) => m.isDefault)?.value, init.permissionMode);
        this.reports.commands(init.commands ?? []);
      })
      .catch((error) => log("initializationResult failed", error));
    void this.runPump(run);
    return run;
  }

  private async runPump(run: ActiveQuery): Promise<void> {
    let failure = "Qoder query ended before completing the turn";
    try {
      for await (const message of run.query) {
        if (this.active !== run) return;
        this.hasStarted = true;
        this.handle(message);
      }
    } catch (error) {
      log("query pump failed", error);
      failure = error instanceof Error ? error.message : String(error);
    }
    if (this.active !== run) return;
    void this.stopQuery();
    if (this.lastState.state === "running") {
      this.closeTurn(
        this.cancelled
          ? { state: "idle", stopReason: "cancelled" }
          : {
              state: "idle",
              stopReason: "error",
              error: { code: this.authExpired || isAuthError(failure) ? AUTH_REQUIRED_CODE : -32603, message: failure },
            },
      );
    }
  }

  private handle(message: SDKMessage): void {
    switch (message.type) {
      case "stream_event": {
        // Child traffic is delivered by its consolidated messages; the ledger
        // only tracks the root conversation's API message ids.
        if (message.parent_tool_use_id) break;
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
        if (message.type === "assistant") this.noteLaunches(message);
        if (message.type === "user") this.noteResults(message);
        const ledger = message.type === "assistant" && !parent ? this.ledger : undefined;
        const updates = mapMessage(
          message,
          this.sessionId,
          this.emitted,
          ledger,
          this.cwd,
          new Set(this.planToolIds.keys()),
        );
        for (const update of updates) {
          if (
            update.sessionUpdate === "tool_call_update" &&
            (update.status === "completed" || update.status === "failed") &&
            typeof update.toolCallId === "string"
          ) {
            const state = this.progress.get(update.toolCallId);
            if (state) state.finalized = true;
          }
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
        break;
      }
      case "tool_progress": {
        const m = message as {
          output?: string;
          execution_id?: string;
          progress_sequence?: number;
        };
        if (typeof m.output !== "string" || m.output.length === 0) break;
        const id = message.tool_use_id;
        const state = this.progress.get(id) ?? { sequence: -1, lastOutput: "", finalized: false };
        this.progress.set(id, state);
        if (state.finalized || m.output === state.lastOutput) break;
        if (m.execution_id !== undefined && m.execution_id !== state.executionId) {
          state.executionId = m.execution_id;
          state.sequence = -1;
        }
        if (m.progress_sequence !== undefined) {
          if (m.progress_sequence <= state.sequence) break;
          state.sequence = m.progress_sequence;
        }
        state.lastOutput = m.output;
        // Shell previews are bounded replacement snapshots; ACP tool_call_update
        // content replaces, which matches. Chunks would double-append on truncation.
        const update: v2.SessionUpdate = {
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          content: [{ type: "content", content: { type: "text", text: m.output } }],
        };
        if (message.parent_tool_use_id) this.subagents.routeChildUpdate(message.parent_tool_use_id, update);
        else this.emitter.send(this.sessionId, update);
        break;
      }
      case "system": {
        if (message.subtype === "task_started") this.subagents.handleTaskStarted(message);
        else if (message.subtype === "task_updated") this.subagents.handleTaskUpdated(message);
        else if (message.subtype === "task_notification") this.subagents.handleTaskNotification(message);
        else if (message.subtype === "available_models_update") {
          this.config.updateModels((message as { models?: ModelInfo[] }).models ?? []);
        } else if (message.subtype === "compact_boundary") {
          this.reports.compaction(message.uuid ?? "compaction");
        } else if (message.subtype === "init") {
          log("session init", message.session_id, message.model);
        }
        break;
      }
      case "result": {
        this.reports.turnEnded(message, this.active?.query, this.config.modelCatalog());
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
          const code = this.authExpired || isAuthError(text) ? AUTH_REQUIRED_CODE : -32603;
          this.closeTurn({ state: "idle", stopReason: "error", error: { code, message: text } });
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
      if (PLAN_TOOLS.has(block.name)) {
        this.planToolIds.set(block.id, block.name);
        this.plans.noteToolUse(block.name, input);
      } else if (block.name === "Agent" || block.name === "Task") {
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
      const planTool = this.planToolIds.get(block.tool_use_id);
      if (planTool) {
        const text = typeof block.content === "string" ? block.content : "";
        try {
          this.plans.noteToolResult(planTool, JSON.parse(text) as unknown);
        } catch {
          // not JSON: nothing to track
        }
        continue;
      }
      const child = this.subagents.childOfLaunch(block.tool_use_id);
      if (!child) continue;
      const text =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .map((b) => {
                  const item = b as Record<string, unknown>;
                  return item.type === "text" && typeof item.text === "string" ? item.text : "";
                })
                .join("")
            : "";
      this.subagents.handleLaunchResult(block.tool_use_id, text, block.is_error === true);
    }
  }

  private closeTurn(state: v2.StateUpdate): void {
    this.lastState = state;
    if (state.state === "idle" && state.stopReason === "cancelled") {
      this.subagents.cancelUnfinished();
    }
    this.emitter.send(this.sessionId, { sessionUpdate: "state_update", ...state });
    this.settings.onTurnEnd?.();
    if (this.pendingRestart) {
      this.pendingRestart = false;
      void this.stopQuery();
    }
    this.startNextPrompt();
  }
}
