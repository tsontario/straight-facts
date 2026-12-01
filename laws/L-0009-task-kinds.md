---
id: L-0009
title: Every task has a declared kind and that kind's gates
status: active
derives_from: ["Art. II §5", "Art. IV §2"]
enforcement: [advisory]
---

## Statement

1. Every task MUST have exactly one kind from the declared task taxonomy.
2. Each kind MUST declare what it produces (for example a code change, a document, a finding, or a decision) and the gates its output must pass.
3. The taxonomy and the binding from each kind to its gates are part of the protected core ([L-0001](L-0001-protected-core.md)).
4. A task whose actual work does not match its kind MUST be re-kinded or split. It MUST NOT go through under the gates of the wrong kind. Only whoever set the task's acceptance criteria may re-kind it, and the re-kinded task restarts under [L-0019](L-0019-acceptance-criteria.md) in a fresh sandbox. Re-kinding into a kind with wider network or credential defaults counts as widening access ([L-0006](L-0006-reserved-actions.md)).

## Rationale

Kinds let verification be specific: a research finding and a production code change need different evidence. But if the factory could define kinds freely, it could create one with weak gates and route work through it. Protecting the taxonomy and its gate bindings closes that loophole. Clause 4 closes the mislabeling version of the same loophole.

## Enforcement

- **In force:** none fully, so the law stays advisory.
  - The taxonomy, its gate bindings, and its path-triggered gates are declared in `tasks/taxonomy.toml`, which is protected core (clause 3).
  - `src/tasks/taxonomy.ts` validates the file strictly in CI. Any of these fails the build: a duplicated key, an unknown or missing field, an unknown gate or network profile, a bad value, or a path pattern that is not a plain repository-relative glob.
  - `kindOf()` refuses undeclared kinds. `gatesFor()` adds the gates triggered by a task's changed paths. `writesAllowed()` checks those paths against the kind's `writes`.
- **Built, not yet in force at runtime:** the launcher takes a task's network profile from its kind. `submit_work` (`src/changes/`) refuses a submission that changes a path outside the kind's `writes`, whether in one of its commits or in its net change from the newest `main` commit it contains. It resolves `@protected-core` from the base commit's `.github/CODEOWNERS`, so a task can't widen it by editing that file. It also refuses any change to `.github/workflows/` or `.github/actions/`, whatever the kind, since a pull request's own workflows run on it before review. The control plane's own merge of `main` into a task's branch is held to the same rules before it is pushed: a merge whose net change from `main` breaks them is left for an agent, as a conflict (decision 0003 §4). `record` (`bun src/orchestrator/cli.ts record`), with which an approver records a task, refuses a task whose kind is undeclared (clause 1). The orchestrator (`bun src/orchestrator/cli.ts start`), which starts every session of a recorded task and reads the taxonomy when it starts, closes a queued task whose kind is no longer declared, not done, reason `undeclared_kind`, before starting a session of it.
  - The orchestrator judges a submitted task's head by the gates `gatesFor()` gives for its kind and its net change from `main`: GitHub Actions' check runs for the `ci` gates, and the independent verifier for the `manual` ones (decision 0007 §4). Each kind declares, in `verifier_network`, the network its verifier's run sandboxes get: its own profile plus the npm read-only endpoint, which `src/tasks/taxonomy.ts` checks. It is a declared default, approved with the taxonomy (clause 3).
- **Planned:**
  - Gates check that a task's output matches its kind's `produces` (clauses 2 and 4).
