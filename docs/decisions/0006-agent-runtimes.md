# 0006: Agent runtimes: omp and Claude Code behind one interface

- **Status:** proposed; accepted when merged.
- **Level:** policy. Each build step names the amendments and protected-core changes it needs; each is approved before its step is built.

## Context

Every agent session runs omp, pinned under [L-0013](../../laws/L-0013-omp-harness.md), driven through omp's RPC mode. Every model call goes through the model proxy, which adds the operator's API key ([decision 0002](0002-containment-runtime.md) §3).

The approver wants the factory's runs, which are personal and educational, to be able to draw on their Claude Max plan. Anthropic allows that only through its own client, run unmodified:

- When signed in with a plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits" [SUP-SDK].
- The Consumer Terms forbid other automated access "except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" [CTOS].
- Developers "may not collect, store, or intermediate Claude.ai credentials or session tokens"; plan sign-in is for "Claude Code and other native Anthropic applications" [LEGAL].
- Anthropic documents gateways that carry a Claude Code session's plan traffic: "Gateways that pass this traffic on to Anthropic must forward `Authorization` and the OAuth capability in `anthropic-beta`" [GW].

So omp can't use the plan; Claude Code can, including through a gateway that forwards its own credential.

The approver set two conditions:

1. Shared memory and messaging ([decision 0001](0001-memory-and-messaging.md)) must work for every runtime.
2. The dependency on Claude Code must not spread through the system.

## Decision

### 1. One runtime interface

- **`AgentRuntime`,** in `src/launcher/runtimes/`, says three things: what the sandbox runs (command and environment); how a session is driven (start, prompt, follow up, wait for idle, stop); and how the control plane's tools reach the agent. Each runtime's environment is fixed in its image (§6); per-task values go on its command line, except the plan token, which reaches it only through its temporary filesystem (§4).
- **Two implementations:** `omp`, which is today's RPC client unchanged, and `claude-code`.
- **Everything else stays runtime-neutral:** the sandbox and gateway, the halt, budgets, `submit_work` and its checks, approvals, `update_from_main`, catch-ups, the run command, the orchestrator, and memory and messaging.
- **What names a runtime, and nothing else:**
  - `src/launcher/runtimes/<name>/`, including any keychain read a runtime needs;
  - its image recipe and its entry in the images file;
  - its entries in the price policy.

  A task records a runtime and an auth mode as plain values (`runtime`, `auth`), which only the launcher passes to `src/launcher/runtimes/`. Events stay runtime-neutral: model calls are the model proxy's events, whichever runtime made them. A CI test fails any other import of a runtime module.
- **The default** is omp with an API key.

### 2. Tools: defined once, served two ways

- **The control plane's tools are `HostTool`s,** as now: a name, a description, a JSON Schema and `run`. They are `submit_work`, `request_approval`, `update_from_main`, and decision 0001's `memory_recall`, `memory_read`, `memory_retain`, `message_send` and `inbox_read`, served to doer sessions; and [decision 0007](0007-orchestrator.md) §4's `run` and `submit_verdict`, served only to verifier sessions, which get none of the others.
- **omp** receives them through RPC `set_host_tools`, as now.
- **Claude Code** receives them as one HTTP MCP server [MCP]:
  - A new gateway route forwards `http://gateway:<port>/tools` to a control-plane MCP endpoint, as the model route does.
  - The gateway adds the task's token itself, so the sandbox never holds it.
  - Claude Code runs with `--strict-mcp-config` and an `--mcp-config` that names only that server [CLI].
- **Built-in tools:** Claude Code keeps its file and shell tools, which the work needs. WebFetch and WebSearch are removed. The model proxy refuses server-side tools whatever Claude Code is configured to do (§4). A verifier session gets its runtime's file tools only, and no shell (decision 0007 §4): omp runs with `--tools read,grep,glob,edit,write`, its `goal` tool turned off, and no context files, rules or skills from the workspace; Claude Code, once built, with `--tools "Read,Grep,Glob,Edit,Write"` and no allow rule for Bash.
- **Permissions:** `-p` runs start in `default` mode, which denies anything not allowed [PM]. Explicit allow rules cover its file and shell tools and `mcp__factory__*`.

### 3. Memory and messaging, the same for both runtimes

- **Decision 0001 stands.** Mnemopi is embedded in the control plane as the only writer, and agents reach it only through the five tools. Its adapter is built in step 5, and serves both runtimes.
- **Each runtime's own memory stays off.**
  - omp: `memory.backend: off` (decision 0001).
  - Claude Code [ENV][CLI][MEM][PERM][DIR]:
    - `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`. Whether the latter also stops `AGENTS.md` is unverified; step 3 tests it, and removes the file from the workspace's view if not.
    - `--setting-sources ""` (no user or project settings, no `.mcp.json`);
    - `disableAllHooks` and `--disable-slash-commands`;
    - `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and `CLAUDE_CODE_DISABLE_CRON=1`;
    - `ENABLE_CLAUDEAI_MCP_SERVERS=false`;
    - `CLAUDE_CONFIG_DIR` on the sandbox's own temporary filesystem.
- **Repository instructions** reach both runtimes the same way: in the task prompt the control plane builds, not through each runtime's own file discovery.
- **What the control plane tells the agent** reaches it through the runtime's own input: approval notices, and an inbox nudge with no message content. For omp that is `follow_up`; for Claude Code, a user message on its `stream-json` input [SDK-S].

### 4. Two ways to pay for the model, one route for every call

Every model call, in either mode, goes from the sandbox to the gateway's model route, then to the model proxy, then to Anthropic. The gateway opens no tunnel to Anthropic in either mode.

| | API key (default) | Plan |
|---|---|---|
| Runtimes | omp, Claude Code | Claude Code only |
| Credential | The operator's API key, held by the model proxy on the host and added to each call (decision 0002 §3) | A token from `claude setup-token` [AUTH], made for the factory alone. It is held in the keychain item `straight-facts/claude-plan`, under decision 0002's access rules. Claude Code sends it with each call. The gateway's model route passes it on for a plan task only, and the model proxy forwards it with the OAuth capability [GW]. Neither adds the operator's key, or uses it for anything of a plan task's |
| Claude Code's settings | A placeholder key; `ANTHROPIC_BASE_URL` set to the gateway's model route | `CLAUDE_CODE_OAUTH_TOKEN`; `ANTHROPIC_BASE_URL` set to the gateway's model route |
| Checks | The model proxy's, as now: models and beta headers in the price policy, no server-side tools, no outside fetches | The same |
| Budgets (L-0027) | The model proxy's, in dollars and tokens | The model proxy's, in tokens. Each call reserves, without a token count, its `max_tokens`, plus the request's length in bytes (a bound on its text tokens), plus a fixed allowance for each image, which is charged by content, not bytes. A plan task's document blocks are refused, since nothing cheap bounds a document's pages. Each call settles from Anthropic's response. Dollars are recorded at list price; they are not billed, and don't count against the lane or factory dollar budgets, which cap API money. The plan's own limits also apply, and are the only bound on cache reads, which count toward no token budget (decision 0002 §3) |
| Billing | The API. Max's $100 monthly credit is spent first, for a key from the Console organization linked to the plan [SUP-CRED] | The operator's plan |

- **The token reaches the sandbox only through its temporary filesystem.** It is never a container environment setting, so `docker inspect` and Docker's stored configuration never hold it. The runtime's start script reads it into Claude Code's environment and removes the file.
- **The gateway and the model proxy change for plan mode, and only for plan tasks.**
  - Today the gateway's model route drops whatever credential the sandbox sends (decision 0002 §2). For a task its configuration marks as plan mode, it passes the sandbox's `Authorization` header on to the model proxy.
  - The model proxy accepts that header only from a task registered for plan mode, and forwards it on each call, as Anthropic's gateway documentation describes. It never stores or logs it.
  - For a plan task the proxy makes no call of its own: it skips the token count it makes with the operator's key before each call, and reserves from the bound above instead.
  - The proxy rewrites each request: it adds `inference_geo` and `service_tier`, and calls `/v1/messages` without Claude Code's `?beta=true`. Step 4 tests whether plan requests accept that, and plan requests skip whichever of those changes they don't.
- **Claude Code's models are pinned** to models in the price policy, the background model included (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`) [ENV]. Its beta headers are added to the price policy's list once the pinned version is seen to send them.
- **Claude Code's other traffic is off** [ENV][NET]: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` and `DISABLE_UPDATES=1`. The task's network profile is unchanged: the model route is its only path to Anthropic.

### 5. What plan mode still exposes

The plan token sits in the sandbox, so the agent can read it, from Claude Code's environment, as the same user. The model proxy's checks bound what it can do with it on the model route. They don't stop it copying the token into its own output.

- **A scanner rule** for Anthropic's plan tokens is added to `.betterleaks.toml`, so `submit_work` and `request_approval` refuse a plain copy. The pinned scanner doesn't flag one today. No rule stops an encoded copy.
- **The token is the factory's alone,** so revoking or replacing it touches nothing else. When the approver wants it replaced, they generate a new one with `claude setup-token` and replace the keychain item. Whether Anthropic can revoke a setup token is unverified.
- **The approver accepts** that a leaked token lets its holder use the plan until it is replaced, and that doing so is "sharing credentials" under the Consumer Terms §2.

### 6. Distribution

- **Claude Code is never in the published sandbox image.** It is proprietary: "© Anthropic PBC. All rights reserved" [LIC].
- **A derived image** adds the pinned npm package, at an exact version with its integrity hash [SETUP], on top of the pinned sandbox image. `DISABLE_UPDATES=1` keeps it at that version.
  - It is never pushed to a registry, so the scheduled rescan, which pulls images by digest, can't reach it.
  - Each machine builds its own: the operator's Mac for runs, and CI for the runtime's tests. Each records its digest locally and runs that digest.
  - The launcher scans the derived image with the pinned Trivy before each launch, as the rescan gate would. It refuses the image on the same findings the gate refuses: a critical vulnerability, or no scan.

## What each step needs

| Step | Amendments and protected-core changes |
|---|---|
| 1, 2 | None |
| 3 | L-0013 generalized from omp to agent runtimes: each pinned, used only through its public surfaces, never modified. L-0028's license allowlist gains Claude Code, for this runtime only. `supply-chain.yml`'s image rule and decision 0002 §6 allow a derived image that is never published: built from a pinned base plus pinned, hashed packages, pinned by a digest each machine records, and scanned by the launcher before each launch. The price policy gains Claude Code's beta headers |
| 4 | L-0024 §3 (a plan token in the sandbox) and §4 (a credential not scoped to the task, which doesn't expire with it). L-0025 §2 (a secret the agent can read). L-0027 (plan-mode dollars recorded, not billed and not counted against dollar budgets; tokens enforced, reserved without a token count; cache reads, which count toward no token budget, bounded only by the plan's own limits). Decision 0002 §2: the gateway's model route passes a plan task's `Authorization` header on. Decision 0002 §3: the model proxy forwards a plan task's own credential, and makes no call of its own for it. Decision 0002's step-1 test that no secret appears in the environment: plan mode passes the token only through the temporary filesystem. `.betterleaks.toml` gains the plan-token rule. The gateway and model proxy changes are protected core |
| 5 | None beyond decision 0001 |

Steps 3 and 4 also need Constitution amendments, which take effect only once at least seven days have passed since they were proposed and every approver has approved them (Art. IX §5, [L-0034](../../laws/L-0034-amendment-procedure.md) §4):

- **Step 3:** Art. V §1, which names omp as the factory's agent harness. Proposed as A-0006.
- **Step 4:** Art. VII §1, since the plan token is not scoped to the task and doesn't expire with it; Art. VII §2, since the sandbox holds it, a host credential; and Art. VII §3, since the agent can read it. These are the articles behind the step's L-0024 §3, L-0024 §4 and L-0025 §2 entries. That amendment should also settle whether plan mode meets Art. VII §5's hard budgets, since a plan task's dollars count against no dollar budget, and, once cache reads stop counting toward token budgets (#39), its cache reads count against no budget either. Plan mode is not built unless an amendment of Art. VII is approved.

## Alternatives

| Option | Why not |
|---|---|
| The plan token in the model proxy, with omp unchanged | Anthropic doesn't permit a third-party harness on plan credentials, or anyone intermediating them [LEGAL][CTOS]. The approver accepted the risk to their account; the factory doesn't build it. |
| The model proxy adds the plan token itself, so it never enters the sandbox | The control plane would then collect, store and inject the credential: the intermediating the terms forbid. |
| Plan traffic tunneled straight to Anthropic | Nothing inspects it. The agent could call the API directly with server-side tools that make Anthropic fetch any URL, reopening outside communication for every profile. Usage would be known only from what the sandbox reports. |
| Plan mode outside containment, like decision 0002 §7's sessions | Loses the gateway's halt, the network rules and the budgets for those runs. |
| Replace omp with Claude Code | Loses the portability the approver asked for. omp stays the default. |
| The Agent SDK as the driver | It runs the same binary [SDK-O], adds a Node dependency under the Commercial Terms, and speaks the same `stream-json` contract. |
| A stdio MCP server inside the sandbox | It would need a channel from the sandbox to the host beside the gateway. |

## Build order

1. **The interface.** `AgentRuntime`, with omp as its first implementation, and no change in behaviour. The import boundary check runs in CI.
2. **The tool route.** The gateway's `/tools` route, and the control plane's MCP endpoint serving the `HostTool`s.
3. **Claude Code on an API key.**
   - The derived image, the `stream-json` driver, the MCP tools, and the pinned models.
   - An end-to-end test in CI with a scripted model behind the model proxy, as omp's is.
4. **Plan mode:**
   - the keychain item;
   - the token's delivery through the temporary filesystem;
   - the model proxy forwarding a plan task's own credential;
   - token budgets;
   - the scanner rule.
5. **Memory and messaging.** Decision 0001's memory adapter and its five tools, for both runtimes. A required CI test shows that an agent on either runtime reaches memory and messages only through those tools, with the runtime's own memory off.

## Open questions

- **Which lane owns this:** settled. Lane-0002 builds it, under its criterion 6 (#44).
- **A dollar cap:** whether Claude Code's command line has a dollar cap flag. Only an `error_max_budget_usd` result is documented [SDK-TS]. The model proxy's token budget doesn't depend on it.
- **Token refresh:** whether a `setup-token` token needs `platform.claude.com` at runtime. If it does, plan mode can't refresh through the model route, and the build must say how it gets a new token.
- **The input format:** the raw `stream-json` input format outside the SDK's types isn't documented. The build pins the version and tests it.
- **Gateway forwarding with an environment token:** the gateway text speaks of a "saved claude.ai login". That an environment `CLAUDE_CODE_OAUTH_TOKEN` is forwarded the same way is inferred, and step 4 tests it first.

## Sources

- [AUTH] [Authentication](https://code.claude.com/docs/en/authentication)
- [CLI] [CLI reference](https://code.claude.com/docs/en/cli-reference)
- [CTOS] [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms), §2 and §3
- [DIR] [The .claude directory](https://code.claude.com/docs/en/claude-directory)
- [ENV] [Environment variables](https://code.claude.com/docs/en/env-vars)
- [GW] [LLM gateways](https://code.claude.com/docs/en/llm-gateway) and [Gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol)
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
