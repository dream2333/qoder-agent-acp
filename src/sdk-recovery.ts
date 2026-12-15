import { setTimeout as delay } from "node:timers/promises";
import { isAuthError } from "./auth.js";
import { classifyServiceFailure, sdkError } from "./service-errors.js";
import { log } from "./log.js";

const MAX_RETRIES = 2;

function transient(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return false;
  const { text, code } = sdkError(error);
  if (isAuthError(text) || code === "ABORT_ERR") return false;
  const retryable = error && typeof error === "object" && "retryable" in error ? error.retryable : undefined;
  if (retryable === false) return false;
  const failure = classifyServiceFailure(text, code);
  if (!failure) return retryable === true;
  return (
    failure.data.category === "service" ||
    (failure.data.category === "connection" && failure.data.reason !== "certificate_error")
  );
}

/** Only for read-only probes and startup before handing any prompt to the SDK. */
export async function recoverSdk<T>(
  operation: string,
  signal: AbortSignal,
  run: () => Promise<T>,
  onRetry?: (attempt: number, max: number, delayMs: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      if (signal.aborted || attempt > MAX_RETRIES || !transient(error)) throw error;
      const delayMs = Math.round(250 * 2 ** (attempt - 1) * (1 + Math.random() * 0.25));
      log("SDK retry", operation, { attempt, delayMs });
      onRetry?.(attempt, MAX_RETRIES, delayMs);
      await delay(delayMs, undefined, { signal });
    }
  }
}
