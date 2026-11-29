---
id: lane-0002
title: Task orchestration
status: open
priority: 2
sponsor: "@tsontario"
opened: 2026-MM-DD # the day the approver accepts this charter
budget:
  money_usd: 600
  tokens: 60000000
  wall_clock_weeks: 6
---

## Goal

Let the factory carry a task from a recorded request to a merge-ready pull request without a person driving each step, inside the containment that [lane-0001](0001-containment.md) builds.

Today every agent session is started by hand. This lane builds what starts sessions, checks their work, and keeps their pull requests mergeable while `main` moves.

## Success criteria

1. **An orchestrator runs tasks.** It takes a task recorded with its lane, kind, base commit and acceptance criteria, starts its session through the launcher, and records each step as an event.
   - It refuses a task that has no acceptance criteria ([L-0019](../laws/L-0019-acceptance-criteria.md) §1), has an undeclared kind ([L-0009](../laws/L-0009-task-kinds.md) §1), or belongs to no lane ([L-0008](../laws/L-0008-lane-charter.md) §3).
   - A required CI test runs a task end to end with a scripted model.
2. **A task is done only when it is verified.**
   - Its output must pass its kind's gates. The runtime, not the doer, then starts an independent verifier on a different model, which gets the task, its criteria, the output and the evidence, but not the doer's context ([L-0020](../laws/L-0020-independent-verification.md)).
   - The task counts as done only when the verifier confirms every criterion (L-0019 §5).
   - A required CI test shows that a failing gate or a failing verdict keeps a task from being done.
3. **Pull requests stay mergeable.** [Decision 0003](../docs/decisions/0003-branch-sync.md) is built: a task pull request that falls behind `main` is caught up, or handed to a resumed session to resolve. The tests listed in its build order are required CI checks.
4. **Tasks start only within their limits.** The orchestrator starts no task that a halt covers ([L-0005](../laws/L-0005-halt.md)), or whose lane or factory budget is spent ([L-0027](../laws/L-0027-budgets.md)). A required CI test shows each refusal.

## Scope

**In scope:**
- the orchestrator: task records, scheduling, the session lifecycle, and retries within budget;
- verifier sessions and gate runs;
- branch sync (decision 0003) and resuming tasks;
- noticing when `main` moves, and when a task's pull request needs attention.

**Out of scope:** anything those criteria don't need. That includes:
- target repositories other than this one;
- release tooling and production telemetry;
- shared memory and messaging beyond what orchestration needs.

**Starts after** lane-0001 is close to meeting its criteria. Until [L-0037](../laws/L-0037-bootstrap-supervision.md) lifts, every merge still needs an approver.
