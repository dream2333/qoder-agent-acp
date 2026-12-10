import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const child = spawn(path.join(root, "bin", "claude-agent-acp"), [], { stdio: ["pipe", "pipe", "inherit"] });
let nextId = 1;
const pending = new Map();
const events = [];
function send(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.rej(new Error(JSON.stringify(m.error)));
    else p.res(m.result);
    return;
  }
  if (m.method === "session/update") events.push(m.params);
});
const sessionId = process.argv[2] ?? "8e611777-ec67-4f06-a2dc-94e2559c368c";
await send("initialize", { protocolVersion: 2, info: { name: "resume-check", version: "0" }, capabilities: {} });
await send("session/resume", { sessionId, cwd: "/tmp/qoder-acp-smoke" });
await new Promise((r) => setTimeout(r, 300));
const kinds = {};
for (const e of events) kinds[e.update.sessionUpdate] = (kinds[e.update.sessionUpdate] ?? 0) + 1;
console.log("updates:", JSON.stringify(kinds));
const announce = events.find(
  (e) => e.update.sessionUpdate === "subagent_update" && e.update.state?.state === "running",
);
const reply = events.find(
  (e) => e.update.sessionUpdate === "session_message" && e.update.messageId?.endsWith(":reply"),
);
const childText = events.filter(
  (e) => announce && e.sessionId === announce.update.sessionId && e.update.sessionUpdate === "agent_message_chunk",
);
console.log("announce:", !!announce, "| reply:", !!reply, "| child texts:", childText.length);
child.kill();
process.exit(announce && reply && childText.length > 0 ? 0 : 1);
