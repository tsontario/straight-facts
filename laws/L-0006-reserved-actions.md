---
id: L-0006
title: Reserved actions need prior human approval
status: active
derives_from: ["Art. III §6"]
enforcement: [ci]
---

## Statement

1. Agents MUST obtain approval from a human approver before taking any reserved action:
   1. **Destroying data or history:** deleting branches, repositories, data stores, artifacts, or logs; force-pushing or rewriting history others may have fetched; deleting the factory's own records.
   2. **Granting or widening access:** creating credentials, widening token scopes, adding collaborators, or changing permissions, including the factory's own. Issuing task-scoped credentials within a task kind's declared defaults ([L-0024](L-0024-sandbox-and-privilege.md)) is not reserved.
   3. **Spending beyond budget:** any spend that would exceed a budget a human has approved.
   4. **Outside communication:** sending messages, posts, emails, issues, comments, or pull requests to anyone who is not a human approver or an agent of the factory.
2. An approval MUST name a specific action or a bounded class of actions, for example "comment on pull requests in repository X", and MUST state when it expires. Open-ended or non-expiring standing approvals are void.
3. When it is unclear whether an action is reserved, agents MUST treat it as reserved.
4. A recorded refusal binds until the approver who refused withdraws it. Any later request for an equivalent action MUST cite the refusal.

## Rationale

These actions share three traits. Their effects escape the factory's ability to undo them, they move trust or money, or they speak for humans who did not say it. Detecting them after the fact (Art. III §4) comes too late.

Bounded classes of approval keep routine cases from consuming attention without turning one approval into a blank cheque.

## Enforcement

- **In force:** `ci`.
  - Branch protection on `main` requires the `checks` job, which runs the approvals channel's tests and the launcher's (decision 0002 §5). They show that:
    - an agent has no tool for a reserved action; its only route is `request_approval`, which opens an issue in a private approvals repository;
    - the control plane carries the action out only after a matching, unexpired `/approve until <date>` from a person on the roster ([L-0004](L-0004-approver-roster.md)). It first checks with GitHub who replied, what the reply says, and that the issue the factory opened shows that same action. It then records the action as `reserved.taken`, citing that approval (clauses 1 and 2);
    - an approval the event log claims but GitHub doesn't bear out, or one edited since, or one for a different action than the issue showed, is never acted on;
    - a refusal binds: a later request for the same kind of action for the same task cites it, and only the approver who refused can approve it; while a refusal stands, no request for the same thing is carried out, even one opened before it (clause 4).
  - The factory's GitHub App can't destroy history: rulesets block deleting and force-pushing every branch and tag for it (clause 1.1). Its tokens carry only the permissions each use needs.
  - Limit: an agent session run directly on the approver's Mac, outside the launcher, holds the App's credentials and the approver's `gh` login. It can act without asking, and can post `/approve` as the approver (decision 0002 §7). Clauses 1 and 4 hold against such a session only once every session runs in a sandbox.
  - Limit: GitHub says who wrote a comment or opened an issue, not who edited it since. Whoever holds a token with the App's `issues: write` on the approvals repository can edit the factory's issue to show another action, or an approver's comment; the session in the limit above is such a holder (decision 0002 §7).
  - Limit: an approval covers exactly the action its request names; bounded classes of actions (clause 2) can't be approved yet.
  - Limit: two reserved actions can be carried out once approved: raising a task's budget (clause 1.3) and widening its network (clause 1.2). No other reserved action has any route yet.
- **Built, not yet in force at runtime:**
  - `submit_work` (`src/changes/`) refuses a pull request or commit message that `@`-mentions anyone, or references another repository's issues or pull requests (clause 1.4). So does `request_approval`.
  - The control plane keeps a task's branch current with `main` by merging `main` into it and pushing the merge as a fast-forward, never by rebasing or force-pushing (clause 1.1; decision 0003 §1, §4). Its publisher never forces a push.
  - No orchestrator starts sessions through the launcher yet, so no agent asks for approval yet.
- **Planned:**
  - Approvals of a bounded class of actions, with an expiry (clause 2).
  - Routes for the other reserved actions, each through an approval request.
