import { describe, expect, it } from "vite-plus/test";
import { AUTH_REQUIRED_CODE } from "../auth.js";
import { classifyServiceFailure, turnError } from "../service-errors.js";

const gateway504 =
  'inference.remoteChat.stream failed (504): <html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n<body bgcolor="white">\r\n<center><h1>504 Gateway Time-out</h1></center>\r\n<hr><center>alibaba-ga</center>\r\n</body>\r\n</html>';

describe("service failure classification", () => {
  it("classifies a gateway 504 with an HTML body", () => {
    const failure = classifyServiceFailure(gateway504);
    expect(failure?.message).toBe("Qoder service returned 504 (504 Gateway Time-out); retry the turn to continue.");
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
    expect(failure?.message).toBe("Qoder service returned 502; retry the turn to continue.");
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
    const error = turnError("request failed (403): denied", false);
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
