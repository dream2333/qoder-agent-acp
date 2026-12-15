/**
 * Scenario harness: drives the real agent app over an in-process ACP v2
 * connection while a scripted query replaces the Qoder SDK. Records every
 * outbound notification/request for golden snapshots.
 */
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelInfo } from "@qoder-ai/qoder-agent-sdk";
import { pushable } from "it-pushable";
import { qoderAgentApp } from "../agent.js";
import type { PermissionModeCatalog } from "../permission-modes.js";

export const permissionModes: PermissionModeCatalog = {
  currentMode: "default",
  options: [
    { value: "default", name: "Default", description: "Prompts for approval" },
    { value: "acceptEdits", name: "Accept Edits", description: "Auto-approves edit tools" },
    { value: "auto", name: "Auto", description: "Auto-approves via the safety classifier" },
    { value: "dontAsk", name: "Don't Ask", description: "Refuses instead of prompting" },
    { value: "bypassPermissions", name: "Bypass Permissions", description: "Auto-approves all tools" },
  ],
};

export const mockedPermissionDiscovery = () => Promise.resolve(permissionModes);

export interface ScriptContext {
  sessionId: string;
  options: Record<string, unknown>;
  emit(message: Record<string, unknown>): void;
  canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    toolUseID: string,
    extra?: Record<string, unknown>,
  ): Promise<unknown>;
  /** Resolves when the adapter calls interrupt(). */
  interrupted: Promise<void>;
  /** Resolves with the first task id passed to stopTask(). */
  stopped: Promise<string>;
  /** Resolves when the nth user prompt (1-based) reaches the SDK input. */
  promptReceived(n: number): Promise<void>;
  /** Calls the registered onElicitation like the CLI does. */
  elicit(request: Record<string, unknown>): Promise<unknown>;
  stopTaskCalls: string[];
  /** User messages as they reach the SDK input, in order. */
  promptMessages: Array<Record<string, unknown>>;
}

export type Script = (ctx: ScriptContext) => Promise<void>;

let currentScript: Script | undefined;
export function setScript(script: Script | undefined): void {
  currentScript = script;
}

let titleGenerator: ((description: string) => Promise<string>) | undefined;
export function setTitleGenerator(generator?: typeof titleGenerator): void {
  titleGenerator = generator;
}

export const models: ModelInfo[] = [
  {
    value: "model-a",
    displayName: "Model A",
    description: "first",
    isDefault: true,
    maxInputTokens: 200000,
    efforts: ["low", "high"],
    defaultEffort: "low",
  },
  { value: "model-b", displayName: "Model B", description: "second", maxInputTokens: 100000 },
];

/** The vi.mock replacement for the SDK's query(). */
export function mockedQuery(
  params: {
    prompt: AsyncIterable<Record<string, unknown>>;
    options?: Record<string, unknown>;
  },
  catalog = models,
): AsyncGenerator<Record<string, unknown>> & {
  interrupt(): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  close(): Promise<void>;
  initializationResult(): Promise<Record<string, unknown>>;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  accountInfo(): Promise<Record<string, unknown>>;
  getUsageInfo(): Promise<Record<string, unknown> | null>;
  listByokConfigs(): Promise<Array<Record<string, unknown>>>;
  updateByokConfig(input: unknown): Promise<void>;
  deleteByokConfig(target: unknown): Promise<void>;
} {
  const out = pushable<Record<string, unknown>>({ objectMode: true });
  const options = params.options ?? {};
  let resolveInterrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => (resolveInterrupt = resolve));
  let resolveStopped!: (taskId: string) => void;
  const stopped = new Promise<string>((resolve) => (resolveStopped = resolve));
  const promptWaiters: Array<() => void> = [];
  let promptCount = 0;
  const stopTaskCalls: string[] = [];
  const promptMessages: Array<Record<string, unknown>> = [];

  void (async () => {
    for await (const message of params.prompt) {
      promptMessages.push(message);
      promptCount++;
      const waiter = promptWaiters.shift();
      if (waiter) waiter();
    }
  })();

  const ctx: ScriptContext = {
    sessionId: (options.sessionId as string) ?? "",
    options,
    emit: (message) => out.push(message),
    canUseTool: (toolName, input, toolUseID, extra) => {
      const fn = options.canUseTool as
        | ((n: string, i: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>)
        | undefined;
      if (!fn) throw new Error("no canUseTool registered");
      return fn(toolName, input, { toolUseID, signal: new AbortController().signal, ...extra });
    },
    interrupted,
    stopped,
    elicit: (request) => {
      const fn = options.onElicitation as
        | ((r: Record<string, unknown>, o: { signal: AbortSignal }) => Promise<unknown>)
        | undefined;
      if (!fn) throw new Error("no onElicitation registered");
      return fn(request, { signal: new AbortController().signal });
    },
    promptReceived: (n) =>
      new Promise<void>((resolve) => {
        if (promptCount >= n) resolve();
        else {
          const check = () => {
            if (promptCount >= n) resolve();
            else promptWaiters.push(check);
          };
          promptWaiters.push(check);
        }
      }),
    stopTaskCalls,
    promptMessages,
  };

  void (async () => {
    try {
      if (currentScript) await currentScript(ctx);
    } catch (error) {
      out.push({
        type: "result",
        subtype: "error_during_execution",
        errors: [String(error)],
        uuid: "script-error",
        session_id: ctx.sessionId,
      });
    } finally {
      out.end();
    }
  })();

  const generator = out[Symbol.asyncIterator]() as AsyncGenerator<Record<string, unknown>>;
  return Object.assign(generator, {
    [Symbol.asyncIterator]: () => generator,
    interrupt: () => {
      resolveInterrupt();
      return Promise.resolve();
    },
    stopTask: (taskId: string) => {
      stopTaskCalls.push(taskId);
      resolveStopped(taskId);
      return Promise.resolve();
    },
    close: () => {
      out.end();
      return Promise.resolve();
    },
    initializationResult: () =>
      Promise.resolve({
        models: catalog,
        permissionMode: options.permissionMode ?? "default",
        commands: [],
        agents: [],
        account: {},
      }),
    setModel: (model?: string) => {
      modelCalls.push(model ?? "");
      return Promise.resolve();
    },
    setPermissionMode: (mode: string) => {
      modeCalls.push(mode);
      return Promise.resolve();
    },
    accountInfo: () => Promise.resolve(account.info),
    getUsageInfo: () => Promise.resolve(account.usage),
    listByokConfigs: () => Promise.resolve(account.configs),
    updateByokConfig: (input: unknown) => {
      account.updates.push(input);
      return Promise.resolve();
    },
    deleteByokConfig: (target: unknown) => {
      account.deletes.push(target);
      return Promise.resolve();
    },
    generateSessionTitle: (description: string) => titleGenerator?.(description) ?? Promise.resolve("Fixture title"),
  }) as ReturnType<typeof mockedQuery>;
}

export const modelCalls: string[] = [];
export const modeCalls: string[] = [];

// --- account-plane fixtures ---------------------------------------------------

export const account = {
  info: { name: "Fixture User", email: "fixture@example.com", subscriptionType: "pro" } as Record<string, unknown>,
  usage: null as Record<string, unknown> | null,
  configs: [] as Array<Record<string, unknown>>,
  updates: [] as unknown[],
  deletes: [] as unknown[],
  renames: [] as Array<{ sessionId: string; title: string }>,
};

export function mockedStartDaemon() {
  return Promise.resolve({
    state: "ready",
    stop: () => Promise.resolve(),
    getModels: () => Promise.resolve(models),
    listSessions: () => Promise.resolve([]),
    accountInfo: () => Promise.resolve(account.info),
    getUsageInfo: () => Promise.resolve(account.usage),
    listByokConfigs: () => Promise.resolve(account.configs),
    updateByokConfig: (input: unknown) => {
      account.updates.push(input);
      return Promise.resolve();
    },
    deleteByokConfig: (target: unknown) => {
      account.deletes.push(target);
      return Promise.resolve();
    },
  });
}

export function mockedRenameSession(sessionId: string, title: string) {
  account.renames.push({ sessionId, title });
  return Promise.resolve();
}

// --- transcript fixtures for resume/replay -----------------------------------

export const transcript = {
  info: undefined as { sessionId: string; cwd?: string } | undefined,
  messages: [] as Record<string, unknown>[],
  subagents: [] as Array<{ agentId: string; messages: Record<string, unknown>[] }>,
};

export function mockedGetSessionInfo(sessionId: string) {
  return Promise.resolve(
    transcript.info && transcript.info.sessionId === sessionId
      ? { sessionId, summary: "fixture", lastModified: 1, cwd: transcript.info.cwd }
      : undefined,
  );
}
export const sessionList = { infos: [] as Array<Record<string, unknown>> };
export function mockedListSessions() {
  return Promise.resolve(sessionList.infos);
}
export function mockedGetSessionMessages() {
  return Promise.resolve(transcript.messages);
}
export function mockedListSubagents() {
  return Promise.resolve(transcript.subagents.map((s) => s.agentId));
}
export function mockedGetSubagentMessages(_sessionId: string, agentId: string) {
  return Promise.resolve(transcript.subagents.find((s) => s.agentId === agentId)?.messages ?? []);
}

// --- message factories -------------------------------------------------------

export const msg = {
  assistantText: (uuid: string, text: string, parent: string | null = null) => ({
    type: "assistant",
    uuid,
    session_id: "s",
    parent_tool_use_id: parent,
    message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "text", text }] },
  }),
  thinking: (uuid: string, text: string, parent: string | null = null) => ({
    type: "assistant",
    uuid,
    session_id: "s",
    parent_tool_use_id: parent,
    message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "thinking", thinking: text }] },
  }),
  toolUse: (uuid: string, id: string, name: string, input: Record<string, unknown>, parent: string | null = null) => ({
    type: "assistant",
    uuid,
    session_id: "s",
    parent_tool_use_id: parent,
    message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  }),
  toolResult: (uuid: string, toolUseId: string, content: string, parent: string | null = null, isError = false) => ({
    type: "user",
    uuid,
    session_id: "s",
    parent_tool_use_id: parent,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }],
    },
  }),
  taskStarted: (taskId: string, toolUseId: string, description: string, prompt: string) => ({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: toolUseId,
    description,
    subagent_type: "Explore",
    prompt,
    uuid: `ts-${taskId}`,
    session_id: "s",
  }),
  taskNotification: (taskId: string, status: "completed" | "failed" | "stopped") => ({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status,
    summary: "",
    uuid: `tn-${taskId}`,
    session_id: "s",
  }),
  result: (uuid = "r1") => ({
    type: "result",
    subtype: "success",
    uuid,
    session_id: "s",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    total_cost_usd: 0,
    total_credits: 3,
    usage: { input_tokens: 100, output_tokens: 50, context_usage_ratio: 0.02 },
    modelUsage: { "model-a": { contextWindow: 0 } },
    permission_denials: [],
  }),
  stream: (uuid: string, event: Record<string, unknown>) => ({
    type: "stream_event",
    uuid,
    session_id: "s",
    parent_tool_use_id: null,
    event,
  }),
  toolProgress: (
    toolUseId: string,
    output: string,
    opts: { execution?: string; seq?: number; parent?: string | null; phase?: "running" | "ended" } = {},
  ) => ({
    type: "tool_progress",
    uuid: `tp-${toolUseId}-${opts.seq ?? output.length}`,
    session_id: "s",
    tool_use_id: toolUseId,
    tool_name: "Bash",
    parent_tool_use_id: opts.parent ?? null,
    elapsed_time_seconds: 1,
    execution_id: opts.execution ?? "exec-1",
    progress_sequence: opts.seq ?? 1,
    phase: opts.phase,
    output,
  }),
};

// --- runner ------------------------------------------------------------------

export interface RunOptions {
  script?: Script;
  capabilities?: v2.InitializeRequest["capabilities"];
  /** Permission option the fake client selects. */
  permission?: "allow-once" | "allow-always" | "deny";
  /** Extra actions after the first prompt was inserted. */
  afterPrompt?: (ctx: v2.ClientContext, sessionId: string) => Promise<void>;
  /** Wait for the root idle of turn n (default 1). */
  turns?: number;
  prompts?: Array<{ text: string; idempotencyKey?: string }>;
  /** Content blocks for the first prompt, overriding prompts[0].text. */
  promptBlocks?: Array<Record<string, unknown>>;
  /** Sent on session/new. */
  additionalDirectories?: string[];
  mcpServers?: v2.McpServer[];
  /** Sent on session/new. */
  systemPrompt?: { mode: string; content: Array<Record<string, unknown>> };
  /** Skip prompting; run afterPrompt right after session/new and return. */
  skipPrompt?: boolean;
  /** Observes every session/update as it is recorded. */
  onUpdate?: (params: { sessionId: string; update: Record<string, unknown> }) => void;
  /** Resume this session instead of creating a new one and prompting. */
  resume?: { sessionId: string };
}

export async function runScenario(options: RunOptions): Promise<string> {
  setScript(options.script);
  const recorded: Array<Record<string, unknown>> = [];
  let idleCount = 0;
  let resolveIdle!: () => void;
  const wantedIdles = options.turns ?? 1;
  const allIdle = new Promise<void>((resolve) => (resolveIdle = resolve));
  let rootSessionId = "";

  const clientApp = v2
    .client()
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      recorded.push({ method: "session/update", params });
      if (options.onUpdate) {
        options.onUpdate(params as { sessionId: string; update: Record<string, unknown> });
      }
      const update = params.update as { sessionUpdate?: string; state?: string };
      if (params.sessionId === rootSessionId && update.sessionUpdate === "state_update" && update.state === "idle") {
        idleCount++;
        if (idleCount >= wantedIdles) resolveIdle();
      }
    })
    .onNotification(v2.methods.client.quota.statusUpdate, ({ params }) => {
      recorded.push({ method: "quota/status_update", params });
    })
    .onNotification(v2.methods.client.auth.statusUpdate, ({ params }) => {
      recorded.push({ method: "auth/status_update", params });
    })
    .onRequest(v2.methods.client.session.requestPermission, ({ params }) => {
      recorded.push({ method: "session/request_permission", params });
      const optionId =
        options.permission === "deny" ? "deny" : options.permission === "allow-always" ? "allow-always" : "allow-once";
      return { outcome: { outcome: "selected" as const, optionId } };
    })
    .onRequest(v2.methods.client.elicitation.create, ({ params }) => {
      recorded.push({ method: "elicitation/create", params });
      return { action: "accept" as const, content: { q0: "yes" } };
    });

  const connection = clientApp.connect(qoderAgentApp(mockedPermissionDiscovery));
  const ctx = connection.agent;
  try {
    await ctx.request(v2.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "harness", version: "0.0.0" },
      capabilities: options.capabilities ?? {},
    });
    const created = await ctx.request(v2.methods.agent.session.new, {
      cwd: "/tmp/harness",
      mcpServers: options.mcpServers ?? [],
      ...(options.additionalDirectories ? { additionalDirectories: options.additionalDirectories } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt as v2.SystemPrompt } : {}),
    });
    rootSessionId = created.sessionId;
    if (options.skipPrompt) {
      if (options.afterPrompt) await options.afterPrompt(ctx, rootSessionId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return normalize(recorded, rootSessionId);
    }
    if (options.resume) {
      rootSessionId = options.resume.sessionId;
      await ctx.request(v2.methods.agent.session.resume, {
        sessionId: options.resume.sessionId,
        replayFrom: { type: "start" },
        cwd: "/tmp/harness",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return normalize(recorded, rootSessionId);
    }
    const [first = { text: "test prompt" }, ...remaining] = options.prompts ?? [];
    await ctx.request(v2.methods.agent.session.prompt, {
      sessionId: rootSessionId,
      prompt: (options.promptBlocks ?? [{ type: "text", text: first.text }]) as v2.ContentBlock[],
      ...(first.idempotencyKey ? { idempotencyKey: first.idempotencyKey } : {}),
    });
    if (options.afterPrompt) await options.afterPrompt(ctx, rootSessionId);
    for (const prompt of remaining) {
      await ctx.request(v2.methods.agent.session.prompt, {
        sessionId: rootSessionId,
        prompt: [{ type: "text", text: prompt.text }],
        ...(prompt.idempotencyKey ? { idempotencyKey: prompt.idempotencyKey } : {}),
      });
    }
    await Promise.race([
      allIdle,
      new Promise((_, reject) => setTimeout(() => reject(new Error("scenario timeout")), 10_000)),
    ]);
    // Let trailing notifications (reply messages after idle ordering) settle.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    connection.close();
    setScript(undefined);
  }
  return normalize(recorded, rootSessionId);
}

/** Replace random UUIDs with stable tokens, by first appearance. */
function normalize(recorded: Array<Record<string, unknown>>, rootSessionId: string): string {
  const tokens = new Map<string, string>();
  tokens.set(rootSessionId, "$ROOT");
  let childCount = 0;
  let idCount = 0;
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const lines = recorded.map((entry) => {
    const update = (entry.params as { update?: { sessionUpdate?: string; sessionId?: string } })?.update;
    if (update?.sessionUpdate === "subagent_update" && update.sessionId && !tokens.has(update.sessionId)) {
      tokens.set(update.sessionId, `$CHILD${++childCount}`);
    }
    return JSON.stringify(entry).replace(uuidRe, (match) => {
      let token = tokens.get(match);
      if (!token) {
        token = `$ID${++idCount}`;
        tokens.set(match, token);
      }
      return token;
    });
  });
  return lines.join("\n") + "\n";
}
