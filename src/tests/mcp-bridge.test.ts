import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vite-plus/test";
import { convertMcpServers, type McpBridgeDeps } from "../mcp-bridge.js";

async function openBridge(connect: () => Promise<{ connectionId: string }>, failFirstInit = false) {
  const disconnect = vi.fn();
  const initialize = vi.fn((connectionId: unknown) => {
    if (failFirstInit && connectionId === "first") throw new Error("initialize failed");
    return { protocolVersion: "2025-06-18" };
  });
  const fallback = vi.fn(async () => ({ result: { tools: [] } }));
  const ctx = {
    async request(method: string, params: Record<string, unknown>) {
      if (method === "mcp/connect") return connect();
      if (method === "mcp/disconnect") disconnect(params.connectionId);
      return {};
    },
    [Symbol("connectionContextOf")]() {
      return {
        async sendRequest(_method: string, params: Record<string, unknown>) {
          if (params.method === "initialize") return initialize(params.connectionId);
          return { tools: [] };
        },
        async sendNotification() {},
      };
    },
  };
  const disposers: McpBridgeDeps["disposers"] = [];
  const server = convertMcpServers([{ type: "acp", name: "fixture", serverId: "fixture" }], {
    ctx: ctx as unknown as McpBridgeDeps["ctx"],
    caller: { request: fallback },
    sessionId: "root",
    disposers,
  }).fixture;
  if (server?.type !== "sdk") throw new Error("Missing SDK bridge");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([client.connect(clientTransport), server.instance.connect(serverTransport)]);
  return {
    client,
    disconnect,
    dispose: () => Promise.all(disposers.map((disposer) => disposer())),
    fallback,
    initialize,
    close: () => Promise.all([client.close(), server.instance.close()]),
  };
}

it("cleans up each MCP connection once when concurrent calls share a failed handshake and retry", async () => {
  const connect = vi
    .fn()
    .mockResolvedValueOnce({ connectionId: "first" })
    .mockResolvedValueOnce({ connectionId: "second" });
  const bridge = await openBridge(connect, true);
  try {
    await Promise.all([bridge.client.listTools(), bridge.client.listTools()]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(bridge.fallback).toHaveBeenCalledTimes(2);
    expect(bridge.disconnect.mock.calls).toEqual([["first"]]);

    await bridge.client.listTools();
    expect(bridge.initialize.mock.calls).toEqual([["first"], ["second"]]);
    await bridge.dispose();
    await bridge.dispose();
    expect(bridge.disconnect.mock.calls).toEqual([["first"], ["second"]]);
  } finally {
    await bridge.close();
  }
});

it("disconnects a connection that arrives after teardown without initializing it", async () => {
  const started = Promise.withResolvers<void>();
  const connecting = Promise.withResolvers<{ connectionId: string }>();
  const bridge = await openBridge(() => {
    started.resolve();
    return connecting.promise;
  });
  try {
    const tools = bridge.client.listTools();
    await started.promise;
    await bridge.dispose();
    connecting.resolve({ connectionId: "late" });
    await expect(tools).resolves.toEqual({ tools: [] });
    expect(bridge.initialize).not.toHaveBeenCalled();
    expect(bridge.fallback).not.toHaveBeenCalled();
    expect(bridge.disconnect.mock.calls).toEqual([["late"]]);
  } finally {
    await bridge.close();
  }
});
