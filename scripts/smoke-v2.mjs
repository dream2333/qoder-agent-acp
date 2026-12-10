import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { initialize, runClient } from "./acp-client.mjs";
import { requireCompletedTurn, withWorkspace } from "./smoke-workspace.mjs";

const redPng = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

await withWorkspace(async (workspace) => {
  const cwd = join(workspace, "project");
  const extraRoot = join(workspace, "extra");
  await Promise.all([mkdir(cwd), mkdir(extraRoot)]);
  await writeFile(join(extraRoot, "marker.txt"), "extra root marker");

  const events = [];
  const checks = {};
  const idleWaiters = [];
  let sessionId;
  function check(name, ok) {
    checks[name] = ok;
    console.log(ok ? "PASS" : "FAIL", "-", name);
  }

  function nextIdle() {
    const waiter = Promise.withResolvers();
    idleWaiters.push(waiter);
    return waiter.promise;
  }

  function onUpdate(event) {
    events.push(event);
    const { sid, update } = event;
    if (sid === sessionId && update.sessionUpdate === "state_update" && update.state === "idle") {
      idleWaiters.shift()?.resolve(update);
    }
  }

  function rootText() {
    return events
      .filter((e) => e.sid === sessionId && e.update.sessionUpdate === "agent_message_chunk")
      .map((e) => e.update.content.text)
      .join("");
  }

  await runClient({ cwd, timeoutMs: 420_000, allowTools: true, onUpdate }, async (send) => {
    async function promptTurn(prompt) {
      const idle = nextIdle();
      await send("session/prompt", { sessionId, prompt });
      requireCompletedTurn(await idle);
    }

    const init = await initialize(send, "smoke-v2");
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
    check(
      "auth/status answers with a known state",
      ["authenticated", "unauthenticated", "unknown"].includes(auth.state),
    );

    const quota = await send("quota/status", {});
    check("quota/status answers with pools array", Array.isArray(quota.pools));

    const providers = await send("providers/list", {});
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
      { type: "image", data: redPng, mimeType: "image/png" },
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
    const shellUpdates = events
      .slice(beforeProgress)
      .filter((e) => e.sid === sessionId)
      .map((e) => e.update);
    const bash = shellUpdates.find((update) => update.name === "Bash" && update.rawInput?.command?.includes("line-"));
    const completed = shellUpdates.find(
      (update) => update.toolCallId === bash?.toolCallId && update.status === "completed",
    );
    const terminal = completed?.content?.find((content) => content.type === "terminal");
    const snapshots = shellUpdates.filter(
      (update) =>
        update.sessionUpdate === "terminal_update" && update.terminalId === terminal?.terminalId && update.output,
    );
    const decode = (update) => Buffer.from(update.output.data, "base64").toString("utf8");
    console.log("shell terminal snapshots:", snapshots.length);
    check(
      "running Bash previews reach the linked terminal",
      snapshots.some(
        (update) => !update.exitStatus && decode(update).includes("line-1") && !decode(update).includes("line-8"),
      ),
    );
    const finalSnapshot = snapshots.at(-1);
    check(
      "Bash terminal keeps final output and exit code",
      finalSnapshot?.exitStatus?.exitCode === 0 &&
        decode(finalSnapshot).trim() === Array.from({ length: 8 }, (_, index) => `line-${index + 1}`).join("\n"),
    );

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
      await delay(200, undefined, { ref: false });
    }
    check("launch advertises capabilities.cancel", Boolean(launchId));
    if (launchId) {
      await send("tool_call/cancel", { sessionId, toolCallId: launchId });
      console.log("tool_call/cancel accepted for", launchId);
    }
    requireCompletedTurn(await idleAfterCancel);
    // The background child's stop notification may trail the root idle.
    const settleDeadline = Date.now() + (launchId ? 30_000 : 0);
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
      await delay(200, undefined, { ref: false });
    }
    check("cancelled launch settles as cancelled", settled);
    let unknownRejected = false;
    try {
      await send("tool_call/cancel", { sessionId, toolCallId: "no-such-call" });
    } catch {
      unknownRejected = true;
    }
    check("unknown tool call rejected", unknownRejected);

    await send("session/close", { sessionId });
    const failed = Object.entries(checks).filter(([, ok]) => !ok);
    console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} checks passed`);
    if (failed.length > 0) process.exitCode = 1;
  });
});
