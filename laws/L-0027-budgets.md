---
id: L-0027
title: Every level has a hard budget
status: active
derives_from: ["Art. VII §5", "Art. III §6"]
enforcement: [ci]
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

- **In force:** `ci`.
  - Branch protection on `main` requires the `checks` job, which runs the model proxy's tests (decision 0002 §3). They show that a call is:
    - refused before anything is counted when even its cheapest outcome can't fit;
    - reserved against the task, lane and factory budgets, in dollars and tokens, and recorded before it is forwarded;
    - refused when any budget can't cover it;
    - settled from the response's usage.

    They also show that a reservation never settled still counts after a restart.
  - The same job runs the launcher's tests: a task is killed at its wall-clock deadline, and each sandbox's wall time is recorded (`sandbox.stopped`, clause 6).
  - The approvals channel's tests and the launcher's show that a task's budget is raised only once an approver has approved it ([L-0006](L-0006-reserved-actions.md) §1.3).
  - Limit: an agent session run directly on the approver's Mac, outside the launcher, calls models with its own credentials, so its spend is outside these budgets. It can also append correctly chained `model.call` and `model.reserved` events, which the model proxy replays as spend (decision 0002 §7). Clauses 4 and 6 hold against such a session only once every session runs in a sandbox and event writers are authenticated.
- **Built, not yet in force at runtime:**
  - The model proxy is not live until the factory's Anthropic key is in the keychain.
  - No orchestrator starts sessions through the launcher yet.
  - `record` (`bun src/orchestrator/cli.ts record`), with which an approver records a task, and the command an approver runs a task with by hand (`src/launcher/run.ts`), refuse a task when its lane's or the factory's wall-clock window has closed (`lane_window`, `factory_window`; clause 1), or when its money or token budget doesn't fit what remains of its lane's or the factory's budget, computed from the event log (`lane_budget`, `factory_budget`; clauses 3 and 6). Nothing yet requires that tasks be recorded through either.
    - Limit: what remains counts spend only, not the unspent budgets of tasks recorded and not yet run, so tasks recorded together can promise more than remains. The model proxy still refuses each call over a budget.
- **Planned:**
  - Every session's model calls and sandbox time are metered against the budget tree, and work stops at the limit (`runtime`).
  - When a lane's or the factory's wall-clock window closes, the control plane closes the queued tasks in that scope and kills the running ones.
  - A reminder each month to set the Anthropic workspace's spend limit to the factory budget remaining.
