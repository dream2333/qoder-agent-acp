# qoder-agent-acp

An unofficial [ACP](https://agentclientprotocol.com) v2 adapter that wraps the
Qoder Agent SDK, so ACP clients (T3 Code, Zed, …) can drive Qoder with native
subagent sessions, streaming, permissions, diffs, plans, session resume, and
MCP-over-ACP.

Not affiliated with or endorsed by Qoder or T3 Tools. Derived in design from
the official `agentclientprotocol/claude-agent-acp` adapter.

## Requirements

- Node.js 22.18+, 24.11+, or 26+
- [Vite+](https://viteplus.dev/guide/) for the `vp` development commands
- A signed-in local Qoder CLI (`qodercli login`). The adapter reuses the local
  login state read-only (`qodercliAuth()`).

## Build

```sh
vp install --ignore-scripts   # skip the SDK's worker-runtime download
vp run build                  # compile to dist/ with TypeScript 7
```

`--ignore-scripts` is deliberate: the adapter launches the CLI installed on
this machine (`QODERCLI_PATH`, `qodercli`/`qoder` on PATH, or the SDK's default
resolution) through the process carrier, so no bundled worker runtime is needed.

## Run

```sh
bin/claude-agent-acp           # ACP v2 over stdio
```

Environment:

- `QODERCLI_PATH` — explicit CLI executable path.
- `QODER_ACP_PERMISSION_MODE` — `default` | `acceptEdits` | `auto` |
  `bypassPermissions` (initial permission mode; also switchable at runtime via
  the `mode` config option).
- `QODER_ACP_DEBUG_LOG` — optional path for a private debug log. New files use
  mode `0600`. An existing file must be a regular file with no group or other
  permissions.

### Register in T3 Code

Settings → Providers → ACP Registry → add a **Local command** with
`commandPath` pointing at `bin/claude-agent-acp` (no args).

> Note: current T3 nightlies only enable native subagent rendering for local
> ACP commands whose executable basename is `claude-agent-acp` — hence the
> shim name. This is a T3-side gate, not a protocol requirement; an upstream
> issue to generalize it is planned.

## Features

- ACP v2 baseline: initialize / session new / prompt / cancel / close / update
- Native subagent sessions (subagents RFD): announce-before-traffic, paired
  launch/reply `session_message`, `requires_action`, background children,
  per-child cancel via `Query.stopTask`; launch tool calls advertise
  `capabilities.cancel` and serve `tool_call/cancel` while running
- Streaming text/thinking with duplicate-safe consolidated-block merging
- Image attachments (base64 payload or URL) forwarded to the CLI as image
  content blocks; `additionalDirectories` session roots passed to the query
- Model / permission-mode config options (`session/set_config_option`)
- Permissions: allow-once / allow-always (persistent rules) / deny, command
  subject for shell, computed diff previews for Edit/Write
- Task tools / TodoWrite → `plan_update`
- Session resume + load with full replay incl. subagent history, list, fork,
  delete
- Usage, generated titles, slash commands, compaction notices
- `auth/status` (account identity via the live query or the shared daemon),
  `auth/status_update` on expiry; terminal `auth/login` and the CLI-less
  `auth/logout` answer with explicit errors
- `quota/status` + `quota/status_update` mapped from the SDK usage info
  (plan / add-on / org pools and per-session credits)
- `providers/list|set|disable` mapped onto Qoder BYOK configs (custom
  providers and per-model entries; disable drops the override)
- `session/set_title`, `session/status`, `session/options`;
  `additionalDirectories` reported back in `session/list`
- `systemPrompt` in append mode (preset + append via the SDK)
- Live shell output: CLI progress previews (`includeShellProgress`) mapped to
  `tool_call_update` content replacements with execution/sequence ordering and
  late-frame rejection; `plan_removed` when the plan clears
- AskUserQuestion → ACP elicitation forms
- MCP-over-ACP: the adapter advertises `stdio`/`http` MCP transports only.
  T3 then serves its `t3-code` tools through its own stdio `acp-mcp-bridge`,
  which the adapter passes straight to the Qoder SDK — no custom handshake
  needed. (T3 nightlies implement the older stateful MCP-over-ACP draft while
  npm SDK 2.13.2 speaks the newer stateless one; a connection-handshake
  fallback for `acp`-type servers is kept in `src/mcp-bridge.ts` with shared
  negotiation, retry, and `mcp/disconnect` on session close.) Qoder CLI
  exposes bridged tools through its lazy MCP meta-tools (`mcp_list` /
  `mcp_get` / `mcp_call`).
- Terminal auth method advertising `qodercli login`; auth-expiry detection

## Known limits

- `session/archive` / `session/unarchive`: the Qoder SDK has no archive API.
- `tool_call/cancel` for ordinary tools: the SDK has no per-tool cancel
  primitive (only whole-turn interrupt and subagent `stopTask`); only
  subagent launch calls advertise the cancel capability.
- Audio prompt input and client-side terminals: the SDK runs its own tools
  and accepts no audio blocks.

## Checks and tests

```sh
vp run verify                 # run static checks and the Vitest suite
vp check                      # formatting, syntax, lint, and TypeScript
vp check --no-fmt --no-lint    # TypeScript only
vp test                       # unit tests and scripted ACP scenarios
vp run smoke                  # live subagent smoke against the real CLI
node scripts/resume-check.mjs [sessionId]  # live replay of a persisted session
```

TypeScript uses strict checking and treats indexed values as possibly absent.
Oxlint rejects explicit `any` in TypeScript and unsafe use of `any` from external
types in the adapter. The Vitest suite runs without Qoder credentials.

## Layout

```
src/index.ts        stdio entry, protocol router
src/agent.ts        v2 app wiring, session registry, lifecycle handlers
src/session.ts      one Qoder query per session, turn pump, prompt queue
src/sdk-to-acp.ts   SDK message → ACP update mapping
src/stream.ts       stream_event ledger (dedup vs consolidated frames)
src/subagents.ts    child sessions: announce, route, states, finish
src/permissions.ts  canUseTool → session/request_permission
src/diff.ts         Edit/Write before/after + git patch
src/plans.ts        Task*/TodoWrite → plan_update
src/config-options.ts  model/mode selects
src/replay.ts       transcript + subagent history replay
src/reports.ts      usage/title/commands/compaction
src/elicitation.ts  onElicitation → elicitation/create
src/mcp-bridge.ts   ACP MCP servers → in-process SDK servers
src/auth.ts         terminal auth method, auth-error detection
src/tests/          harness + golden scenarios
```
