import { query, qodercliAuth, ProcessTransport } from "@qoder-ai/qoder-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const mcp = new McpServer({ name: "probe", version: "0.0.1" }, { capabilities: { tools: {} } });
mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
  console.error("TOOLS/LIST CALLED");
  return {
    tools: [{ name: "probe_ping", description: "returns pong", inputSchema: { type: "object", properties: {} } }],
  };
});
mcp.server.setRequestHandler(CallToolRequestSchema, async () => {
  console.error("TOOLS/CALL CALLED");
  return { content: [{ type: "text", text: "pong" }] };
});

const q = query({
  prompt: "你有哪些 mcp__probe__ 开头的工具？只列名字。如果没有就回答无。",
  options: {
    auth: qodercliAuth(),
    transport: ProcessTransport.default,
    cwd: "/tmp/qoder-acp-smoke",
    permissionMode: "bypassPermissions",
    mcpServers: { probe: { type: "sdk", name: "probe", instance: mcp } },
  },
});
const timer = setTimeout(() => {
  console.error("TIMEOUT");
  process.exit(2);
}, 90_000);
for await (const m of q) {
  if (m.type === "system" && m.subtype === "init") console.error("INIT mcp_servers:", JSON.stringify(m.mcp_servers));
  if (m.type === "assistant") {
    for (const b of m.message.content ?? []) if (b.type === "text") console.log("TEXT:", b.text.slice(0, 200));
  }
  if (m.type === "result") {
    console.error("RESULT", m.subtype);
    break;
  }
}
clearTimeout(timer);
process.exit(0);
