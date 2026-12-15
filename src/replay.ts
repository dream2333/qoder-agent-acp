import { getSessionMessages, getSubagentMessages, listSubagents, type SessionMessage } from "@qoder-ai/qoder-agent-sdk";
import type { SDKAssistantMessage, SDKUserMessage } from "@qoder-ai/qoder-agent-sdk";
import { mapMessage } from "./sdk-to-acp.js";
import { PlanTracker } from "./plans.js";
import { ShellTerminals } from "./shell-terminals.js";
import { sendSessionMessage, type Emitter } from "./emitter.js";
import { log } from "./log.js";

interface SavedSubagent {
  agentId: string;
  messages: SessionMessage[];
}

function asSdkMessage(message: SessionMessage): SDKAssistantMessage | SDKUserMessage {
  return message as unknown as SDKAssistantMessage | SDKUserMessage;
}

function lastAssistantText(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type !== "assistant") continue;
    const content = (message.message as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .map((b) => {
        const block = b as Record<string, unknown>;
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
    if (text.length > 0) return text;
  }
  return "";
}

/**
 * Replay a persisted transcript as live-shaped updates: main conversation,
 * and each subagent under its own child session with the launch/reply
 * session messages that link it to the parent's Agent call.
 */
export async function replaySession(deps: {
  sessionId: string;
  cwd: string;
  history?: SessionMessage[];
  emitter: Pick<Emitter, "send">;
  children?: { add(childSessionId: string, rootSessionId: string): void };
}): Promise<PlanTracker> {
  const { sessionId, cwd, emitter } = deps;
  const messages = deps.history ?? (await getSessionMessages(sessionId, { dir: cwd, view: "historical" }));
  const agentIds = await listSubagents(sessionId, { dir: cwd }).catch(() => [] as string[]);
  const byLaunch = new Map<string, SavedSubagent>();
  for (const agentId of agentIds) {
    const childMessages = await getSubagentMessages(sessionId, agentId, { dir: cwd }).catch(
      () => [] as SessionMessage[],
    );
    const launch = childMessages.find(
      ({ parent_tool_use_id, parent_agent_id }) => parent_tool_use_id && !parent_agent_id,
    );
    if (launch?.parent_tool_use_id) byLaunch.set(launch.parent_tool_use_id, { agentId, messages: childMessages });
  }
  const emitted = new Set<string>();
  const shell = new ShellTerminals();
  const plans = new PlanTracker();
  let replayed = 0;

  const replayChild = (
    { agentId, messages: childMessages }: SavedSubagent,
    toolUseId: string,
    input: unknown,
  ): void => {
    const { prompt, description } = (input ?? {}) as { prompt?: unknown; description?: unknown };
    const childSessionId = `replay-${agentId}`;
    deps.children?.add(childSessionId, sessionId);
    emitter.send(sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: childSessionId,
      title: typeof description === "string" ? description : "Subagent",
      state: { state: "running" },
    });
    if (typeof prompt === "string" && prompt) sendSessionMessage(emitter, sessionId, childSessionId, toolUseId, prompt);
    const childEmitted = new Set<string>();
    const childShell = new ShellTerminals();
    const childPlans = new PlanTracker();
    for (const message of childMessages) {
      for (const update of mapMessage(asSdkMessage(message), childSessionId, childEmitted, {
        shell: childShell,
        plans: childPlans,
      })) {
        emitter.send(childSessionId, update);
      }
    }
    for (const { update } of childShell.closeBackground()) emitter.send(childSessionId, update);
    const reply = lastAssistantText(childMessages);
    if (reply) sendSessionMessage(emitter, childSessionId, sessionId, `${toolUseId}:reply`, reply);
    emitter.send(sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: childSessionId,
      state: { state: "idle", stopReason: "end_turn" },
    });
    emitter.send(childSessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  };

  for (const message of messages) {
    const sdk = asSdkMessage(message);
    for (const update of mapMessage(sdk, sessionId, emitted, { shell, plans })) {
      emitter.send(sessionId, update);
    }
    // Launch calls: announce and replay the child right after the call appears.
    const content = (message.message as { content?: unknown })?.content;
    if (message.type === "assistant" && Array.isArray(content)) {
      for (const raw of content) {
        const block = raw as Record<string, unknown>;
        if (block.type !== "tool_use" || typeof block.id !== "string") continue;
        const child = byLaunch.get(block.id);
        if (!child) continue;
        byLaunch.delete(block.id);
        replayChild(child, block.id, block.input);
        replayed++;
      }
    }
  }
  for (const { update } of shell.closeBackground()) emitter.send(sessionId, update);
  // Subagents whose launch the main transcript does not record stay unexposed.
  plans.finishTurn();
  log("replay done", sessionId, messages.length, "messages,", replayed, "subagents");
  return plans;
}
