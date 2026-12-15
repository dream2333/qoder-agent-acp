import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { SDKAssistantMessage, SDKUserMessage } from "@qoder-ai/qoder-agent-sdk";
import { diffContent, editDiff } from "./diff.js";
import type { PlanTracker } from "./plans.js";
import type { ShellTerminals } from "./shell-terminals.js";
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

function toolKind(name: string): v2.ToolKind {
  return TOOL_KINDS[name] ?? "other";
}

function toolTitle(name: string, input: Record<string, unknown>): string {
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

export function describeToolCall(toolCallId: string, name: string, input: Record<string, unknown>, cwd?: string) {
  const diff = cwd ? editDiff(name, input, cwd) : undefined;
  return {
    toolCallId,
    name,
    kind: toolKind(name),
    title: toolTitle(name, input),
    rawInput: input,
    ...(diff ? { content: [diffContent(diff)] } : {}),
  };
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) =>
        block &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
          ? block.text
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
  {
    ledger,
    cwd,
    plans,
    shell,
  }: {
    ledger?: StreamLedger;
    cwd?: string;
    plans: PlanTracker;
    shell?: ShellTerminals;
  },
): v2.SessionUpdate[] {
  const updates: v2.SessionUpdate[] = [];
  const messageId = (message.type === "assistant" ? ledger?.messageId() : undefined) ?? message.uuid ?? sessionId;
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
  const result =
    message.type === "user" &&
    message.tool_use_result != null &&
    content.filter((block) => block.type === "tool_result").length === 1
      ? message.tool_use_result
      : undefined;
  for (const raw of content) {
    const block = raw as Record<string, unknown>;
    const type = block.type;
    if (type === "text" && typeof block.text === "string" && block.text.length > 0) {
      if (message.type === "user" && message.origin?.kind === "task-notification") continue;
      const text =
        message.type === "assistant" ? (ledger?.unstreamedText("text", block.text) ?? block.text) : block.text;
      if (!text) continue;
      updates.push(
        message.type === "assistant"
          ? { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } }
          : { sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text } },
      );
    } else if (
      type === "thinking" &&
      message.type === "assistant" &&
      typeof block.thinking === "string" &&
      block.thinking.length > 0
    ) {
      const text = ledger?.unstreamedText("thinking", block.thinking) ?? block.thinking;
      if (!text) continue;
      updates.push({
        sessionUpdate: "agent_thought_chunk",
        messageId,
        content: { type: "text", text },
      });
    } else if (type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      const input = (block.input ?? {}) as Record<string, unknown>;
      if (plans.begin(block.id, block.name, input)) continue;
      const terminal =
        block.name === "Bash"
          ? shell?.noteCall(block.id, input.command, updates, message.parent_tool_use_id ?? undefined)
          : undefined;
      const body = terminal ? { content: [{ type: "terminal" as const, ...terminal }] } : {};
      if (emitted.has(block.id)) {
        if (terminal) updates.push({ sessionUpdate: "tool_call_update", toolCallId: block.id, ...body });
        continue;
      }
      emitted.add(block.id);
      updates.push({
        sessionUpdate: "tool_call_update",
        ...describeToolCall(block.id, block.name, input, cwd),
        ...body,
        status: "in_progress",
      });
    } else if (type === "tool_result" && typeof block.tool_use_id === "string") {
      const failed = block.is_error === true;
      const text = textOf(block.content);
      const plan = plans.finish(block.tool_use_id, result ?? block.content, text, failed);
      if (plan) {
        updates.push(...plan);
        if (!emitted.has(block.tool_use_id) || plan.some((u) => u.sessionUpdate === "tool_call_update")) continue;
      }
      const terminal = shell?.finish(block.tool_use_id, text, failed, result, updates);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: block.tool_use_id,
        status: failed ? "failed" : "completed",
        content: terminal ? [terminal] : text.length > 0 ? [{ type: "content", content: { type: "text", text } }] : [],
        rawOutput: block.content,
      });
    }
  }
  return updates;
}
