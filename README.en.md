# Qoder Agent ACP

[中文](README.md) | **English**

Run Qoder from an [Agent Client Protocol](https://agentclientprotocol.com/) client. This unofficial adapter connects the local Qoder CLI to ACP v2 over standard input and output. It supports streaming replies and reasoning, permissions and edit previews, session replay, and native subagent sessions.

## Quick start

You need Node.js in one of the supported release lines (`^22.18.0`, `^24.11.0`, or `>=26.0.0`), an [installed Qoder CLI](https://docs.qoder.com/cli/installation), and a [signed-in Qoder account](https://docs.qoder.com/cli/authentication). Run `qoder` and use `/login` if the CLI prompts you to sign in.

Install the adapter from npm:

```sh
npm install -g qoder-agent-acp
```

Configure your ACP v2 client to launch `qoder-agent-acp` with no arguments. Without a global install, use `npx` as the command with `-y qoder-agent-acp` as its arguments. The adapter speaks newline-delimited JSON-RPC on stdout and sends diagnostics to stderr.

### T3 Code

In **Settings → Providers → ACP Registry**, add a **Local command** set to `qoder-agent-acp` (after a global install) with no arguments. T3 Code builds that include [#52428](https://github.com/pingdotgg/t3code/pull/52428) render native subagent cards for this command.

**Upgrading from the old alias** — This package no longer provides `claude-agent-acp`. If your Qoder registration uses that alias, change the command to `qoder-agent-acp`. For an absolute path, point it to `bin/qoder-agent-acp`.

Starting with `0.2.4`, the adapter keeps reporting background work after the foreground turn ends. Use a T3 Code build that includes [#54506](https://github.com/pingdotgg/t3code/pull/54506) to see running background terminals in the pending task list. Builds that include [#54458](https://github.com/pingdotgg/t3code/pull/54458) also recognize messages between parent and child sessions and avoid an extra `Unsupported ACP update: session_message` entry.

### Configuration

| Environment variable                  | Effect                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `QODERCLI_PATH`                       | Path to the Qoder CLI executable. The adapter otherwise checks `qodercli` and `qoder` on PATH before falling back to SDK discovery.       |
| `QODER_ACP_PERMISSION_MODE`           | Optional initial permission mode override. The client lists the modes advertised by the installed Qoder CLI.                              |
| `QODER_ACP_MAX_MODEL_REQUEST_RETRIES` | Maximum retries per model request. Use a non-negative integer. Unset or invalid values preserve CLI settings. Use `0` to disable retries. |
| `QODER_ACP_DEBUG_LOG`                 | Optional diagnostic log. The adapter creates files with mode `0600` and only appends to regular files with no group or other permissions. |

The model selector reads the local Qoder catalog before the first prompt and offers models the CLI reports as available. Model labels include the SDK's source value and published Credit reference multiplier when available. When the selected model supports them, the session offers context-window tiers, a thinking switch, and reasoning effort. Changes to these parameters apply to the next turn. Qoder enforces account entitlements and quota at request time, and the quota view reflects the pools exposed by the SDK.

The adapter reads permission options from Qoder's native ACP session setup and applies SDK permission restrictions as the session runs. If the CLI cannot provide a permission list, the selector is omitted and Qoder applies its own permission policy.

### Retries and connection recovery

- **Model requests** use Qoder CLI’s retry policy. The CLI decides whether to retry HTTP 408, 429, 5xx, dropped connections, and stream timeouts. `QODER_ACP_MAX_MODEL_REQUEST_RETRIES` sets the [CLI flag](https://docs.qoder.com/cli/cli-reference) `--max-model-request-retries`. CLI 1.1.112 defaults to four retries. It honors server delays or uses exponential backoff with jitter starting around 0.5 seconds. Each attempt can time out, so raising the limit can extend the wait substantially.
- **Session startup and read-only queries** get up to two retries for transient connection failures, after 250 and 500 ms plus up to 25% jitter. This covers initialization before prompt submission and reads of the model catalog, account status, usage, and provider list. This limit is independent of the model retry setting. Authentication failures, certificate errors, and explicit SDK refusals stop retries.
- **Disconnection after submission** ends the turn. The next new prompt attempts to reconnect and resume the session. The adapter never automatically replays submitted prompts, commands, or provider configuration changes. Check completed work before retrying.

Clients that display ACP v2 notices show startup retries and the model retry and queue events reported by the [Qoder SDK](https://docs.qoder.com/cli/sdk/references-typescript). You can cancel the turn while waiting. For 401, sign in again. For 403, check model access. For 413, reduce the input or start a new session. With `QODER_ACP_DEBUG_LOG` set, look for `SDK retry`, `model retry`, and `model request failed` entries.

## Plans and goals

With a compatible Qoder CLI, switch Plan Mode using T3 Code’s plan selector or `/plan`. The ACP `planMode` option has category `collaboration_mode` and accepts `plan` or `default`. Tool permissions use the separate `mode` option. The adapter checks CLI support when the first query starts. If you selected Plan Mode and the CLI lacks support, the adapter stops before sending your prompt.

The adapter maps successful `TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`, `TodoWrite`, and `update_plan` calls to ACP plans. The main session and each subagent have separate lists. Full history replay rebuilds these plans and lets you continue updating the main task list. Qoder and connected tool servers determine which tools are available.

A CLI with Goal support can run multiple turns automatically. A separate ACP plan and notices show status, turns, elapsed time, and reported Credit usage. T3 Code’s native Goal panel is outside this integration.

| Command                                             | Action                                                            |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| `/goal Fix the failing tests --turns 3 --credits 5` | Start a goal with a 3-turn limit and a budget of 5 Credits        |
| `/goal` or `/goal status`                           | Check the goal and usage                                          |
| `/goal pause`                                       | Pause subsequent turns. A response already in progress may finish |
| `/goal resume`                                      | Resume the goal manually                                          |
| `/goal budget 8` or `/goal budget clear`            | Set the total budget to 8 Credits or remove it                    |
| `/goal clear`                                       | Clear the goal and keep the task lists                            |

Both limits are optional and default to the CLI settings. Once the turn limit is reached, manually resuming in the same adapter session adds the original allowance. For example, resuming after 3 turns raises the total limit to 6. After reopening a session, the adapter uses the limit reported by the CLI. Explicit `--turns -1` removes the turn limit on CLIs that support it. Commands with limits fail if the CLI cannot confirm support.

## ACP support

- Sessions can be resumed, listed, forked, renamed, and deleted. Pass `replayFrom: { "type": "start" }` to `session/resume` to replay the transcript and subagent activity. Omit it to synchronize only the current state.
- Sessions that start with `/goal` or T3 instructions can lack a title and summary. The adapter checks the transcript in the original workspace so you can resume by ID without renaming the session. It uses the Qoder daemon to find these sessions for listing. If the daemon is unavailable, the list only includes sessions indexed by the SDK.
- The command list updates during a session. Clients advertising `session.promptSuggestions` can receive Qoder’s next-prompt suggestions.
- Tool updates include permission requests, edit diffs, display-only terminals for Bash output, plan steps, and elicitation forms. Cancellation is available for a full turn and individual subagent launches.
- Sessions support image prompts, additional workspace directories, and appending to the Qoder system prompt.
- The adapter passes stdio and HTTP MCP servers to the SDK. For T3 Code, register its tools through the client's stdio bridge.
- Account status, usage pools, and custom providers are backed by the corresponding Qoder SDK operations.

The adapter targets ACP v2 clients. v1 clients only complete the initialization handshake (including the terminal login method, for ACP registry validation); sessions require a v2 client. The SDK does not expose session archiving, audio prompts, client-side terminals, or cancellation of individual ordinary tool calls.

## Development

```sh
git clone https://github.com/dream2333/qoder-agent-acp.git
cd qoder-agent-acp
npm ci --ignore-scripts
npm run verify     # Formatting, lint, type checks, Vitest, and release tests
npm run build      # Compile the adapter with TypeScript 7
npm run check:cli  # Exercise the Qoder launcher over ACP stdio
```

`--ignore-scripts` skips the Qoder SDK's bundled worker download. The adapter uses the locally installed Qoder CLI and reuses its login. To run a source checkout from an ACP client, launch the absolute path to `bin/qoder-agent-acp`, or use `node` with the absolute path to `dist/index.js`.

The offline checks run without Qoder credentials. After building, the optional live tests use your signed-in Qoder account, make model requests, and can consume credits. The two live smoke suites use temporary workspaces and approve requested tool calls once.

```sh
npm run smoke       # Subagent events and routing
npm run smoke:v2    # Session metadata, images, shell progress, and cancellation
npm run smoke:resume -- <session-id> <original-workspace>
```

| Path                                                       | Responsibility                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| `src/index.ts`, `src/agent.ts`                             | ACP stdio connection, protocol routing, and session lifecycle             |
| `src/session.ts`, `src/config-options.ts`, `src/replay.ts` | Qoder queries, prompt queue, session options, and history replay          |
| `src/sdk-to-acp.ts`, `src/stream.ts`, `src/subagents.ts`   | Streaming and tool events, including child session routing                |
| `src/plans.ts`, `src/goals.ts`                             | Task lists, goal lifecycle, and execution limits                          |
| `src/sdk-recovery.ts`, `src/service-errors.ts`             | SDK startup and read retries, error classification, and recovery guidance |
| `src/account.ts`, `src/mcp-bridge.ts`                      | Account operations and MCP integration                                    |
| `src/tests/`, `scripts/`                                   | Credential-free regression tests and manual ACP smoke scripts             |

Inspired by [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp). This project is independent of Qoder and T3 Code.

## Releasing

The [Release workflow](https://github.com/dream2333/qoder-agent-acp/actions/workflows/release.yml) runs the Node.js 22, 24, and 26 tests on every push to `master`. An unchanged version runs checks only. To release a stable version, run these commands on `master`, replacing `patch` with `minor` or `major` as needed.

```sh
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "Release v$(node -p 'require("./package.json").version')"
git push origin master
```

CI checks the version increase and lockfile, builds one `.tgz`, and tests a fresh install. It creates the `vX.Y.Z` tag and a GitHub Release with a commit summary, then publishes the same archive to npm via OIDC. Finally, CI checks both public downloads against the build, installs npm's `latest`, and tests the Qoder launcher.

- **Before the first release**, use npm [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) to allow GitHub repository `dream2333/qoder-agent-acp`, workflow file `release.yml`, and environment `npm` to publish. Restrict the GitHub `npm` environment to `master`. No npm token is needed.
- **For a dry run**, choose `master` under Actions → Release → Run workflow to run checks, pack, and test installation without publishing.
- **To retry**, select Re-run failed jobs on the original push run. The workflow stops if a tag points to another commit or a file has a different digest. It leaves existing releases intact.

## License

[MIT](LICENSE).
