import { query, qodercliAuth, ProcessTransport } from "@qoder-ai/qoder-agent-sdk";
const q = query({
  prompt: "hi",
  options: {
    auth: qodercliAuth(),
    transport: ProcessTransport.default,
    cwd: "/tmp/qoder-acp-smoke",
    permissionMode: "bypassPermissions",
  },
});
const init = await q.initializationResult();
const cur = init.models.find((m) => m.isDefault) ?? init.models[0];
console.log(
  "current model:",
  JSON.stringify({
    value: cur.value,
    maxInputTokens: cur.maxInputTokens,
    maxOutputTokens: cur.maxOutputTokens,
    efforts: cur.efforts,
    defaultEffort: cur.defaultEffort,
  }),
);
for await (const m of q) {
  if (m.type === "result") break;
}
const cu = await q.getContextUsage();
console.log("full contextUsage:", JSON.stringify(cu));
process.exit(0);
