import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Query, SDKResultMessage, SlashCommand } from "@qoder-ai/qoder-agent-sdk";
import { log, type Emitter } from "./utils.js";

/** Usage, title, commands and compaction reports around a turn. */
export class SessionReports {
  private titleSent = false;
  private titleSource = "";

  constructor(
    private readonly sessionId: string,
    private readonly emitter: Emitter,
  ) {}

  promptStarted(text: string): void {
    if (!this.titleSource) this.titleSource = text;
  }

  commands(commands: SlashCommand[]): void {
    if (commands.length === 0) return;
    this.emitter.send(this.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands.map((command) => ({
        type: "command" as const,
        name: command.name,
        description: command.description,
        ...(command.argumentHint ? { input: { type: "text" as const, hint: command.argumentHint } } : {}),
      })),
    });
  }

  turnEnded(result: SDKResultMessage, query: Query | undefined): void {
    const usage = result.usage as unknown as Record<string, number | undefined> | undefined;
    const input = usage?.input_tokens ?? 0;
    const output = usage?.output_tokens ?? 0;
    const cachedRead = usage?.cache_read_input_tokens ?? 0;
    const cachedWrite = usage?.cache_creation_input_tokens ?? 0;
    const modelUsage = (result as { modelUsage?: Record<string, { contextWindow?: number }> }).modelUsage;
    const size = Object.values(modelUsage ?? {}).find((m) => m.contextWindow)?.contextWindow ?? 0;
    if (size > 0) {
      this.emitter.send(this.sessionId, {
        sessionUpdate: "usage_update",
        used: input + cachedRead + cachedWrite,
        size,
      });
    }
    if (!this.titleSent && query) {
      this.titleSent = true;
      void query
        .generateSessionTitle(this.titleSource || "Session")
        .then((title) => {
          if (typeof title === "string" && title.length > 0) {
            this.emitter.send(this.sessionId, { sessionUpdate: "session_info_update", title });
          }
        })
        .catch((error) => log("title generation failed", error));
    }
  }

  idleUsage(result: SDKResultMessage | undefined): v2.Usage | undefined {
    const usage = result?.usage as unknown as Record<string, number | undefined> | undefined;
    if (!usage) return undefined;
    const input = usage.input_tokens ?? 0;
    const output = usage.output_tokens ?? 0;
    return {
      totalTokens: input + output,
      inputTokens: input,
      outputTokens: output,
      cachedReadTokens: usage.cache_read_input_tokens ?? 0,
      cachedWriteTokens: usage.cache_creation_input_tokens ?? 0,
    };
  }

  compaction(uuid: string): void {
    this.emitter.send(this.sessionId, {
      sessionUpdate: "compaction_update",
      compactionId: uuid,
      status: "completed",
    });
  }
}