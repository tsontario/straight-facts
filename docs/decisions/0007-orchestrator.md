# 0007: The orchestrator

- **Status:** proposed; accepted when merged.
- **Level:** policy. It changes no law. It is how [lane-0002](../../lanes/0002-orchestration.md) meets its success criteria 2 to 5, and it builds step 4 of [decision 0003](0003-branch-sync.md). It moves the enforcement of six laws from the hand-run command to the runtime:
  - [L-0005](../../laws/L-0005-halt.md) (halt);
  - [L-0008](../../laws/L-0008-lane-charter.md) §3 and [L-0009](../../laws/L-0009-task-kinds.md) §1 (a task's lane and kind);
  - [L-0019](../../laws/L-0019-acceptance-criteria.md) (criteria fixed before work, and done only when verified);
  - [L-0020](../../laws/L-0020-independent-verification.md) (independent verification);
  - [L-0027](../../laws/L-0027-budgets.md) (budgets).

  Each build step names the amendments and protected-core changes it needs; each is approved before its step is built. Nothing described here exists yet, except what it reuses: the hand-run command's task file and checks (`src/launcher/run.ts`), the launcher, the model proxy, the approvals channel, `submit_work` and its text checks, `update_from_main` and `catchUp`.

Drafted by the assistant at the approver's request. On 2026-11-30 the approver settled the choices it raised: recording, the approvals watcher, queue order and limits, the budget check at start, halts, the deadline, retries, what follows a failing gate or verdict, the verifier's model, inputs, network and budget, where a verdict's reasons are kept, re-verification after a catch-up, and resuming. After review, the approver also chose how the verifier runs code (§4). Each is stated below as decided; the options each one replaced are in the Alternatives table.

## Context

Lane-0002's criterion 1 has a person run one recorded task with one command, `bun src/launcher/run.ts <task file> --by @handle`. For one task, the command:

1. checks the task file, and refuses it with a code, recording only `task.refused`: `no_criteria`, `undeclared_kind`, `no_lane`, `reused_id`, `unknown_model`, `halted`, `secret`, `base_not_on_main` (`checkTask`);
2. starts its own model proxy, which asks for the keychain's password, and checks the key with Anthropic;
3. records `task.recorded` under the operator's handle, with the criteria, instructions, base, model, budget and deadline (`runTask`);
4. launches one session through the launcher, prompts the agent once, sends one follow-up if a turn ends without a submission, and waits while an approval request of the task's is open;
5. records `task.run_ended` and prints the outcome, the pull request, the spend and the refusals.

What it leaves to a person:

- **Verification.** Nothing checks the pull request. In the runs below, separate reviewer agents on the host verified each one, with mutation testing.
- **Retries.** A task id is used once, and criteria can't change once work begins (L-0019 §4). A run whose criteria or instructions were wrong was run again by hand as a new task.
- **Branch sync.** `catchUp` is offered by each session (decision 0003 §4), but nothing calls it: noticing that `main` has moved belongs to the orchestrator. A conflicted branch has no session to resolve it, since a session ends at submission (decision 0003 §5).
- **Budgets across runs.** Each run's model proxy reads spend from the event log once, when it starts. Two runs at once would each check the lane and factory budgets without seeing the other's spend, so runs are made exclusive machine-wide (#40).

### What the hand runs showed

The criterion-1 runs of 2026-11-30, on `claude-sonnet-5-5` [RUNS]:

| Task | Outcome | Cost |
|---|---|---|
| t-docs-0001 | no submission: the keychain item held a value that wasn't an API key, and the model proxy refused all 242 of the agent's calls (`count_failed`), recorded in 241 `model.refused` events, one of which counts two | $0 |
| t-docs-0002 | submitted; failed verification on the wording of its criteria, and on a false claim about the image commands | $0.32 |
| t-docs-0003 | verified | $0.21 |
| t-docs-0004 | failed verification: three inaccurate statements | $0.76 |
| t-docs-0005 | ran out of its token budget (4M, 90% cache reads) without submitting | $1.73 |
| t-docs-0006 | verified, on the approver's loose reading of a criterion | $0.97 |
| t-tests-0001 | verified | $0.42 |
| t-bugfix-0001 | failed verification: an ordering defect the verifier found by probing | $0.29 |
| t-bugfix-0002 | verified | $0.38 |
| t-feature-0001 | verified | $0.28 |

- **Verification found real defects.** Three of the eight tasks that submitted failed it. Most failures were the work's (t-docs-0002's false claim, t-docs-0004, t-bugfix-0001), which another session could fix against the same criteria. One was the criteria's (t-docs-0002's wording), which only a new task fixes (L-0019 §4).
- **A bad key fails every call.** The model proxy refused every one of t-docs-0001's calls, since the value it sent Anthropic wasn't an API key. The run command now checks the key with Anthropic before it records a task (#32).
- **Agents in sandboxes couldn't install packages,** so they couldn't run the typecheck or most tests. #45 points a sandbox's bun and npm at the gateway's npm endpoint.
- **Agents asked for approvals and didn't wait for them,** and their issues stayed open after the session ended. #42 closes a request's issue once its task's session has ended.
- **Token budgets counted cache reads,** which dominated t-docs-0005's spend. #39 stops counting them.

## Decision

### 1. One control-plane process (L-0005, L-0016, L-0027)

- **The orchestrator is one long-running process** on the approver's Mac: `bun src/orchestrator/cli.ts start`. It is the only process that starts sessions. It holds:
  - **the one model proxy,** started once, so one ledger sees every call of every session, and lane and factory budgets are checked against all of them (L-0027 §3, §4). Sessions can then run at once, which the machine-wide run lock of #40 forbids while each run has its own proxy;
  - **the approvals pass** of `src/approvals/cli.ts watch`, run on the same interval;
  - **each task's queue** of submissions, deliveries and catch-ups (`taskQueue`), which today lives only as long as a session;
  - **the halt state,** refreshed from the log before every start.
- **It holds the lock `orchestrator.lock`** in the state directory, as the run command holds its run lock today. A second orchestrator, or `approvals watch`, refuses to start while it is held.
- **Starting it asks for the keychain's password,** as every start of the control plane does (decision 0002 §3). So it is started by the approver, in a terminal, and isn't restarted unattended.
  - Limit: when it crashes, the factory stops starting and syncing tasks until the approver starts it again. Halts don't depend on it: the halt command kills containers itself (decision 0002 §4).
- **It reads the charters, taxonomy, price policy, verifier policy and roster from its own checkout when it starts.** A change on `main` to any of them takes effect when the approver pulls and restarts it. It never updates its own checkout.
- **Its state is the event log** (L-0016 §3). The queue, each task's state and the budget commitments are projections of the log, rebuilt at start. Besides the lock, it keeps only the approvals cursor, which is already a cache.
- **Stopping it.** The first SIGINT or SIGTERM stops starting sessions and waits for the running ones to end. A second stops every running session at once; each is recorded as ended `interrupted`.
- **Restarting after a crash.** At start, before anything else, for every session the log shows as started and not ended, run sandboxes included (§4):
  1. it kills the session's containers and removes its networks, by the task's Docker labels, as the halt does;
  2. it records `sandbox.stopped` with reason `lost`, if missing, with the time from `sandbox.started` to now as its wall time: an upper bound on sandbox spend (L-0027 §6). The session's unsettled reservations already count as spent (decision 0002 §3);
  3. it records `task.session_ended` with reason `lost`, and charges the session's minutes (§3) from its `sandbox.started` only up to its last own event. The orchestrator computes the charge before step 2 records anything, from the log as it stood when this start opened it. The session's own events are the ones its model calls and host tools record: `model.reserved`, `model.call` and `model.refused`; `change.submitted`, `change.refused`, `change.pushed` and `change.delivered` (`submit_work` and `update_from_main`); and `approval.requested` and `approval.request_refused`. With none, the charge is zero. Other events of the task don't count: a `task.refused` that `record` writes if the approver tries the id again during the outage, an approver's reply that `approvals sync` records, a catch-up's `change.synced` or `change.conflicted`, and the restart's own records. A task has one session at a time, so the session's own events after its `sandbox.started` are that session's. The outage after a crash isn't the agent's work, and a restart waits for the approver at the keychain prompt, so charging it would close the retried task `deadline`. The log already holds these events, so no heartbeat is added. What goes uncharged is at most the time between the session's last own event and the crash;
  4. it puts the task back in the queue, as a retry under §3. A lost verification is started again, as a new verifier session on the same head.

  What the agent had committed but not submitted is lost with the workspace: the control plane never runs git in a workspace (decision 0002 §5).

### 2. Recording tasks (L-0008, L-0009, L-0019, L-0026)

- **Only an approver records a task,** with `bun src/orchestrator/cli.ts record <task file> --by @handle`. The task file is the hand-run command's format, read by the same `parseTaskFile`, with two changes:
  - `deadline_minutes` is a budget of doer-session minutes, not a date (§3);
  - once decision 0006's step 3 lands, the optional `runtime` and `auth` fields (§7).
- **The command runs `checkTask`, then appends `task.recorded`** to the event log itself, and exits. The log is the interface: the orchestrator reads new records from it. Nothing listens on a port, and a task can be recorded while the orchestrator is stopped.
- **Refusals at recording** are `task.refused` events with a code only, as now:
  - the hand-run command's: `no_criteria` (L-0019 §1), `undeclared_kind` (L-0009 §1), `no_lane` (L-0008 §3), `reused_id` (L-0019 §4), `unknown_model`, `halted` (L-0005), `secret` (L-0038), `base_not_on_main`;
  - new: `lane_budget` and `factory_budget`, when the task's budget doesn't fit what remains of its lane's or the factory's (L-0027 §3); `lane_window` and `factory_window`, when the lane's or the factory's wall-clock window has closed (L-0027 §1).
- **Task ids** stay single-use. They are at most 50 characters and contain no `--`. Verifier sessions are `<task>--v<n>` and run sandboxes `<task>--v<n>--r<m>` (§4), so neither is ever a task's id, and each fits the 63 characters that `ID_PATTERN` (`src/util/ids.ts`), from which Docker names and labels are built, allows.
- **Agents don't record tasks.** This is this decision's own choice. The laws go less far: the doer never sets its own criteria (L-0019 §3), and untrusted content never sets any (L-0026 §4). A tool through which agents propose tasks is for a later decision.

### 3. The session lifecycle as events (L-0016, L-0019, L-0027)

- **States.** A task's state is computed from its events by one function, `taskState(log, task)`, which the orchestrator, `record --follow` (§8) and the console's read model (decision 0005) share.

| State | Entered by |
|---|---|
| queued | `task.recorded` |
| held | `task.held`, with a code: `halted`, `lane_budget`, `factory_budget` (§6). A session, a gate wait or a verification can be held |
| working | `task.session_started`, with `role: "doer"` |
| submitted | `change.submitted` by the control plane, then `task.session_ended` |
| gating | the gates of §4 running on the submitted head |
| verifying | `verification.started` |
| done | `task.verified`, for the branch's current head, while no later gate result or verdict on that head failed: a failing gate puts the task back to gating, a failing verdict to submitted |
| closed | `task.closed`, with `outcome`: `merged`, or `not_done` and a reason |

- **Sessions.** A task has at most one session at a time, numbered from 1. Each runs through the launcher, under the task's id, and records `task.session_started` with its number, its purpose and the minutes it may use, and `task.session_ended` with its reason, its pull request, and the minutes it used. These replace `task.run_ended`. Purposes:
  - `work`: the first session, from the task's base;
  - `rework`: after a failing gate or verdict (§4);
  - `conflict`: after a conflicted catch-up (§5);
  - `retry`: after a session was lost, or failed to launch.

  Every session after the first starts from the task's branch, as decision 0003 §5 describes, with the task's prompt and a note from the control plane saying why it was started (§5).
- **Within a session,** the orchestrator does what the hand-run command does now: one prompt, one follow-up when a turn ends without a submission, and waiting while an approval request of the task's is open.
- **How a doer session ends:**
  - `submitted`: the task goes to its gates (§4);
  - `no_submission`, after the follow-up: the task closes `not_done`, reason `no_submission`;
  - `deadline`, its minutes used up: closes `not_done`, reason `deadline`;
  - over budget, the model proxy having refused its last call over budget: closes `not_done`, reason `budget`. The agent can ask for more with `request_approval` while its session runs, as now;
  - `halted`: as §6 says;
  - `failed` (the launch failed, or the runtime exited by itself) or `lost` (§1): the task is queued again as a `retry`. At most two retries per task; after that it closes `not_done`, reason `failed`.
- **Deadline.** `deadline_minutes` is a budget of doer-session minutes (L-0027 §1). A session's minutes run from its `sandbox.started` to its `sandbox.stopped`, or, for a lost session, to its last own event before the restart (§1); `task.session_ended` records them. The launcher gets a deadline of now plus the minutes that remain. With none left, no doer session starts, and the task closes `not_done`, reason `deadline`. Time queued, held, gating, verifying or waiting for review uses none.
- **Budget.** A task's money and token budgets cover all of its doer sessions. Each session registers with the model proxy under the task's id, with the recorded budget plus every raise an approver approved (`reserved.taken`), since the proxy's ledger counts the task's spend across sessions. Verification has its own budget (§4).
- **Retries are the orchestrator's, never an agent's,** and always under the same task id, with the same criteria (L-0019 §4). Wrong criteria end the task; the approver records a new one.
- **Queue order and limits.** The next task to start is the oldest queued one of the highest-priority lane (the charter's `priority`, 1 first) that has room. Limits, in a protected file `policy/orchestrator.toml`: at most 3 sessions at a time, verifier sessions included, and at most 2 per lane. A run sandbox (§4) takes no slot of its own.
- **When a task closes `not_done`,** the orchestrator stops its catch-ups and, if it has a pull request, posts a comment on it with the closing reason's fixed text. It leaves the pull request open: whether to close it is the approver's. It still records the pull request's merge or close (§5).

### 4. Gates and verification (L-0009, L-0019 §5, L-0020)

**Gates.** When a doer session ends `submitted`, the orchestrator judges the branch's head. A kind's gates are its `gates`, `required_for_all`, and the path gates its net change triggers (`gatesFor()`), each with its `enforced` value from `tasks/taxonomy.toml`:

- **`ci`** (`secret-scan`, `checks`): the orchestrator reads the conclusions of the matching GitHub check runs on the head and records `gate.result` for each: `passed`, `failed`, or `timed_out` after a fixed wait.
- **`manual`** (`independent-verifier` and the rest): the verifier judges them, below.
- **`review`** (`approver-review`): an approver's review before merge, which branch protection enforces ([L-0039](../../laws/L-0039-merge-authority.md)). It isn't part of done.

A failing `ci` gate keeps the task from being done. The verifier starts only once every `ci` gate has passed.

**The invariant** (L-0020 §2, §4, §5). The doer's code, and anything the verifier derives from it, runs only where no control-plane tool, no model and no verifier runtime can be reached. `submit_verdict` is never served to a sandbox that runs the doer's code. The doer's code could otherwise forge a verdict: over decision 0006's tool route, any process in the sandbox can call the tools the gateway serves, and a process running as the runtime's user may be able to reach omp's pipes [INFERENCE]. Two sandboxes keep the invariant:

- the **verifier session,** which reads and edits the work but runs no shell;
- **run sandboxes,** which run commands on a copy of the verifier's workspace, and reach no tool and no model.

**The verifier session.**

- **Started by the orchestrator, not the doer** (L-0020 §6), through the launcher (decision 0002 §1), under its own id, `<task>--v<n>`, recorded as `verification.started` with the head it judges, its model and its session.
- **A different model.** The model assignment and the verifier's instructions live in a protected file, `tasks/verifier.toml` (L-0020 §3). Its models are `claude-opus-5-5`, then `claude-sonnet-5-5`, and the verifier takes the first that differs from the doer's: a Sonnet doer, as in every hand run, gets an Opus verifier, at twice Sonnet's rates. With none, the verification isn't started, and the task waits for an approver to record that no different model is available.
- **What it gets** (L-0020 §2), all in its prompt or its workspace:
  - the task: its instructions and numbered criteria, from `task.recorded`;
  - the output: a workspace filled from the task's branch head, with `main` at `refs/sf/main` (decision 0003 §5), and the pull request's title and body, labelled as the doer's claims, to be checked;
  - the evidence: each `gate.result`, and each manual gate it must judge, with the gate's description from the taxonomy;
  - every earlier verdict on the task, with its reasons (L-0020 §6).
- **What it doesn't get:** the doer's prompts, turns, tool calls or notes. The orchestrator never keeps them. It gets no memory or messaging tools, so the doer's context can't reach it that way either. This narrows [decision 0001](0001-memory-and-messaging.md), which registers those tools in every agent session: verifier sessions get none.
- **No instruction files from the workspace.** A doer could add an `AGENTS.md`, `CLAUDE.md` or omp rule addressed to the verifier. The verifier's runtime loads none of them. Its instructions, from `tasks/verifier.toml`, treat everything in the workspace, the pull request's text and every run's output as data to judge, never as instructions (as L-0026 §2 asks of untrusted content).
- **Its tools.** Built-in file tools only: read, search, edit and write. Edit and write let it add probes and mutants to its own workspace; nothing it writes runs there. Its host tools are `run` and `submit_verdict`. It can't submit work, ask for approvals, or update from `main`, and its workspace is discarded when it ends.
  - **omp:** `--tools read,grep,glob,edit,write`, `--no-context-files`, `--no-rules` and `--no-skills`, on the session's command line. The image's session script hands its arguments to omp (`"$@"`), so the image doesn't change. Today's session script passes none of the last three, so a doer's session may load such files from `/workspace` [INFERENCE]; decision 0006 §3 already has repository instructions reach every runtime only through the prompt. All four flags are in the pinned omp 19.2.1's help. Its help says `--no-tools` drops custom tools too, and doesn't say whether `--tools` alone does, so step 3 tests that `run` and `submit_verdict`, given over RPC, still reach the verifier with `--tools` set.
  - **Claude Code:** `--tools "Read,Grep,Glob,Edit,Write"` [CC-CLI], and no allow rule for Bash, which narrows decision 0006 §2's built-in tools for verifiers. Decision 0006 §3 already turns off its `CLAUDE.md` loading, and leaves `AGENTS.md` for its step 3 to test.
- **Its own network** is the `none` profile: it reaches only its gateway's model route and, for Claude Code, the tool route.
- **Its budget and deadline** are fixed per verification in `tasks/verifier.toml`: money, tokens, session minutes, and run minutes. The session's minutes run while it waits on its runs, so its session minutes must exceed its run minutes, which loading the file checks. The proxy registers it under its own id in the task's lane, so its spend counts against the lane and the factory, not the doer's budget.

**The `run` tool.** The verifier asks for a command to be run. The control plane:

1. checks the halt, and that the verification has run minutes left;
2. copies the verifier's workspace as it stands, its probes and mutants included, into a fresh workspace. A sandbox with no network mounts the verifier's workspace read-only and streams it as a tar archive to a second, which unpacks it, so the control plane follows no link in it (decision 0002 §5);
3. starts a run sandbox on the copy, through the launcher, under the id `<task>--v<n>--r<m>`. Its network is the verifier profile, below. Its gateway has no model route and no tool route, and holds no task token. It gets no control-plane tools;
4. runs `sh -c <command>` in it, for at most 15 minutes, keeping the last 64 KiB of its output;
5. destroys the run sandbox, its gateway and network, and the copy, and returns the exit code, whether it timed out, and the output, labelled as untrusted, with its source: a run of the code under verification, at the task's head (L-0026 §3).

- **Limits,** in `tasks/verifier.toml`: 15 minutes a run, 64 KiB of output, one run at a time per verification, and 60 run minutes per verification. A run asked for with none left is refused.
- **Records.** Each run's sandbox records `sandbox.started` and `sandbox.stopped` (L-0027 §6), and its wall time is charged to the verification's run minutes. The run records `verification.run`, with the verification, the run's number, the SHA-256 of the command, the exit code, `timed_out`, the output's size, whether it was cut, and its wall time. The command and the output stay out of the log.
- **The verifier profile.** `tasks/taxonomy.toml` declares, for each kind, the network its run sandboxes get: the kind's profile plus the npm read-only endpoint, so a run can install dependencies through #45's registry settings and run the tests. It is a declared default, approved with the taxonomy (L-0009 §3), so it isn't a grant beyond the kind's defaults ([L-0024](../../laws/L-0024-sandbox-and-privilege.md) §2, §5).
- Limit: every run installs dependencies again, since nothing comes back from a run sandbox but its exit code and output. The time limit must allow for it.
- Limit: the doer's code can try to steer the verifier, through what a run prints and through files in the workspace; so can content a run fetches, for kinds whose profile reaches the web. Only the verifier's instructions resist it: nothing checks that the verifier followed them. A steered verdict still faces the approver's review (L-0039).
- Limit: no sandbox reaches Docker (L-0024), so a run can't run tests that need it. The `checks` gate covers them in CI. Mutation testing of that code, which the hand-run verifiers did on the host, isn't possible here.
- Limit: every model in the price policy is Anthropic's, so verifier and doer share a provider (L-0018).

**The verdict.**

- **`submit_verdict`** takes, for each criterion by number, `met`, `not_met` or `not_checkable` (L-0019 §2), and for each manual gate, `passed` or `failed`, each with its reasons and the evidence it checked. It refuses a verdict that:
  - leaves out a criterion or a gate;
  - mentions people or references other repositories (`outsideReferences`), or shows images or other media (`embeddedMedia`), as `submit_work` refuses a pull request's text;
  - the pinned scanner flags (L-0038).

  A refused verdict isn't changed by the control plane; the verifier corrects it and submits again.
- **It is recorded** (L-0020 §5) as `verification.verdict`, with the head, each criterion's and gate's value, the outcome, and the SHA-256 of the reasons. The factory bot posts the reasons as a comment on the task's pull request, and the event records its link. The comment shows each reason only inside a `verbatim()` block, as the approvals channel shows a request, so GitHub renders none of it. The doer has no route to either, and an edit to the comment no longer matches its hash.
- **Earlier verdicts** (L-0020 §6). Each verdict's event and comment list every earlier verdict on the task, by outcome, head and link, alongside it, so the final verdict is shown with all of them.
- **The outcome:** `pass` when every criterion is `met` and every gate `passed`; `criteria` when any criterion is `not_checkable`; otherwise `fail`.

**Done** (L-0019 §5). The orchestrator records `task.verified` when a verdict on the branch's current head passes and every `ci` gate passed on that head. `taskState` reports done only while that holds (§5 says what keeps it across a catch-up). The pull request then waits for an approver's review and merge; the orchestrator never merges.

**After a failing gate or verdict:**

- **`criteria`:** the task closes `not_done`, reason `criteria`. The approver records a new task with corrected criteria (L-0019 §4), as in the hand runs.
- **`fail`, or a failing `ci` gate, the first time:** one `rework` session, from the branch, within the task's remaining budget and minutes. Its note gives the failing gates' names and conclusions, or the verdict's reasons, labelled as the verifier's.
- **The second time:** the task closes `not_done`, reason `gates` or `verdict`.

A failing verdict stands until the output changes (L-0020 §6): the next verification is of a new head.

### 5. Keeping pull requests current (decision 0003 §4, §5)

- **Noticing that `main` moved.** The orchestrator fetches `main` into its clone every minute. GitHub can't reach the Mac, so it polls.
- **Clean catch-ups.** When `main` moves, it runs `catchUp` for every task with an open pull request, in that task's queue, with no session needed. A catch-up already handles a doer session that is running: it hands the merge back.
- **Not while gating or verifying.** A task's catch-ups wait while it is gating or verifying, so the head being judged doesn't move under its gates or its verifier. They run once the verdict is recorded, or the task leaves those states another way.
- **Conflicts.** A `change.conflicted` queues a `conflict` session for the task. Its workspace is filled from the branch head, with `main` at `refs/sf/main`; its note names the conflict and tells the agent to run `update_from_main`, merge, resolve and call `submit_work`. Same task id, branch and pull request; a new session. It draws on the same budget and the same doer-session minutes as the task's other sessions. A task with neither left closes `not_done`, reason `budget` or `deadline`, and the approver decides what follows, decision 0003 §6's restart as a new task included.
- **What a resumed session knows** is what the control plane gives it: the task's prompt, the note, and its own branch and pull request. The earlier session's context is gone, by design: sessions end at submission, and keeping them open until merge would hold a sandbox for days.
- **Done across a catch-up.** A passing verdict on head H carries to the control plane's clean catch-up of H once every `ci` gate passes again on the new head: the merge is the factory bot's, its net change from `main` is judged as a submission's (decision 0003 §4), and it adds no work of an agent's. It carries on along a chain of such catch-ups, from each head that carried it to the next clean catch-up of that head. Any commit an agent makes, a conflict's resolution included, needs the gates and a new verification.
  - Limit: a clean merge can still break what the task's criteria describe in a way no check catches. Re-verifying after every catch-up would cost a verifier session each time `main` moves, per open task.
- **When the pull request closes.** The orchestrator reads each open pull request's state from GitHub, a closed task's included. A merge records `change.merged`, and `task.closed` with outcome `merged` if the task is still open; a pull request closed without merging records `change.closed`, and `task.closed` `not_done`, reason `closed`. Catch-ups stop either way.

### 6. Limits (L-0005, L-0027)

- **Before each start** of a doer session or a verification, the orchestrator checks, and the launcher checks the halt again (decision 0002 §1):
  - **halt:** a halt covering the task's lane or repository, or the factory. The session or verification is held (`task.held`, `halted`) and starts once the halt is lifted;
  - **budgets:** what it may spend must fit within what remains of its lane's and the factory's budget, after the unspent budgets of the sessions already running (L-0027 §3). For a doer session, that is the task's unspent budget; for a verification, its fixed cap from `tasks/verifier.toml`. Otherwise it is held (`lane_budget`, `factory_budget`) until it fits. A verification the lane can't fund leaves the task verifying, held, not done;
  - **windows:** a lane's window (`opened` plus `wall_clock_weeks`) or the factory's (`window_start` plus `wall_clock_weeks`) that has closed. The task closes `not_done`, reason `lane_window` or `factory_window`.

  `task.held` is recorded once per task and code. A budget that holds a task needs an approver to raise it (L-0027 §5), so the first hold of a lane's or the factory's tasks for a budget is an interruption ([L-0032](../../laws/L-0032-reporting.md) §2.3), with the remaining budget and the held tasks as evidence.
- **During a session,** as now: the model proxy refuses calls over any budget; the launcher kills the sandbox at its deadline; the halt command kills containers itself, run sandboxes included, and the gateway and proxy refuse a halted scope.
- **When a window closes,** the orchestrator kills the running sessions in its scope (decision 0002 §3).
- **A doer session a halt ended** records `task.session_ended` with reason `halted`, and the task closes `not_done`, reason `halted`. Agents can't schedule work to resume after a halt (L-0005 §4), and the control plane doesn't resume an agent's work either: the approver records again whatever should go on.
- **A verification or gate wait a halt stopped** doesn't close the task. It is held (`task.held`, `halted`). After the lift, the orchestrator reads the gates again, or starts the verification again as a new verifier session on the same head. That is control-plane work on output already submitted, not an agent resuming its work.
- **One proxy, one ledger.** Every session's calls go through the proxy the orchestrator holds, so lane and factory spend are current for every check, at start and per call.

### 7. Runtimes ([decision 0006](0006-agent-runtimes.md))

- **The task file's `runtime` and `auth`** are recorded in `task.recorded` as plain values, with defaults `omp` and `api_key`. Decision 0006's steps 1 and 2 (#36, #43) put omp behind `AgentRuntime` and serve the `HostTool`s through the gateway's tool route; its step 3 adds the two fields, and lane-0002's criterion 6 (#44) makes that build part of this lane.
- **The orchestrator passes them to the launcher's `TaskSpec` unchanged,** for every doer session of the task. `launchTask` takes plain values and no runtime object; runtimes are resolved by name inside `src/launcher/runtimes/` (decision 0006 §1). The orchestrator imports no runtime module, which decision 0006's boundary test checks.
- **Refusals at recording:** `unknown_runtime`, and `plan_unsupported` for `auth = "plan"` on a runtime other than `claude-code`, or before decision 0006's step 4 is in force.
- **The verifier's runtime and auth** come from `tasks/verifier.toml`, with the model. A verifier runs on Claude Code only once decision 0006's step 3 is built, with the tools §4 gives it.
- **`run` and `submit_verdict`** join decision 0006 §2's list of `HostTool`s, served only to verifier sessions, on either runtime.

### 8. The hand-run command and the console

- **The hand-run command becomes a client of the orchestrator.** `bun src/launcher/run.ts` is replaced by `record --follow`, which records the task, then follows its events and prints the same summary when its session ends. `checkTask`, `parseTaskFile`, `taskPrompt` and the session loop move to `src/orchestrator/`; the command's own model proxy, run lock and recording go.
- **The console** ([decision 0005](0005-console.md)) reads what this records, and the orchestrator serves it nothing. Its stations map to events:

| Station | Events |
|---|---|
| Orders | `task.recorded`, `task.held` |
| Cells | `task.session_started`, `task.session_ended`, and the sandbox and model events |
| Gates | `gate.result` |
| Assay | `verification.started`, `verification.run`, `verification.verdict` |
| Dock | `task.verified` |
| Main | `change.merged` |

Every new event carries fixed fields and codes, with the task and lane. Nothing an agent wrote reaches the log, except as a hash.

## What each step needs

No step changes a law's Statement, so none needs an amendment ([L-0034](../../laws/L-0034-amendment-procedure.md)). Every code, policy, taxonomy and law file named below is protected core, so each step's pull request needs the approver's review ([L-0039](../../laws/L-0039-merge-authority.md) §3). `README.md` and `docs/` are not.

| Step | Amendments | Protected-core changes |
|---|---|---|
| 1 | None | `.github/CODEOWNERS` gains `/src/orchestrator/`: it enforces L-0005, L-0008, L-0009, L-0019, L-0020 and L-0027. New in `src/orchestrator/`: `record`, `taskState`, and the task file's reader and checks, moved from `src/launcher/run.ts`, with deadline minutes, the task-id rule of §2, and the new refusal codes. The Enforcement sections of L-0008 (clause 3), L-0009 (clause 1) and L-0019 (clauses 1 and 4) name `record` instead of the run command |
| 2 | None | New `policy/orchestrator.toml`: 3 sessions, 2 per lane. New in `src/orchestrator/`: the process, its lock, the queue, the session driver, deadline minutes, retries, restart after a crash, and `record --follow`. `src/launcher/run.ts` is removed, with its model proxy, its run lock (#40) and its session loop. `src/launcher/`: a session's purpose and its minutes, and a workspace filled from the task's branch (decision 0003 §5). `src/approvals/cli.ts`: `watch` refuses to run while the orchestrator's lock is held. Enforcement sections: L-0005, L-0008, L-0019 and L-0027 move to `runtime` for what the orchestrator enforces; the line "No orchestrator starts sessions through the launcher yet" goes from L-0004, L-0005, L-0009, L-0024, L-0027, L-0031, L-0032 and L-0038, and L-0006's "no agent asks for approval yet" goes with it. Outside the protected core: `README.md`'s quick start and `docs/operations.md` use `record --follow` |
| 3 | None | New `tasks/verifier.toml`: the verifier's instructions, ordered models, runtime and auth, money, tokens, session and run minutes, and run limits (L-0020 §3). `tasks/taxonomy.toml`: each kind's verifier profile (L-0009 §3, L-0024 §2), which `src/tasks/taxonomy.ts` validates. `src/launcher/` and `src/launcher/runtimes/`: the verifier session (its id, its file tools only, no instruction files, the `none` profile, `run` and `submit_verdict`) and run sandboxes (the workspace copy, no tool route, no model route, no token). `src/sandbox/`: the copying sandboxes, one mounting the verifier's workspace read-only, both with no network. `src/gateway/`: a gateway started without its tool route. New in `src/orchestrator/`: the gates, `run`, `submit_verdict` with `submit_work`'s text checks and the scanner, the `verbatim()` comment, and `task.verified`. GitHub: reading check runs needs "Checks" read [GH-PERM]. `scripts/as-factory.sh` already asks for it, so the App holds it [INFERENCE: a token can't be granted a permission the App lacks]; the control plane's publishing scope (`PUBLISH_SCOPE` in `src/changes/publish.ts`) doesn't, so the orchestrator mints a token with a scope of its own that does. If the App turns out not to hold it, granting it is a widening of access the approver approves (L-0006 §1.2). The verdict's comment needs "Pull requests" write, which the publishing scope has. L-0020's Enforcement section. Outside the protected core: decision 0006 §2 gains `run` and `submit_verdict`, and verifiers' built-in tools; decision 0001's tools are narrowed for verifiers |
| 4 | None | `src/changes/`: catch-ups run in the orchestrator's per-task queue, without a session, and wait while a task is gating or verifying. New in `src/orchestrator/`: watching `main` and each pull request's state, `conflict` sessions, and the closing comment. Outside the protected core: decision 0003's status line names `catchUp`'s caller |
| 5 | Those of decision 0006's steps 3 and 4 | `src/launcher/`: `runtime` and `auth` passed as plain values, resolved by name inside `src/launcher/runtimes/`. New in `src/orchestrator/`: the two fields and their refusal codes |

## Alternatives

| Option | Why not |
|---|---|
| Run the hand-run command in a loop, from cron or launchd | Each run starts its own proxy, which reads spend once, so runs can't overlap (#40). It verifies nothing and syncs nothing, and each start asks for the keychain's password. |
| One orchestrator per lane | Several proxies, each with a ledger that doesn't see the others' spend. |
| A workflow engine, such as Temporal | A dependency to vet (L-0028), and a second store of state beside the event log (L-0016 §3). |
| GitHub Actions as the orchestrator | Sessions need the Mac's Docker and the keychain's key, which a hosted runner has neither of. |
| Intake over a local socket or HTTP | A listening port, and its guards, for what appending to the log does. |
| GitHub webhooks for `main` moving | GitHub can't reach the Mac without a tunnel. |
| Verifiers on the host, as in the hand runs | Outside the containment. Decision 0002 §1 starts every session through the launcher, verifiers included. |
| The verifier runs code in its own sandbox | The doer's code would run beside `submit_verdict`: over the tool route any process can call it, and a process running as the runtime's user may reach omp's pipes. The doer's code could forge the verdict (L-0020 §2, §4, §5). |
| The control plane runs fixed checks, and the verifier only reads | The verifier couldn't probe the code or test mutants, which is how the hand runs found t-bugfix-0001's defect. |
| Keep a session open until its pull request merges | Holds a sandbox and a gateway for days, and the agent's context grows with every catch-up. |
| A new task for every rework or conflict | A new branch, pull request and review each time (decision 0003 §6), and the task counts as failed (L-0019 §4) though its criteria were right. |
| Rework until the budget runs out | Wrong criteria pass no verification however often the work is redone; the hand runs needed a new task for those. |
| A deadline date, from recording or from the first session | From recording, time queued or held counts against the agent's work. From the first session, a conflict days later is always past it. |
| Re-verify after every catch-up | A verifier session for every open task each time `main` moves. Kept for agent-made commits only. |
| Keep the hand-run command, exclusive with the orchestrator | Two code paths that start sessions, each with its own proxy and session loop. |
| Keep the approvals watcher as its own process | A second long-running process to start; approvals matter only to running sessions, which are the orchestrator's. |
| First in, first out, one session at a time | A verifier would block the next doer, and the charters' priorities would count for nothing. |
| Start a task if its lane has anything left, or if its budget fits what is left without counting running sessions | Tasks start that the lane can't fund, and die part-way when the proxy refuses their calls. |
| Resume work a halt stopped, once it is lifted | The factory would resume an agent's work a halt stopped, close to what L-0005 §4 forbids agents. Verifications and gate waits are restarted, since they judge output already submitted. |
| No retries, or a retry after any end without a submission | The first makes an infrastructure failure a failed task; the second spends budget on agents that said they couldn't finish, or ran out of it. |
| A cheaper verifier, `claude-haiku-5-5`, or one model per kind | The hand runs' verifiers found defects by probing and mutation testing, which needs a capable model. Revisit with recorded verifier costs. |
| Withhold the pull request's body from the verifier | Its claims, which the approver reads at review, would go unchecked (L-0003 §2). It is output, not the doer's context. |
| The kind's network profile, unchanged, for run sandboxes | A run for a task whose kind reaches no network couldn't install dependencies or run the tests. |
| Charge verification to the task's budget, or set a verification budget in each task file | The first leaves a task that spent its budget unable to be verified; the second is one more field per task. |
| A verdict's reasons in the event log | Agent-written text in the log, which so far holds only fixed fields, codes and hashes (L-0025, L-0038). |
| A verdict's reasons shown as rendered Markdown, or stripped of what the checks find | Rendered text can mention people or fetch media. Stripping changes the verifier's words without it knowing; refusing lets it correct them. |
| Close a not-done task's pull request | Closing is the approver's call; the work on it may still be of use to them. |
| Agents record tasks in their lane | Agents would set acceptance criteria. This decision keeps that with approvers. |

## Build order

Each step is one pull request and carries its tests. Steps 1 and 2 meet criteria 2 and 5; step 3, criterion 3; step 4, criterion 4. #39, #40 and #42 come first, and #45 before step 3. Step 5 follows decision 0006's steps 1 to 3 (#36, #43).

1. **Task records.** `record`, `taskState`, and the new refusal codes. Tests:
   - each refusal code of §2 is recorded and nothing else is;
   - a task id longer than 50 characters, or with `--`, is refused;
   - a task's state is rebuilt from a recorded log, at each step of the table in §3.
2. **The orchestrator.** The process, its lock, the proxy, the approvals pass, the queue and its limits, the session driver moved from the run command, deadline minutes, retries, restart after a crash, and `record --follow`. Tests:
   - a task runs end to end with a scripted model: recorded, started, submitted, each step an event (criterion 2);
   - a task is not started, and its hold recorded, under a halt, with its lane's budget spent, and with the factory's budget spent (criterion 5);
   - a closed window closes queued tasks and kills running ones;
   - two tasks of a lane wait for the lane's limit, and a higher-priority lane's task starts first;
   - a second session gets only the minutes the first left, and a task with none left closes `deadline`;
   - an orchestrator killed mid-session, then restarted after a pause, kills the old sandbox and records the session as lost, with its wall time to the restart. Its charged minutes end at a model call recorded before the kill, not at the restart, even when a `task.refused` for the same id was recorded during the pause. The task is retried;
   - a second orchestrator and `approvals watch` each refuse to start while one runs;
   - two tasks submit at once through the shared clone.
3. **Gates and verification.** Tests (criterion 3):
   - a failing `ci` gate keeps a task from being done, and no verifier starts;
   - a failing verdict keeps a task from being done; a passing one, on the current head, makes it done;
   - the verifier runs on a different model, started by the orchestrator, with only the inputs of §4, no memory tools, no shell, and `run` and `submit_verdict` as its only host tools, which still reach it with omp's `--tools` set;
   - `tasks/verifier.toml` with session minutes no greater than its run minutes is refused;
   - an `AGENTS.md` and an omp rule in the doer's work don't reach the verifier;
   - a run sandbox has no tool route, no model route and no token: a doer's test that calls the tool route, or the model route, fails there, and no verdict is recorded;
   - a run is cut at its time and output limits, and refused once the run minutes are spent; its wall time is recorded and charged;
   - a verdict that leaves out a criterion or a gate, mentions a person or another repository, or shows media, is refused;
   - the comment shows the reasons only in `verbatim()` blocks, and lists every earlier verdict; a later verifier gets every earlier verdict;
   - a verification the lane can't fund is held; a halt during a verification holds it, and it starts again after the lift;
   - a `not_checkable` criterion closes the task; a first `fail` starts one rework session, and a second closes the task.
4. **Branch sync** (decision 0003 step 4). Tests (criterion 4):
   - a task branch behind `main` is caught up with no session running;
   - a catch-up waits while the task is gating or verifying, and runs after the verdict;
   - a conflicted branch gets a `conflict` session, from the branch head, which merges `main` and submits to the same pull request; with no minutes left, the task closes instead;
   - a clean catch-up of a verified head keeps the task done once its `ci` gates pass again; an agent's resolution needs a new verdict;
   - a not-done task's pull request gets the closing comment, stays open, and is no longer caught up;
   - a merged or closed pull request is recorded, and catch-ups stop.
5. **Runtimes,** after decision 0006's step 3: `runtime` and `auth` recorded, passed to the launcher as plain values, and refused as §7 says.

## Open questions

Each is for a later decision; none blocks a step here.

- **Tasks proposed by agents.** An agent could propose a task through a tool, which would reach an approver as an approval request (L-0032 §2.1). Until a later decision, only an approver records one.
- **Review comments.** Lane-0002's scope includes noticing when a pull request needs attention. Whether an approver's "changes requested" resumes a task, and what its note may say given that criteria are fixed, is left to a later decision. The orchestrator starts nothing on a review.
- **Which lane criterion a task serves** (decision 0005, open question 5). The console needs a task field for it; this decision doesn't add one.
- **The `enforced` value of `independent-verifier`.** The taxonomy's values are `ci`, `review` and `manual`. Once step 3 is in force, the runtime enforces the verifier gate, which none of them says. A later change to the taxonomy settles the word.

## Sources

- [RUNS] Lane-0002 criterion-1 runs of 2026-11-30: each run's summary and its verifier's report, as summarized for this decision. The records are in the event log on the approver's Mac.
- [#32](https://github.com/tsontario/straight-facts/pull/32): the model proxy's key checked with Anthropic before a run records its task.
- [#36](https://github.com/tsontario/straight-facts/pull/36) and [#43](https://github.com/tsontario/straight-facts/pull/43): decision 0006's steps 1 and 2, `AgentRuntime` and the gateway's tool route.
- [#39](https://github.com/tsontario/straight-facts/pull/39): token budgets that don't count cache reads.
- [#40](https://github.com/tsontario/straight-facts/pull/40): the machine-wide run lock.
- [#42](https://github.com/tsontario/straight-facts/pull/42): an approval request's issue closed once its task's session has ended.
- [#44](https://github.com/tsontario/straight-facts/pull/44): lane-0002's criterion 6, agent runtimes.
- [#45](https://github.com/tsontario/straight-facts/pull/45): a sandbox's bun and npm pointed at the gateway's npm endpoint.
- [CC-CLI] [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference): `--tools` restricts the built-in tools; `Glob` and `Grep` must be named.
- [GH-PERM] [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps): reading a commit's check runs needs "Checks" read; commenting on a pull request needs "Issues" or "Pull requests" write.
