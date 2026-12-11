import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { initialize, runClient } from "./acp-client.mjs";

const cwd = mkdtempSync(join(tmpdir(), "qoder-acp-cli-"));
try {
  const result = await runClient({ cwd }, (request) => initialize(request, "check-cli"));
  assert.equal(result.authMethods, undefined);
  writeFileSync(
    join(cwd, "login"),
    "process.stdout.write(require('node:fs').readFileSync(0)); process.exitCode = 17;\n",
  );
  for (const launcher of ["qoder-agent-acp", "claude-agent-acp"]) {
    const result = await runClient({ launcher, cwd }, (request) =>
      initialize(request, "check-cli", { auth: { terminal: {} } }),
    );
    assert.equal(result.info?.version, manifest.version);
    const auth = result.authMethods?.find((method) => method.type === "terminal");
    assert.deepEqual(auth?.args, ["login"]);
    const entry = fileURLToPath(new URL(`../bin/${launcher}`, import.meta.url));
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
    console.log(`PASS - ${launcher} initializes ACP v2 and forwards terminal login outside the repository`);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
