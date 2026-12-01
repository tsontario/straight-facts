---
id: L-0024
title: Every task runs sandboxed with least privilege
status: active
derives_from: ["Art. VII §1", "Art. VII §2", "Art. V §3"]
enforcement: [ci]
---

## Statement

1. Every task MUST run in its own sandbox, either a container or a VM, whose filesystem is limited to the task's workspace.
2. A sandbox's network access MUST be limited to the allowlist declared for the task's kind ([L-0009](L-0009-task-kinds.md)). All other network access MUST be denied.
3. A sandbox MUST NOT hold host credentials or mount host paths outside the workspace.
4. Credentials granted to a task MUST be scoped to what that task needs and MUST expire when the task ends.
5. Granting a task network access or credentials beyond its kind's declared defaults counts as widening access ([L-0006](L-0006-reserved-actions.md)).
6. A task's effective access, including access used through any extension acting on its behalf, MUST NOT exceed its kind's defaults plus any approved grants.

## Rationale

With full autonomy, the factory's safety rests on its containment, not on the model behaving well. A sandbox turns a confused or compromised agent into a contained incident rather than a host compromise. Short-lived credentials scoped to one task mean a leaked token is worth little and soon expires.

Declaring network defaults per task kind places them in the protected core alongside the taxonomy.

## Enforcement

- **In force:** `ci`.
  - Branch protection on `main` requires the `checks` job, which runs the sandbox, gateway and launcher tests (decision 0002 §1, §2 and step 5). They run against images built from the current inputs, and against the pinned images.
  - They check each part of clauses 1 to 3:
    - a sandbox reaches nothing but its gateway;
    - the workspace is its only host mount;
    - its root is read-only, its user is not root, and it has no capabilities;
    - a session holds no host credentials and never sees its task's token;
    - the gateway refuses private and Docker addresses, CONNECT to any port but 443, and mismatched SNI;
    - each read-only endpoint refuses every method but `GET` and `HEAD`;
    - the tool route (decision 0006 §2) adds the task's token itself, forwards none of the sandbox's credentials, holds at most two tool calls at once, and reaches only the control plane's MCP endpoint, which serves a task's tools only for its registered token; an omp task's gateway has no tool route.
  - The approvals channel's tests and the launcher's show that a task's network grows beyond its kind's profile only once an approver has approved it (clause 5, [L-0006](L-0006-reserved-actions.md)).
  - Limit: an agent session run directly on the approver's Mac, outside the launcher, holds the host's credentials. Clauses 1 to 3 hold only for sessions the launcher starts (decision 0002 §7).
  - Limit: `developer.mozilla.org`, `www.w3.org` and `www.npmjs.com` accept writes from anyone who holds a session cookie for them. The approver accepted this for these three hosts (decision 0002 §7).
  - Limit: `raw.githubusercontent.com`, `www.typescriptlang.org` and `tc39.es` also serve any GitHub Pages site the Host header names. The approver accepted this, because the content is static and read-only (decision 0002 §7).
- **Built, not yet in force at runtime:**
  - The launcher (`src/launcher/`) starts each session in its own sandbox behind its own gateway, with the network profile the task's kind declares (clause 2). The model token it gives a task's gateway expires when the task ends (clause 4).
  - For a runtime that takes its tools over MCP, and only for one, the launcher registers the session's tools with its token and has the task's gateway serve the tool route, so the control plane's MCP endpoint serves them only while the task runs (clause 4, decision 0006 §2). No runtime takes its tools that way yet: omp takes them over RPC, so no task's gateway serves the tool route.
  - The workspace is data (decision 0002 §5). A sandbox, not the control plane, fills it from a bundle of the task's base commit, or, for a session after the task's first, such as the orchestrator's `conflict` sessions (decision 0007 §5), of the task's branch head and `main`, which the control plane makes from its own clone (decision 0003 §5). The agent's work leaves only through the `submit_work` tool (`src/changes/`): git in the sandbox bundles it with the workspace's hooks and fsmonitor off, and the control plane fetches the bundle into a bare clone of its own. The latest `main` reaches the workspace, with the task's branch, through the `update_from_main` tool: the control plane bundles them from its own clone, and git in the sandbox fetches the bundle, again with the workspace's hooks and fsmonitor off (decision 0003 §3). A clean catch-up's merge reaches a running session's workspace the same way, as a bundle git in the sandbox fetches (decision 0003 §4).
  - GitHub would fetch an image from any host, outside the task's network profile (clause 2), whenever someone views it. So `submit_work` refuses images and other media in a pull request's title or body, and any commit that makes a Markdown file show one from outside the repository. It doesn't read other markup GitHub renders, such as reStructuredText or AsciiDoc. The approvals channel shows an agent's text only in code blocks, which GitHub renders without fetching anything.
- **Planned:**
  - Every session the factory starts, verifiers included, goes through the launcher (`runtime`).
  - A credential broker issues task-scoped tokens with expiry for everything beyond the model.
