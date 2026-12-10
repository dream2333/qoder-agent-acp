import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import manifest from "../package.json" with { type: "json" };
import { initialize, runClient } from "./acp-client.mjs";

for (const launcher of ["qoder-agent-acp", "claude-agent-acp"]) {
  const result = await runClient({ launcher, cwd: tmpdir() }, (request) => initialize(request, "check-cli"));
  assert.equal(result.info?.version, manifest.version);
  console.log(`PASS - ${launcher} initializes ACP v2 outside the repository`);
}
