import { tmpdir } from "node:os";
import { initialize, runClient } from "./acp-client.mjs";

for (const launcher of ["qoder-agent-acp", "claude-agent-acp"]) {
  await runClient({ launcher, cwd: tmpdir() }, (request) => initialize(request, "check-cli"));
  console.log(`PASS - ${launcher} initializes ACP v2 outside the repository`);
}
