import { resolve } from "node:path";
import { initialize, runClient } from "./acp-client.mjs";

const [sessionId, workspace] = process.argv.slice(2);
if (!sessionId || !workspace) {
  console.error("Usage: npm run smoke:resume -- <session-id> <original-workspace>");
  process.exit(2);
}

const updates = {};
await runClient(
  { onUpdate: ({ update }) => (updates[update.sessionUpdate] = (updates[update.sessionUpdate] ?? 0) + 1) },
  async (request) => {
    await initialize(request, "smoke-resume");
    await request("session/resume", {
      sessionId,
      cwd: resolve(workspace),
      mcpServers: [],
      replayFrom: { type: "start" },
    });
  },
);

console.log("Replayed updates", updates);
if (!updates.agent_message_chunk && !updates.user_message_chunk && !updates.tool_call_update) {
  console.error("Expected transcript updates from a previously prompted session");
  process.exitCode = 1;
}
