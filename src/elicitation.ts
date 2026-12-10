import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ElicitationResult, OnElicitation } from "@qoder-ai/qoder-agent-sdk";
import { log } from "./utils.js";

export interface ElicitationChannel {
  requestElicitation(
    params: v2.CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<v2.CreateElicitationResponse>;
}

/** Qoder CLI form elicitations (AskUserQuestion) as ACP elicitation/create. */
export function makeOnElicitation(deps: {
  sessionId: string;
  channel: ElicitationChannel;
}): OnElicitation {
  return async (request, options): Promise<ElicitationResult> => {
    if (request.mode === "url") {
      return { action: "decline" };
    }
    const params = {
      mode: "form" as const,
      sessionId: deps.sessionId,
      message: request.message,
      requestedSchema: (request.requestedSchema ?? { type: "object" }) as v2.ElicitationSchema,
      ...(request.title ? { title: request.title } : {}),
    };
    try {
      const response = await deps.channel.requestElicitation(
        params as v2.CreateElicitationRequest,
        options.signal,
      );
      if (response.action === "accept") {
        return {
          action: "accept",
          content: (response.content ?? undefined) as Record<string, string | number | boolean | string[]> | undefined,
        };
      }
      return { action: response.action === "cancel" ? "cancel" : "decline" };
    } catch (error) {
      log("elicitation failed", error);
      return { action: "cancel" };
    }
  };
}