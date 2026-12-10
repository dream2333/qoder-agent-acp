import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  McpOverAcpCaller,
  type HasConnectionContext,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { McpServerConfig } from "@qoder-ai/qoder-agent-sdk";
import { log } from "./utils.js";

export interface McpBridgeDeps {
  ctx: HasConnectionContext;
  caller: McpOverAcpCaller;
  sessionId: string;
  currentToolUseId: () => string | undefined;
}

/** The client's ACP-served MCP server as an in-process Qoder SDK server. */
function acpBridge(server: v2.McpServerAcp, deps: McpBridgeDeps): McpServerConfig {
  const mcp = new McpServer({ name: server.name, version: "0.0.1" }, { capabilities: { tools: {} } });
  const raw = deps.ctx as unknown as {
    request: (method: string, params: unknown) => Promise<Record<string, unknown>>;
  };
  // T3 nightlies answer mcp/message with the bare inner MCP result, while the
  // SDK's typed layer validates the {result}|{error} envelope. Reach the raw
  // connection through the published context symbol to skip that validation.
  let contextSymbol: symbol | undefined;
  for (let obj: object | null = deps.ctx; obj && !contextSymbol; obj = Object.getPrototypeOf(obj)) {
    contextSymbol = Object.getOwnPropertySymbols(obj).find((s) => s.description === "connectionContextOf");
  }
  if (!contextSymbol) throw new Error("ACP context has no connection symbol");
  const connection = (deps.ctx as unknown as Record<symbol, () => {
    sendRequest: (method: string, params: unknown) => Promise<Record<string, unknown>>;
    sendNotification: (method: string, params: unknown) => Promise<void>;
  }>)[contextSymbol]();
  let connectionId: string | undefined;
  let connectTried = false;
  let negotiated = false;
  let negotiatedVersion = "2026-07-28";

  // T3 nightlies may require the connection-based MCP-over-ACP handshake
  // (mcp/connect -> connectionId -> mcp/message) instead of the SDK caller's
  // serverId envelope. Probe once, then use whichever works.
  async function sendMcp(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!connectTried) {
      connectTried = true;
      try {
        const res = await raw.request("mcp/connect", { serverId: server.serverId });
        log("mcp connect response", server.name, JSON.stringify(res));
        if (typeof res.connectionId === "string") connectionId = res.connectionId;
      } catch (error) {
        log("mcp connect failed", server.name, error instanceof Error ? { ...error, message: error.message } : error);
      }
    }
    if (connectionId) {
      if (!negotiated) {
        negotiated = true;
        const init = await connection.sendRequest("mcp/message", {
          connectionId,
          requestId: randomUUID(),
          method: "initialize",
          params: {
            protocolVersion: "2026-07-28",
            capabilities: {},
            clientInfo: { name: "qoder-agent-acp", version: "0.1.0" },
          },
          sessionId: deps.sessionId,
        });
        log("mcp negotiated", server.name, JSON.stringify(init).slice(0, 200));
        negotiatedVersion = typeof init.protocolVersion === "string" ? init.protocolVersion : "2025-06-18";
        await connection.sendNotification("mcp/message", {
          connectionId,
          method: "notifications/initialized",
          params: {},
        });
      }
      const requestId = randomUUID();
      const useMeta = negotiatedVersion === "2026-07-28";
      const requestParams = useMeta
        ? {
            ...params,
            _meta: {
              ...(params._meta as Record<string, unknown> | undefined),
              "io.modelcontextprotocol/protocolVersion": negotiatedVersion,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "qoder-agent-acp", version: "0.1.0" },
            },
          }
        : params;
      const toolCallId = deps.currentToolUseId();
      const res = await connection.sendRequest("mcp/message", {
        connectionId,
        requestId,
        method,
        params: requestParams,
        sessionId: deps.sessionId,
        ...(method === "tools/call" && toolCallId ? { toolCallId } : {}),
      });
      log("mcp message response", method, JSON.stringify(res).slice(0, 300));
      if (res.error) throw new Error(JSON.stringify(res.error));
      return (res.result ?? res) as Record<string, unknown>;
    }
    const outcome = await deps.caller.request(deps.ctx, server.serverId, method, params, {
      sessionId: deps.sessionId,
    });
    if ("error" in outcome) throw new Error(outcome.error.message ?? "MCP request failed");
    return outcome.result as Record<string, unknown>;
  }

  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const result = (await sendMcp("tools/list", {})) as { tools?: unknown[] };
      log("mcp tools/list ok", server.name, result?.tools?.length ?? 0, "tools");
      return result as { tools: [] };
    } catch (error) {
      log("mcp tools/list threw", server.name, error instanceof Error ? { ...error, message: error.message, data: (error as { data?: unknown }).data } : error);
      return { tools: [] };
    }
  });
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await sendMcp("tools/call", request.params as Record<string, unknown>);
      return result as { content: [] };
    } catch (error) {
      log("mcp tools/call threw", server.name, error instanceof Error ? { ...error, message: error.message, data: (error as { data?: unknown }).data } : error);
      return { content: [{ type: "text", text: String(error) }], isError: true };
    }
  });
  return { type: "sdk", name: server.name, instance: mcp };
}

function envRecord(env: v2.EnvVariable[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const variable of env ?? []) out[variable.name] = variable.value;
  return out;
}

/** ACP session MCP servers as Qoder SDK options. */
export function convertMcpServers(
  servers: v2.McpServer[] | undefined,
  deps: McpBridgeDeps,
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const raw of servers ?? []) {
    if (raw.type === "acp") {
      const server = raw as v2.McpServerAcp;
      try {
        out[server.name] = acpBridge(server, deps);
        log("mcp bridge created", server.name, server.serverId);
      } catch (error) {
        log("mcp bridge creation failed", server.name, error instanceof Error ? error.message : error);
      }
    } else if (raw.type === "stdio") {
      const server = raw as { name: string; command: string; args?: string[]; env?: v2.EnvVariable[] };
      out[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args ?? [],
        env: envRecord(server.env),
      };
    } else if (raw.type === "http") {
      const server = raw as { name: string; url: string; headers?: Array<{ name: string; value: string }> };
      const headers: Record<string, string> = {};
      for (const header of server.headers ?? []) headers[header.name] = header.value;
      out[server.name] = { type: "http", url: server.url, headers };
    }
  }
  return out;
}