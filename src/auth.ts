import { spawnSync } from "node:child_process";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { resolveCliPath } from "./cli-path.js";

export const QODER_LOGIN_ARG = "login";

export function qoderAuthMethods(): v2.AuthMethod[] {
  return [
    {
      type: "terminal",
      methodId: "qoder-login",
      name: "Sign in to Qoder",
      description: "Run the login command in a terminal, then retry.",
      args: [QODER_LOGIN_ARG],
    },
  ];
}

export function runTerminalLogin(): number {
  const cli = resolveCliPath();
  if (!cli) {
    console.error("Qoder CLI not found. Install it or set QODERCLI_PATH to its executable.");
    return 1;
  }
  const result = spawnSync(cli, [QODER_LOGIN_ARG], { stdio: "inherit" });
  if (result.error) console.error(`Could not start Qoder CLI: ${result.error.message}`);
  if (result.signal) process.kill(process.pid, result.signal);
  return result.status ?? 1;
}

export function isAuthError(text: string): boolean {
  return /authentication[_ ](?:failed|required)|auth.*expired|unauthorized|not logged in|please login|sign in/i.test(
    text,
  );
}

export const AUTH_REQUIRED_CODE = -32000;
