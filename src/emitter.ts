import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

export interface Emitter {
  send(sessionId: string, update: v2.SessionUpdate): void;
  requestPermission(params: v2.RequestPermissionRequest, signal?: AbortSignal): Promise<v2.RequestPermissionResponse>;
  requestElicitation(params: v2.CreateElicitationRequest, signal?: AbortSignal): Promise<v2.CreateElicitationResponse>;
}

export function sendSessionMessage(
  emitter: Pick<Emitter, "send">,
  senderSessionId: string,
  recipientSessionId: string,
  messageId: string,
  text: string,
): void {
  const message = {
    sessionUpdate: "session_message" as const,
    messageId,
    senderSessionId,
    recipientSessionId,
    content: [{ type: "text" as const, text }],
  };
  emitter.send(senderSessionId, { ...message, recipientMessageId: messageId });
  emitter.send(recipientSessionId, { ...message, senderMessageId: messageId });
}
