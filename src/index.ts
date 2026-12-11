import { Writable } from "node:stream";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { shutdownDaemon } from "@qoder-ai/qoder-agent-sdk";
import { qoderAgentApp } from "./agent.js";
import { QODER_LOGIN_ARG, runTerminalLogin } from "./auth.js";
import { log } from "./log.js";
import { qoderV1CompatApp } from "./v1-compat.js";

if (process.argv.slice(2).at(-1) === QODER_LOGIN_ARG) process.exit(runTerminalLogin());

// stdout carries JSON-RPC only; everything else goes to stderr.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.warn = (...args: unknown[]) => console.error(...args);

const input = new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on("data", (chunk: Buffer) => controller.enqueue(chunk));
    process.stdin.on("end", () => controller.close());
    process.stdin.on("error", (error) => controller.error(error));
  },
});
const output = Writable.toWeb(process.stdout);

const app = qoderAgentApp();
const connection = v2
  .agentProtocolRouter()
  .withV1(qoderV1CompatApp())
  .withV2(app)
  .connect(v2.ndJsonStream(output, input));

let closing = false;
const shutdown = (exitCode = 0) => {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(exitCode), 1_500).unref();
  void shutdownDaemon()
    .catch((error) => log("SDK daemon shutdown failed", error))
    .finally(() => {
      clearTimeout(deadline);
      process.exit(exitCode);
    });
};
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
process.stdin.on("end", () => shutdown());

connection.closed.catch((error) => {
  log("connection closed with error", error);
  shutdown(1);
});
