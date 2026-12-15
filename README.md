# Qoder Agent ACP

**中文** | [English](README.en.md)

在 [Agent Client Protocol](https://agentclientprotocol.com/)（ACP）客户端中运行 Qoder。这是一个非官方适配器，通过标准输入输出将本地 Qoder CLI 接入 ACP v2，支持流式回复与推理过程、权限请求与编辑预览、会话回放，以及原生子代理会话。

## 快速开始

你需要：支持版本线内的 Node.js（`^22.18.0`、`^24.11.0` 或 `>=26.0.0`）、[已安装的 Qoder CLI](https://docs.qoder.com/cli/installation)，以及[已登录的 Qoder 账号](https://docs.qoder.com/cli/authentication)。如果 CLI 提示登录，运行 `qoder` 并使用 `/login`。

从 npm 安装适配器：

```sh
npm install -g qoder-agent-acp
```

在你的 ACP v2 客户端中配置启动命令为 `qoder-agent-acp`，无需参数。如果不想全局安装，也可以用 `npx` 作为命令、`-y qoder-agent-acp` 作为参数。适配器在 stdout 上输出按行分隔的 JSON-RPC，诊断信息发送到 stderr。

### T3 Code

在 **Settings → Providers → ACP Registry** 中添加一个 **Local command**，设置为 `qoder-agent-acp`（全局安装后），无需参数。包含 [#52428](https://github.com/pingdotgg/t3code/pull/52428) 的 T3 Code 版本会为这个命令渲染原生子代理卡片。

**升级提示**：本包已移除 `claude-agent-acp` 别名。使用该别名接入 Qoder 的用户，请将原有注册的启动命令改为 `qoder-agent-acp`。如果使用绝对路径，请改为指向 `bin/qoder-agent-acp`。

适配器从 `0.2.4` 起会在前台回合结束后继续上报后台任务。请使用包含 [#54506](https://github.com/pingdotgg/t3code/pull/54506) 的 T3 Code 版本，才能在待处理任务中看到仍在运行的后台终端。包含 [#54458](https://github.com/pingdotgg/t3code/pull/54458) 的版本还会识别父子会话间的消息，避免额外显示 `Unsupported ACP update: session_message`。

### 配置

| 环境变量                              | 作用                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `QODERCLI_PATH`                       | Qoder CLI 可执行文件路径。未设置时，适配器依次检查 PATH 上的 `qodercli` 和 `qoder`，最后回退到 SDK 自动发现。 |
| `QODER_ACP_PERMISSION_MODE`           | 可选的初始权限模式覆盖。客户端会列出已安装 Qoder CLI 支持的模式。                                             |
| `QODER_ACP_MAX_MODEL_REQUEST_RETRIES` | 每次模型请求允许的重试次数，使用非负整数。未设置或无效时沿用 CLI 配置，`0` 关闭模型请求重试。                 |
| `QODER_ACP_DEBUG_LOG`                 | 可选的诊断日志。适配器以 `0600` 权限创建文件，且只向无组/其他权限的普通文件追加内容。                         |

模型选择器会在首次提问前读取本地 Qoder 模型目录，只提供 CLI 报告可用的模型。模型标签在可用时包含 SDK 的来源标识和官方 Credit 参考倍率。当所选模型支持时，会话提供上下文窗口档位、思考开关和推理强度选项。这些参数的修改从下一轮对话开始生效。Qoder 在请求时校验账号权益与配额，配额视图反映 SDK 暴露的资源池。

适配器从 Qoder 原生 ACP 会话初始化中读取权限选项，并在会话运行期间应用 SDK 的权限限制。如果 CLI 无法提供权限列表，则省略该选择器，由 Qoder 应用自身的权限策略。

### 重试和断线恢复

- **模型请求**由 Qoder CLI 处理。遇到 408、429、5xx、连接中断或流式响应超时时，CLI 会判断能否安全重试。环境变量 `QODER_ACP_MAX_MODEL_REQUEST_RETRIES` 对应 [CLI 参数](https://docs.qoder.com/cli/cli-reference) `--max-model-request-retries`。CLI 1.1.112 默认最多重试 4 次，优先采用服务端指定的等待时间，否则从约 0.5 秒开始指数退避并加入随机抖动。每次请求本身也可能超时，调高上限会延长等待时间。
- **会话启动和只读查询**遇到临时连接故障时，适配器最多额外尝试 2 次，等待时间分别约为 250 和 500 毫秒，另加最多 25% 随机抖动。覆盖提示提交前的初始化，以及模型目录、账号、用量和提供商列表查询。此限制独立于模型重试配置。登录失效、证书错误和 SDK 明确禁止重试的失败会停止重试。
- **提交后的断连**会结束当前回合。下一条新提示会尝试重连并恢复会话。适配器不会自动重发已提交的提示、命令或提供商配置修改。再次尝试前请检查已经完成的操作。

支持 ACP v2 通知的客户端可显示启动重试、[Qoder SDK](https://docs.qoder.com/cli/sdk/references-typescript) 报告的模型重试和排队状态。等待时可以取消回合。401 通常需要重新登录，403 请检查模型访问权限，413 请缩短输入或新建会话。设置 `QODER_ACP_DEBUG_LOG` 后，可搜索 `SDK retry`、`model retry` 和 `model request failed` 排查问题。

## 计划与目标

在支持 Plan Mode 的 Qoder CLI 上，可以用 T3 Code 的计划模式选择器或 `/plan` 切换。ACP 配置项 `planMode` 属于 `collaboration_mode`，取值为 `plan` 或 `default`，与工具权限 `mode` 独立。适配器首次启动查询时检查 CLI 能力。如果已选择计划模式但 CLI 不支持，本次提示不会发送。

适配器将成功的 `TaskCreate`、`TaskUpdate`、`TaskList`、`TaskGet`、`TodoWrite` 和 `update_plan` 调用映射为 ACP 计划。主会话和子代理分别维护清单。完整历史回放会重建计划，之后可以继续更新主会话的任务。工具是否可调用由 Qoder 和已连接的工具服务决定。

支持 Goal 的 CLI 可以自动执行多轮。进度通过独立的 ACP 计划和通知显示，包括状态、轮次、耗时和 CLI 报告的 Credit 用量。T3 Code 的原生 Goal 面板没有接入。

| 命令                                               | 用途                                       |
| -------------------------------------------------- | ------------------------------------------ |
| `/goal 检查失败的测试并修复 --turns 3 --credits 5` | 设置并启动目标，最多 3 轮，Credit 预算为 5 |
| `/goal` 或 `/goal status`                          | 查看目标和用量                             |
| `/goal pause`                                      | 暂停后续轮次，已开始的回复可能继续完成     |
| `/goal resume`                                     | 手动恢复目标                               |
| `/goal budget 8` 或 `/goal budget clear`           | 将总预算改为 8 Credit 或移除预算           |
| `/goal clear`                                      | 清除当前目标，保留任务清单                 |

两个额度参数都可省略，默认值由 CLI 决定。轮次耗尽后，在同一适配器会话中恢复会追加原来的轮次额度。例如，3 轮用完后手动恢复，累计上限为 6 轮。重新打开会话后，适配器按 CLI 返回的轮次上限计算。只有显式指定 `--turns -1` 且 CLI 支持时才会取消轮次限制。旧版 CLI 无法确认额度支持时，带额度的命令会报错。

## ACP 支持

- 会话可以恢复、列出、分叉、重命名和删除。在 `session/resume` 中传入 `replayFrom: { "type": "start" }` 可回放对话记录和子代理活动。省略时只同步当前状态。
- 对于以 `/goal` 或 T3 指令开头、缺少标题和摘要的会话，适配器会在原工作目录中核对历史消息，支持按 ID 恢复，无需重命名。会话列表通过 Qoder 守护进程补充此类记录。守护进程不可用时，列表只显示 SDK 能识别的会话。
- 支持动态更新斜杠命令列表。客户端声明 `session.promptSuggestions` 能力后可接收 Qoder 提供的下一步提示建议。
- 工具更新包括权限请求、编辑 diff、用于 Bash 输出的只读展示终端、计划步骤和 elicitation 表单。支持取消整轮对话和单个子代理启动。
- 会话支持图片输入、额外工作区目录，以及向 Qoder 系统提示词追加内容。
- 适配器将 stdio 和 HTTP MCP 服务器传递给 SDK。在 T3 Code 中，请通过客户端的 stdio 桥接注册其工具。
- 账号状态、用量资源池和自定义 provider 由对应的 Qoder SDK 操作提供支持。

本适配器面向 ACP v2 客户端。v1 客户端只能完成初始化握手（含终端登录方法，供 ACP registry 校验），会话功能需要 v2 客户端。SDK 未暴露会话归档、音频输入、客户端侧终端，以及取消单个普通工具调用的能力。

## 开发

```sh
git clone https://github.com/dream2333/qoder-agent-acp.git
cd qoder-agent-acp
npm ci --ignore-scripts
npm run verify     # 格式、lint、类型检查、Vitest 和发布脚本测试
npm run build      # 用 TypeScript 7 编译适配器
npm run check:cli  # 通过 ACP stdio 验证 Qoder 启动器
```

`--ignore-scripts` 会跳过 Qoder SDK 自带 worker 的下载。适配器使用本地安装的 Qoder CLI 并复用其登录状态。要让 ACP 客户端运行源码检出，请启动 `bin/qoder-agent-acp` 的绝对路径，或用 `node` 加 `dist/index.js` 的绝对路径。

离线检查无需 Qoder 凭据即可运行。构建完成后，可选的在线测试会使用你已登录的 Qoder 账号发起模型请求，可能消耗 Credit。两个在线冒烟套件使用临时工作区，并对请求的工具调用一次性放行。

```sh
npm run smoke       # 子代理事件与路由
npm run smoke:v2    # 会话元数据、图片、shell 进度与取消
npm run smoke:resume -- <session-id> <original-workspace>
```

| 路径                                                       | 职责                                       |
| ---------------------------------------------------------- | ------------------------------------------ |
| `src/index.ts`, `src/agent.ts`                             | ACP stdio 连接、协议路由与会话生命周期     |
| `src/session.ts`, `src/config-options.ts`, `src/replay.ts` | Qoder 查询、提示队列、会话选项与历史回放   |
| `src/sdk-to-acp.ts`, `src/stream.ts`, `src/subagents.ts`   | 流式与工具事件，包括子会话路由             |
| `src/plans.ts`, `src/goals.ts`                             | 任务清单、目标状态与执行额度               |
| `src/sdk-recovery.ts`, `src/service-errors.ts`             | SDK 启动与只读请求重试、错误分类与恢复提示 |
| `src/account.ts`, `src/mcp-bridge.ts`                      | 账号操作与 MCP 集成                        |
| `src/tests/`, `scripts/`                                   | 无凭据回归测试与手动 ACP 冒烟脚本          |

灵感来自 [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp)。本项目独立于 Qoder 和 T3 Code。

## 发布

[Release 工作流](https://github.com/dream2333/qoder-agent-acp/actions/workflows/release.yml) 在每次推送到 `master` 时运行 Node.js 22、24、26 测试。版本号不变时只做检查。要发布稳定版，请在 `master` 上执行以下命令，按需将 `patch` 换为 `minor` 或 `major`。

```sh
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "Release v$(node -p 'require("./package.json").version')"
git push origin master
```

CI 确认版本号递增且与锁文件一致后，构建并打包一次。试装通过后，CI 创建 `vX.Y.Z` 标签和带提交记录的 GitHub Release，并通过 OIDC 将同一份 `.tgz` 发布到 npm。最后，CI 核对两处公开下载的校验值，安装 npm 的 `latest` 并验证 Qoder 启动器。

- **首次配置时**，在 npm 的 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 中授权 GitHub 仓库 `dream2333/qoder-agent-acp`、工作流文件 `release.yml` 和环境 `npm` 发布包。GitHub 的 `npm` 环境仅允许 `master`，无需配置 npm 令牌。
- **演练时**，在 Actions → Release → Run workflow 选择 `master`，只运行测试、打包和试装。
- **重试时**，在原始推送的运行记录中选择 Re-run failed jobs。如果已有标签指向其他提交，或同名文件的校验值不同，流程会停止，保留已有内容。

## 许可证

[MIT](LICENSE)。
