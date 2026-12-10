import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initialize, runClient } from "./acp-client.mjs";
import { requireCompletedTurn, withWorkspace } from "./smoke-workspace.mjs";

await withWorkspace(async (cwd) => {
  for (let i = 1; i <= 5; i++) {
    await writeFile(join(cwd, `file-${i}.txt`), "x".repeat(100 * i));
  }

  const events = [];
  let sessionId;
  const idle = Promise.withResolvers();
  await runClient(
    {
      cwd,
      allowTools: true,
      timeoutMs: 300_000,
      onUpdate(event) {
        events.push(event);
        const { sid, update } = event;
        if (sid === sessionId && update.sessionUpdate === "state_update" && update.state === "idle") {
          idle.resolve(update);
        }
      },
    },
    async (request) => {
      await initialize(request, "smoke-subagents");
      ({ sessionId } = await request("session/new", { cwd, mcpServers: [] }));
      await request("session/prompt", {
        sessionId,
        prompt: [
          {
            type: "text",
            text: "Delegate to an Explore subagent using the Agent tool. Ask it to count the files and list the three largest files in this directory. Wait for its result, then report it.",
          },
        ],
      });
      requireCompletedTurn(await idle.promise);
      await request("session/close", { sessionId });
    },
  );

  const checks = {
    "subagent_update announce (running)": events.some(
      (e) => e.sid === sessionId && e.update.sessionUpdate === "subagent_update" && e.update.state?.state === "running",
    ),
    "launch session_message pair":
      events.filter(
        (e) =>
          e.update.sessionUpdate === "session_message" && e.update.messageId && !e.update.messageId.endsWith(":reply"),
      ).length >= 2,
    "child traffic on child session": events.some(
      (e) => e.sid !== sessionId && ["agent_message_chunk", "tool_call_update"].includes(e.update.sessionUpdate),
    ),
    "reply session_message": events.some(
      (e) => e.update.sessionUpdate === "session_message" && e.update.messageId?.endsWith(":reply"),
    ),
    "subagent_update idle": events.some(
      (e) => e.sid === sessionId && e.update.sessionUpdate === "subagent_update" && e.update.state?.state === "idle",
    ),
    "child state_update idle": events.some(
      (e) => e.sid !== sessionId && e.update.sessionUpdate === "state_update" && e.update.state === "idle",
    ),
    "delegation messageId == Agent toolCallId": (() => {
      const agentCall = events.find(
        (e) =>
          e.sid === sessionId &&
          e.update.sessionUpdate === "tool_call_update" &&
          ["Agent", "Task"].includes(e.update.name),
      );
      const launchMsg = events.find(
        (e) => e.update.sessionUpdate === "session_message" && !e.update.messageId?.endsWith(":reply"),
      );
      return agentCall && launchMsg && agentCall.update.toolCallId === launchMsg.update.messageId;
    })(),
  };
  for (const [name, ok] of Object.entries(checks)) {
    console.log(ok ? "PASS" : "FAIL", "-", name);
    if (!ok) process.exitCode = 1;
  }
});
