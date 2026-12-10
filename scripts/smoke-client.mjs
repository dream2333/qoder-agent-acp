// Raw ndjson JSON-RPC smoke client: spawns the adapter, forces a subagent
// delegation, and checks the ACP v2 subagent wire contract.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cwd = "/tmp/qoder-acp-smoke";
mkdirSync(cwd, { recursive: true });
for (let i = 0; i < 5; i++) writeFileSync(path.join(cwd, `file-${i}.txt`), "x".repeat(100 * (i + 1)));

const child = spawn(path.join(root, "bin", "claude-agent-acp"), [], {
  env: { ...process.env, QODER_ACP_PERMISSION_MODE: "bypassPermissions" },
  stdio: ["pipe", "pipe", "inherit"],
});

let nextId = 1;
const pending = new Map();
const events = [];
let sessionId;
let done;
const finished = new Promise((resolve) => (done = resolve));

function send(method, params, isNotification = false) {
  const msg = isNotification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: nextId++, method, params };
  child.stdin.write(JSON.stringify(msg) + "\n");
  if (isNotification) return Promise.resolve();
  return new Promise((resolve, reject) => pending.set(msg.id, { resolve, reject }));
}

const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    console.error("non-json:", line.slice(0, 200));
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
    return;
  }
  if (msg.method === "session/update") {
    const { sessionId: sid, update } = msg.params;
    events.push({ sid, update });
    const tag = sid === sessionId ? "root" : "child";
    if (update.sessionUpdate === "agent_message_chunk") {
      console.log(`[${tag}] text:`, update.content.text.slice(0, 100).replace(/\n/g, " "));
    } else if (update.sessionUpdate === "tool_call_update") {
      console.log(`[${tag}] tool:`, update.name ?? update.toolCallId, update.status ?? "");
    } else {
      console.log(`[${tag}]`, update.sessionUpdate, JSON.stringify(update).slice(0, 220));
    }
    if (sid === sessionId && update.sessionUpdate === "state_update" && update.state === "idle") {
      done(update);
    }
    return;
  }
  if (msg.method === "session/request_permission") {
    console.log("[perm] auto-allow:", msg.params.title);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: { outcome: "selected", optionId: "allow-once" } },
      }) + "\n",
    );
    return;
  }
  console.log("[recv]", JSON.stringify(msg).slice(0, 200));
});

const timeout = setTimeout(() => {
  console.error("TIMEOUT");
  child.kill();
  process.exit(2);
}, 300_000);

try {
  const init = await send("initialize", {
    protocolVersion: 2,
    info: { name: "smoke", version: "0.0.0" },
    capabilities: {},
  });
  console.log("initialize ok:", JSON.stringify(init).slice(0, 200));
  if (init.protocolVersion !== 2 || !init.info) throw new Error("not a v2 initialize response");
  const created = await send("session/new", { cwd, mcpServers: [] });
  sessionId = created.sessionId;
  console.log("session:", sessionId);
  const promptResult = await send("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "请调用 Agent 工具派一个子代理（subagent_type 用 Explore）去完成：统计当前目录的文件数量并列出最大的 3 个文件。必须委派给子代理，不要自己做。完成后简短汇报。",
      },
    ],
  });
  console.log("prompt inserted:", JSON.stringify(promptResult));
  const idle = await finished;
  console.log("root idle:", JSON.stringify(idle));

  const checks = {
    "subagent_update announce (running)": events.some(
      (e) => e.sid === sessionId && e.update.sessionUpdate === "subagent_update" && e.update.state?.state === "running",
    ),
    "launch session_message pair":
      events.filter(
        (e) =>
          e.update.sessionUpdate === "session_message" && e.update.messageId && !e.update.messageId.endsWith(":reply"),
      ).length >= 2,
    "child traffic on child session": events.some(
      (e) => e.sid !== sessionId && ["agent_message_chunk", "tool_call_update"].includes(e.update.sessionUpdate),
    ),
    "reply session_message": events.some(
      (e) => e.update.sessionUpdate === "session_message" && e.update.messageId?.endsWith(":reply"),
    ),
    "subagent_update idle": events.some(
      (e) => e.sid === sessionId && e.update.sessionUpdate === "subagent_update" && e.update.state?.state === "idle",
    ),
    "child state_update idle": events.some(
      (e) => e.sid !== sessionId && e.update.sessionUpdate === "state_update" && e.update.state === "idle",
    ),
    "delegation messageId == Agent toolCallId": (() => {
      const agentCall = events.find(
        (e) => e.sid === sessionId && e.update.sessionUpdate === "tool_call_update" && e.update.name === "Agent",
      );
      const launchMsg = events.find(
        (e) => e.update.sessionUpdate === "session_message" && !e.update.messageId?.endsWith(":reply"),
      );
      return agentCall && launchMsg && agentCall.update.toolCallId === launchMsg.update.messageId;
    })(),
  };
  let pass = true;
  for (const [name, ok] of Object.entries(checks)) {
    console.log(ok ? "PASS" : "FAIL", "-", name);
    if (!ok) pass = false;
  }
  clearTimeout(timeout);
  child.kill();
  process.exit(pass ? 0 : 1);
} catch (error) {
  console.error("SMOKE ERROR:", error);
  clearTimeout(timeout);
  child.kill();
  process.exit(2);
}
