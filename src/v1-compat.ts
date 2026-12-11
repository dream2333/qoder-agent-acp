import * as v1 from "@agentclientprotocol/sdk";
import { QODER_LOGIN_ARG } from "./auth.js";
import { agentInfo } from "./identity.js";

// The ACP registry validator probes agents with a v1 handshake; sessions stay v2-only.
export function qoderV1CompatApp(): v1.AgentApp {
  return v1
    .agent({ name: agentInfo.name })
    .onRequest(v1.methods.agent.initialize, ({ params }) => ({
      protocolVersion: v1.PROTOCOL_VERSION,
      agentInfo,
      authMethods: params.clientCapabilities?.terminal
        ? [
            {
              type: "terminal" as const,
              id: "qoder-login",
              name: "Sign in to Qoder",
              description: "Run the login command in a terminal, then retry.",
              args: [QODER_LOGIN_ARG],
            },
          ]
        : [],
    }))
    .onRequest("*", (ctx) => {
      const { method } = ctx as unknown as { method: string };
      throw v1.RequestError.methodNotFound(
        `qoder-agent-acp serves sessions over ACP v2 only; unsupported v1 method: ${method}`,
      );
    });
}
