---
id: A-0005
title: Amend L-0017 so the control plane assigns trust labels and promotion restates claims from evidence
kind: law
status: approved
proposed: 2026-11-29
approved: 2026-11-29
approvers: ["@tsontario"]
---

Drafted by the assistant at the approver's request. Under L-0039 §10, the approval is the approving review on the pull request that lands this record.

## Problem

[L-0017](../laws/L-0017-memory-and-messages.md) has three gaps in how it handles untrusted content.

- **Nobody is named to set the trust label.** Clause 7 says an entry derived from untrusted content inherits the untrusted label. It does not say who decides that an entry was so derived. [Decision 0001](../docs/decisions/0001-memory-and-messaging.md) §3 says the label goes in `metadata_json` and that the adapter "validates" it, but not where the value comes from. If the writing agent supplies it, then an agent that outside content has misled is the one asked whether its note came from outside content. Art. V §2 says no law may depend on a model choosing to comply.
- **Clause 10 leaves factory memory nearly empty.** [L-0026](../laws/L-0026-untrusted-input.md) §1 counts third-party code and documentation, package metadata, issues and web pages as untrusted. Nearly every coding task reads at least one of them. Clause 7 applies to entries derived "wholly or partly" from such content, so most lane entries are untrusted, and clause 10 bars every untrusted entry from promotion. The result is the option [A-0002](0002-memory-and-messaging.md) rejected: "Task and lane memory only", refused there because "Lessons would never carry from one lane to another."
- **Nothing says what may remove a label.** The obvious repair is a step that judges an entry safe and clears it. The trials behind decision 0001 show what a model step does to labels: Mnemopi's consolidation, in a test, "merged an untrusted row into a trusted memory".

Shared memory is not built, so none of this has been observed in operation. The first two points follow from the texts. The consolidation trial is the only observed evidence.

## Change

These edits land in the same change as this record ([L-0034](../laws/L-0034-amendment-procedure.md) §5).

### In L-0017

Add `Art. V §2` and `Art. VII §4` to `derives_from`.

Replace clause 7 with:

> 7. A memory entry or message derived wholly or partly from untrusted content inherits that content's untrusted label and source ([L-0026](L-0026-untrusted-input.md) §3). It MUST be passed to models with that label.
>    - The control plane assigns the label. It MUST label every entry in a task or lane scope, and every message, untrusted unless the record shows that the task that wrote it received no untrusted content. The rule that decides this is part of the protected core ([L-0001](L-0001-protected-core.md)).
>    - For this clause, untrusted content is the content L-0026 §1 lists, and any entry or message that carries the label.
>    - The control plane MUST NOT take the label from the writing agent. An agent MAY mark its own entry or message untrusted.
>    - The label is never removed. An automated screen MAY refuse or flag an entry or message. No screen, and no model's judgment that content looks harmless, removes the label or stands in for promotion (clause 10).

Replace clause 10 with:

> 10. Memory has three scopes: task, lane, and factory.
>     - An agent MAY recall from its own task, its own lane, and the factory scope.
>     - An agent MAY write only to its own task and lane.
>     - An entry enters the factory scope only by promotion. Promotion is a task of its own kind ([L-0009](L-0009-task-kinds.md)). It never copies an entry. It writes a new entry that restates one claim from a lane entry.
>     - The new entry takes effect, without the untrusted label, only if all of these hold:
>       1. It follows the fixed structure for factory entries, and the control plane has validated it.
>       2. It cites events in the log that support the claim. Each cited event is the control plane's own record of something the factory did or measured, such as a gate result or the outcome of a command run in a sandbox. Memory entries, messages, an agent's own statements, and the text of untrusted content are never support.
>       3. It records which lane entry it restates, by reference and without that entry's text.
>       4. An independent verifier ([L-0020](L-0020-independent-verification.md)) has given a passing verdict that the cited events support the claim. The verifier is given the new entry and the cited events. It MUST NOT be given the lane entry.
>     - A claim that no such events support MUST NOT be promoted. It stays in its lane with its label.
>     - The structure for factory entries, the kinds of event that may be cited, and the code that validates both are part of the protected core ([L-0001](L-0001-protected-core.md)).

Add to the Rationale:

> **Labels and promotion (clauses 7 and 10).** The label says where content came from, which code can know. It does not say whether content is safe, which nothing can know for certain. So code sets the label and nothing clears it. Promotion carries a claim across by checking it against what the factory itself observed, and the outside text stays behind. A screen is welcome as an extra check because it can only refuse, so a miss costs nothing.

Add to the planned Enforcement:

> - The adapter sets the trust label from the record. It ignores a label the agent supplies unless that label is stricter.
> - The adapter refuses a factory entry unless the entry validates against the fixed structure, every cited event exists and is of a kind that may be cited, and the log holds a passing verdict for that exact entry.
> - The runtime starts a promotion's verifier without the lane entry.

### In other protected files

- **`laws/README.md`:** change the "Derives from" cell for L-0017 to `Art. V §2–5, Art. III §1, Art. IV §1, Art. VII §4`.
- **`tasks/taxonomy.toml`:**
  - Change the description of `untrusted-refused` to "A factory entry copies no lane entry's text, and cites no memory entry, message or untrusted content as support."
  - Add `entry-structure` (law `L-0017`, `manual`): "A factory entry follows the fixed structure."
  - Add `evidence-cited` (law `L-0017`, `manual`): "Every event a factory entry cites exists, is of a kind that may be cited, and supports the claim."
  - Set the gates of `memory-promotion` to `["entry-secret-scan", "untrusted-refused", "entry-structure", "evidence-cited"]`.

## Alternatives

| Option | Why not chosen |
|---|---|
| A filter that scans untrusted entries, clears the ones that look safe, and promotes them | It tests for text that reads like an instruction, so a false statement of fact passes. If it is a model, it must read the hostile text to judge it, which makes it the target. One miss becomes trusted in every lane. It also turns the label from a fact about origin into a model's opinion (Art. V §2). The filter is kept as a screen that can refuse. |
| Leave clause 10 as it is | Factory memory stays nearly empty, which is "task and lane memory only", the option A-0002 rejected. |
| Let the writing agent set the label | A law would then depend on a model choosing to comply (Art. V §2), and on the model least able to judge. |
| Promote untrusted entries with the label kept | It puts outside text in front of every lane. In the trials, widening recall with embeddings put one untrusted row into four unrelated result sets. At that point the label is advice to a model. |
| Have the verifier write the factory entry | The entry's author would be its only judge ([L-0020](../laws/L-0020-independent-verification.md) §4, Art. VI §2). |
| An approver approves each promotion | It spends human attention on a check that evidence can settle (Preamble). It stays available as a stricter policy. |
| Solve it in policy | Policy cannot permit what clause 10 forbids. Leaving the label's assignment to policy would let the factory loosen its own information flow with no human involved, which is why A-0002 put these rules in law. |

## Effects

- **What loosens.** Today nothing derived from untrusted content can reach the factory scope. Under this change its claims can, when the factory's own observations support them. This is the one loosening in the proposal.
- **What tightens.** Code sets the label, and the default is untrusted. No entry is copied into the factory scope, trusted or not. Every factory entry cites evidence.
- **What never reaches factory memory.** A claim with no evidence the factory can check, such as "the upstream documentation recommends X". It stays in its lane, labeled.
- **What this does not solve.**
  - The promoting agent may itself have been misled, and it writes the new entry. The fixed structure, a verifier on a different model, and keeping the lane entry from the verifier reduce that risk. They do not remove it.
  - The verifier reads the cited events, and those can hold output that outside code produced.
  - L-0017 has no clause for retracting an entry that turns out to be wrong. That gap is separate, and this proposal leaves it open.
- **Work this depends on.**
  - As far as the current source shows, the control plane records sandbox starts and stops, model calls and refusals, halts, pending interruptions, and the outcome of each change submission. It does not yet record the result of a task's gates or the outcome of commands run in a sandbox. Promotion cannot run until events of a kind that may be cited exist.
  - The fixed structure, its validator, and the rule that decides whether a task received untrusted content are new protected-core artifacts, and each needs an approver.
- **Other laws.**
  - [L-0020](../laws/L-0020-independent-verification.md) does not change. The verifier's instructions for promotion are still to be written and are protected core.
  - [L-0026](../laws/L-0026-untrusted-input.md) does not change. Its §3 label now has a named assigner for memory and messages.
  - [L-0009](../laws/L-0009-task-kinds.md) does not change. The `memory-promotion` kind gains two gates.
  - L-0017 stays `advisory` ([L-0036](../laws/L-0036-advisory-gaps.md)).
- **Decision 0001.** Steps 3 and 4 and the open item "Promotion" need revising to match. The decision is policy.
- **The Constitution** does not change.
- **Not in this proposal.** The same review found three other gaps in L-0017. Each needs its own proposal:
  - clause 9 covers consolidation but not other model-produced parts of the index, such as embeddings;
  - no clause says whether recall returns untrusted entries by default;
  - no clause covers retraction.
