import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function runClient(
  { launcher = "qoder-agent-acp", timeoutMs = 30_000, cwd, onUpdate, allowTools = false, shutdownSignal },
  run,
) {
  const entry = isAbsolute(launcher) ? launcher : fileURLToPath(new URL(`../bin/${launcher}`, import.meta.url));
  const [command, args] = process.platform === "win32" ? [process.execPath, [entry]] : [entry, []];
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, QODER_ACP_PERMISSION_MODE: "default" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  const { promise: stopped, reject: fail } = Promise.withResolvers();
  const timer = setTimeout(() => fail(new Error(`ACP client timed out after ${timeoutMs} ms`)), timeoutMs);
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve(signal ?? code)));

  child.once("error", fail);
  child.stdin.on("error", fail);
  child.once("exit", (code, signal) => fail(new Error(`Adapter exited (${signal ?? code})`)));

  function write(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      write({ id, method, params });
    });
  }

  lines.on("line", (line) => {
    try {
      const message = JSON.parse(line);
      if (message.method === "session/update") {
        const { sessionId, update } = message.params;
        onUpdate?.({ sid: sessionId, update });
      } else if (message.method && message.id !== undefined) {
        if (message.method === "session/request_permission") {
          const allowed = message.params.options.find((option) => option.kind === "allow_once");
          const outcome =
            allowTools && allowed ? { outcome: "selected", optionId: allowed.optionId } : { outcome: "cancelled" };
          write({ id: message.id, result: { outcome } });
        } else {
          write({ id: message.id, error: { code: -32601, message: "Unsupported client request" } });
        }
      } else if (pending.has(message.id)) {
        const { resolve, reject, method } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      }
    } catch (error) {
      fail(error);
    }
  });

  let result;
  let exit;
  try {
    result = await Promise.race([stopped, run(request)]);
  } finally {
    clearTimeout(timer);
    lines.close();
    if (shutdownSignal) child.kill(shutdownSignal);
    else child.stdin.end();
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      exit = await closed;
    } finally {
      clearTimeout(killTimer);
    }
  }
  if (exit !== 0) throw new Error(`Adapter failed during shutdown (${exit})`);
  return result;
}

export async function initialize(request, name, capabilities = {}) {
  const result = await request("initialize", {
    protocolVersion: 2,
    info: { name, version: "0.1.0" },
    capabilities,
  });
  if (result.protocolVersion !== 2 || result.info?.name !== "qoder-agent-acp") {
    throw new Error("Expected a Qoder ACP v2 initialize response");
  }
  return result;
}
