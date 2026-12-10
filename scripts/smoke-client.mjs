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
      launcher: "qoder-agent-acp",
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

  const announcedAt = events.findIndex(
    ({ sid, update }) =>
      sid === sessionId && update.sessionUpdate === "subagent_update" && update.state?.state === "running",
  );
  const childId = events[announcedAt]?.update.sessionId;
  const delegationAt = events.findIndex(
    ({ sid, update }, index) =>
      childId &&
      index > announcedAt &&
      sid === childId &&
      update.sessionUpdate === "session_message" &&
      update.senderSessionId === sessionId &&
      update.recipientSessionId === childId &&
      update.senderMessageId === update.messageId &&
      update.content?.some((block) => block.type === "text" && block.text.trim()),
  );
  const delegation = events[delegationAt]?.update;
  const agentCall = events.find(
    ({ sid, update }) =>
      sid === sessionId &&
      update.sessionUpdate === "tool_call_update" &&
      ["Agent", "Task"].includes(update.name) &&
      update.toolCallId === delegation?.messageId,
  );
  const checks = {
    "subagent_update announce (running)": Boolean(childId),
    "delegation received by announced child": Boolean(delegation),
    "launch session_message pair": Boolean(
      delegation &&
      events.some(
        ({ sid, update }) =>
          sid === sessionId &&
          update.sessionUpdate === "session_message" &&
          update.messageId === delegation.messageId &&
          update.senderSessionId === sessionId &&
          update.recipientSessionId === childId &&
          update.recipientMessageId === delegation.messageId,
      ),
    ),
    "child traffic on child session": events.some(
      (e) => e.sid === childId && ["agent_message_chunk", "tool_call_update"].includes(e.update.sessionUpdate),
    ),
    "reply session_message": events.some(
      ({ sid, update }) =>
        delegation &&
        sid === sessionId &&
        update.sessionUpdate === "session_message" &&
        update.senderSessionId === childId &&
        update.recipientSessionId === sessionId &&
        update.messageId === `${delegation.messageId}:reply`,
    ),
    "subagent_update idle": events.some(
      (e) =>
        e.sid === sessionId &&
        e.update.sessionId === childId &&
        e.update.sessionUpdate === "subagent_update" &&
        e.update.state?.state === "idle",
    ),
    "child state_update idle": events.some(
      (e) => e.sid === childId && e.update.sessionUpdate === "state_update" && e.update.state === "idle",
    ),
    "delegation messageId == Agent toolCallId": Boolean(agentCall),
  };
  for (const [name, ok] of Object.entries(checks)) {
    console.log(ok ? "PASS" : "FAIL", "-", name);
    if (!ok) process.exitCode = 1;
  }
});
