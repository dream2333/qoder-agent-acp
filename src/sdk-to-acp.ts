import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { SDKAssistantMessage, SDKUserMessage } from "@qoder-ai/qoder-agent-sdk";
import { diffContent, editDiff } from "./diff.js";
import type { StreamLedger } from "./stream.js";

const TOOL_KINDS: Record<string, v2.ToolKind> = {
  Agent: "think",
  Task: "think",
  Bash: "execute",
  BashOutput: "execute",
  KillShell: "execute",
  Read: "read",
  Write: "edit",
  Edit: "edit",
  NotebookEdit: "edit",
  Glob: "search",
  Grep: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  Skill: "other",
  TodoWrite: "think",
};

export function toolKind(name: string): v2.ToolKind {
  return TOOL_KINDS[name] ?? "other";
}

export function toolTitle(name: string, input: Record<string, unknown>): string {
  const pick = (key: string): string | undefined => {
    const value = input[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const detail =
    pick("description") ?? pick("file_path") ?? pick("path") ?? pick("pattern") ?? pick("command") ?? pick("url");
  if (!detail) return name;
  const short = detail.length > 80 ? `${detail.slice(0, 77)}…` : detail;
  return `${name}: ${short}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === "object" && block !== null && (block as { type?: string }).type === "text"
          ? ((block as { text?: string }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

/** The assistant/user messages of one SDK frame as v2 updates for `sessionId`. */
export function mapMessage(
  message: SDKAssistantMessage | SDKUserMessage,
  sessionId: string,
  emitted: Set<string>,
  ledger?: StreamLedger,
  cwd?: string,
  suppress?: Set<string>,
): v2.SessionUpdate[] {
  const updates: v2.SessionUpdate[] = [];
  const messageId =
    (message.type === "assistant" ? ledger?.messageId() : undefined) ?? message.uuid ?? sessionId;
  const content = message.message.content;
  if (typeof content === "string") {
    if (content.length > 0 && message.type === "assistant") {
      updates.push({
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text: content },
      });
    }
    return updates;
  }
  for (const raw of content) {
    const block = raw as Record<string, unknown>;
    const type = block.type;
    if (type === "text" && typeof block.text === "string" && block.text.length > 0) {
      if (ledger && message.type === "assistant" && ledger.takeStreamed(block as { type: string; text: string }).done) {
        continue;
      }
      updates.push(
        message.type === "assistant"
          ? { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: block.text } }
          : { sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: block.text } },
      );
    } else if (
      type === "thinking" &&
      message.type === "assistant" &&
      typeof block.thinking === "string" &&
      block.thinking.length > 0
    ) {
      if (ledger && ledger.takeStreamed(block as { type: string; thinking: string }).done) {
        continue;
      }
      updates.push({
        sessionUpdate: "agent_thought_chunk",
        messageId,
        content: { type: "text", text: block.thinking },
      });
    } else if (type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      if (emitted.has(block.id) || suppress?.has(block.id)) continue;
      emitted.add(block.id);
      const input = (block.input ?? {}) as Record<string, unknown>;
      const diff = cwd ? editDiff(block.name, input, cwd) : undefined;
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: block.id,
        name: block.name,
        title: toolTitle(block.name, input),
        kind: toolKind(block.name),
        status: "in_progress",
        rawInput: input,
        ...(diff ? { content: [diffContent(diff)] } : {}),
        _meta: { claudeCode: { toolName: block.name } },
      });
    } else if (type === "tool_result" && typeof block.tool_use_id === "string") {
      if (suppress?.has(block.tool_use_id)) continue;
      const failed = block.is_error === true;
      const text = textOf(block.content);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: block.tool_use_id,
        status: failed ? "failed" : "completed",
        content: text.length > 0 ? [{ type: "content", content: { type: "text", text } }] : [],
        rawOutput: block.content,
      });
    }
  }
  return updates;
}