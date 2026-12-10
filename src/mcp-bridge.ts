import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpOverAcpCaller, type HasConnectionContext } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { McpServerConfig } from "@qoder-ai/qoder-agent-sdk";
import { log } from "./utils.js";

export interface McpBridgeDeps {
  ctx: HasConnectionContext;
  caller: McpOverAcpCaller;
  sessionId: string;
  currentToolUseId: () => string | undefined;
  /** Cleanup hooks run when the session closes (e.g. mcp/disconnect). */
  disposers: Array<() => Promise<void>>;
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
  for (let obj: object | null = deps.ctx; obj && !contextSymbol; obj = Object.getPrototypeOf(obj) as object | null) {
    contextSymbol = Object.getOwnPropertySymbols(obj).find((s) => s.description === "connectionContextOf");
  }
  if (!contextSymbol) throw new Error("ACP context has no connection symbol");
  const getConnection = (
    deps.ctx as unknown as Record<
      symbol,
      () => {
        sendRequest: (method: string, params: unknown) => Promise<Record<string, unknown>>;
        sendNotification: (method: string, params: unknown) => Promise<void>;
      }
    >
  )[contextSymbol];
  if (typeof getConnection !== "function") throw new Error("ACP context connection symbol is not callable");
  const connection = getConnection.call(deps.ctx);
  let connectionId: string | undefined;
  let negotiatedVersion = "2026-07-28";
  // One shared handshake promise: concurrent callers wait on the same
  // connect/initialize, and a failed attempt resets so the next call retries.
  let handshake: Promise<void> | undefined;

  function ensureHandshake(): Promise<void> {
    if (!handshake) {
      handshake = (async () => {
        const res = await raw.request("mcp/connect", { serverId: server.serverId });
        if (typeof res.connectionId !== "string") {
          throw new Error("mcp/connect returned no connectionId");
        }
        connectionId = res.connectionId;
        deps.disposers.push(async () => {
          try {
            await raw.request("mcp/disconnect", { connectionId });
          } catch {
            log("mcp disconnect failed", server.name);
          }
        });
        const init = await connection.sendRequest("mcp/message", {
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2026-07-28",
            capabilities: {},
            clientInfo: { name: "qoder-agent-acp", version: "0.1.0" },
          },
        });
        negotiatedVersion = typeof init.protocolVersion === "string" ? init.protocolVersion : "2025-06-18";
        log("mcp negotiated", server.name);
        await connection.sendNotification("mcp/message", {
          connectionId,
          method: "notifications/initialized",
          params: {},
        });
      })().catch((error) => {
        handshake = undefined;
        connectionId = undefined;
        throw error;
      });
    }
    return handshake;
  }

  // T3 nightlies implement the older stateful MCP-over-ACP draft
  // (connect/connectionId) while the npm SDK caller speaks the newer stateless
  // one. Try the connection handshake first; fall back to the SDK caller.
  async function sendMcp(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      await ensureHandshake();
    } catch {
      log("mcp handshake failed, falling back to SDK caller", server.name);
      const outcome = await deps.caller.request(deps.ctx, server.serverId, method, params, {
        sessionId: deps.sessionId,
      });
      if ("error" in outcome) throw new Error(outcome.error.message ?? "MCP request failed");
      return outcome.result as Record<string, unknown>;
    }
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
    const res = await connection.sendRequest("mcp/message", {
      connectionId,
      method,
      params: requestParams,
    });
    if (res.error) throw new Error(JSON.stringify(res.error));
    return (res.result ?? res) as Record<string, unknown>;
  }

  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const result = (await sendMcp("tools/list", {})) as { tools?: unknown[] };
      log("mcp tools/list ok", server.name, result?.tools?.length ?? 0, "tools");
      return result as { tools: [] };
    } catch {
      log("mcp tools/list threw", server.name);
      return { tools: [] };
    }
  });
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await sendMcp("tools/call", request.params as Record<string, unknown>);
      return result as { content: [] };
    } catch (error) {
      log("mcp tools/call threw", server.name);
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
      } catch {
        log("mcp bridge creation failed", server.name);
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
