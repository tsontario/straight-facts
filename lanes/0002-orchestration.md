---
id: lane-0002
title: Task orchestration
status: open
priority: 2
sponsor: "@tsontario"
opened: 2026-11-29
budget:
  money_usd: 600
  tokens: 60000000
  wall_clock_weeks: 6
---

## Goal

Let the factory carry a task from a recorded request to a merge-ready pull request without a person driving each step, inside the containment that [lane-0001](0001-containment.md) builds.

Today no task has run through that containment: every agent session is started by hand, outside it. This lane first runs real tasks through the containment, a person starting each, so the factory produces output and its record shows what that costs and how it goes. It then builds what starts sessions, checks their work, and keeps their pull requests mergeable while `main` moves. Along the way it puts the agent runtime behind one interface, so a task can run on omp or on Claude Code, with memory and messages shared only through decision 0001's tools.

## Success criteria

1. **Real tasks run through the containment, from the start.** Before the orchestrator exists, a person runs a recorded task with one command.
   - The command takes the task's lane, kind, base commit, acceptance criteria and instructions. It starts the task's session through the launcher, with a real model behind the model proxy, and gives the agent the task. It ends when the agent submits its pull request, or the task's deadline, its budget or a halt stops it.
   - Each run is in the event log, with its spend, its refusals and its pull request.
   - At least five real tasks on this repository have run this way: docs and test tasks first, then build tasks from this lane or another open one. Each pull request is reviewed and verified as any other ([L-0020](../laws/L-0020-independent-verification.md)).
   - The orchestrator (criterion 2) automates what this command does.
2. **An orchestrator runs tasks.** It takes a task recorded with its lane, kind, base commit and acceptance criteria, starts its session through the launcher, and records each step as an event. Built by [decision 0007](../docs/decisions/0007-orchestrator.md) steps 1 and 2.
   - It refuses a task that has no acceptance criteria ([L-0019](../laws/L-0019-acceptance-criteria.md) §1), has an undeclared kind ([L-0009](../laws/L-0009-task-kinds.md) §1), or belongs to no lane ([L-0008](../laws/L-0008-lane-charter.md) §3).
   - A required CI test runs a task end to end with a scripted model.
3. **A task is done only when it is verified.** Built by [decision 0007](../docs/decisions/0007-orchestrator.md) step 3.
   - Its output must pass its kind's gates. The runtime, not the doer, then starts an independent verifier on a different model, which gets the task, its criteria, the output and the evidence, but not the doer's context ([L-0020](../laws/L-0020-independent-verification.md)).
   - The task counts as done only when the verifier confirms every criterion (L-0019 §5).
   - A required CI test shows that a failing gate or a failing verdict keeps a task from being done.
4. **Pull requests stay mergeable.** [Decision 0003](../docs/decisions/0003-branch-sync.md) is built: a task pull request that falls behind `main` is caught up, or handed to a resumed session to resolve. The tests listed in its build order are required CI checks. Built by [decision 0003](../docs/decisions/0003-branch-sync.md) steps 1–4.
5. **Tasks start only within their limits.** The orchestrator starts no task that a halt covers ([L-0005](../laws/L-0005-halt.md)), or whose lane or factory budget is spent ([L-0027](../laws/L-0027-budgets.md)). A required CI test shows each refusal. Built by [decision 0007](../docs/decisions/0007-orchestrator.md) steps 1 and 2.
6. **Agents run on omp or Claude Code, behind one interface.** Built by [decision 0006](../docs/decisions/0006-agent-runtimes.md) steps 1, 2, 3 and 5, as follows:
   - omp runs behind one runtime interface. A required CI test fails any import of a runtime module from outside `src/launcher/launcher.ts` and `src/launcher/runtimes/` (decision 0006 §1).
   - Once A-0006 (Constitution Art. V §1, #47) is approved, Claude Code runs behind the same interface and takes the same tasks, and a required CI test runs a task end to end on each runtime with a scripted model. If A-0006 is rejected or withdrawn, Claude Code is not built, and this criterion is met without it.
   - A task can run on the approver's plan only once the law and Constitution amendments that decision 0006 names for plan mode are approved. Until they are, plan mode is not built, and this criterion doesn't wait for it.
   - Agents on either runtime share memory and messages only through [decision 0001](../docs/decisions/0001-memory-and-messaging.md)'s tools, and a required CI test, built with decision 0006's step 5, shows it.

## Scope

**In scope:**
- the command that runs one recorded task by hand, and the real tasks run with it;
- the orchestrator: task records, scheduling, the session lifecycle, and retries within budget;
- verifier sessions and gate runs;
- branch sync (decision 0003) and resuming tasks;
- noticing when `main` moves, and when a task's pull request needs attention;
- agent runtimes (decision 0006), plan mode included;
- decision 0001's memory adapter and its memory and messaging tools.

**Out of scope:** anything those criteria don't need. That includes:
- target repositories other than this one;
- release tooling and production telemetry;
- shared memory and messaging beyond decision 0001's adapter and tools.

**Starts after** lane-0001 is close to meeting its criteria. Every merge needs an approver's approval ([L-0039](../laws/L-0039-merge-authority.md)), which [L-0037](../laws/L-0037-bootstrap-supervision.md)'s ending doesn't change.
