import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

/** T3 shows the terminal command; the user runs it outside the session. */
export function qoderAuthMethods(): v2.AuthMethod[] {
  return [
    {
      type: "terminal",
      methodId: "qoder-login",
      name: "Sign in to Qoder",
      description: "Run the login command in a terminal, then retry.",
      args: ["login"],
    },
  ];
}

export function isAuthError(text: string): boolean {
  return /authentication_failed|auth.*expired|unauthorized|not logged in|please login|sign in/i.test(text);
}

export const AUTH_REQUIRED_CODE = -32000;
