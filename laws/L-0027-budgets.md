---
id: L-0027
title: Every level has a hard budget
status: active
derives_from: ["Art. VII §5", "Art. III §6"]
enforcement: [ci, runtime]
---

## Statement

1. The factory, every lane, and every task MUST have hard budgets for money, tokens, and wall-clock time.
2. The factory budget is set by an approver. A lane's budget is set in its charter ([L-0008](L-0008-lane-charter.md)). The factory sets task budgets from its lane's budget.
3. A budget MUST fit within what remains of its parent's budget.
4. Budgets MUST be enforced by code that stops work at the limit, without depending on any agent's cooperation.
5. The factory MAY reallocate unspent lane budget among that lane's tasks. Raising the factory budget or a lane budget requires an approver ([L-0006](L-0006-reserved-actions.md)).
6. Spend MUST be recorded per model call and per sandbox, and budget usage MUST be computed from that record ([L-0003](L-0003-report-truthfully.md) §5).

## Rationale

Autonomous loops fail expensively. Retry storms, runaway decomposition, and an agent stuck reaching for an unreachable goal all burn money without delivering value. Hard limits at every level contain a runaway at the smallest scope that can hold it.

Budgets are enforced in code (clause 4) for the same reason as the halt: an agent in trouble is the least reliable judge of when to stop.

## Enforcement

- **In force:** `ci` and `runtime`.
  - Branch protection on `main` requires the `checks` job, which runs the model proxy's tests (decision 0002 §3). They show that a call is:
    - refused before anything is counted when even its cheapest outcome can't fit;
    - reserved against the task, lane and factory budgets, in dollars and tokens, and recorded before it is forwarded;
    - refused when any budget can't cover it;
    - settled from the response's usage.

    They also show that a reservation never settled still counts after a restart.
  - The same job runs the launcher's tests: a task is killed at its wall-clock deadline, and each sandbox's wall time is recorded (`sandbox.stopped`, clause 6).
  - The approvals channel's tests and the launcher's show that a task's budget is raised only once an approver has approved it ([L-0006](L-0006-reserved-actions.md) §1.3).
  - Limit: an agent session run directly on the approver's Mac, outside the launcher, calls models with its own credentials, so its spend is outside these budgets. It can also append correctly chained `model.call` and `model.reserved` events, which the model proxy replays as spend (decision 0002 §7). Clauses 4 and 6 hold against such a session only once every session runs in a sandbox and event writers are authenticated.
  - `runtime`: the orchestrator (`bun src/orchestrator/cli.ts start`, `src/orchestrator/`) is the only process that starts sessions, and holds the one model proxy, so one ledger sees every session's calls, and each call is checked against the task's, the lane's and the factory's budget (clause 4; decision 0007 §1, §3, §6). It runs only tasks recorded with `record` (`bun src/orchestrator/cli.ts record`), which refuses a task whose lane's or the factory's wall-clock window has closed, or whose budget doesn't fit what remains of its lane's or the factory's, computed from the event log (clauses 1, 3 and 6). Then:
    - before each start, the task's unspent budget, its recorded budget plus the raises an approver approved less its spend, must fit what remains of its lane's and the factory's budget after their spend and the unspent budgets of the sessions running; otherwise the task is held (`task.held`, `lane_budget` or `factory_budget`), and the first such hold of a lane's tasks, or of the factory's, is delivered to the approvers as an interruption (clause 3);
    - each session registers with the model proxy under the task's id, with that budget, so the task's money and token budgets cover all its sessions (clause 1);
    - a task's `deadline_minutes` cover all its sessions: each session's minutes, from its `sandbox.started` to its `sandbox.stopped`, are recorded in `task.session_ended`; the next session gets what remains, which the launcher kills it at; and a task with none left closes, not done, reason `deadline` (clause 1);
    - when a lane's or the factory's wall-clock window closes, the orchestrator closes the queued tasks in it and stops the running sessions, which close too (clause 1);
    - a session lost when an orchestrator crashed has its sandbox's wall time, to the restart, recorded in `sandbox.stopped` (clause 6).
  - Limit: this covers the sessions the orchestrator starts. Nothing stops a person or an agent on the approver's Mac from starting one some other way, such as by calling the launcher's code directly.
  - Limit: `record`'s check counts spend only, not the unspent budgets of tasks recorded and not yet run, so tasks recorded together can promise more than remains. The orchestrator's check at each start counts the sessions running, and holds what doesn't fit.
  - Limit: a lost session is charged deadline minutes only up to its last model call or tool use before the crash (decision 0007 §1), so the time from then to the crash isn't charged to the task. Its sandbox's wall time is recorded in full.
- **Built, not yet in force at runtime:**
  - The model proxy is not live until the factory's Anthropic key is in the keychain.
- **Planned:**
  - Sandbox time is metered against the budget tree, and work stops at the limit (`runtime`).
  - A reminder each month to set the Anthropic workspace's spend limit to the factory budget remaining.
