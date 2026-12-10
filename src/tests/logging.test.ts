import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { qoderAgentApp } from "../agent.js";
import { log } from "../log.js";
import { mockedPermissionDiscovery } from "./harness.js";

vi.mock("@qoder-ai/qoder-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@qoder-ai/qoder-agent-sdk")>()),
  startDaemon: (await import("./harness.js")).mockedStartDaemon,
}));

let cwd: string;
let file: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "qoder-acp-logging-"));
  file = join(cwd, "debug.log");
  vi.stubEnv("QODER_ACP_DEBUG_LOG", file);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

it("keeps MCP headers, URL credentials and environment values out of session logs", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const connection = v2.client().connect(qoderAgentApp(mockedPermissionDiscovery));
  try {
    await connection.agent.request(v2.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "test", version: "0" },
      capabilities: {},
    });
    await connection.agent.request(v2.methods.agent.session.new, {
      cwd,
      mcpServers: [
        {
          type: "http",
          name: "http",
          url: "https://example.invalid/mcp?token=url-value",
          headers: [{ name: "Authorization", value: "Bearer header-value" }],
        },
        {
          type: "stdio",
          name: "stdio",
          command: "fixture",
          args: [],
          env: [{ name: "TOKEN", value: "env-value" }],
        },
      ],
    });
    for (const output of [JSON.stringify(stderr.mock.calls), readFileSync(file, "utf8")]) {
      expect(output).toContain("mcp server count:");
      expect(output).not.toMatch(/header-value|env-value|url-value/);
    }
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    connection.close();
  }
});

it("leaves an existing shared log file untouched", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  writeFileSync(file, "existing\n");
  chmodSync(file, 0o644);
  log("new entry");
  expect(readFileSync(file, "utf8")).toBe("existing\n");
});
