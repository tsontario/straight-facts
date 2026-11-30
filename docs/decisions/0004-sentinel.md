# 0004: A sentinel over agent behaviour (deferred)

- **Status:** deferred on 2026-11-29. Merging this records the question and what was learned. It accepts no design, and nothing described here exists.
- **Level:** policy. It changes no law. A sentinel's instructions and model assignment would be protected core ([L-0001](../../laws/L-0001-protected-core.md) §2), like the verifier's.
- **Revisit when:** [lane-0002](../../lanes/0002-orchestration.md) builds verifier sessions (its criterion 2), when a lane for shared memory opens, or when anyone proposes to change [L-0017](../../laws/L-0017-memory-and-messages.md).

Drafted by the assistant at the approver's request. The shape in "What was proposed" is the assistant's. The approver has neither accepted nor rejected it.

## Context

The Constitution rests the factory's autonomy on catching bad work after it lands. Art. III §4 says "Shipped work MUST stay under continuous evaluation that catches bad changes after they land". [L-0010](../../laws/L-0010-defects-and-breakers.md) says what happens "when evaluation catches a defect". As of 2026-11-29 no law, lane or decision names the thing that does the catching.

What exists or is planned checks work before it merges:

- gates and an independent verifier for each task ([L-0020](../../laws/L-0020-independent-verification.md)), which lane-0002 will build;
- an approver's review of every pull request ([L-0039](../../laws/L-0039-merge-authority.md)).

Nothing watches how agents behave across tasks, or re-examines what has already been accepted.

The question came up while amending L-0017. Its clause 10 bars every entry labeled untrusted from the factory scope of shared memory ([decision 0001](0001-memory-and-messaging.md)). An amendment, A-0005, tried to open a safe route by preventing every bad case in advance. It was proposed in #19 and closed without merging. The approver's direction afterwards: the factory is meant to trust its agents to a degree, with a separate process that catches the ones that go wrong.

## Decision

None yet. The approver deferred the design until the verifier layer is built. Until then:

- L-0017 stands as it is. No entry labeled untrusted is promoted.
- Nobody should revive A-0005's text as written. Its defects are listed below.

## What was proposed

A sentinel: a process apart from the agents that examines what they did and catches bad actors after the fact.

1. **Separate.** It runs on a different model from the agents it watches, as L-0020 §3 requires of a verifier. It reads only the event log, and cannot be addressed by an agent.
2. **It can only tighten.** It may quarantine a memory entry, trip a lane's breaker, or interrupt an approver. L-0010 §4 already lets the factory tighten at any time. It never clears, promotes or grants, so a sentinel that has been fooled can block work but cannot launder anything.
3. **Only where a miss can be undone.** Art. III §5 decides by reversibility, and so does this. Shared memory and promotion fit: a wrong entry can be withdrawn. Secrets, the network, budgets and the halt do not: those stay enforced by code.
4. **Misses must be reversible in practice.** That needs a way to retract a memory entry, which L-0017 lacks, and a record of every recall, so a withdrawn entry leads to the tasks that read it.
5. **Measured.** Known-bad cases are planted on purpose. The catch rate and the time to detection are computed from the record ([L-0011](../../laws/L-0011-experiments.md), Art. III §4).
6. **Trust is earned.** Promotion stays strict at first. It is relaxed later by an amendment that cites the measured catch rate, which is the evidence Art. IX §2 asks for. [L-0039](../../laws/L-0039-merge-authority.md) §4 uses the same pattern for merges.

A sentinel needs no new law to start. It needs one when another law is relaxed in reliance on it.

## What A-0005 showed

An independent review by a different model, with none of the drafting context, found these defects. The first three were confirmed against the repository.

1. **An agent can manufacture evidence.** The text let a promotion cite "the outcome of a command run in a sandbox". The agent chooses the command and controls the workspace, and `src/launcher/runtimes/omp/rpc.ts` treats every frame from a sandbox as untrusted. Evidence must be something the control plane computes outside any agent's sandbox.
2. **One label was doing two jobs.** The text said the untrusted label is never removed, and also that a promoted entry takes effect without it, while [L-0026](../../laws/L-0026-untrusted-input.md) §3 still required it. "Came from outside" and "not yet verified" are separate facts and need separate labels.
3. **A check nobody could run.** A gate required that a factory entry copy no text from the lane entry, and gave the check to a verifier who was forbidden to see the lane entry. A check like that has to be code.
4. **The verifier's isolation leaked.** It could still read the lane entry through the memory tools every session gets.
5. **No one was allowed to write the factory entry.** Agents may write only to their task and lane, and the text named no other writer.
6. **"Gate result" was undefined.** Most gates in `tasks/taxonomy.toml` are `manual`, which means a model's verdict, so a model's opinion could have been cited as evidence.
7. **The problem was overstated.** Much of the shortage of trusted entries came from the amendment's own default, which labeled a whole task's writes untrusted.
8. **A loosening with no way back.** It widened what reaches factory memory while no entry can be retracted.

## Open questions

- Is the sentinel one more verifier role inside the control plane, or a system outside it that receives a copy of the log? The second would also give the log's newest hash a home outside the log file, which [L-0016](../../laws/L-0016-event-log.md) plans.
- What must be recorded that is not recorded today? Gateway decisions go to each gateway's own log, and neither gate results nor memory recalls are events yet.
- Which powers does it hold, and who undoes them? Under L-0010 §4 only an approver resets a breaker.
- How large a planted test set makes the catch rate worth trusting, and who maintains it? It would be a protected evaluation suite (L-0001 §2).
- Does its own spend sit in a lane's budget or the factory's ([L-0027](../../laws/L-0027-budgets.md))?

## Consequences

- Shared memory can be built with task and lane scopes before any of this is settled. The factory scope stays nearly unused until promotion is reworked.
- The record of #19 is the closed pull request and its branch, `amendments/0005-trust-labels-and-promotion`. No amendment record reached `main`.
