import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { CanUseTool, PermissionResult, PermissionUpdate } from "@qoder-ai/qoder-agent-sdk";
import { diffContent, editDiff } from "./diff.js";
import type { Subagents } from "./subagents.js";
import { toolKind, toolTitle } from "./sdk-to-acp.js";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";

export function makeCanUseTool(deps: {
  rootSessionId: string;
  cwd: string;
  emitter: Emitter;
  subagents: Subagents;
  emitted: Set<string>;
}): CanUseTool {
  return async (toolName, input, options): Promise<PermissionResult> => {
    const child = options.agentID ? deps.subagents.childOfAgent(options.agentID) : undefined;
    const sessionId = child?.sessionId ?? deps.rootSessionId;
    const toolCallId = options.toolUseID;
    const diff = editDiff(toolName, input, deps.cwd);
    const diffContents: v2.ToolCallContent[] = diff ? [diffContent(diff)] : [];
    if (!deps.emitted.has(toolCallId)) {
      deps.emitted.add(toolCallId);
      deps.emitter.send(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        name: toolName,
        title: toolTitle(toolName, input),
        kind: toolKind(toolName),
        status: "in_progress",
        rawInput: input,
        ...(diffContents.length > 0 ? { content: diffContents } : {}),
        _meta: { claudeCode: { toolName } },
      });
    }
    const suggestions = options.suggestions;
    const permissionOptions: v2.PermissionOption[] = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    ];
    if (suggestions && suggestions.length > 0) {
      permissionOptions.push({ optionId: "allow-always", name: "Always allow", kind: "allow_always" });
    }
    permissionOptions.push({ optionId: "deny", name: "Deny", kind: "reject_once" });

    const subject: v2.RequestPermissionSubject =
      toolName === "Bash" && typeof input.command === "string"
        ? { type: "command", command: input.command, cwd: deps.cwd, toolCallId }
        : {
            type: "tool_call",
            toolCall: {
              toolCallId,
              name: toolName,
              kind: toolKind(toolName),
              rawInput: input,
              ...(diffContents.length > 0 ? { content: diffContents } : {}),
            },
          };
    const request: v2.RequestPermissionRequest = {
      sessionId,
      title: options.title ?? toolTitle(toolName, input),
      subject,
      options: permissionOptions,
    };
    if (options.agentID) deps.subagents.requestOpened(options.agentID);
    try {
      const response = await deps.emitter.requestPermission(request, options.signal);
      if (response.outcome.outcome === "selected") {
        if (response.outcome.optionId === "allow-once") {
          return { behavior: "allow", updatedInput: input };
        }
        if (response.outcome.optionId === "allow-always") {
          return {
            behavior: "allow",
            updatedInput: input,
            updatedPermissions: suggestions as PermissionUpdate[] | undefined,
          };
        }
      }
      return { behavior: "deny", message: "User denied the operation" };
    } catch (error) {
      log("permission request failed", error);
      return { behavior: "deny", message: "Permission request was cancelled", interrupt: true };
    } finally {
      if (options.agentID) deps.subagents.requestClosed(options.agentID);
    }
  };
}
