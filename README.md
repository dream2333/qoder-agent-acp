# Qoder Agent ACP

Run Qoder from an [Agent Client Protocol](https://agentclientprotocol.com/) client. This unofficial adapter connects the local Qoder CLI to ACP v2 over standard input and output. It supports streaming replies and reasoning, permissions and edit previews, session replay, and native subagent sessions.

## Quick start

You need Node.js in one of the supported release lines (`^22.18.0`, `^24.11.0`, or `>=26.0.0`), an [installed Qoder CLI](https://docs.qoder.com/cli/installation), and a [signed-in Qoder account](https://docs.qoder.com/cli/authentication). Run `qoder` and use `/login` if the CLI prompts you to sign in.

```sh
git clone https://github.com/dream2333/qoder-agent-acp.git
cd qoder-agent-acp
npm ci --ignore-scripts
npm run build
```

`--ignore-scripts` skips the Qoder SDK's bundled worker download. The adapter uses the locally installed Qoder CLI and reuses its login.

Configure your ACP v2 client to launch the **absolute path** to `bin/qoder-agent-acp` with no arguments. For clients that launch through Node.js, use `node` as the command and the absolute path to `dist/index.js` as its argument. The adapter speaks newline-delimited JSON-RPC on stdout and sends diagnostics to stderr.

### T3 Code

In **Settings → Providers → ACP Registry**, add a **Local command** with no arguments and set it to the absolute path to `bin/qoder-agent-acp`. T3 Code builds that include [#52428](https://github.com/pingdotgg/t3code/pull/52428) render native subagent cards for this command.

If an existing registration points to `bin/claude-agent-acp`, you can switch its command to `bin/qoder-agent-acp` after upgrading T3 Code. The old path remains available for existing registrations.

### Configuration

| Environment variable        | Effect                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `QODERCLI_PATH`             | Path to the Qoder CLI executable. The adapter otherwise checks `qodercli` and `qoder` on PATH before falling back to SDK discovery.             |
| `QODER_ACP_PERMISSION_MODE` | Initial permission mode. Values are `default`, `acceptEdits`, `auto`, and `bypassPermissions`. The client can change the mode during a session. |
| `QODER_ACP_DEBUG_LOG`       | Optional diagnostic log. The adapter creates files with mode `0600` and only appends to regular files with no group or other permissions.       |

The model selector reads the catalog from your local Qoder CLI before the first prompt. Reasoning effort is available when the selected model advertises effort levels. A listed model can still fail at request time because account entitlements and quota are enforced by Qoder. If a request returns HTTP 403, try a model that works in the local CLI with the same sign-in. The quota view reflects the pools the Qoder SDK exposes.

## ACP support

- Sessions can be resumed, listed, forked, renamed, and deleted. The adapter replays the transcript and subagent activity.
- Tool updates include permission requests, edit diffs, display-only terminals for Bash output, plan steps, and elicitation forms. Cancellation is available for a full turn and individual subagent launches.
- Sessions support image prompts, additional workspace directories, and appending to the Qoder system prompt.
- The adapter passes stdio and HTTP MCP servers to the SDK. For T3 Code, register its tools through the client's stdio bridge.
- Account status, usage pools, and custom providers are backed by the corresponding Qoder SDK operations.

The adapter targets ACP v2 clients. The SDK does not expose session archiving, audio prompts, client-side terminals, or cancellation of individual ordinary tool calls.

## Development

```sh
npm run verify     # Vite+ formatting, lint, type checks, and Vitest
npm run build      # Compile the adapter with TypeScript 7
npm run check:cli  # Exercise both launchers over ACP stdio
```

The offline checks run without Qoder credentials. After building, the optional live tests use your signed-in Qoder account, make model requests, and can consume credits. The two live smoke suites use temporary workspaces and approve requested tool calls once.

```sh
npm run smoke       # Subagent events and routing
npm run smoke:v2    # Session metadata, images, shell progress, and cancellation
npm run smoke:resume -- <session-id> <original-workspace>
```

| Path                                                       | Responsibility                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `src/index.ts`, `src/agent.ts`                             | ACP stdio connection, protocol routing, and session lifecycle    |
| `src/session.ts`, `src/config-options.ts`, `src/replay.ts` | Qoder queries, prompt queue, session options, and history replay |
| `src/sdk-to-acp.ts`, `src/stream.ts`, `src/subagents.ts`   | Streaming and tool events, including child session routing       |
| `src/account.ts`, `src/mcp-bridge.ts`                      | Account operations and MCP integration                           |
| `src/tests/`, `scripts/`                                   | Credential-free regression tests and manual ACP smoke scripts    |

Inspired by [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp). This project is independent of Qoder and T3 Code.

## License

[MIT](LICENSE).
