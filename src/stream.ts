import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

interface BlockState {
  type: string;
  text: string;
  /** Full text of a consolidated frame that arrived before the deltas ended. */
  consolidated?: string;
}

/**
 * Tracks what stream_event deltas already delivered, so the consolidated
 * assistant message only emits the unstreamed remainder (no duplicates).
 * Matching is by content prefix, not event order: Qoder may deliver the
 * consolidated block before its content_block_stop.
 */
export class StreamLedger {
  private apiMessageId: string | undefined;
  private open = new Map<number, BlockState>();
  private delivered: BlockState[] = [];

  /** The API message id that groups this turn's chunks, when known. */
  messageId(): string | undefined {
    return this.apiMessageId;
  }

  /** One stream_event as zero or more v2 updates. */
  event(event: Record<string, unknown>, messageId: string): v2.SessionUpdate[] {
    const type = event.type;
    if (type === "message_start") {
      const message = event.message as { id?: string } | undefined;
      this.apiMessageId = message?.id;
      this.open.clear();
      this.delivered = [];
      return [];
    }
    if (type === "content_block_start") {
      const index = event.index as number;
      const block = (event.content_block ?? {}) as { type?: string };
      this.open.set(index, { type: block.type ?? "unknown", text: "" });
      return [];
    }
    if (type === "content_block_delta") {
      const index = event.index as number;
      const delta = (event.delta ?? {}) as Record<string, unknown>;
      const state = this.open.get(index);
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        if (state) state.text += delta.text;
        return [
          { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: delta.text } },
        ];
      }
      if (
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string" &&
        delta.thinking.length > 0
      ) {
        if (state) state.text += delta.thinking;
        return [
          { sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: delta.thinking } },
        ];
      }
      return [];
    }
    if (type === "content_block_stop") {
      const index = event.index as number;
      const state = this.open.get(index);
      this.open.delete(index);
      if (!state) return [];
      // A consolidated frame named more text than the deltas delivered:
      // emit the missing tail now that the block is complete.
      if (state.consolidated && state.consolidated.startsWith(state.text) && state.consolidated.length > state.text.length) {
        const tail = state.consolidated.slice(state.text.length);
        const chunk =
          state.type === "thinking"
            ? ({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: tail } } as v2.SessionUpdate)
            : ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: tail } } as v2.SessionUpdate);
        return [chunk];
      }
      if (state.text.length > 0) this.delivered.push(state);
      return [];
    }
    return [];
  }

  /**
   * Match a consolidated block against streamed content. `done` means the
   * block was already (or will be) delivered by deltas; nothing to emit now.
   * Open blocks count too: the consolidated frame can arrive before
   * content_block_stop, and the remaining deltas still follow it.
   */
  takeStreamed(block: { type?: string; text?: string; thinking?: string }): { done: boolean } {
    const type = block.type ?? "";
    const full = type === "text" ? (block.text ?? "") : (block.thinking ?? "");
    if (full.length === 0) return { done: false };
    const candidates = [...this.delivered, ...this.open.values()];
    for (const entry of candidates) {
      if (entry.type !== type || entry.text.length === 0) continue;
      if (full === entry.text) {
        this.removeEntry(entry);
        return { done: true };
      }
      if (full.startsWith(entry.text)) {
        entry.consolidated = full;
        return { done: true };
      }
    }
    return { done: false };
  }

  private removeEntry(entry: BlockState): void {
    const deliveredIndex = this.delivered.indexOf(entry);
    if (deliveredIndex >= 0) {
      this.delivered.splice(deliveredIndex, 1);
      return;
    }
    for (const [index, state] of this.open) {
      if (state === entry) {
        this.open.delete(index);
        break;
      }
    }
  }
}