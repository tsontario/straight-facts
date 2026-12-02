---
id: lane-0003
title: Console
status: open
priority: 3
sponsor: "@tsontario"
opened: 2026-11-30
budget:
  money_usd: 150
  tokens: 15000000
  wall_clock_weeks: 4
---

## Goal

Give the approver one place to see what the factory is doing and why, and to stop it. That place is the status surface [L-0032](../laws/L-0032-reporting.md) §1 requires, built as a command line, `factctl`, and a local console that both draw from one reading of the event log. [Decision 0005](../docs/decisions/0005-console.md) is the design.

Today the factory's state is spread over pull requests and a terminal. Finding it costs the attention the factory is meant to save ([L-0033](../laws/L-0033-objective-metrics.md)).

## Success criteria

1. **One read model, rebuilt from the record.** Every figure either surface shows is computed from the event log and the files in git, by code that keeps no state of its own ([L-0016](../laws/L-0016-event-log.md) §3) and cannot write to the log. Built by [decision 0005](../docs/decisions/0005-console.md) step 1.
   - A required CI test rebuilds every projection from a recorded log and compares the result.
   - A required CI test shows that the read model's connection to the log refuses a write.
2. **`factctl` prints the status surface.** For each lane it shows the five things L-0032 §1 names: progress against its success criteria, budget spent and remaining, breaker state, open decisions, and recent defects. Built by [decision 0005](../docs/decisions/0005-console.md) step 1.
   - Something the log doesn't record yet is shown as not recorded, never as zero and never as a guess ([L-0003](../laws/L-0003-report-truthfully.md) §5).
   - It also prints the event log with the result of verifying its chain, and every law with its enforcement state.
   - A required CI test runs each command against a recorded log.
3. **A task can be followed from request to merge.** Once [lane-0002](0002-orchestration.md)'s orchestrator records a task's steps, both surfaces show each open task at its station: waiting, in a session, at its gates, with the verifier, awaiting review, or merged. For one task, they show each step with the events behind it ([L-0030](../laws/L-0030-traceability.md)). Built by [decision 0005](../docs/decisions/0005-console.md) step 3.
   - A required CI test shows the recorded log of a task run end to end with a scripted model, the run lane-0002's criterion 1 requires, at each station in turn.
   - A required CI test shows that a task whose gate or verdict failed is never shown as done.
4. **The approver can stop the factory from either surface, and neither surface does anything else.** A halt raised from `factctl` or from the console goes through the halt's own code in `src/halt/` ([L-0005](../laws/L-0005-halt.md)). Neither surface lifts a halt, answers an approval, or writes anything else. Those stay on the approval channel ([decision 0002](../docs/decisions/0002-containment-runtime.md) §5). Built by [decision 0005](../docs/decisions/0005-console.md) steps 1 and 2.
   - A required CI test raises a halt through the console, and checks that the sandbox is gone within 60 seconds and that `halt.raised` is recorded.
   - A required CI test shows that every other request leaves the log unchanged.
5. **The console stays on the machine it runs on.** It listens on loopback only, refuses a request whose `Host` or `Origin` is not its own, makes no request to any other host, and holds no credential. Built by [decision 0005](../docs/decisions/0005-console.md) step 2.
   - Required CI tests show each refusal, that its pages name no other host, and that a sandbox can't reach it.
6. **The console says, in plain words, what needs the approver.** Someone new to the factory can tell from the home page, in plain words, what needs them, what is moving and what just happened. Built by [decision 0008](../docs/decisions/0008-console-briefing.md) steps 1 and 2.
   - Every station, lamp, event type and refusal code either surface shows has a plain-words name and a one-line definition, and the raw facts behind each sentence stay one click away.
   - A required CI test reads `docs/events.md` and shows that every event type, and every code and reason value it documents, has a sentence.
   - A required CI test shows that a verified task awaiting merge, an open approval request and a halt in force each appear under "Needs you", and that a task still in progress does not.
   - A required CI test shows that Moving now lists only tasks working, at their checks or being verified, and that Recently lists only notable events, newest first, at most ten.

## Scope

**In scope:**
- the read model, and the read-only way of opening the event log that it needs;
- `factctl`: the home briefing, the flow, a lane, a task, the ledger, the rulebook and the halt;
- the local console, with the same rooms;
- the recorded logs its tests replay.

**Out of scope:** anything those criteria don't need. That includes:
- recording anything new about tasks, gates, verdicts, approvals or defects. Those events belong to the lanes that produce them, and this lane reads them;
- approving, refusing, or lifting a halt from either surface;
- measuring human time (L-0033 §2, §4). The surfaces show the count of interruptions the log records, and no time;
- a native application, notifications, and any language other than TypeScript ([L-0014](../laws/L-0014-stack.md));
- access from another machine.

**Starts** with what `main` records today: criteria 1, 2, 4 and 5 need nothing more. Criterion 3 waits for lane-0002's orchestrator. Until [L-0037](../laws/L-0037-bootstrap-supervision.md) lifts, every merge still needs an approver.
