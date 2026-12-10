import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

export interface Emitter {
  send(sessionId: string, update: v2.SessionUpdate): void;
  requestPermission(params: v2.RequestPermissionRequest, signal?: AbortSignal): Promise<v2.RequestPermissionResponse>;
  requestElicitation(params: v2.CreateElicitationRequest, signal?: AbortSignal): Promise<v2.CreateElicitationResponse>;
}
