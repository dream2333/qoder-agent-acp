import { query, qodercliAuth, ProcessTransport } from "@qoder-ai/qoder-agent-sdk";
const q = query({
  prompt: "回答：1+1=?",
  options: {
    auth: qodercliAuth(),
    transport: ProcessTransport.default,
    cwd: "/tmp/qoder-acp-smoke",
    permissionMode: "bypassPermissions",
  },
});
for await (const m of q) {
  if (m.type === "result") {
    console.log("modelUsage:", JSON.stringify(m.modelUsage));
    console.log("usage:", JSON.stringify(m.usage));
    console.log("credits:", m.total_credits);
    try {
      const cu = await q.getContextUsage();
      console.log("contextUsage:", JSON.stringify(cu).slice(0, 400));
    } catch (e) {
      console.log("ctx err", e.message);
    }
    try {
      const ui = await q.getUsageInfo();
      console.log("usageInfo:", JSON.stringify(ui).slice(0, 500));
    } catch (e) {
      console.log("ui err", e.message);
    }
    break;
  }
}
process.exit(0);
