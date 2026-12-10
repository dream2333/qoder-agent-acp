import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { qoderAgentApp } from "./agent.js";
import { log } from "./utils.js";

// stdout carries JSON-RPC only; everything else goes to stderr.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.warn = (...args: unknown[]) => console.error(...args);

const output = new WritableStream<Uint8Array>({
  write(chunk) {
    return new Promise<void>((resolve, reject) => {
      process.stdout.write(chunk, (error) => (error ? reject(error) : resolve()));
    });
  },
});

const input = new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
    process.stdin.on("end", () => controller.close());
    process.stdin.on("error", (error) => controller.error(error));
  },
});

const app = qoderAgentApp();
const connection = v2.agentProtocolRouter().withV2(app).connect(v2.ndJsonStream(output, input));

const shutdown = () => {
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);

connection.closed.catch((error) => {
  log("connection closed with error", error);
  process.exit(1);
});
