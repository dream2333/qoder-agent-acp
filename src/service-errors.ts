import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AUTH_REQUIRED_CODE, isAuthError } from "./auth.js";

export type FailureAction = "retry" | "login" | "new_session";
export type FailureCategory = "access" | "connection" | "limit" | "request" | "service";

export interface ServiceFailure {
  message: string;
  data: {
    reason: string;
    category: FailureCategory;
    actions: FailureAction[];
    status?: number;
    modelRetry?: { attempt: number; maxRetries: number };
    details: string;
  };
}

// Prefer the explicit HTTP wrapper. Qoder also uses error_code for non-HTTP business errors.
const HTTP_FAILURE =
  /\b(?:failed \((?:model [^,()]+, )?(?:HTTP )?([45]\d{2})\)|(?:failed: HTTP |Remote Chat envelope reports status )([45]\d{2})\b)/i;
const HTTP_CODE = /^(?:400|401|403|404|408|409|413|422|429|5\d{2})$/;
const NETWORK_FAILURE =
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))\b|socket hang up|fetch failed|socket (?:connection was closed unexpectedly|is closed)/i;
const SDK_DISCONNECT =
  /\b(?:QODER_CLI_PROCESS_ERROR|DAEMON_HEARTBEAT_TIMEOUT|DAEMON_CONNECTION_CLOSED|transport (?:has been )?closed|daemon (?:connection )?(?:closed|disconnected|is not ready|stopped responding|exited|terminated)|Qoder query ended before completing the turn)\b/i;
const SDK_TIMEOUT =
  /\bCONTROL_REQUEST_TIMEOUT\b|daemon did not initialize within|(?:daemon \w+ request|SDK startup|initialization|session open) timed out/i;
const STREAM_TIMEOUT =
  /first (?:payload|token|byte) (?:timeout|timed out)|stream (?:idle )?tim(?:eout|ed out)|\b(?:first_payload_timeout|stream_idle_timeout)\b/i;
const CERTIFICATE_ERROR =
  /\b(?:CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)\b|certificate (?:has expired|verify failed)|self.signed certificate/i;

export function classifyServiceFailure(text: string, errorCode?: string | number): ServiceFailure | undefined {
  const http = text.match(HTTP_FAILURE);
  const code = String(errorCode ?? "");
  const status = http ? Number(http[1] ?? http[2]) : HTTP_CODE.test(code) ? Number(code) : undefined;
  function failure(
    reason: string,
    category: FailureCategory,
    actions: FailureAction[],
    message: string,
  ): ServiceFailure {
    return { message, data: { reason, category, actions, ...(status !== undefined ? { status } : {}), details: text } };
  }

  if (status === 401 || /^(?:AUTH_PAYLOAD_REQUIRED|AUTHENTICATION_FAILED|AUTH_EXPIRED)$/i.test(code)) {
    return failure("auth_required", "access", ["login"], "Qoder requires authentication. Sign in again to continue.");
  }
  if (status === 403) {
    return failure(
      "access_denied",
      "access",
      [],
      "Qoder denied access (403). Check your account and model permissions.",
    );
  }
  if (status === 408) {
    return failure(
      "request_timeout",
      "connection",
      ["retry"],
      "Qoder request timed out (408). Check completed actions before retrying.",
    );
  }
  if (status === 429) {
    return failure("rate_limited", "limit", ["retry"], "Qoder is rate limiting requests (429). Wait before retrying.");
  }
  if (status === 413 || code === "SDK_INPUT_TOO_LARGE" || code === "prompt_too_long") {
    return failure(
      "input_too_large",
      "request",
      ["new_session"],
      "The request is too large. Reduce the input or start a shorter conversation.",
    );
  }
  if (status !== undefined) {
    if (status >= 500) {
      return failure(
        status === 504 ? "gateway_timeout" : "server_error",
        "service",
        ["retry"],
        status === 504
          ? "Qoder gateway timed out (504). Check completed actions before retrying."
          : `Qoder service returned ${status}. Check completed actions before retrying.`,
      );
    }
    return failure(
      "bad_request",
      "request",
      [],
      `Qoder rejected the request (${status}). Check the model and request settings.`,
    );
  }
  const diagnostic = `${code} ${text}`;
  if (CERTIFICATE_ERROR.test(diagnostic)) {
    return failure(
      "certificate_error",
      "connection",
      [],
      "Qoder could not verify the server certificate. Check the certificate and system clock.",
    );
  }
  if (SDK_TIMEOUT.test(diagnostic)) {
    return failure(
      "sdk_timeout",
      "connection",
      ["retry"],
      "The Qoder CLI did not respond in time. Check completed actions before retrying.",
    );
  }
  if (SDK_DISCONNECT.test(diagnostic)) {
    return failure(
      "sdk_disconnected",
      "connection",
      ["retry"],
      "The Qoder CLI connection closed. Check completed actions before retrying. The next prompt will reconnect.",
    );
  }
  if (STREAM_TIMEOUT.test(diagnostic)) {
    return failure(
      "stream_timeout",
      "connection",
      ["retry"],
      "The Qoder response stream timed out. Check completed actions before retrying.",
    );
  }
  if (NETWORK_FAILURE.test(diagnostic)) {
    return failure(
      "connection_lost",
      "connection",
      ["retry"],
      "The connection to Qoder was lost. Check the network and completed actions before retrying.",
    );
  }
  return undefined;
}

export function sdkError(error: unknown): { text: string; code?: string | number } {
  // Process errors can append the CLI's stderr, which is not a user-facing diagnostic.
  const text = (error instanceof Error ? error.message : String(error)).split("\ndaemon stderr:\n", 1)[0] ?? "";
  for (const source of [error, error instanceof Error ? error.cause : undefined]) {
    if (!source || typeof source !== "object" || !("code" in source)) continue;
    if (typeof source.code === "string" || typeof source.code === "number") return { text, code: source.code };
  }
  return { text };
}

export function turnError(
  text: string,
  authExpired: boolean,
  errorCode?: string | number,
): v2.Error & { data?: ServiceFailure["data"] } {
  if (authExpired || isAuthError(text)) return { code: AUTH_REQUIRED_CODE, message: text };
  const classified = classifyServiceFailure(text, errorCode);
  if (!classified) return { code: -32603, message: text };
  return {
    code: classified.data.reason === "auth_required" ? AUTH_REQUIRED_CODE : -32603,
    message: classified.message,
    data: classified.data,
  };
}
