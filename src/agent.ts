import { randomUUID } from "node:crypto";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import { McpOverAcpCaller } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  deleteSession,
  forkSession,
  getSessionInfo,
  listSessions,
} from "@qoder-ai/qoder-agent-sdk";
import { qoderAuthMethods } from "./auth.js";
import { AnnouncedChildren, restrictedChild } from "./child-guard.js";
import { replaySession } from "./replay.js";
import { QoderSession } from "./session.js";
import { log, type Emitter } from "./utils.js";

export function qoderAgentApp(): v2.AgentApp {
  let agent!: QoderAgent;
  const caller = new McpOverAcpCaller({ clientInfo: { name: "qoder-agent-acp", version: "0.1.0" } });
  return v2
    .agent({ name: "qoder-agent-acp" })
    .onConnect((connection) => {
      agent = new QoderAgent(connection.client, caller);
    })
    .onNotification(v2.methods.agent.mcp.message, caller.handleNotification)
    .onRequest(v2.methods.agent.initialize, ({ params }) => agent.initialize(params))
    .onRequest(v2.methods.agent.session.new, ({ params }) => agent.newSession(params))
    .onRequest(v2.methods.agent.session.prompt, ({ params, signal }) =>
      agent.prompt(params, signal),
    )
    .onRequest(v2.methods.agent.session.resume, ({ params }) => agent.resumeSession(params))
    .onRequest(v2.methods.agent.session.fork, ({ params }) => agent.forkSession(params))
    .onRequest(v2.methods.agent.session.delete, ({ params }) => agent.deleteSession(params))
    .onRequest(v2.methods.agent.session.close, ({ params }) => agent.closeSession(params))
    .onRequest(v2.methods.agent.session.setConfigOption, ({ params }) =>
      agent.setConfigOption(params),
    )
    .onRequest(v2.methods.agent.session.list, ({ params }) => agent.listSessions(params))
    // T3 may send the v1 method name on a v2 connection; serve the same replay.
    .onRequest("*", (ctx) => {
      const { method, params } = ctx as unknown as { method: string; params: unknown };
      if (method === "session/load") {
        return agent
          .resumeSession(params as v2.ResumeSessionRequest)
          .then(() => ({}));
      }
      throw RequestError.methodNotFound(`Unknown method: ${method}`);
    })
    .onNotification(v2.methods.agent.session.cancel, ({ params }) => agent.cancel(params.sessionId));
}

class QoderAgent implements Emitter {
  private readonly sessions = new Map<string, QoderSession>();
  private readonly children = new AnnouncedChildren();

  constructor(
    private readonly ctx: v2.AgentContext,
    private readonly caller: McpOverAcpCaller,
  ) {}

  send(sessionId: string, update: v2.SessionUpdate): void {
    void this.ctx
      .notify(v2.methods.client.session.update, { sessionId, update })
      .catch((error) => log("send failed", sessionId, update.sessionUpdate, error));
  }

  requestPermission(
    params: v2.RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<v2.RequestPermissionResponse> {
    return this.ctx.request(v2.methods.client.session.requestPermission, params, {
      cancellationSignal: signal,
    });
  }

  requestElicitation(
    params: v2.CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<v2.CreateElicitationResponse> {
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
        },
      },
      authMethods: qoderAuthMethods(),
    };
  }

  newSession(params: v2.NewSessionRequest): v2.NewSessionResponse {
    const sessionId = randomUUID();
    this.sessions.set(
      sessionId,
      new QoderSession(sessionId, params.cwd, this, this.children, undefined, {
        mcpServers: params.mcpServers,
        ctx: this.ctx,
        caller: this.caller,
      }, params.additionalDirectories),
    );
    log("session/new", sessionId, params.cwd, "mcpServers:", JSON.stringify(params.mcpServers ?? []));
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
    try {
      restrictedChild(this.children, params.sessionId);
      const info = await getSessionInfo(params.sessionId, { dir: params.cwd });
      if (!info) throw RequestError.invalidParams(`Session not found: ${params.sessionId}`);
      const existing = this.sessions.get(params.sessionId);
      if (existing) return {};
      const session = new QoderSession(params.sessionId, params.cwd, this, this.children, params.sessionId, {
        mcpServers: params.mcpServers,
        ctx: this.ctx,
        caller: this.caller,
      }, params.additionalDirectories);
      this.sessions.set(params.sessionId, session);
      await replaySession({
        sessionId: params.sessionId,
        cwd: params.cwd,
        emitter: this,
        children: this.children,
      });
      log("session resumed", params.sessionId);
      return {};
    } catch (error) {
      log("resume failed", error);
      throw error;
    }
  }

  async forkSession(params: v2.ForkSessionRequest): Promise<v2.ForkSessionResponse> {
    restrictedChild(this.children, params.sessionId);
    const result = await forkSession(params.sessionId, { dir: params.cwd });
    const session = new QoderSession(result.sessionId, params.cwd, this, this.children, result.sessionId, {
      mcpServers: params.mcpServers,
      ctx: this.ctx,
      caller: this.caller,
    }, params.additionalDirectories);
    this.sessions.set(result.sessionId, session);
    await replaySession({
      sessionId: result.sessionId,
      cwd: params.cwd,
      emitter: this,
      children: this.children,
    });
    return { sessionId: result.sessionId };
  }

  async deleteSession(params: v2.DeleteSessionRequest): Promise<Record<string, never>> {
    restrictedChild(this.children, params.sessionId);
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.sessions.delete(params.sessionId);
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
      })),
      ...(infos.length > limit ? { nextCursor: String(offset + limit) } : {}),
    };
  }

  closeSession(params: { sessionId: string }): Record<string, never> {
    restrictedChild(this.children, params.sessionId);
    const session = this.sessions.get(params.sessionId);
    if (session) {
      this.sessions.delete(params.sessionId);
      this.children.rootClosed(params.sessionId);
      void session.dispose();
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

  private session(sessionId: string): QoderSession {
    restrictedChild(this.children, sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) throw RequestError.invalidParams(`Unknown session: ${sessionId}`);
    return session;
  }
}