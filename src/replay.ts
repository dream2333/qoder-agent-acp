import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionMessages, getSubagentMessages, listSubagents, type SessionMessage } from "@qoder-ai/qoder-agent-sdk";
import type { SDKAssistantMessage, SDKUserMessage } from "@qoder-ai/qoder-agent-sdk";
import { mapMessage } from "./sdk-to-acp.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

interface SubagentMeta {
  agentId: string;
  toolUseId?: string;
  description?: string;
  prompt?: string;
}

function projectDir(cwd: string): string {
  const home = process.env.QODER_CLI_HOME ?? path.join(process.env.HOME ?? "", ".qoder");
  return path.join(home, "projects", cwd.replace(/\//g, "-"));
}

function readSubagentMeta(sessionId: string, cwd: string, agentIds: string[]): SubagentMeta[] {
  const dir = path.join(projectDir(cwd), sessionId, "subagents");
  return agentIds.map((agentId) => {
    const meta: SubagentMeta = { agentId };
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, `agent-${agentId}.meta.json`), "utf8")) as {
        toolUseId?: string;
        description?: string;
      };
      meta.toolUseId = raw.toolUseId;
      meta.description = raw.description;
    } catch {
      // no metadata: the child stays unlinked
    }
    return meta;
  });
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
  emitter: Pick<Emitter, "send">;
  children?: { add(childSessionId: string, rootSessionId: string): void };
}): Promise<void> {
  const { sessionId, cwd, emitter } = deps;
  const messages = await getSessionMessages(sessionId, { dir: cwd, view: "historical" });
  const agentIds = await listSubagents(sessionId, { dir: cwd }).catch(() => [] as string[]);
  const metas = readSubagentMeta(sessionId, cwd, agentIds);
  const byLaunch = new Map<string, SubagentMeta>();
  for (const meta of metas) {
    if (meta.toolUseId) byLaunch.set(meta.toolUseId, meta);
  }
  const emitted = new Set<string>();
  const replayed = new Set<string>();

  const replayChild = async (meta: SubagentMeta): Promise<void> => {
    if (!meta.toolUseId || replayed.has(meta.agentId)) return;
    replayed.add(meta.agentId);
    const childSessionId = `replay-${meta.agentId}`;
    deps.children?.add(childSessionId, sessionId);
    const childMessages = await getSubagentMessages(sessionId, meta.agentId, { dir: cwd }).catch(
      () => [] as SessionMessage[],
    );
    const title = meta.description ?? "Subagent";
    emitter.send(sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: childSessionId,
      title,
      state: { state: "running" },
    });
    const prompt = meta.prompt ?? "";
    if (prompt.length > 0) {
      emitter.send(sessionId, {
        sessionUpdate: "session_message",
        messageId: meta.toolUseId,
        senderSessionId: sessionId,
        recipientSessionId: childSessionId,
        recipientMessageId: meta.toolUseId,
        content: [{ type: "text", text: prompt }],
      });
      emitter.send(childSessionId, {
        sessionUpdate: "session_message",
        messageId: meta.toolUseId,
        senderSessionId: sessionId,
        recipientSessionId: childSessionId,
        senderMessageId: meta.toolUseId,
        content: [{ type: "text", text: prompt }],
      });
    }
    const childEmitted = new Set<string>();
    for (const message of childMessages) {
      for (const update of mapMessage(asSdkMessage(message), childSessionId, childEmitted)) {
        emitter.send(childSessionId, update);
      }
    }
    const reply = lastAssistantText(childMessages);
    if (reply.length > 0) {
      const replyId = `${meta.toolUseId}:reply`;
      emitter.send(childSessionId, {
        sessionUpdate: "session_message",
        messageId: replyId,
        senderSessionId: childSessionId,
        recipientSessionId: sessionId,
        recipientMessageId: replyId,
        content: [{ type: "text", text: reply }],
      });
      emitter.send(sessionId, {
        sessionUpdate: "session_message",
        messageId: replyId,
        senderSessionId: childSessionId,
        recipientSessionId: sessionId,
        senderMessageId: replyId,
        content: [{ type: "text", text: reply }],
      });
    }
    emitter.send(sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: childSessionId,
      state: { state: "idle", stopReason: "end_turn" },
    });
    emitter.send(childSessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
  };

  for (const message of messages) {
    const sdk = asSdkMessage(message);
    for (const update of mapMessage(sdk, sessionId, emitted)) {
      emitter.send(sessionId, update);
    }
    // Launch calls: announce and replay the child right after the call appears.
    const content = (message.message as { content?: unknown })?.content;
    if (message.type === "assistant" && Array.isArray(content)) {
      for (const raw of content) {
        const block = raw as Record<string, unknown>;
        if (block.type !== "tool_use" || typeof block.id !== "string") continue;
        const meta = byLaunch.get(block.id);
        if (!meta) continue;
        const input = (block.input ?? {}) as Record<string, unknown>;
        meta.prompt ??= typeof input.prompt === "string" ? input.prompt : undefined;
        meta.description ??= typeof input.description === "string" ? input.description : undefined;
        await replayChild(meta);
      }
    }
  }
  // Subagents whose launch the main transcript does not record stay unexposed.
  log("replay done", sessionId, messages.length, "messages,", replayed.size, "subagents");
}
