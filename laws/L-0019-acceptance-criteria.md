---
id: L-0019
title: Acceptance criteria are fixed before work begins
status: active
derives_from: ["Art. VI §1"]
enforcement: [runtime]
---

## Statement

1. Every task MUST have acceptance criteria recorded before work on it begins.
2. Every criterion MUST be checkable: it maps to evidence a verifier can examine.
3. The agent doing a task MUST NOT set or change its acceptance criteria.
4. Acceptance criteria MUST NOT change after work begins. If they turn out to be wrong, the task is closed as not done, with the reason recorded, and a new task is opened. The closed task counts as failed in every metric.
5. A task is done only when its verifier has confirmed every criterion against recorded evidence.

## Rationale

An agent that writes its own acceptance criteria after the fact will always pass. Fixing the criteria up front, and keeping them out of the doer's hands, makes "done" a test the work has to meet. It stops "done" from being a description of whatever the work turned out to be. Clause 4 removes the remaining way to move the goalposts: wrong criteria end the task as a recorded failure. They are never quietly rewritten so that the work passes.

## Enforcement

- **In force:** `runtime`, for clauses 1 and 4.
  - `record` (`bun src/orchestrator/cli.ts record`), with which an approver records a task, refuses a task without acceptance criteria. It records the criteria as `task.recorded`, under the approver's handle, and refuses a task id that was recorded before, so a task's criteria can't change once work on it begins. The orchestrator (`bun src/orchestrator/cli.ts start`, `src/orchestrator/`), the only process that starts sessions, starts sessions only of tasks so recorded, and gives each session the recorded criteria. It retries a lost or failed session under the same id and criteria, and never records criteria itself.
  - Limit: this covers the sessions the orchestrator starts. Nothing stops a person or an agent on the approver's Mac from starting one some other way, such as by calling the launcher's code directly.
- **Built, not yet in force at runtime:**
  - Clause 5: the orchestrator records `task.verified`, and `taskState` reports a task done, only while a verdict on the branch's current head confirms every criterion and every `ci` gate passed on that head (decision 0007 §4, [L-0020](L-0020-independent-verification.md)). A verdict that finds a criterion not checkable closes the task, not done, reason `criteria`: wrong criteria need a new task (clause 4).
- **Planned:**
  - The doer's credentials cannot write to the criteria record.
