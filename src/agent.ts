import { randomUUID } from "node:crypto";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  deleteSession,
  forkSession,
  getSessionInfo,
  listSessions,
  renameSession,
  shutdownDaemon,
} from "@qoder-ai/qoder-agent-sdk";
import { AccountPlane } from "./account.js";
import { qoderAuthMethods } from "./auth.js";
import { AnnouncedChildren, restrictedChild } from "./child-guard.js";
import { SessionConfig } from "./config-options.js";
import { agentInfo } from "./identity.js";
import { discoverPermissionModes, type PermissionModeCatalog } from "./permission-modes.js";
import { replaySession } from "./replay.js";
import { QoderSession } from "./session.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

export function qoderAgentApp(readPermissionModes = discoverPermissionModes) {
  let agent!: QoderAgent;
  let stopping: Promise<void> | undefined;
  async function shutdown(): Promise<void> {
    // Query.close() sends daemon.close_session over the daemon's input stream.
    // Keep that stream open until every session has finished closing.
    await agent?.dispose();
    await shutdownDaemon();
  }

  return Object.assign(
    v2
      .agent({ name: agentInfo.name })
      .onConnect((connection) => {
        if (stopping) return connection.close();
        agent = new QoderAgent(connection.client, readPermissionModes);
      })
      .onRequest(v2.methods.agent.initialize, ({ params }) => agent.initialize(params))
      .onRequest(v2.methods.agent.session.new, ({ params }) => agent.newSession(params))
      .onRequest(v2.methods.agent.session.prompt, ({ params, signal }) => agent.prompt(params, signal))
      .onRequest(v2.methods.agent.session.resume, ({ params }) => agent.resumeSession(params))
      .onRequest(v2.methods.agent.session.fork, ({ params }) => agent.forkSession(params))
      .onRequest(v2.methods.agent.session.delete, ({ params }) => agent.deleteSession(params))
      .onRequest(v2.methods.agent.session.close, ({ params }) => agent.closeSession(params))
      .onRequest(v2.methods.agent.session.setConfigOption, ({ params }) => agent.setConfigOption(params))
      .onRequest(v2.methods.agent.session.list, ({ params }) => agent.listSessions(params))
      .onRequest(v2.methods.agent.session.setTitle, ({ params }) => agent.setTitle(params))
      .onRequest(v2.methods.agent.toolCall.cancel, ({ params }) => agent.cancelToolCall(params))
      .onRequest(v2.methods.agent.session.status, ({ params }) => agent.sessionStatus(params))
      .onRequest(v2.methods.agent.session.options, ({ params }) => agent.sessionOptions(params))
      .onRequest(v2.methods.agent.auth.login, ({ params }) => agent.account.login(params))
      .onRequest(v2.methods.agent.auth.logout, () => agent.account.logout())
      .onRequest(v2.methods.agent.auth.status, () => agent.account.authStatus())
      .onRequest(v2.methods.agent.quota.status, () => agent.account.quotaStatus())
      .onRequest(v2.methods.agent.providers.list, () => agent.account.providersList())
      .onRequest(v2.methods.agent.providers.set, ({ params }) => agent.account.providersSet(params))
      .onRequest(v2.methods.agent.providers.disable, ({ params }) => agent.account.providersDisable(params))
      // T3 may send the v1 method name on a v2 connection; serve the same replay.
      .onRequest("*", (ctx) => {
        const { method, params } = ctx as unknown as { method: string; params: unknown };
        if (method === "session/load") {
          return agent.resumeSession(params as v2.ResumeSessionRequest).then(() => ({}));
        }
        throw RequestError.methodNotFound(`Unknown method: ${method}`);
      })
      .onNotification(v2.methods.agent.session.cancel, ({ params }) => agent.cancel(params.sessionId)),
    { shutdown: () => (stopping ??= shutdown()) },
  );
}

function systemPromptAppend(params: { systemPrompt?: v2.SystemPrompt | null }): string | undefined {
  const prompt = params.systemPrompt;
  if (!prompt) return undefined;
  if (prompt.mode !== "append") {
    throw RequestError.invalidParams(`Unsupported systemPrompt mode: ${prompt.mode}`);
  }
  const text = prompt.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
  return text || undefined;
}

class QoderAgent implements Emitter {
  private readonly sessions = new Map<string, QoderSession>();
  private readonly closingSessions = new Set<Promise<void>>();
  private closing = false;
  private readonly resuming = new Map<string, Promise<v2.ResumeSessionResponse>>();
  private readonly permissionModeRequests = new Map<string, Promise<PermissionModeCatalog | undefined>>();
  private readonly children = new AnnouncedChildren();
  readonly account: AccountPlane;

  constructor(
    private readonly ctx: v2.AgentContext,
    private readonly readPermissionModes: typeof discoverPermissionModes,
  ) {
    this.account = new AccountPlane(() => {
      for (const session of this.sessions.values()) {
        const query = session.activeQuery();
        if (query) return query;
      }
      return undefined;
    }, this.ctx);
  }

  private createSession(
    sessionId: string,
    params: Pick<v2.NewSessionRequest, "cwd" | "mcpServers" | "additionalDirectories" | "systemPrompt">,
    config: SessionConfig,
    resumeId?: string,
  ): QoderSession {
    if (this.closing) throw RequestError.invalidParams("Agent is shutting down");
    return new QoderSession(sessionId, params.cwd, this, this.children, {
      config,
      resumeId,
      mcpServers: params.mcpServers,
      additionalDirectories: params.additionalDirectories,
      systemPromptAppend: systemPromptAppend(params),
      onTurnEnd: () => void this.account.quotaRefresh(),
      onAuthExpired: () => this.account.authExpired(),
    });
  }

  private async setupConfig(cwd: string, entries: v2.InitialSessionConfigOption[] = []): Promise<SessionConfig> {
    let modes = this.permissionModeRequests.get(cwd);
    if (!modes) {
      modes = this.readPermissionModes(cwd).finally(() => this.permissionModeRequests.delete(cwd));
      this.permissionModeRequests.set(cwd, modes);
    }
    const [models, permissionModes] = await Promise.all([this.account.models(), modes]);
    const config = new SessionConfig(models, permissionModes);
    await config.applyInitial(entries);
    return config;
  }

  send(sessionId: string, update: v2.SessionUpdate): void {
    if (this.closing) return;
    void this.ctx
      .notify(v2.methods.client.session.update, { sessionId, update })
      .catch((error) => log("send failed", sessionId, update.sessionUpdate, error));
  }

  requestPermission(params: v2.RequestPermissionRequest, signal?: AbortSignal): Promise<v2.RequestPermissionResponse> {
    return this.ctx.request(v2.methods.client.session.requestPermission, params, {
      cancellationSignal: signal,
    });
  }

  requestElicitation(params: v2.CreateElicitationRequest, signal?: AbortSignal): Promise<v2.CreateElicitationResponse> {
    return this.ctx.request(v2.methods.client.elicitation.create, params, {
      cancellationSignal: signal,
    });
  }

  initialize(params: v2.InitializeRequest): v2.InitializeResponse {
    log("initialize", JSON.stringify(params));
    return {
      protocolVersion: 2,
      info: agentInfo,
      capabilities: {
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
          delete: {},
          fork: {},
          options: {},
          additionalDirectories: {},
          systemPrompt: {},
          title: {},
          status: {},
        },
        auth: { status: {} },
        quota: {},
        providers: {},
      },
      ...(params.capabilities?.auth?.terminal ? { authMethods: qoderAuthMethods() } : {}),
    };
  }

  async newSession(params: v2.NewSessionRequest): Promise<v2.NewSessionResponse> {
    const sessionId = randomUUID();
    const config = await this.setupConfig(params.cwd, params.configOptions ?? []);
    this.sessions.set(sessionId, this.createSession(sessionId, params, config));
    log("session/new", sessionId, params.cwd, "mcp server count:", params.mcpServers?.length ?? 0);
    return { sessionId, configOptions: config.options() };
  }

  async prompt(params: v2.PromptRequest, signal?: AbortSignal): Promise<v2.PromptResponse> {
    const session = this.session(params.sessionId);
    return session.prompt(params, signal);
  }

  setConfigOption(params: v2.SetSessionConfigOptionRequest): Promise<v2.SetSessionConfigOptionResponse> {
    return this.session(params.sessionId).setConfigOption(params);
  }

  async resumeSession(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    restrictedChild(this.children, params.sessionId);
    const pending = this.resuming.get(params.sessionId);
    if (pending) return pending;
    const session = this.sessions.get(params.sessionId);
    if (session) return { configOptions: session.configOptions() };
    const resume = this.restoreSession(params).finally(() => this.resuming.delete(params.sessionId));
    this.resuming.set(params.sessionId, resume);
    return resume;
  }

  private async restoreSession(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    try {
      const info = await getSessionInfo(params.sessionId, { dir: params.cwd });
      if (!info) throw RequestError.invalidParams(`Session not found: ${params.sessionId}`);
      const config = await this.setupConfig(params.cwd, params.configOptions ?? []);
      await this.openWithReplay(this.createSession(params.sessionId, params, config, params.sessionId));
      log("session resumed", params.sessionId);
      return { configOptions: config.options() };
    } catch (error) {
      log("resume failed", error);
      throw error;
    }
  }

  private async openWithReplay(session: QoderSession): Promise<void> {
    const children: string[] = [];
    const updates: Array<{ sessionId: string; update: v2.SessionUpdate }> = [];
    await replaySession({
      sessionId: session.sessionId,
      cwd: session.cwd,
      emitter: { send: (sessionId, update) => updates.push({ sessionId, update }) },
      children: { add: (sessionId) => children.push(sessionId) },
    });
    if (this.closing) throw RequestError.invalidParams("Agent is shutting down");
    this.sessions.set(session.sessionId, session);
    for (const child of children) this.children.add(child, session.sessionId);
    for (const { sessionId, update } of updates) this.send(sessionId, update);
  }

  async forkSession(params: v2.ForkSessionRequest): Promise<v2.ForkSessionResponse> {
    restrictedChild(this.children, params.sessionId);
    const config = await this.setupConfig(params.cwd, params.configOptions ?? []);
    const result = await forkSession(params.sessionId, { dir: params.cwd });
    await this.openWithReplay(this.createSession(result.sessionId, params, config, result.sessionId));
    return { sessionId: result.sessionId, configOptions: config.options() };
  }

  async deleteSession(params: v2.DeleteSessionRequest): Promise<Record<string, never>> {
    const wasOpen = this.sessions.has(params.sessionId);
    await this.disposeSession(params.sessionId);
    const info = await getSessionInfo(params.sessionId);
    // A session opened for model discovery is only stored after its first prompt.
    if (wasOpen && !info) return {};
    await deleteSession(params.sessionId, info?.cwd ? { dir: info.cwd } : undefined);
    return {};
  }

  async listSessions(params: v2.ListSessionsRequest): Promise<v2.ListSessionsResponse> {
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) || 0 : 0;
    const limit = 50;
    const infos = await listSessions({
      ...(params.cwd ? { dir: params.cwd } : {}),
      limit: limit + 1,
      offset,
    });
    const page = infos.slice(0, limit);
    return {
      sessions: page.map((info) => {
        const additionalDirectories = this.sessions.get(info.sessionId)?.additionalDirectories;
        return {
          sessionId: info.sessionId,
          cwd: info.cwd ?? params.cwd ?? "",
          title: info.customTitle ?? info.summary ?? null,
          updatedAt: new Date(info.lastModified).toISOString(),
          ...(additionalDirectories?.length ? { additionalDirectories } : {}),
        };
      }),
      ...(infos.length > limit ? { nextCursor: String(offset + limit) } : {}),
    };
  }

  async setTitle(params: v2.SetSessionTitleRequest): Promise<v2.SetSessionTitleResponse> {
    restrictedChild(this.children, params.sessionId);
    const cwd = this.sessions.get(params.sessionId)?.cwd ?? (await getSessionInfo(params.sessionId))?.cwd;
    await renameSession(params.sessionId, params.title, cwd ? { dir: cwd } : undefined);
    this.send(params.sessionId, { sessionUpdate: "session_info_update", title: params.title });
    return { title: params.title };
  }

  async sessionStatus(params: v2.SessionStatusRequest): Promise<v2.SessionStatusResponse> {
    const session = this.sessions.get(params.sessionId);
    if (session) return { status: "open", state: session.currentState() };
    const info = await getSessionInfo(params.sessionId);
    if (!info) throw RequestError.invalidParams(`Session not found: ${params.sessionId}`);
    return { status: "saved" };
  }

  async sessionOptions(params: v2.SessionOptionsRequest): Promise<v2.SessionOptionsResponse> {
    if (params.sessionId != null) {
      const session = this.sessions.get(params.sessionId);
      if (session) return { configOptions: session.configOptions() };
      const info = await getSessionInfo(params.sessionId, { dir: params.cwd });
      if (!info) throw RequestError.sessionNotFound(params.sessionId);
    }
    return { configOptions: (await this.setupConfig(params.cwd)).options() };
  }

  async closeSession(params: { sessionId: string }): Promise<Record<string, never>> {
    await this.disposeSession(params.sessionId);
    return {};
  }

  private async disposeSession(sessionId: string): Promise<void> {
    restrictedChild(this.children, sessionId);
    await this.resuming.get(sessionId)?.catch(() => {});
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.children.rootClosed(sessionId);
    // A disconnect can race session/close after the session leaves the map.
    const closing = session.dispose();
    this.closingSessions.add(closing);
    try {
      await closing;
    } finally {
      this.closingSessions.delete(closing);
    }
  }

  async dispose(): Promise<void> {
    this.closing = true;
    const pending = [...this.closingSessions, this.account.close()];
    for (const session of this.sessions.values()) pending.push(session.dispose());
    this.sessions.clear();
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === "rejected") log("session cleanup failed", result.reason);
    }
  }

  cancel(sessionId: string): void {
    const child = this.children.childOf(sessionId);
    if (child) {
      const session = this.sessions.get(child.rootSessionId);
      void session?.cancelChild(sessionId);
      return;
    }
    void this.sessions.get(sessionId)?.cancel();
  }

  cancelToolCall(params: v2.CancelToolCallRequest): v2.CancelToolCallResponse {
    return this.session(params.sessionId).cancelToolCall(params.toolCallId);
  }

  private session(sessionId: string): QoderSession {
    restrictedChild(this.children, sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) throw RequestError.invalidParams(`Unknown session: ${sessionId}`);
    return session;
  }
}
