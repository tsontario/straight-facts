---
id: L-0031
title: Agents never pass as humans
status: active
derives_from: ["Art. VIII §2", "Art. I §1"]
enforcement: [advisory]
---

## Statement

1. Every agent action in an external system (version control, issue trackers, chat, CI) MUST be performed under a factory identity that is distinct from every human's.
2. Agents MUST NOT author commits, comments, or messages under a human's identity or credentials.
3. Content the factory addresses to humans MUST identify itself as produced by the factory.

## Rationale

Humans trust work differently depending on who produced it, and they are entitled to know. A factory that writes as a human misleads every reader. It also breaks the audit trail and blurs the line between human approval and agent action, the line that [L-0001](L-0001-protected-core.md) and [L-0004](L-0004-approver-roster.md) depend on.

## Enforcement

- **In force:** none fully, so the law stays advisory.
  - The factory's GitHub identity exists as the GitHub App `straight-facts-factory`. `scripts/as-factory.sh` runs commands under it with a short-lived token.
- **Built, not yet in force at runtime:** every sandbox commits as the factory bot, and `submit_work` (`src/changes/`) refuses a submission if any commit it adds to `main` and the task's branch, merges included, is authored or committed by anyone else, before the factory App pushes it (clauses 1 and 2). Commits already on `main` or the task's branch aren't its own, and aren't judged (decision 0003 §2). The control plane's own commits on a task's branch, a lockfile rewrite or a clean catch-up's merge of `main` (decision 0003 §4), are authored and committed as the factory bot too. The orchestrator makes those catch-ups for every task with an open pull request once `main` has moved, and hands a conflicted one to an agent in a `conflict` session, whose merge `submit_work` judges like any other commit (decision 0007 §5).
- **Planned:**
  - Sandboxes receive only factory credentials ([L-0024](L-0024-sandbox-and-privilege.md)).
  - A CI check rejects factory-produced commits whose author is a human.
