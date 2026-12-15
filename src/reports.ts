import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {
  ModelInfo,
  Query,
  SDKAPIRetryMessage,
  SDKModelQueueStatusMessage,
  SDKResultMessage,
  SlashCommand,
} from "@qoder-ai/qoder-agent-sdk";
import type { Emitter } from "./emitter.js";
import { log } from "./log.js";
import { defaultContextWindow } from "./model-catalog.js";

/** Usage, title, commands and compaction reports around a turn. */
export class SessionReports {
  private titleFinished = false;
  private titleSource = "";
  private titleQuery: Query | undefined;
  private queuedRequest: string | undefined;
  private lastRetry: { attempt: number; maxRetries: number } | undefined;
  private suggestedPrompt = "";

  constructor(
    private readonly sessionId: string,
    private readonly emitter: Emitter,
  ) {}

  promptStarted(text: string): void {
    if (!this.titleSource && !text.trimStart().startsWith("/")) this.titleSource = text;
    this.suggestion("");
  }

  suggestion(text: string): void {
    const prompt = text.trim();
    if (prompt === this.suggestedPrompt) return;
    this.suggestedPrompt = prompt;
    this.emitter.send(this.sessionId, {
      sessionUpdate: "prompt_suggestions_update",
      suggestions: prompt ? [{ prompt: [{ type: "text", text: prompt }] }] : [],
    });
  }

  modelWait(message: SDKAPIRetryMessage | SDKModelQueueStatusMessage): void {
    if (message.subtype === "api_retry") {
      const { attempt, max_retries, retry_delay_ms, error_status } = message;
      // The CLI repeats the same attempt during a long Retry-After countdown.
      if (this.lastRetry?.attempt === attempt) return;
      this.lastRetry = { attempt, maxRetries: max_retries };
      log("model retry", this.sessionId, { attempt, max_retries, retry_delay_ms, error_status });
      const status = error_status == null ? "" : ` (HTTP ${error_status})`;
      this.emitter.send(this.sessionId, {
        sessionUpdate: "notice",
        severity: "warning",
        title: `Qoder is retrying the model request${status}`,
        description: `Retry ${attempt} of ${max_retries} in ${retry_delay_ms / 1000}s.`,
      });
      return;
    }
    // Polls may have different request IDs within the same queue wait.
    if (message.status === "queued") {
      if (this.queuedRequest === message.request_set_id) return;
      this.queuedRequest = message.request_set_id;
    } else {
      if (this.queuedRequest !== message.request_set_id) return;
      this.queuedRequest = undefined;
    }
    this.emitter.send(this.sessionId, {
      sessionUpdate: "notice",
      severity: "info",
      title: message.status === "queued" ? "Waiting for Qoder model capacity" : "Qoder model capacity is available",
    });
  }

  resetModelWait(): void {
    this.lastRetry = undefined;
    this.queuedRequest = undefined;
  }

  modelRetry(): { attempt: number; maxRetries: number } | undefined {
    return this.lastRetry;
  }

  close(): void {
    this.titleQuery = undefined;
  }

  retireQuery(query: Query): void {
    if (this.titleQuery === query) this.titleQuery = undefined;
  }

  commands(commands: SlashCommand[], capabilities?: ReadonlySet<string>): void {
    const goalHint = capabilities?.has("goal_v1")
      ? [
          "<objective>" + (capabilities.has("goal_max_turns_v1") ? " [--turns N]" : "") + " [--credits N]",
          "status",
          "pause",
          ...(capabilities.has("goal_resume_v1") ? ["resume"] : []),
          "budget <N|clear>",
          "clear",
        ].join(" | ")
      : undefined;
    this.emitter.send(this.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands.map((command) => {
        const hint = command.name === "goal" && goalHint ? goalHint : command.argumentHint;
        return {
          type: "command" as const,
          name: command.name,
          description: command.description,
          ...(hint ? { input: { type: "text" as const, hint } } : {}),
        };
      }),
    });
  }

  turnEnded(result: SDKResultMessage, query: Query | undefined, catalog: ModelInfo[], contextWindow?: number): void {
    const usage = result.usage as unknown as Record<string, number | undefined> | undefined;
    const input = usage?.input_tokens ?? 0;
    const cachedRead = usage?.cache_read_input_tokens ?? 0;
    const cachedWrite = usage?.cache_creation_input_tokens ?? 0;
    // Older Qoder workers report 0 here. Use the running query's override or the catalog in that case.
    const modelUsage = (result as { modelUsage?: Record<string, { contextWindow?: number }> }).modelUsage ?? {};
    const resolvedModel = Object.keys(modelUsage)[0];
    const model = catalog.find((m) => m.value === resolvedModel || m.modelId === resolvedModel);
    const size =
      Object.values(modelUsage).find((usage) => usage.contextWindow)?.contextWindow ??
      contextWindow ??
      defaultContextWindow(model) ??
      model?.maxInputTokens ??
      0;
    const ratio = usage?.context_usage_ratio;
    const used = size > 0 && typeof ratio === "number" ? Math.round(ratio * size) : input + cachedRead + cachedWrite;
    const credits = (result as { total_credits?: number }).total_credits;
    if (size > 0) {
      this.emitter.send(this.sessionId, {
        sessionUpdate: "usage_update",
        used,
        size,
        ...(typeof credits === "number" && credits > 0 ? { cost: { amount: credits, currency: "credits" } } : {}),
      });
    }
    if (result.subtype === "success" && !this.titleFinished && !this.titleQuery && query)
      void this.generateTitle(query);
  }

  private async generateTitle(query: Query): Promise<void> {
    this.titleQuery = query;
    try {
      const title = await query.generateSessionTitle(this.titleSource || "Session");
      if (this.titleQuery === query && typeof title === "string" && title.length > 0) {
        this.emitter.send(this.sessionId, { sessionUpdate: "session_info_update", title });
      }
    } catch (error) {
      if (this.titleQuery === query) log("title generation failed", error);
    } finally {
      if (this.titleQuery === query) {
        this.titleFinished = true;
        this.titleQuery = undefined;
      }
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
