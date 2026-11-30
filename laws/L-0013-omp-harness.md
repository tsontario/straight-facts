---
id: L-0013
title: Agent harnesses are used through their public surfaces, pinned
status: active
derives_from: ["Art. V §1"]
enforcement: [advisory]
---

## Statement

1. The factory MUST run its agents only on the agent harnesses Art. V §1 names: omp and Claude Code. Which harness is the default, and which one a task runs on, is a matter of policy.
2. The factory MUST use each harness only through its public surfaces:
   - omp: the SDK, RPC mode, extensions, and documented configuration;
   - Claude Code: its documented command-line flags, settings, and environment variables; its `stream-json` input and output, as its documentation and the Agent SDK's published message types define them; and MCP.
3. The factory MUST NOT depend on a harness's undocumented internals.
4. Each harness's version MUST be pinned. An upgrade is a change like any other and passes the same gates.
5. The factory MUST NOT fork, vendor, or patch a harness. A change the factory needs in a harness MUST be proposed upstream: to the omp project, or, for Claude Code, as feedback to its publisher, Anthropic. Proposing it is outside communication ([L-0006](L-0006-reserved-actions.md)).

## Rationale

Harnesses change quickly. Each private patch or dependency on internals is a rebase or a breakage waiting to happen. Using only the public surfaces keeps upgrades cheap, and pinning keeps them deliberate. Sending fixes upstream means the factory benefits from each harness improving instead of drifting away from it. Claude Code is proprietary ("© Anthropic PBC. All rights reserved"), so the only changes it can get are the ones its publisher makes.

Naming the harnesses keeps the set closed. Adding a third harness is a change to the Constitution, not a policy choice. Which of the two is the default is left to policy, as the choice of model is (Art. V §6).

## Enforcement

- **In force:** none (advisory).
  - `images/images.toml`, which is protected core, pins omp's version and the SHA-256 of its release binaries, and the sandbox image's build refuses a binary that doesn't match. No check requires a harness to be pinned, or to be used only through its public surfaces.
- **Planned:**
  - A CI check rejects imports from non-public omp module paths.
  - Claude Code's derived image installs its npm package at an exact version with its integrity hash, and `DISABLE_UPDATES=1` keeps it there ([decision 0006](../docs/decisions/0006-agent-runtimes.md) §6, step 3).
