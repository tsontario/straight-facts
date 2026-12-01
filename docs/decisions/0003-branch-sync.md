# 0003: Keeping task branches current with main

- **Status:** accepted when merged.
- **Level:** policy. It extends the submission rules of [decision 0002](0002-containment-runtime.md) §5 and stays within [L-0006](../../laws/L-0006-reserved-actions.md) §1.1: nothing it adds rewrites or deletes history. §2 is built in `submit_work` (`src/changes/submit.ts`), §3 in `update_from_main` (`src/changes/update.ts`), and §4 in `catchUp` (`src/changes/catch-up.ts`), which the orchestrator (`src/orchestrator/orchestrator.ts`) calls for every task with an open pull request once `main`, which it fetches every minute, or the task's branch has moved, as [decision 0007](0007-orchestrator.md) §5 describes. §5 is built in the launcher (`src/launcher/launcher.ts`), which fills every session after a task's first from the task's branch once it has been pushed, and in the orchestrator's `conflict` sessions. §6 is left to the approver: nothing builds it.

## Context

Each task pushes to its own branch, `sf/<task>`, and opens one pull request from it. Several rules already constrain what happens when `main` moves while that pull request is open:

- **The branch only moves forward.**
  - `submit_work` refuses a push that doesn't fast-forward the branch (decision 0002 §5).
  - Decision 0002 also calls for rulesets that block force pushes and deletions on every branch and tag. The approver chose, on 2026-11-29, to let only repository admins bypass them, and to keep force pushes blocked for the factory App.
- **Pull requests merge by squash.** So a task branch's commits never reach `main`; only the pull request's net change does. `main` is a straight line of squash commits.
- **A pull request must contain the latest `main` before it can merge.** The branch protection on `main` requires this.

  It happened with #14: once #13 merged, #14 could merge only after the approver clicked "Update branch". That added a merge commit by the approver to #14's branch.

So whenever `main` moves, every open task pull request is either *behind* (it merges cleanly but must catch up first) or *conflicted*. Step 6a handles neither:

1. **The sandbox can't get the new `main`.** Its workspace was filled once, from a bundle of the task's base, and has no remote.
2. **Commits from `main` fail the checks.** The checks cover every commit since the task's base. Merging `main` in brings other people's commits into that range, and the author check refuses them.
3. **"Update branch" on GitHub blocks the task.**
   - GitHub commits that merge itself, with the approver who clicked as its author and GitHub as its committer, and signs it. So the author and header checks refuse it.
   - It is also missing from the sandbox, so the agent's next submission doesn't fast-forward the branch.
4. **A task can't resume once its session has ended.** The launcher fills a workspace only from a commit on `main`.

Example: tasks A and B both edit lines 10–20 of `src/x.ts`. A merges first. B's pull request now conflicts with `main`, and nothing in 6a lets B resolve it.

## Decision

### 1. Merge, never rebase

A task branch catches up by merging `main` into it.

- The merge is an ordinary push, so the rulesets and the fast-forward rule stay as they are.
- The approver's earlier review stays attached to the commits it reviewed.
- Merge commits on the branch disappear in the squash, so `main` stays a straight line.

### 2. What a submission is judged on

Before every check, `submitWork` fetches `main` and the task's branch, `sf/<task>`. It fetches both itself, from the repository's fixed remote, never from the sandbox, whose `refs/sf/main` the agent controls. Then:

- **The work must still contain the task's base,** as now.
- **The commits judged:** `git rev-list <incoming> ^<main> ^<published>`, where `<published>` is the task branch as fetched. These replace `<base>..<incoming>`.
  - Commits on `main` are not the task's.
  - Commits already on the task branch got there in one of three ways: an earlier submission, which was checked; the control plane, which commits only as the factory bot; or someone with write access on GitHub, such as an approver's "Update branch" or a suggested change accepted in review. The agent can't push to the branch directly.
  - The one gap: anything holding the factory App's credentials can also put commits on the task branch without their being judged. That includes an agent session run directly on the approver's Mac, outside the launcher, through `scripts/as-factory.sh`. It is the known limit of decision 0002 §7, and closes with it.

  Every check of 6a applies to the judged commits: size, author, headers, references and scans. Every judged commit must be the factory bot's, merges included. There is no exemption for any kind of merge: an agent can make a merge that looks clean under any identity it likes. Betterleaks' own `git` scan runs over the judged commits with `--diff-merges=first-parent`, so its rules that match on a file's path alone see files a merge adds.
- **Each judged commit's change:**
  - A commit that isn't a merge: its diff against its parent, or against the empty tree if it has none.
  - A merge: its diff against its parent on `main` if it has one, the newest if it has more than one. Otherwise, its diff against its parent on the task branch. Otherwise, its diff against its first parent.

    That diff is what the merge adds to what was already accepted, including any conflict resolution. Example: an agent that has submitted before merges the new `main` in. Its first parent is on the task branch, and the diff against it would be everything `main` brought in. So the merge is judged against its `main` parent, which shows only the task's own changes and its resolution.

    Each merge's diff is computed on its own, since `git log --diff-merges` can't pick the parent this way.
- **The net change:** the diff from `git merge-base <main> <incoming>` to `<incoming>`.
  - Because `main` is a straight line, that merge base is the newest `main` commit the work contains. Once the branch is up to date, this diff is exactly what the squash will put on `main`.
  - Every path in it must pass the kind's `writes` and the workflow rule, and its patch is scanned.
  - The net change also includes commits on the branch that aren't the task's, such as an approver's edit. If such an edit changes a path outside the kind's `writes`, every later submission is refused. The task is then re-kinded or split ([L-0009](../../laws/L-0009-task-kinds.md) §4).
  - The net change catches what no single commit's change shows. Example: a merge onto an older `main` commit keeps that commit's version of `src/a.ts` while the docs task's own commits touch only `docs/`. The net change shows `src/a.ts`, so a docs task is refused. The same check applies to 6a as it stands, where the net change is the diff from the task's base: #15 adds it.
- **The branch must still fast-forward** from `<published>`.

  When it doesn't because the branch has moved on GitHub, the refusal also hands the branch's head back to the sandbox at `refs/sf/published`, as the lockfile hand-back does. The agent merges it and submits again.

### 3. Delivering `main` to the agent: the `update_from_main` tool

A new host tool, `update_from_main`, takes no arguments. The control plane:

1. checks the halt;
2. fetches `main` and the task branch;
3. bundles what the sandbox lacks of each:
   - **the prerequisites:** the last `main` commit and branch head the control plane delivered to this task, which it records, or the task's base the first time. It checks that each is on `main` or on the task branch, and never takes them from the sandbox;
   - **the refs:** `main` as `refs/sf/main`, and the task branch as `refs/sf/published`;
4. has the sandbox fetch the bundle, with git's hooks and fsmonitor off, as the hand-back does. Nothing is checked out.

The tool's result tells the agent where `main` and the branch now are. If the branch moved, the agent merges `refs/sf/published` first. Then it runs `git merge refs/sf/main`, resolves any conflicts, commits, and calls `submit_work`.

When the branch has fallen behind `main`, `submit_work`'s result points the agent to `update_from_main`.

### 4. Clean catch-ups by the control plane

When `main` moves, the control plane tries a clean catch-up of each open task branch:

1. In its own clone, it runs `git merge-tree --write-tree <branch> <main>`. The merge is clean only if that exits 0; a conflicted merge still writes a tree, with conflict markers in it.
2. If it is clean, the control plane commits the merge as the factory bot. Before pushing, it runs the `writes` and workflow checks on the merge's net change: a clean merge follows renames, so a task's edit to a file `main` moved lands at the new path, which the kind may not write. If those checks pass, it checks the halt, pushes the branch (a fast-forward), and records `change.synced`. If they fail, it treats the branch as conflicted.
3. If the task's session is running, it hands the merge back to the sandbox, as it does a lockfile rewrite.

If the merge isn't clean, it records `change.conflicted`, and the conflict goes to an agent (§5).

A task's catch-ups and submissions run one at a time, in the same queue. A catch-up landing between a submission's fast-forward check and its push would make that push fail.

The control plane learns that `main` has moved when it fetches `main` for a submission. Watching for it in between belongs to the orchestrator.

### 5. Resuming a task

The launcher can start a session for a task whose branch already exists. In that case it fills the workspace from the branch's head as fetched from `sf/<task>` on the fixed remote, not from the base. The head must still contain the task's base. It also delivers `main` to `refs/sf/main`.

The task's base doesn't change, and every other rule of decision 0002 applies. This is how a conflict found after a session has ended gets resolved, and how a task answers review comments later.

### 6. When a conflict can't be resolved

Starting the task again, from the current `main` on a new task branch and pull request, stays available as a last resort. It loses the review history, so it isn't the normal path.

## Alternatives

| Option | Why not |
|---|---|
| Rebase task branches and force-push them | The approver kept force pushes blocked (2026-11-29). L-0006 §1.1 reserves rewriting history others may have fetched, and a reviewed pull request has been fetched. Decision 0002 requires non-fast-forward pushes to be refused. And a force-pushing bug could overwrite any branch the App can write to. |
| Exempt merges whose tree is the clean merge of their parents from the author check | An agent can make such a merge under any identity, and a noreply address passes the personal-data scan. Judging only commits not yet on `main` or the task branch makes the exemption unnecessary. |
| Restart every stale task from the new `main` | Works today, but every catch-up becomes a new pull request and a new review. Kept as the last resort (§6). |
| Drop the "up to date" requirement on `main` | Fewer catch-ups, but a pull request could merge after its checks ran against an older `main`, and `main` could break. |

## Build order

These follow step 6b of decision 0002. The net-change check of §2, measured from the task's base, already applies to 6a as it stands, through #15.

1. **Judging submissions relative to `main` and the task branch** (§2). Tests:
   - a branch with `main` merged in passes, and the commits from `main` aren't judged;
   - a GitHub "Update branch" merge already on the task branch is accepted;
   - a merge the agent made under someone else's identity is refused, however clean it is;
   - a resolution that changes a path outside the kind's `writes` is refused;
   - a merge onto an older `main` commit that restores a file outside `writes` is refused;
   - a secret added while resolving a merge is found;
   - when the branch has moved on GitHub, the refusal hands its head back.
2. **`update_from_main`** (§3). Tests:
   - an end-to-end session merges the delivered `main` and submits;
   - nothing of the workspace's git runs on the host;
   - the bundle's prerequisites come from the control plane's own record, never from the sandbox.
3. **Clean catch-ups** (§4). Tests:
   - a clean catch-up is pushed and handed back;
   - a conflicted branch is recorded and left alone;
   - a halt stops a catch-up;
   - a catch-up waits for a submission in progress.
4. **With the orchestrator:** resuming tasks (§5), and noticing when `main` moves.
