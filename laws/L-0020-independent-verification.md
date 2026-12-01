---
id: L-0020
title: Work is judged by someone other than its author
status: active
derives_from: ["Art. VI §2", "Art. I §1"]
enforcement: [advisory]
---

## Statement

1. Every task's output MUST pass its kind's deterministic gates ([L-0009](L-0009-task-kinds.md)) and be reviewed by an independent verifier.
2. An independent verifier is a separate agent session that receives the task, its acceptance criteria, the output, and its evidence, but not the doer's context or reasoning.
3. The verifier MUST run on a different model from the doer, unless an approver has recorded that no different model is available. The verifier's instructions and model assignment are part of the protected core ([L-0001](L-0001-protected-core.md)).
4. A verifier MUST NOT have contributed to the work it verifies.
5. The verifier's verdict and reasons MUST be recorded. The doer MUST NOT edit them.
6. The runtime, not the doer, starts the verifier, using the recorded task and criteria. A failing verdict stands until the output changes. Every earlier verdict on the task MUST be given to any later verifier and shown alongside the final verdict.

## Rationale

A model reviewing its own output tends to repeat its own blind spots. Withholding the doer's reasoning from the verifier (clause 2) makes the verifier judge what was produced, not the story of how it was produced. Using a different model (clause 3) reduces correlated errors.

Deterministic gates catch what can be checked mechanically. The verifier catches what needs judgment: intent, design, missed cases.

## Enforcement

- **In force:** none (advisory).
- **Built, not yet in force at runtime:** the orchestrator (`src/orchestrator/`, decision 0007 §4) verifies every task that submits.
  - Clause 1: it reads the task's `ci` gates (`secret-scan`, `checks`) on the branch's head from GitHub Actions' check runs, and records each as `gate.result`. A failing or timed-out gate keeps the task from being done, and no verifier starts until every one has passed. The verifier judges the `manual` gates; `review` gates stay with branch protection ([L-0039](L-0039-merge-authority.md)).
  - Clauses 2 and 4: the orchestrator, not the doer, starts the verifier through the launcher, as a session of its own (`<task>--v<n>`). Its prompt holds only the recorded task and criteria, the output (a workspace at the branch's head, and the pull request's title and body, labelled as the doer's claims), the gates' results and descriptions, and every earlier verdict. The orchestrator keeps nothing of the doer's session. The verifier runs omp with its file tools only (read, grep, glob, edit, write), loads no `AGENTS.md`, `CLAUDE.md`, rule or skill from the workspace, and has no shell and no memory or messaging tools; its host tools are `run` and `submit_verdict`.
  - The doer's code, and anything the verifier derives from it, runs only in run sandboxes: fresh copies of the verifier's workspace, behind a gateway with no model route, no tool route and no token, on the kind's verifier network profile. So nothing the doer wrote can reach `submit_verdict` or a model.
  - Clause 3: the verifier's model is the first in the protected `tasks/verifier.toml` that differs from the doer's; its instructions are in the same file. With none, no verification starts.
  - Clause 5: `submit_verdict` records each criterion's and gate's value, the outcome, and the SHA-256 of the verdict's text as `verification.verdict`. The factory's App posts the reasons and evidence as a comment on the task's pull request, shown only in verbatim blocks. The doer has no route to either, and an edit to the comment no longer matches the recorded hash.
  - Clause 6: a failing verdict stands for its head; after it the task gets one rework session, and the next verification is of a new head. Every earlier verdict, with its reasons read back from its comment while the comment matches its hash, is in each later verifier's prompt, and is listed in each verdict's event and comment.
  - Limit: the doer's code can still try to steer the verifier, through what a run prints and through files in the workspace. Only the verifier's instructions resist it, and nothing checks that it followed them. A steered verdict still faces the approver's review (L-0039).
  - Limit: every model in the price policy is Anthropic's, so verifier and doer share a provider ([L-0018](L-0018-model-independence.md)).
  - Limit: no run reaches Docker, so tests that need it run only in the `checks` gate, and the verifier can't mutation-test that code.
  - Limit: nothing records yet that an approver found no different model available (clause 3). With the shipped `tasks/verifier.toml`, which lists two models, every doer's model has a different one.
  - Limit: this covers the tasks the orchestrator runs. Nothing stops a person or an agent on the approver's Mac from starting a session some other way, such as by calling the launcher's code directly.
- **Planned:**
  - Merge is blocked without a recorded passing verdict from a different agent. Today an approver's review blocks it (L-0039).
