import { randomUUID } from "node:crypto";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import { McpOverAcpCaller } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { deleteSession, forkSession, getSessionInfo, listSessions, renameSession } from "@qoder-ai/qoder-agent-sdk";
import { AccountPlane } from "./account.js";
import { qoderAuthMethods } from "./auth.js";
import { AnnouncedChildren, restrictedChild } from "./child-guard.js";
import { SessionConfig } from "./config-options.js";
import { replaySession } from "./replay.js";
import { QoderSession } from "./session.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

export function qoderAgentApp(): v2.AgentApp {
  let agent!: QoderAgent;
  const caller = new McpOverAcpCaller({ clientInfo: { name: "qoder-agent-acp", version: "0.1.0" } });
  return (
    v2
      .agent({ name: "qoder-agent-acp" })
      .onConnect((connection) => {
        agent = new QoderAgent(connection.client, caller);
      })
      .onNotification(v2.methods.agent.mcp.message, caller.handleNotification)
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
      .onRequest(v2.methods.agent.auth.login, ({ params }) => agent.accountLogin(params))
      .onRequest(v2.methods.agent.auth.logout, () => agent.accountLogout())
      .onRequest(v2.methods.agent.auth.status, () => agent.accountStatus())
      .onRequest(v2.methods.agent.quota.status, () => agent.quotaStatus())
      .onRequest(v2.methods.agent.providers.list, () => agent.providersList())
      .onRequest(v2.methods.agent.providers.set, ({ params }) => agent.providersSet(params))
      .onRequest(v2.methods.agent.providers.disable, ({ params }) => agent.providersDisable(params))
      // T3 may send the v1 method name on a v2 connection; serve the same replay.
      .onRequest("*", (ctx) => {
        const { method, params } = ctx as unknown as { method: string; params: unknown };
        if (method === "session/load") {
          return agent.resumeSession(params as v2.ResumeSessionRequest).then(() => ({}));
        }
        throw RequestError.methodNotFound(`Unknown method: ${method}`);
      })
      .onNotification(v2.methods.agent.session.cancel, ({ params }) => agent.cancel(params.sessionId))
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
  private readonly resuming = new Map<string, Promise<v2.ResumeSessionResponse>>();
  private readonly children = new AnnouncedChildren();
  private readonly sessionDirs = new Map<string, string[]>();
  private readonly account: AccountPlane;

  constructor(
    private readonly ctx: v2.AgentContext,
    private readonly caller: McpOverAcpCaller,
  ) {
    this.account = new AccountPlane(
      () => {
        for (const session of this.sessions.values()) {
          const query = session.activeQuery();
          if (query) return query;
        }
        return undefined;
      },
      (method, params) => {
        void this.ctx.notify(method as never, params as never).catch((error) => log("notify failed", method, error));
      },
    );
  }

  private extras(params: { systemPrompt?: v2.SystemPrompt | null }) {
    return {
      systemPromptAppend: systemPromptAppend(params),
      onTurnEnd: () => void this.account.quotaRefresh(),
      onAuthExpired: () => this.account.authExpired(),
    };
  }

  send(sessionId: string, update: v2.SessionUpdate): void {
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
      info: { name: "qoder-agent-acp", version: "0.1.0" },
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
      authMethods: qoderAuthMethods(),
    };
  }

  newSession(params: v2.NewSessionRequest): v2.NewSessionResponse {
    const sessionId = randomUUID();
    this.sessions.set(
      sessionId,
      new QoderSession(
        sessionId,
        params.cwd,
        this,
        this.children,
        undefined,
        {
          mcpServers: params.mcpServers,
          ctx: this.ctx,
          caller: this.caller,
        },
        params.additionalDirectories,
        this.extras(params),
      ),
    );
    if (params.additionalDirectories?.length) this.sessionDirs.set(sessionId, [...params.additionalDirectories]);
    log("session/new", sessionId, params.cwd, "mcp server count:", params.mcpServers?.length ?? 0);
    return { sessionId };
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
    if (this.sessions.has(params.sessionId)) return {};
    const resume = this.restoreSession(params).finally(() => this.resuming.delete(params.sessionId));
    this.resuming.set(params.sessionId, resume);
    return resume;
  }

  private async restoreSession(params: v2.ResumeSessionRequest): Promise<v2.ResumeSessionResponse> {
    try {
      const info = await getSessionInfo(params.sessionId, { dir: params.cwd });
      if (!info) throw RequestError.invalidParams(`Session not found: ${params.sessionId}`);
      const session = new QoderSession(
        params.sessionId,
        params.cwd,
        this,
        this.children,
        params.sessionId,
        {
          mcpServers: params.mcpServers,
          ctx: this.ctx,
          caller: this.caller,
        },
        params.additionalDirectories,
        this.extras(params),
      );
      await this.openWithReplay(session, params.additionalDirectories);
      log("session resumed", params.sessionId);
      return {};
    } catch (error) {
      log("resume failed", error);
      throw error;
    }
  }

  private async openWithReplay(session: QoderSession, additionalDirectories?: string[]): Promise<void> {
    const children: string[] = [];
    const updates: Array<{ sessionId: string; update: v2.SessionUpdate }> = [];
    await replaySession({
      sessionId: session.sessionId,
      cwd: session.cwd,
      emitter: { send: (sessionId, update) => updates.push({ sessionId, update }) },
      children: { add: (sessionId) => children.push(sessionId) },
    });
    this.sessions.set(session.sessionId, session);
    if (additionalDirectories?.length) this.sessionDirs.set(session.sessionId, [...additionalDirectories]);
    for (const child of children) this.children.add(child, session.sessionId);
    for (const { sessionId, update } of updates) this.send(sessionId, update);
  }

  async forkSession(params: v2.ForkSessionRequest): Promise<v2.ForkSessionResponse> {
    restrictedChild(this.children, params.sessionId);
    const result = await forkSession(params.sessionId, { dir: params.cwd });
    const session = new QoderSession(
      result.sessionId,
      params.cwd,
      this,
      this.children,
      result.sessionId,
      {
        mcpServers: params.mcpServers,
        ctx: this.ctx,
        caller: this.caller,
      },
      params.additionalDirectories,
      this.extras(params),
    );
    await this.openWithReplay(session, params.additionalDirectories);
    return { sessionId: result.sessionId };
  }

  async deleteSession(params: v2.DeleteSessionRequest): Promise<Record<string, never>> {
    restrictedChild(this.children, params.sessionId);
    await this.resuming.get(params.sessionId)?.catch(() => {});
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.sessions.delete(params.sessionId);
      this.sessionDirs.delete(params.sessionId);
      this.children.rootClosed(params.sessionId);
      await session.dispose();
    }
    const info = await getSessionInfo(params.sessionId);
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
      sessions: page.map((info) => ({
        sessionId: info.sessionId,
        cwd: info.cwd ?? params.cwd ?? "",
        title: info.customTitle ?? info.summary ?? null,
        updatedAt: new Date(info.lastModified).toISOString(),
        ...(this.sessionDirs.has(info.sessionId)
          ? { additionalDirectories: this.sessionDirs.get(info.sessionId) }
          : {}),
      })),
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

  sessionOptions(params: v2.SessionOptionsRequest): v2.SessionOptionsResponse {
    for (const session of this.sessions.values()) {
      if (session.cwd === params.cwd) return { configOptions: session.configOptions() };
    }
    // No live session for this cwd: only the static permission-mode option is known.
    return { configOptions: new SessionConfig(() => {}).options() };
  }

  accountLogin(params: v2.LoginAuthRequest): v2.LoginAuthResponse {
    return this.account.login(params);
  }

  accountLogout(): v2.LogoutAuthResponse {
    return this.account.logout();
  }

  accountStatus(): Promise<v2.AuthStatusResponse> {
    return this.account.authStatus();
  }

  quotaStatus(): Promise<v2.QuotaStatusResponse> {
    return this.account.quotaStatus();
  }

  providersList(): Promise<v2.ListProvidersResponse> {
    return this.account.providersList();
  }

  providersSet(params: v2.SetProviderRequest): Promise<v2.SetProviderResponse> {
    return this.account.providersSet(params);
  }

  providersDisable(params: v2.DisableProviderRequest): Promise<v2.DisableProviderResponse> {
    return this.account.providersDisable(params);
  }

  async closeSession(params: { sessionId: string }): Promise<Record<string, never>> {
    restrictedChild(this.children, params.sessionId);
    await this.resuming.get(params.sessionId)?.catch(() => {});
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.sessions.delete(params.sessionId);
      this.sessionDirs.delete(params.sessionId);
      this.children.rootClosed(params.sessionId);
      await session.dispose();
    }
    return {};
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
