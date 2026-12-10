import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";

export interface ChildRecord {
  sessionId: string;
  rootSessionId: string;
}

/**
 * Every child a `subagent_update` announced, until its root session closes.
 * A client cannot prompt or otherwise change a child: any request naming one
 * fails with -32602, except `session/cancel` (handled before this guard).
 */
export class AnnouncedChildren {
  private readonly byChild = new Map<string, ChildRecord>();

  add(childSessionId: string, rootSessionId: string): void {
    this.byChild.set(childSessionId, { sessionId: childSessionId, rootSessionId });
  }

  childOf(sessionId: string): ChildRecord | undefined {
    return this.byChild.get(sessionId);
  }

  rootClosed(rootSessionId: string): void {
    for (const [childId, record] of this.byChild) {
      if (record.rootSessionId === rootSessionId) this.byChild.delete(childId);
    }
  }
}

export function restrictedChild(children: AnnouncedChildren, sessionId: string): void {
  if (children.childOf(sessionId)) {
    throw RequestError.invalidParams(
      `Session ${sessionId} is a subagent session; only session/cancel may name it`,
    );
  }
}