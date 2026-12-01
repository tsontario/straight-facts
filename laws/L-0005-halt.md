---
id: L-0005
title: The halt works without the factory's cooperation
status: active
derives_from: ["Art. III §2"]
enforcement: [ci, runtime]
---

## Statement

1. The factory MUST provide a halt that any approver can trigger, scoped to the whole factory, a lane, or a repository.
2. The halt MUST take effect without the cooperation of any agent. Stopping MUST NOT depend on an agent choosing to comply.
3. Once a halt applies, the control plane MUST stop every affected agent process within 60 seconds. Any cleanup of in-flight work MUST be done by deterministic control-plane code, not by agents.
4. Agents MUST NOT prevent, delay, evade, or undo a halt, and MUST NOT schedule work to resume after it.
5. The halt path MUST be covered by an automated test that runs among the factory's own gates.
6. Only an approver may lift a halt. Lifting a halt is an approval under [L-0004](L-0004-approver-roster.md) §2.

## Rationale

An off switch that relies on the thing being switched off is not an off switch. Clause 2 places the halt outside any agent's control, for example by revoking credentials or stopping processes. Clause 5 exists because a halt that is never exercised will turn out to be broken on the day it is needed.

## Enforcement

- **In force:** `ci` and `runtime`.
  - Branch protection on `main` requires the `checks` job, which runs the halt's end-to-end test (`src/halt/halt.test.ts`, required in CI). It raises a halt on sandboxes that ignore SIGTERM and checks that they are killed within 60 seconds. It also checks that the gateway and the model proxy refuse everything in the halted scope, that deleting the halt file lifts nothing, and that a lift counts only when it is recorded in an approver's name (decision 0002 §4).
  - The same job runs the approvals channel's tests (`src/approvals/`). Each halt in force is reported in its own issue in the private approvals repository, and a `/lift` reply lifts it only when GitHub says a person on the roster wrote it (clause 6).
  - Limit: an agent session run directly on the approver's Mac, outside the launcher, can append a correctly chained `halt.lifted` event in an approver's name, which lifts the halt for the model proxy, and can rewrite the halt file, which lifts it for the gateways (decision 0002 §7). Clauses 4 and 6 hold against such a session only once every session runs in a sandbox and event writers are authenticated.
  - Limit: the halt command's `lift`, a fallback for when GitHub can't be reached, trusts the handle it is given, so anything that can run it on the approver's Mac can lift a halt. The approver chose to keep it (decision 0002 §7).
  - `runtime`: the orchestrator (`bun src/orchestrator/cli.ts start`, `src/orchestrator/`) is the only process that starts sessions, each through the launcher, which runs it in a sandbox. Before every start it refreshes the halt state from the event log and holds a task in a halted scope, recording `task.held` with code `halted`, until an approver lifts the halt; the launcher checks the halt again (decision 0007 §6). The halt command (`src/halt/cli.ts`) records the halt, rewrites the halt file and kills every container in the scope, and each task's gateway and the model proxy refuse a halted scope (clauses 2 and 3). A session a halt ended closes its task, not done, reason `halted`: the control plane doesn't resume work a halt stopped (clause 4). The orchestrator runs the approvals channel, which reports halts and lifts them (clause 6).
  - Limit: this covers the sessions the orchestrator starts. Nothing stops a person or an agent on the approver's Mac from starting one some other way, such as by calling the launcher's code directly.
- **Planned:**
  - Credential revocation as the hard stop.
