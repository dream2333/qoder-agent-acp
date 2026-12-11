import { McpServer } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { McpServerConfig } from "@qoder-ai/qoder-agent-sdk";

/** Pass ACP session MCP servers to Qoder using the advertised transports. */
export function convertMcpServers(servers: McpServer[] | undefined): Record<string, McpServerConfig> {
  const entries: Array<[string, McpServerConfig]> = [];
  for (const server of servers ?? []) {
    if (McpServer.isStdio(server)) {
      entries.push([
        server.name,
        {
          type: "stdio",
          command: server.command,
          args: server.args ?? [],
          env: Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value])),
        },
      ]);
    } else if (McpServer.isHttp(server)) {
      entries.push([
        server.name,
        {
          type: "http",
          url: server.url,
          headers: Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
        },
      ]);
    }
  }
  return Object.fromEntries(entries);
}
