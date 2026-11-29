# 0003: Keeping task branches current with main

- **Status:** accepted when merged.
- **Level:** policy. It extends the submission rules of [decision 0002](0002-containment-runtime.md) §5 and stays within [L-0006](../../laws/L-0006-reserved-actions.md) §1.1: nothing it adds rewrites or deletes history. Nothing described here exists yet.

## Context

Each task pushes to its own branch, `sf/<task>`, and opens one pull request from it. Several rules already constrain what happens when `main` moves while that pull request is open:

- **The branch only moves forward.** `submit_work` refuses a push that doesn't fast-forward the branch (decision 0002 §5). Decision 0002 also calls for rulesets that block force pushes and deletions on every branch and tag. The approver chose, on 2026-11-29, to let only repository admins bypass them, and to keep force pushes blocked for the factory App.
- **Pull requests merge by squash**, so the commits on a task branch never reach `main`; only the pull request's net change does.
- **Branch protection on `main` is strict.** A pull request must contain the latest `main` before it can merge.

So whenever `main` moves, every open task pull request is either *behind* (it merges cleanly but must catch up first) or *conflicted*. Step 6a doesn't handle either case:

1. **The sandbox can't get the new `main`.** Its workspace was filled once, from a bundle of the task's base, and has no remote.
2. **Commits from `main` would fail the checks.** The checks cover every commit since the task's base. Merging `main` in would bring other people's commits into that range, so the author check would refuse them. Judging the merge by its diff against its first parent would also count `main`'s changes as the task's.
3. **Clicking "Update branch" on GitHub would strand the agent.** GitHub's merge commit isn't in the sandbox, so the agent's next submission would not fast-forward the branch.
4. **A task can't resume once its session has ended.** The launcher fills a workspace only from a commit on `main`.

Example: tasks A and B both edit lines 10–20 of `src/x.ts`. A merges first. B's pull request now conflicts with `main`, and nothing in 6a lets B resolve it.

## Decision

### 1. Merge, never rebase

A task branch catches up by merging `main` into it.

- The merge is an ordinary push, so the rulesets and the fast-forward rule stay as they are.
- Your earlier review stays attached to the commits you reviewed.
- Merge commits on the branch disappear in the squash, so `main` stays linear.

### 2. Checks are relative to `main`

`submitWork` fetches `main` before every check. Then:

- **The work must still contain the task's base,** as now.
- **The commits judged are those not on `main`:** `git rev-list <incoming> ^main`, replacing `<base>..<incoming>`. The size limits, the author and header checks, the reference check and the scans apply to these commits only. Commits already on `main` are not the task's.
- **What each commit changes:**
  - Usually, its diff against its first parent.
  - A merge with a parent on `main` is judged by its diff against that parent. That diff is everything the branch has that `main` lacks, including the agent's conflict resolution, and every path in it must pass the kind's `writes`.

  Example: suppose a resolution quietly reverts part of `main`'s change to `docs/guide.md`, a file the task never touched. That file differs from `main` in the merge, so a `src/**`-only kind is refused.
- **Clean merges are exempt from the author check.** A merge counts as clean when it has exactly two parents, one of them on `main`, and its tree is exactly what `git merge-tree --write-tree` gives for those parents. It adds nothing that isn't already on the branch or on `main`.

  That exemption covers the control plane's own catch-ups (§4) and GitHub's "Update branch" merges alike. A merge in which the agent resolved conflicts is not clean, so it must be the factory bot's, like any other agent commit.

### 3. Delivering `main` to the agent: the `update_from_main` tool

A new host tool, `update_from_main`, takes no arguments. The control plane:

1. checks the halt;
2. fetches `main`;
3. bundles the commits the sandbox lacks, using the sandbox's newest `main` commit (or the task's base) as the bundle's prerequisite;
4. has the sandbox fetch the bundle to `refs/sf/main`, with git's hooks and fsmonitor off, as the hand-back does.

Nothing is checked out. The tool's result tells the agent where `main` now is and how far it is ahead, and to `git merge refs/sf/main`, resolve any conflicts, commit, and then call `submit_work`.

When the branch has fallen behind `main`, `submit_work`'s refusal points the agent to `update_from_main`.

### 4. Clean catch-ups by the control plane

When `main` moves, the control plane tries a clean catch-up of each open task branch:

1. In its own clone, `git merge-tree --write-tree <branch> main`.
2. If that is clean, it commits the merge as the factory bot, checks the halt, pushes the branch (a fast-forward), and records `change.synced`.
3. If the task's session is running, it hands the merge back to the sandbox, as it does a lockfile rewrite.

If the merge isn't clean, it records `change.conflicted`, and the conflict goes to an agent (§5).

The control plane learns that `main` has moved when it fetches `main` for a submission. Watching for it in between belongs to the orchestrator.

### 5. Resuming a task

The launcher can start a session for a task whose branch already exists. In that case it fills the workspace from the branch's head on the remote, not from the base, and also delivers `main` to `refs/sf/main`.

The task's base doesn't change, and every other rule of decision 0002 applies. This is how a conflict found after a session has ended gets resolved, and how a task answers review comments later.

### 6. When a conflict can't be resolved

Starting the task again, from the current `main` on a new task branch and pull request, stays available as a last resort. It loses the review history, so it isn't the normal path.

## Alternatives

| Option | Why not |
|---|---|
| Rebase task branches and force-push them | The approver kept force pushes blocked (2026-11-29). L-0006 §1.1 reserves rewriting history others may have fetched, and a reviewed pull request has been fetched. Decision 0002 requires non-fast-forward pushes to be refused. And a force-pushing bug could overwrite any branch the App can write to. |
| Restart every stale task from the new `main` | Works today, but every catch-up becomes a new pull request and a new review. Kept as the last resort (§6). |
| Drop the "up to date" requirement on `main` | Fewer catch-ups, but a pull request could merge after its checks ran against an older `main`, and `main` could break. |

## Build order

These follow step 6b of decision 0002:

1. **Checks relative to `main`** (§2). Tests:
   - a branch with `main` merged in passes;
   - commits from `main` aren't judged as the task's;
   - a resolution that changes a path outside the kind's `writes` is refused;
   - a secret added while resolving a merge is found;
   - a GitHub "Update branch" merge is accepted as clean, but a merge whose tree differs from the clean result is not.
2. **`update_from_main`** (§3). Tests: an end-to-end session merges a delivered `main` and submits; nothing of the workspace's git runs on the host.
3. **Clean catch-ups** (§4). Tests:
   - a clean catch-up is pushed and handed back;
   - a conflicted branch is recorded and left alone;
   - a halt stops a catch-up.
4. **With the orchestrator:** resuming tasks (§5), and noticing when `main` moves.
