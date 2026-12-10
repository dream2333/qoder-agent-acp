import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as v1 from "@agentclientprotocol/sdk/unstable";
import type { PermissionMode } from "@qoder-ai/qoder-agent-sdk";
import { resolveCliPath } from "./cli-path.js";
import { agentInfo } from "./identity.js";
import { log } from "./log.js";

export interface PermissionModeCatalog {
  currentMode: PermissionMode;
  options: Array<{ value: PermissionMode; name: string; description?: string }>;
}

export function permissionModeId(id: string): PermissionMode {
  // Keep the same ACP ID for Qoder's two names for bypass mode.
  return (id === "yolo" ? "bypassPermissions" : id) as PermissionMode;
}

export async function discoverPermissionModes(cwd: string): Promise<PermissionModeCatalog | undefined> {
  const cli = resolveCliPath();
  if (!cli) return undefined;
  try {
    return await readNativePermissionModes(cli, cwd);
  } catch (error) {
    log("Qoder permission mode discovery failed", error);
    return undefined;
  }
}

async function readNativePermissionModes(cli: string, cwd: string): Promise<PermissionModeCatalog | undefined> {
  // The SDK returns the current mode and disabled modes, while native ACP lists the options.
  const child = spawn(cli, ["--acp", "--settings", JSON.stringify({ disableAllHooks: true }), "--strict-mcp-config"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 7_000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const connection = v1
    .client()
    .connect(v1.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  child.on("error", (error) => connection.close(error));
  const timeout = { cancellationSignal: AbortSignal.timeout(5_000) };
  try {
    const { agent } = connection;
    const init = await agent.request(
      v1.methods.agent.initialize,
      {
        protocolVersion: v1.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: agentInfo,
      },
      timeout,
    );
    const session = await agent.request(v1.methods.agent.session.new, { cwd, mcpServers: [] }, timeout);
    const capabilities = init.agentCapabilities?.sessionCapabilities;
    const cleanup = capabilities?.delete
      ? v1.methods.agent.session.delete
      : capabilities?.close
        ? v1.methods.agent.session.close
        : undefined;
    if (cleanup) {
      await agent
        .request(cleanup, { sessionId: session.sessionId }, { cancellationSignal: AbortSignal.timeout(1_500) })
        .catch((error) => log("permission probe cleanup failed", error));
    }
    if (!session.modes) return undefined;
    const options = session.modes.availableModes.map(({ id, name, description }) => ({
      value: permissionModeId(id),
      name,
      ...(description ? { description } : {}),
    }));
    return {
      currentMode: permissionModeId(session.modes.currentModeId),
      options: [...new Map(options.map((option) => [option.value, option])).values()],
    };
  } finally {
    connection.close();
    child.kill();
    await closed;
  }
}
