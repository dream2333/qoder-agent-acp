import { describe, expect, it } from "vite-plus/test";
import { AUTH_REQUIRED_CODE } from "../auth.js";
import { classifyServiceFailure, sdkError, turnError } from "../service-errors.js";

const gateway504 =
  'inference.remoteChat.stream failed (504): <html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n<body bgcolor="white">\r\n<center><h1>504 Gateway Time-out</h1></center>\r\n<hr><center>alibaba-ga</center>\r\n</body>\r\n</html>';

describe("service failure classification", () => {
  it.each([
    "inference.remoteChat.stream failed: HTTP 504",
    "Remote Chat envelope reports status 504: upstream timeout",
    "Model request failed (HTTP 504): timed out",
    "Model request failed (model fast, HTTP 504): timed out",
  ])("recognizes current CLI gateway failures in %s", (text) => {
    expect(turnError(text, false).data).toMatchObject({ reason: "gateway_timeout", status: 504 });
  });

  it("prefers explicit HTTP status and auth over an SDK timeout code", () => {
    expect(turnError("Timed out", false, "504").data).toMatchObject({ status: 504 });
    expect(turnError("request failed (403)", false, 504).data).toMatchObject({
      status: 403,
      reason: "access_denied",
      actions: [],
    });
    expect(turnError("Please login", false, 504).code).toBe(AUTH_REQUIRED_CODE);
    expect(turnError("Tool failed (5040)", false, "unknown").data).toBeUndefined();
  });

  it("classifies a gateway 504 with an HTML body", () => {
    const failure = classifyServiceFailure(gateway504);
    expect(failure?.message).toBe("Qoder gateway timed out (504). Check completed actions before retrying.");
    expect(failure?.data).toEqual({
      reason: "gateway_timeout",
      category: "service",
      actions: ["retry"],
      status: 504,
      details: gateway504,
    });
  });

  it("classifies other 5xx without a title", () => {
    const failure = classifyServiceFailure("inference.remoteChat.stream failed (502): bad gateway");
    expect(failure?.message).toBe("Qoder service returned 502. Check completed actions before retrying.");
    expect(failure?.data.reason).toBe("server_error");
    expect(failure?.data.actions).toEqual(["retry"]);
  });

  it("classifies rate limits, auth refusals, and bad requests", () => {
    expect(classifyServiceFailure("request failed (429): slow down")?.data).toMatchObject({
      reason: "rate_limited",
      category: "limit",
      actions: ["retry"],
    });
    expect(classifyServiceFailure("request failed (401): denied")?.data).toMatchObject({
      reason: "auth_required",
      category: "access",
      actions: ["login"],
    });
    expect(classifyServiceFailure("request failed (400): malformed")?.data).toMatchObject({
      reason: "bad_request",
      category: "request",
      actions: [],
    });
  });

  it("classifies connection failures without an HTTP status", () => {
    for (const text of ["read ECONNRESET", "socket hang up", "fetch failed", "connect ETIMEDOUT 1.2.3.4:443"]) {
      const failure = classifyServiceFailure(text);
      expect(failure?.data.reason, text).toBe("connection_lost");
      expect(failure?.data.category, text).toBe("connection");
      expect(failure?.data.actions, text).toEqual(["retry"]);
      expect(failure?.data.status, text).toBeUndefined();
    }
  });

  it.each([
    [400, "bad_request", []],
    [401, "auth_required", ["login"]],
    [403, "access_denied", []],
    [404, "bad_request", []],
    [408, "request_timeout", ["retry"]],
    [409, "bad_request", []],
    [413, "input_too_large", ["new_session"]],
    [422, "bad_request", []],
    [429, "rate_limited", ["retry"]],
    [500, "server_error", ["retry"]],
    [502, "server_error", ["retry"]],
    [503, "server_error", ["retry"]],
    [504, "gateway_timeout", ["retry"]],
    [529, "server_error", ["retry"]],
  ] as const)("handles HTTP %i from text or the SDK error code", (status, reason, actions) => {
    const expected = { status, reason, actions };
    expect(turnError(`request failed (${status})`, false).data).toMatchObject(expected);
    expect(turnError("Request failed", false, status).data).toMatchObject(expected);
    expect(turnError("Request failed", false, String(status)).data).toMatchObject(expected);
  });

  it.each([
    ["first payload timeout", "stream_timeout"],
    ["stream idle timeout", "stream_timeout"],
    ["first token timed out", "stream_timeout"],
    ["UND_ERR_SOCKET", "connection_lost"],
    ["UND_ERR_HEADERS_TIMEOUT", "connection_lost"],
    ["EAI_AGAIN", "connection_lost"],
    ["daemon open_session request timed out after 120000ms", "sdk_timeout"],
    ["DAEMON_HEARTBEAT_TIMEOUT", "sdk_disconnected"],
    ["Qoder CLI daemon exited with code 1", "sdk_disconnected"],
    ["Transport has been closed", "sdk_disconnected"],
  ])("classifies %s", (text, reason) => {
    expect(turnError(text, false).data).toMatchObject({ reason, category: "connection", actions: ["retry"] });
  });

  it("uses a nested certificate error ahead of a generic fetch error and omits process stderr", () => {
    const { text, code } = sdkError(new Error("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }));
    expect(turnError(text, false, code).data).toMatchObject({ reason: "certificate_error", actions: [] });
    expect(sdkError(new Error("Qoder CLI daemon exited with code 1\ndaemon stderr:\nprivate")).text).not.toContain(
      "private",
    );
    expect(turnError("Internal business error", false, 40001).data).toBeUndefined();
  });

  it("leaves unrecognized failures alone", () => {
    expect(classifyServiceFailure("The agent turn failed")).toBeUndefined();
    expect(classifyServiceFailure("something went wrong")).toBeUndefined();
  });
});

describe("turnError", () => {
  it("keeps the auth lane ahead of classification", () => {
    expect(turnError("Please login again", false)).toEqual({ code: AUTH_REQUIRED_CODE, message: "Please login again" });
    expect(turnError(gateway504, true)).toEqual({ code: AUTH_REQUIRED_CODE, message: gateway504 });
  });

  it("routes classified auth refusals to the auth code", () => {
    const error = turnError("request failed (401): denied", false);
    expect(error.code).toBe(AUTH_REQUIRED_CODE);
    expect(error.data).toMatchObject({ reason: "auth_required" });
  });

  it("attaches structured data to classified service failures", () => {
    const error = turnError(gateway504, false);
    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain("<html>");
    expect(error.data).toMatchObject({ reason: "gateway_timeout", actions: ["retry"], status: 504 });
  });

  it("passes unrecognized failures through unchanged", () => {
    expect(turnError("The agent turn failed", false)).toEqual({ code: -32603, message: "The agent turn failed" });
  });
});
