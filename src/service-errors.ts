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
    details: string;
  };
}

// The SDK wraps upstream HTTP failures as "<operation> failed (<status>): <body>",
// often with a gateway HTML page as the body. Match the stable wrapper phrasing.
const HTTP_FAILURE = /\bfailed \((\d{3})\)/;
const HTML_TITLE = /<title[^>]*>\s*([^<]*?)\s*<\/title>/i;
const NETWORK_FAILURE =
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND)\b|socket hang up|fetch failed/i;

/** Classifies a raw Qoder SDK failure text, or returns undefined when no rule anchors on it. */
export function classifyServiceFailure(text: string): ServiceFailure | undefined {
  const http = text.match(HTTP_FAILURE);
  if (http) {
    const status = Number(http[1]);
    const title = text.match(HTML_TITLE)?.[1];
    const label = title ? ` (${title})` : "";
    if (status === 401 || status === 403) {
      return failure(
        text,
        "auth_required",
        "access",
        ["login"],
        status,
        `Qoder rejected the credentials (${status}). Sign in again to continue.`,
      );
    }
    if (status === 429) {
      return failure(
        text,
        "rate_limited",
        "limit",
        ["retry"],
        status,
        "Qoder is rate limiting requests (429). Retry the turn shortly.",
      );
    }
    if (status >= 500) {
      const reason = status === 504 ? "gateway_timeout" : "server_error";
      return failure(
        text,
        reason,
        "service",
        ["retry"],
        status,
        `Qoder service returned ${status}${label}; retry the turn to continue.`,
      );
    }
    return failure(text, "bad_request", "request", [], status, `Qoder rejected the request (${status}).`);
  }
  if (NETWORK_FAILURE.test(text)) {
    return failure(
      text,
      "connection_lost",
      "connection",
      ["retry"],
      undefined,
      "The connection to Qoder was lost. Check the network and retry the turn.",
    );
  }
  return undefined;
}

function failure(
  details: string,
  reason: string,
  category: FailureCategory,
  actions: FailureAction[],
  status: number | undefined,
  message: string,
): ServiceFailure {
  return { message, data: { reason, category, actions, ...(status !== undefined ? { status } : {}), details } };
}

/** The turn-end error for a raw failure text: auth lane first, then service classification, then passthrough. */
export function turnError(text: string, authExpired: boolean): v2.Error {
  if (authExpired || isAuthError(text)) return { code: AUTH_REQUIRED_CODE, message: text };
  const classified = classifyServiceFailure(text);
  if (!classified) return { code: -32603, message: text };
  return {
    code: classified.data.reason === "auth_required" ? AUTH_REQUIRED_CODE : -32603,
    message: classified.message,
    data: classified.data,
  };
}
