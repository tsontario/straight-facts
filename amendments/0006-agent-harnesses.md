---
id: A-0006
title: Amend Constitution Art. V §1 and L-0013 to allow Claude Code as a second agent harness
kind: constitution
status: proposed
proposed: 2026-11-30
approvers: ["@tsontario"]
---

A-0005 belongs to a proposal that was closed without being merged (#19), so this record is A-0006.

This amendment changes the Constitution. Under [L-0034](../laws/L-0034-amendment-procedure.md) §4 it takes effect only once seven days have passed since `proposed`, so not before 2026-12-07, and every listed approver has approved it. Any change to the Change section restarts the seven days. Under L-0034 §5 the record and the change land together, in the pull request that merges it, with `status` set to `approved` then. Under [L-0039](../laws/L-0039-merge-authority.md) §10, the approval is the approving review on that pull request.

This record was first merged on 2026-11-30 (#47) together with its change, while `status` was still `proposed` and before the seven days had passed. Under Art. IX §5 that change never took effect, so the text it put in `CONSTITUTION.md` misstated the Constitution in force. It was then taken back out (#50), restoring Art. V §1, the Constitution's version line, L-0013 and its index row to their text before #47. That corrects the record of the Constitution; it doesn't change the Constitution. This record stayed, as the proposal recorded on 2026-11-30. The approving review on #47 is not this amendment's approval: under L-0039 §10, that is the review on the pull request that lands this record with `status` set to `approved`. The change lands again in that pull request, once the seven days have passed and the approver approves it.

## Problem

Art. V §1 names one agent harness: "The factory uses omp as its agent harness, and only through omp's public surfaces." [L-0013](../laws/L-0013-omp-harness.md) derives from it and is about omp alone. The record now needs a second harness:

- **Decision 0006 is merged** (#30, 2026-11-30). It puts omp and Claude Code behind one runtime interface, with omp the default. Its step 3 runs Claude Code, unmodified and pinned, on an API key. Its table "What each step needs" lists, for step 3, "L-0013 generalized from omp to agent runtimes".
- **Steps 1 and 2 are built and need no amendment.** Step 1 (#36) puts omp behind the `AgentRuntime` interface. Step 2 (#43) serves the control plane's tools over MCP through the gateway's tool route. Both merged on 2026-11-30.
- **Lane-0002's charter requires step 3 once this amendment is approved.** Its criterion 6 (#44, merged) says "Once A-0006 (Constitution Art. V §1, #47) is approved, Claude Code runs behind the same interface and takes the same tasks, and a required CI test runs a task end to end on each runtime with a scripted model."

Claude Code is a harness in its own right, not an omp extension. Running agents on it is not using omp, so step 3 conflicts with Art. V §1 as written. Decision 0006 is policy. Under Art. II §2 a policy that conflicts with the Constitution is void, so step 3 cannot be built until Art. V §1 changes.

Step 3 is worth building on its own, on an API key, before any plan mode:

- **A second harness behind one interface.** Every task the factory runs today depends on omp. Step 3 makes the runtime interface real, with two implementations that take the same tasks, tools, sandbox, budgets and checks.
- **Portability.** A task can move between harnesses. A regression, a licensing change or an outage in one harness no longer stops the factory.
- **Art. V §6's aim.** The factory does not depend on any single model or provider. Two harnesses extend that aim to the harness.

The approver decided to build step 3 first, and to propose changes to Art. VII only after it, if plan mode is still wanted (recorded in #46). This amendment covers step 3 only.

## Change

In `CONSTITUTION.md`, replace the version line:

> **Version 1.** Ratified 2026-11-27 ([A-0001](amendments/0001-ratification.md)). This Constitution changes only under Article IX.

with:

> **Version 2.** Ratified 2026-11-27 ([A-0001](amendments/0001-ratification.md)). Amended by [A-0006](amendments/0006-agent-harnesses.md). This Constitution changes only under Article IX.

In `CONSTITUTION.md`, replace Art. V §1:

> 1. **Built on omp.** The factory uses omp as its agent harness, and only through omp's public surfaces. It does not fork or patch omp. Improvements it needs in omp go upstream.

with:

> 1. **Agent harnesses.** The factory runs its agents on two agent harnesses: omp and Claude Code. Which one a task runs on is a matter of policy. The factory uses each only through its public surfaces, at a pinned version. It does not fork, patch, or vendor either one. Improvements it needs in a harness go upstream; for Claude Code, which is proprietary, that means feedback to its publisher.

In [L-0013](../laws/L-0013-omp-harness.md), keep `id`, `status`, `derives_from: ["Art. V §1"]` and `enforcement: [advisory]`. The file keeps its name, so existing links still resolve. Replace the title:

> omp is used through its public surfaces, pinned

with:

> Agent harnesses are used through their public surfaces, pinned

Replace the Statement:

> 1. The factory MUST use omp only through its public surfaces: the SDK, RPC mode, extensions, and documented configuration.
> 2. The factory MUST NOT depend on undocumented omp internals.
> 3. The omp version MUST be pinned. An upgrade is a change like any other and passes the same gates.
> 4. The factory MUST NOT fork, vendor, or patch omp. A change the factory needs in omp MUST be proposed upstream. Proposing it is outside communication ([L-0006](L-0006-reserved-actions.md)).

with:

> 1. The factory MUST run its agents only on the agent harnesses Art. V §1 names: omp and Claude Code. Which harness is the default, and which one a task runs on, is a matter of policy.
> 2. The factory MUST use each harness only through its public surfaces:
>    - omp: the SDK, RPC mode, extensions, and documented configuration;
>    - Claude Code: its documented command-line flags, settings, and environment variables; its `stream-json` input and output, as its documentation and the Agent SDK's published message types define them; and MCP.
> 3. The factory MUST NOT depend on a harness's undocumented internals.
> 4. Each harness's version MUST be pinned. An upgrade is a change like any other and passes the same gates.
> 5. The factory MUST NOT fork, vendor, or patch a harness. A change the factory needs in a harness MUST be proposed upstream: to the omp project, or, for Claude Code, as feedback to its publisher, Anthropic. Proposing it is outside communication ([L-0006](L-0006-reserved-actions.md)).

Replace the Rationale:

> omp changes quickly. Each private patch or dependency on internals is a rebase or a breakage waiting to happen. Using only the public surfaces keeps upgrades cheap, and pinning keeps them deliberate. Sending fixes upstream means the factory benefits from omp improving instead of drifting away from it.

with:

> Harnesses change quickly. Each private patch or dependency on internals is a rebase or a breakage waiting to happen. Using only the public surfaces keeps upgrades cheap, and pinning keeps them deliberate. Sending fixes upstream means the factory benefits from each harness improving instead of drifting away from it. Claude Code is proprietary ("© Anthropic PBC. All rights reserved"), so the only changes it can get are the ones its publisher makes.
>
> Naming the harnesses keeps the set closed. Adding a third harness is a change to the Constitution, not a policy choice. Which of the two is the default is left to policy, as the choice of model is (Art. V §6).

Replace the Enforcement section:

> - **In force:** none (advisory).
> - **Planned:**
>   - A CI check rejects imports from non-public omp module paths.
>   - The lockfile pins the omp version.

with:

> - **In force:** none (advisory).
>   - `images/images.toml`, which is protected core, pins omp's version and the SHA-256 of its release binaries, and the sandbox image's build refuses a binary that doesn't match. No check requires a harness to be pinned, or to be used only through its public surfaces.
> - **Planned:**
>   - A CI check rejects imports from non-public omp module paths.
>   - Claude Code's derived image installs its npm package at an exact version with its integrity hash, and `DISABLE_UPDATES=1` keeps it there ([decision 0006](../docs/decisions/0006-agent-runtimes.md) §6, step 3).

In `laws/README.md`, replace the title in L-0013's index row with "Agent harnesses are used through their public surfaces, pinned".

## Alternatives

| Option | Why not chosen |
|---|---|
| Do nothing, and stay on omp alone | Decision 0006's step 3 cannot be built, and lane-0002's proposed criterion 6 cannot be met. |
| Run Claude Code through omp | omp is the harness; Claude Code is another harness, not something omp runs as a tool. Running one inside the other would still make Claude Code the harness that runs the agent. Decision 0006's Context also records that Anthropic doesn't permit intermediating Claude Code's credentials, so omp cannot stand in for it on a plan. |
| Change only L-0013, or only policy | L-0013 derives from Art. V §1, which names omp. A law or a policy that conflicts with the Constitution is void (Art. II §2). Decision 0006 is itself the policy-level change, and it cannot take effect at step 3 without this one. |
| Suspend L-0013 | A suspension lasts at most 72 hours (Art. IX §6), and the Constitution cannot be suspended. It is not a basis for a runtime. |
| A harness-agnostic §1 that leaves the choice of harness to policy | The factory could then add or swap harnesses with no human involved. A-0001 set aside a harness-agnostic abstraction. Naming both keeps the set of harnesses with the approvers. |

## Effects

- **[L-0013](../laws/L-0013-omp-harness.md):** changed, as above. Decision 0006 notes that the raw `stream-json` input format isn't documented outside the Agent SDK's types. Clause 2 names those types as part of Claude Code's public surface, so step 3's driver relies only on them and on Claude Code's documentation, at the pinned version.
- **[L-0014](../laws/L-0014-stack.md):** unchanged. It also derives from Art. V §1. The control plane and the runtime module that drives Claude Code stay TypeScript on Bun. Claude Code is a third-party harness, like omp, not a factory component.
- **[L-0028](../laws/L-0028-dependencies.md):** unchanged by this amendment. Claude Code's license is proprietary and is not on the license allowlist in `supply-chain.yml`. Step 3 must add it to the allowlist for this runtime only.
- **[L-0001](../laws/L-0001-protected-core.md):** unchanged. These changes belong to decision 0006's step 3, which is built as its own pull request. They are protected core, so each needs an approver's review there, not an amendment:
  - `supply-chain.yml`: the license allowlist gains Claude Code, for this runtime only; the image rule allows a derived image that is never published, built from a pinned base plus pinned, hashed packages, pinned by a digest each machine records, and scanned by the launcher before each launch;
  - `images/`: the derived image's recipe and its entry in `images/images.toml`;
  - `policy/models.toml`: Claude Code's beta headers, once the pinned version is seen to send them.
- **Decision 0002 §6:** step 3 changes it to match the new image rule. `docs/` is not protected core, so that change needs an approver's approval under L-0039's general rule for every pull request, not code-owner review.
- **[L-0017](../laws/L-0017-memory-and-messages.md):** unchanged in what it requires. Its planned enforcement says memory and messaging are exposed "only as host tools over omp RPC (`set_host_tools`)". Under decision 0006 §2, Claude Code receives the same tools over MCP. That wording is left for a later editorial change (L-0034 §7).
- **[L-0024](../laws/L-0024-sandbox-and-privilege.md) and [L-0025](../laws/L-0025-secrets.md):** unchanged. On an API key, Claude Code's sandbox holds only a placeholder key, and the model proxy adds the real one, as it does for omp (decision 0002 §3). L-0025's planned enforcement says "omp secret obfuscation is turned on for every agent session". Decision 0006 names no counterpart in Claude Code, so that plan would not cover Claude Code's sessions. That wording is also left for a later editorial change.
- **[L-0006](../laws/L-0006-reserved-actions.md):** unchanged. Feedback to Anthropic about Claude Code is outside communication, and needs an approver's approval first.
- **Art. V §6 and [L-0018](../laws/L-0018-model-independence.md):** unchanged. Model choice stays in policy. Claude Code's models are pinned to models in the price policy. Claude Code runs only Anthropic's models, so a task on it depends on one provider. L-0018 §2 still holds, because no factory component requires Claude Code: omp, which is not tied to one provider, stays available to every task, and the harness is chosen per task (decision 0006 §1).
- **Art. VII:** unchanged. This amendment does not cover decision 0006's plan mode, which conflicts with Art. VII §1, §2 and §3 (#46): the plan token sits in the sandbox, where the agent can read it, and it is not scoped to the task and does not expire with it. Whether plan mode meets Art. VII §5's hard budgets is also open (#46). Plan mode cannot be built under this amendment. If it is still wanted, it needs a later proposal.
- **The Constitution:** Art. V §1 and the version line change, as above. No other article changes.
