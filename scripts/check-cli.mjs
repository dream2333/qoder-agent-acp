import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { initialize, runClient } from "./acp-client.mjs";

const bin = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../bin/", import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "qoder-acp-cli-"));
const client = { cwd, launcher: join(bin, "qoder-agent-acp") };
try {
  const result = await runClient(client, (request) => initialize(request, "check-cli"));
  assert.equal(result.authMethods, undefined);
  if (process.platform !== "win32") {
    for (const shutdownSignal of ["SIGINT", "SIGTERM"]) {
      await runClient({ ...client, shutdownSignal }, (request) => initialize(request, "check-cli"));
      console.log(`PASS - clean exit on ${shutdownSignal}`);
    }
  }
  writeFileSync(
    join(cwd, "login"),
    "process.stdout.write(require('node:fs').readFileSync(0)); process.exitCode = 17;\n",
  );
  for (const launcher of ["qoder-agent-acp", "claude-agent-acp"]) {
    const entry = join(bin, launcher);
    const result = await runClient({ launcher: entry, cwd }, (request) =>
      initialize(request, "check-cli", { auth: { terminal: {} } }),
    );
    assert.equal(result.info?.version, manifest.version);
    const auth = result.authMethods?.find((method) => method.type === "terminal");
    assert.deepEqual(auth?.args, ["login"]);
    const login = spawnSync(process.execPath, [entry, ...auth.args], {
      cwd,
      env: { ...process.env, QODERCLI_PATH: process.execPath },
      input: "mock login output\n",
      encoding: "utf8",
      timeout: 10_000,
    });
    if (login.error) throw login.error;
    assert.equal(login.status, 17, login.stderr);
    assert.equal(login.stdout, "mock login output\n");
    // The ACP registry validator probes with a v1 handshake over stdio.
    const probe = spawnSync(process.execPath, [entry], {
      cwd,
      input:
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientInfo: { name: "ACP Registry Validator", version: "1.0.0" },
            clientCapabilities: {
              terminal: true,
              fs: { readTextFile: true, writeTextFile: true },
              _meta: { terminal_output: true, "terminal-auth": true },
            },
          },
        }) + "\n",
      encoding: "utf8",
      timeout: 10_000,
    });
    if (probe.error) throw probe.error;
    const response = JSON.parse(probe.stdout.split("\n")[0]);
    assert.equal(response.result?.protocolVersion, 1, probe.stderr);
    assert.equal(response.result?.agentInfo?.version, manifest.version);
    assert.deepEqual(response.result?.authMethods, [
      {
        type: "terminal",
        id: "qoder-login",
        name: "Sign in to Qoder",
        description: "Run the login command in a terminal, then retry.",
        args: ["login"],
      },
    ]);
    console.log(`PASS - ${launcher} initializes ACP v2 and forwards terminal login outside the repository`);
    console.log(`PASS - ${launcher} answers the registry validator's v1 probe with terminal auth`);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
