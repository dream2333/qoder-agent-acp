import * as fs from "node:fs";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

export interface Emitter {
  send(sessionId: string, update: v2.SessionUpdate): void;
  requestPermission(
    params: v2.RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<v2.RequestPermissionResponse>;
  requestElicitation(
    params: v2.CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<v2.CreateElicitationResponse>;
}

export function log(...args: unknown[]): void {
  console.error("[qoder-agent-acp]", ...args);
  const file = process.env.QODER_ACP_DEBUG_LOG ?? "/tmp/qoder-agent-acp.log";
  try {
    fs.appendFileSync(
      file,
      `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`,
    );
  } catch {
    // logging must never break the adapter
  }
}

/** A single-consumer async queue with push semantics, for the SDK input stream. */
export class Pushable<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private waiting: ((result: IteratorResult<T>) => void) | undefined;
  private done = false;

  push(value: T): void {
    if (this.done) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value, done: false });
    } else {
      this.queue.push(value);
    }
  }

  end(): void {
    this.done = true;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }
}