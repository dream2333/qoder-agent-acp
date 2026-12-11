import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import * as v1 from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { qoderAgentApp } from "../agent.js";
import { qoderV1CompatApp } from "../v1-compat.js";
import { mockedPermissionDiscovery } from "./harness.js";

// The SDK's nextTask() prefers MessageChannel, whose messages never fire in
// vitest workers; without it the SDK falls back to setImmediate.
beforeAll(() => vi.stubGlobal("MessageChannel", undefined));
afterAll(() => vi.unstubAllGlobals());

function streamPair() {
  const toAgent = new TransformStream<v1.AnyMessage, v1.AnyMessage>();
  const toClient = new TransformStream<v1.AnyMessage, v1.AnyMessage>();
  return {
    agent: { writable: toClient.writable, readable: toAgent.readable },
    client: { writable: toAgent.writable, readable: toClient.readable },
  };
}

function routedAgent() {
  return v2.agentProtocolRouter().withV1(qoderV1CompatApp()).withV2(qoderAgentApp(mockedPermissionDiscovery));
}

const validatorCapabilities: v1.ClientCapabilities = {
  terminal: true,
  fs: { readTextFile: true, writeTextFile: true },
  _meta: { terminal_output: true, "terminal-auth": true },
};

describe("v1 compatibility", () => {
  it("answers the registry validator's v1 probe with terminal auth", async () => {
    const pair = streamPair();
    routedAgent().connect(pair.agent);
    const client = v1.client().connect(pair.client);
    try {
      const result = await client.agent.request(v1.methods.agent.initialize, {
        protocolVersion: 1,
        clientInfo: { name: "ACP Registry Validator", version: "1.0.0" },
        clientCapabilities: validatorCapabilities,
      });
      expect(result.protocolVersion).toBe(1);
      expect(result.agentInfo?.name).toBe("qoder-agent-acp");
      expect(result.authMethods).toEqual([
        {
          type: "terminal",
          id: "qoder-login",
          name: "Sign in to Qoder",
          description: "Run the login command in a terminal, then retry.",
          args: ["login"],
        },
      ]);
    } finally {
      client.close();
    }
  });

  it("omits terminal auth without the terminal capability", async () => {
    const pair = streamPair();
    routedAgent().connect(pair.agent);
    const client = v1.client().connect(pair.client);
    try {
      const result = await client.agent.request(v1.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      expect(result.protocolVersion).toBe(1);
      expect(result.authMethods).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("rejects v1 session methods with a v2 hint", async () => {
    const pair = streamPair();
    routedAgent().connect(pair.agent);
    const client = v1.client().connect(pair.client);
    try {
      await client.agent.request(v1.methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: validatorCapabilities,
      });
      await expect(
        client.agent.request(v1.methods.agent.session.new, { cwd: "/tmp/harness", mcpServers: [] }),
      ).rejects.toThrow(/ACP v2 only/);
    } finally {
      client.close();
    }
  });

  it("still routes v2 clients to the full agent", async () => {
    const pair = streamPair();
    routedAgent().connect(pair.agent);
    const client = v2.client().connect(pair.client);
    try {
      const result = await client.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: "harness", version: "0.0.0" },
        capabilities: {},
      });
      expect(result.protocolVersion).toBe(2);
      expect(result.info?.name).toBe("qoder-agent-acp");
    } finally {
      client.close();
    }
  });
});
