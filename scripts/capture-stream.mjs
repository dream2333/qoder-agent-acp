import { query, qodercliAuth, ProcessTransport } from "@qoder-ai/qoder-agent-sdk";
console.error("starting query...");
const q = query({
  prompt: "回答：1+1 等于几？只回答数字。",
  options: {
    auth: qodercliAuth(),
    transport: ProcessTransport.default,
    cwd: "/tmp/qoder-acp-smoke",
    includePartialMessages: true,
    permissionMode: "bypassPermissions",
  },
});
const seen = new Set();
const timer = setTimeout(() => {
  console.error("TIMEOUT");
  process.exit(2);
}, 100_000);
for await (const m of q) {
  console.error("msg:", m.type, m.subtype ?? "");
  if (m.type === "stream_event") {
    const e = m.event;
    const key =
      e.type +
      (e.delta?.type ? ":" + e.delta.type : "") +
      (e.content_block?.type ? ":block:" + e.content_block.type : "");
    if (!seen.has(key)) {
      seen.add(key);
      console.log(JSON.stringify({ key, parent: m.parent_tool_use_id, event: e }).slice(0, 400));
    }
  } else if (m.type === "result") {
    console.log("RESULT", m.subtype);
    break;
  }
}
clearTimeout(timer);
process.exit(0);
