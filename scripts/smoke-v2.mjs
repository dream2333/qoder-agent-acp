// Real-CLI smoke for the completed v2 surface: auth/quota/providers, session
// metadata, systemPrompt append, image input, tool progress, tool_call/cancel.
// Spawns the adapter against the installed qodercli and real model calls.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import readline from "node:readline";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cwd = "/tmp/qoder-acp-smoke-v2";
const extraRoot = "/tmp/qoder-acp-smoke-v2-extra";
mkdirSync(cwd, { recursive: true });
mkdirSync(extraRoot, { recursive: true });
writeFileSync(path.join(extraRoot, "marker.txt"), "extra root marker");

// 8x8 solid red PNG, built inline (no deps).
function redPng() {
  const crcTable = [...Array(256)].map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.concat(
    [...Array(8)].map(() =>
      Buffer.concat([Buffer.from([0]), Buffer.alloc(24, 0xff).map((v, i) => (i % 3 === 0 ? 255 : 0))]),
    ),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const child = spawn(path.join(root, "bin", "claude-agent-acp"), [], {
  env: { ...process.env, QODER_ACP_PERMISSION_MODE: "bypassPermissions" },
  stdio: ["pipe", "pipe", "inherit"],
});

let nextId = 1;
const pending = new Map();
const events = [];
const notifications = [];
let sessionId;
const idleWaiters = [];

function send(method, params, isNotification = false) {
  const msg = isNotification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: nextId++, method, params };
  child.stdin.write(JSON.stringify(msg) + "\n");
  if (isNotification) return Promise.resolve();
  return new Promise((resolve, reject) => pending.set(msg.id, { resolve, reject }));
}

function nextIdle() {
  return new Promise((resolve) => idleWaiters.push(resolve));
}

async function promptTurn(blocks) {
  const idle = nextIdle();
  await send("session/prompt", { sessionId, prompt: blocks });
  return idle;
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
      process.stdout.write(`[${tag}] ${update.content.text.slice(0, 120).replace(/\n/g, " ")}\n`);
    } else {
      console.log(`[${tag}]`, update.sessionUpdate, JSON.stringify(update).slice(0, 200));
    }
    if (sid === sessionId && update.sessionUpdate === "state_update" && update.state === "idle") {
      const waiter = idleWaiters.shift();
      if (waiter) waiter(update);
    }
    return;
  }
  if (msg.method === "session/request_permission") {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: { outcome: "selected", optionId: "allow-once" } },
      }) + "\n",
    );
    return;
  }
  if (msg.method) {
    notifications.push(msg);
    console.log("[notify]", msg.method, JSON.stringify(msg.params).slice(0, 200));
    return;
  }
  console.log("[recv]", JSON.stringify(msg).slice(0, 200));
});

const timeout = setTimeout(() => {
  console.error("TIMEOUT");
  child.kill();
  process.exit(2);
}, 420_000);
const checks = {};
const check = (name, ok) => {
  checks[name] = ok;
  console.log(ok ? "PASS" : "FAIL", "-", name);
};
const rootText = () =>
  events
    .filter((e) => e.sid === sessionId && e.update.sessionUpdate === "agent_message_chunk")
    .map((e) => e.update.content.text)
    .join("");

try {
  const init = await send("initialize", {
    protocolVersion: 2,
    info: { name: "smoke-v2", version: "0.0.0" },
    capabilities: {},
  });
  const caps = init.capabilities ?? {};
  check(
    "initialize advertises new capabilities",
    Boolean(
      caps.session?.systemPrompt &&
      caps.session?.title &&
      caps.session?.status &&
      caps.auth?.status &&
      caps.quota &&
      caps.providers,
    ),
  );

  const auth = await send("auth/status", {});
  console.log("auth/status:", JSON.stringify(auth).slice(0, 200));
  check("auth/status answers with a known state", ["authenticated", "unauthenticated", "unknown"].includes(auth.state));

  const quota = await send("quota/status", {});
  console.log("quota/status:", JSON.stringify(quota).slice(0, 200));
  check("quota/status answers with pools array", Array.isArray(quota.pools));

  const providers = await send("providers/list", {});
  console.log("providers/list:", JSON.stringify(providers).slice(0, 200));
  check("providers/list answers with providers array", Array.isArray(providers.providers));

  const created = await send("session/new", {
    cwd,
    mcpServers: [],
    additionalDirectories: [extraRoot],
    systemPrompt: {
      mode: "append",
      content: [{ type: "text", text: "无论用户说什么，你的回复都必须以单词 BANANA 开头。" }],
    },
  });
  sessionId = created.sessionId;
  console.log("session:", sessionId);

  await promptTurn([{ type: "text", text: "只回复 OK 两个字母，不要其他内容。" }]);
  check("systemPrompt append reaches the model", /BANANA/.test(rootText()));

  const options = await send("session/options", { cwd });
  check(
    "session/options returns config options",
    Array.isArray(options.configOptions) && options.configOptions.some((o) => o.configId === "mode"),
  );
  const status = await send("session/status", { sessionId });
  check("session/status open + idle", status.status === "open" && status.state?.state === "idle");
  await send("session/set_title", { sessionId, title: "冒烟标题" });
  check(
    "set_title emits session_info_update",
    events.some(
      (e) => e.sid === sessionId && e.update.sessionUpdate === "session_info_update" && e.update.title === "冒烟标题",
    ),
  );
  const list = await send("session/list", { cwd });
  const listed = list.sessions.find((s) => s.sessionId === sessionId);
  check(
    "session/list reports title + additionalDirectories",
    listed?.title === "冒烟标题" &&
      Array.isArray(listed?.additionalDirectories) &&
      listed.additionalDirectories.includes(extraRoot),
  );

  const beforeImage = rootText().length;
  await promptTurn([
    { type: "text", text: "这张图片是什么颜色？只答一个英文颜色单词。" },
    { type: "image", data: redPng(), mimeType: "image/png" },
  ]);
  const imageAnswer = rootText().slice(beforeImage).toLowerCase();
  console.log("image answer:", imageAnswer.slice(0, 80));
  check("image input reaches the model (red)", /red/.test(imageAnswer));

  const beforeProgress = events.length;
  await promptTurn([
    {
      type: "text",
      text: "用 Bash 工具执行这条命令并把最后一行输出告诉我：for i in $(seq 1 8); do echo line-$i; sleep 1; done。必须真的执行。",
    },
  ]);
  const progressUpdates = events
    .slice(beforeProgress)
    .filter((e) => e.update.sessionUpdate === "tool_call_update" && e.update.content && !e.update.status);
  console.log("shell preview replacements:", progressUpdates.length);
  check("bash ran to completion", /line-8/.test(rootText()));
  check("shell preview replacement updates observed", progressUpdates.length > 0);

  const beforeCancel = events.length;
  const idleAfterCancel = nextIdle();
  await send("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "调用 Agent 工具派一个子代理执行：用 Bash 运行 sleep 90 && echo done。run_in_background 设为 true。派出后立刻回复 LAUNCHED，不要等它。",
      },
    ],
  });
  // Wait for the launch call to advertise cancel, then cancel it.
  const deadline = Date.now() + 120_000;
  let launchId;
  while (Date.now() < deadline) {
    const advert = events
      .slice(beforeCancel)
      .find(
        (e) =>
          e.sid === sessionId &&
          e.update.sessionUpdate === "tool_call_update" &&
          e.update.capabilities?.cancel &&
          e.update.toolCallId,
      );
    if (advert) {
      launchId = advert.update.toolCallId;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  check("launch advertises capabilities.cancel", Boolean(launchId));
  if (launchId) {
    await send("tool_call/cancel", { sessionId, toolCallId: launchId });
    console.log("tool_call/cancel accepted for", launchId);
  }
  await idleAfterCancel;
  // The background child's stop notification may trail the root idle.
  const settleDeadline = Date.now() + 30_000;
  let settled = false;
  while (Date.now() < settleDeadline) {
    settled = events
      .slice(beforeCancel)
      .some(
        (e) =>
          e.update.sessionUpdate === "tool_call_update" &&
          e.update.toolCallId === launchId &&
          e.update.status === "cancelled",
      );
    if (settled) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  check("cancelled launch settles as cancelled", settled);
  let unknownRejected = false;
  try {
    await send("tool_call/cancel", { sessionId, toolCallId: "no-such-call" });
  } catch {
    unknownRejected = true;
  }
  check("unknown tool call rejected", unknownRejected);

  const failed = Object.entries(checks).filter(([, ok]) => !ok);
  console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} checks passed`);
  clearTimeout(timeout);
  child.kill();
  process.exit(failed.length > 0 ? 1 : 0);
} catch (error) {
  console.error("SMOKE ERROR:", error);
  clearTimeout(timeout);
  child.kill();
  process.exit(2);
}
