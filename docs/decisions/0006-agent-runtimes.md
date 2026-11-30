# 0006: Agent runtimes: omp and Claude Code behind one interface

- **Status:** proposed; accepted when merged.
- **Level:** policy. Steps 1 to 3 of the build order need no law change. Step 4 needs amendments to [L-0013](../../laws/L-0013-omp-harness.md), [L-0024](../../laws/L-0024-sandbox-and-privilege.md), [L-0027](../../laws/L-0027-budgets.md) and [L-0028](../../laws/L-0028-dependencies.md)'s allowlist, each approved first.

## Context

Every agent session runs omp, pinned under L-0013, driven through omp's RPC mode. Every model call goes through the model proxy, on the operator's API key (decision 0002 §3).

The approver wants the factory's runs, which are personal and educational, to be able to draw on their Claude Max plan. Anthropic allows that only through its own client, run unmodified:

- When signed in with a plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits" [SUP-SDK].
- The Consumer Terms forbid other automated access "except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" [CTOS].
- Developers "may not collect, store, or intermediate Claude.ai credentials or session tokens", and plan sign-in is for "Claude Code and other native Anthropic applications" [LEGAL].

So omp can't use the plan, and Claude Code can.

The approver set two conditions:

1. Shared memory and messaging ([decision 0001](0001-memory-and-messaging.md)) must work for every runtime.
2. The dependency on Claude Code must not spread through the system.

## Decision

### 1. One runtime interface

- **`AgentRuntime`,** in `src/launcher/runtimes/`, says three things: what the sandbox runs (command and environment); how a session is driven (start, prompt, follow up, wait for idle, stop); and how the control plane's tools reach the agent.
- **Two implementations:** `omp`, which is today's RPC client unchanged, and `claude-code`.
- **Everything else stays runtime-neutral:** the sandbox and gateway, the halt, budgets, `submit_work` and its checks, approvals, `update_from_main`, catch-ups, the run command, the orchestrator, and memory and messaging.
- **The boundary is checked:** only `src/launcher/runtimes/<name>/` and the image recipes name a runtime. A CI test fails any other import of a runtime module.
- **A task names its runtime and its auth mode.** The default is omp with an API key.

### 2. Tools: defined once, served two ways

- **The control plane's tools are `HostTool`s,** as now: a name, a description, a JSON Schema and `run`. They are `submit_work`, `request_approval`, `update_from_main`, and decision 0001's `memory_recall`, `memory_read`, `memory_retain`, `message_send` and `inbox_read`.
- **omp** receives them through RPC `set_host_tools`, as now.
- **Claude Code** receives them as one HTTP MCP server [MCP]:
  - A new gateway route forwards `http://gateway:<port>/tools` to a control-plane MCP endpoint, as the model route does.
  - The gateway adds the task's token itself, so the sandbox never holds it.
  - Claude Code runs with `--strict-mcp-config` and an `--mcp-config` that names only that server [CLI].
- **Built-in tools:** Claude Code keeps its file and shell tools, which the work needs. WebFetch and WebSearch are removed, since the gateway decides what the task may reach.
- **Permissions:** `-p` runs start in `default` mode, which denies anything not allowed [PM]. Explicit allow rules cover its file and shell tools and `mcp__factory__*`.

### 3. Memory and messaging, the same for both runtimes

- **Decision 0001 stands.** Mnemopi is embedded in the control plane as the only writer, and agents reach it only through the five tools. Its adapter is built in step 5, and serves both runtimes.
- **Each runtime's own memory stays off.**
  - omp: `memory.backend: off` (decision 0001).
  - Claude Code [ENV][CLI][MEM][PERM][DIR]:
    - `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`;
    - `--setting-sources ""` (no user or project settings, no `.mcp.json`);
    - `disableAllHooks` and `--disable-slash-commands`;
    - `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and `CLAUDE_CODE_DISABLE_CRON=1`;
    - `ENABLE_CLAUDEAI_MCP_SERVERS=false`;
    - `CLAUDE_CONFIG_DIR` on the sandbox's own temporary filesystem.
- **Repository instructions** reach both runtimes the same way: in the task prompt the control plane builds, not through each runtime's own file discovery.
- **What the control plane tells the agent** reaches it through the runtime's own input: approval notices, and an inbox nudge with no message content. For omp that is `follow_up`; for Claude Code, a user message on its `stream-json` input [SDK-S].

### 4. Two ways to pay for the model

| | API key (default) | Plan |
|---|---|---|
| Runtimes | omp, Claude Code | Claude Code only |
| Credential | The operator's API key, held by the model proxy on the host (decision 0002 §3) | A token from `claude setup-token` [AUTH], in the keychain item `straight-facts/claude-plan` under decision 0002's access rules, given to the sandbox as `CLAUDE_CODE_OAUTH_TOKEN` |
| Model traffic | Gateway model route, then the model proxy, then Anthropic | The gateway tunnels to `api.anthropic.com` only, TLS end to end, so nothing on the host reads the traffic |
| Budgets (L-0027) | The model proxy's, in dollars and tokens | The plan's limits. The run records the usage Claude Code reports in each `result` message as events, and stops a task whose recorded usage passes its token budget |
| Billing | The API; Max's $100 monthly credit is spent first [SUP-CRED] | The operator's plan |

- **The control plane never stands between the plan token and Anthropic.** It reads the token from the keychain at launch and hands it to the sandbox, and the gateway only tunnels. Claude Code runs unmodified, with its built-in authentication intact [LEGAL].
- **Claude Code's other traffic is off** [ENV][NET]: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` and `DISABLE_UPDATES=1`.
  - The gateway lets plan mode reach no other Anthropic host.
  - If a `setup-token` token turns out to need `platform.claude.com` at runtime (unverified), plan mode allows that host as well.
- **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`** keeps the token out of the environment of the agent's shell commands [ENV].

### 5. Distribution

- **Claude Code is never in the published sandbox image.** It is proprietary: "© Anthropic PBC. All rights reserved" [LIC].
- **A local-only image** adds the pinned npm package, at an exact version with its integrity hash [SETUP], on top of the pinned sandbox image. It is built on the operator's Mac, and never pushed. `DISABLE_UPDATES=1` keeps it at that version.
- **L-0028's allowlist gains one narrow entry:** Claude Code, for the local Claude Code runtime only, used under the Consumer Terms.

## Laws this needs

Each is an amendment, for the approver, before step 4:

- **L-0013:** from "omp" to "agent runtimes": each pinned, used only through its public surfaces, and never modified.
- **L-0024 §3:** in plan mode the sandbox holds the operator's plan token. The limit to name:
  - The agent runs as the same user as Claude Code, so it can read the token and spend it within the plan's limits.
  - It can reach no host but Anthropic's API through the gateway.
  - The pinned scanner refuses the token in any submission or request.
- **L-0027:** plan-mode runs are bounded by the plan's limits and the run's recorded usage, not by the model proxy.
- **L-0028:** the allowlist entry above.

## Alternatives

| Option | Why not |
|---|---|
| The plan token in the model proxy, with omp unchanged | Anthropic doesn't permit a third-party harness on plan credentials, or anyone intermediating them [LEGAL][CTOS]. The approver accepted the risk to their account; the factory doesn't build it. |
| Replace omp with Claude Code | Loses the portability the approver asked for, and brings the L-0013 and L-0028 questions to every run. omp stays the default. |
| The Agent SDK as the driver | It runs the same binary [SDK-O], adds a Node dependency under the Commercial Terms, and speaks the same `stream-json` contract as the CLI. |
| A stdio MCP server inside the sandbox | It would need a channel from the sandbox to the host beside the gateway. The gateway route keeps one way out. |

## Build order

1. **The interface.** `AgentRuntime`, with omp as its first implementation, and no change in behaviour. The import boundary check runs in CI.
2. **The tool route.** The gateway's `/tools` route, and the control plane's MCP endpoint serving the `HostTool`s.
3. **Claude Code on an API key.**
   - The local image, the `stream-json` driver and the MCP tools.
   - An end-to-end test with a scripted model: in this mode Claude Code calls the model proxy, so the scripted upstream works as it does for omp.
4. **Plan mode,** after the amendments: the keychain item, the gateway profile for Anthropic's API, usage recording and the token budget.
5. **Memory and messaging.** Decision 0001's memory adapter and its five tools, for both runtimes.

## Open questions

- **Which lane owns this:** lane-0002, whose scope covers the session lifecycle, with a charter change; or a lane of its own.
- **A dollar cap:** whether Claude Code's command line has a dollar cap flag. Only an `error_max_budget_usd` result is documented [SDK-TS].
- **Token refresh:** whether a `setup-token` token contacts `platform.claude.com` at runtime.
- **The input format:** the raw `stream-json` input format outside the SDK's types isn't documented. The build pins the version and tests it.

## Sources

- [AUTH] [Authentication](https://code.claude.com/docs/en/authentication)
- [CLI] [CLI reference](https://code.claude.com/docs/en/cli-reference)
- [CTOS] [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms), §3
- [DIR] [The .claude directory](https://code.claude.com/docs/en/claude-directory)
- [ENV] [Environment variables](https://code.claude.com/docs/en/env-vars)
- [LEGAL] [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- [LIC] [Claude Code LICENSE.md](https://github.com/anthropics/claude-code/blob/main/LICENSE.md)
- [MCP] [MCP](https://code.claude.com/docs/en/mcp)
- [MEM] [Memory](https://code.claude.com/docs/en/memory)
- [NET] [Network configuration](https://code.claude.com/docs/en/network-config)
- [PERM] [Permissions](https://code.claude.com/docs/en/permissions)
- [PM] [Permission modes](https://code.claude.com/docs/en/permission-modes)
- [SDK-O] [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- [SDK-S] [Send messages to a running agent](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- [SDK-TS] [Agent SDK TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript)
- [SETUP] [Advanced setup](https://code.claude.com/docs/en/setup)
- [SUP-CRED] [Monthly API credits for Max, Ultra, and Team plans](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)
- [SUP-SDK] [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
