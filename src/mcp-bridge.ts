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
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
    const outcome = await deps.caller.request(deps.ctx, server.serverId, "tools/list", {}, {
      sessionId: deps.sessionId,
    });
    if ("error" in outcome) {
      log("mcp tools/list failed", server.name, outcome.error);
      return { tools: [] };
    }
    return outcome.result as { tools: [] };
  });
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolCallId = deps.currentToolUseId();
    const outcome = await deps.caller.request(
      deps.ctx,
      server.serverId,
      "tools/call",
      request.params as Record<string, unknown>,
      { sessionId: deps.sessionId, ...(toolCallId ? { toolCallId } : {}) },
    );
    if ("error" in outcome) {
      return {
        content: [{ type: "text", text: outcome.error.message ?? "MCP call failed" }],
        isError: true,
      };
    }
    return outcome.result as { content: [] };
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
      out[server.name] = acpBridge(server, deps);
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