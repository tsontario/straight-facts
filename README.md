# straight-facts

An autonomous software factory built on omp. Its aims and its limits are set by the [Constitution](CONSTITUTION.md) and the [laws](laws/README.md).

## Before your first commit

Secrets and personal data must never be committed ([L-0038](laws/L-0038-nothing-sensitive-committed.md)). Once per clone, install the pinned scanner and enable the pre-commit hook:

```sh
scripts/install-betterleaks.sh        # installs to ~/.local/bin
git config core.hooksPath .githooks
```

CI runs the same scan over the full history on every push and pull request.

## How changes land

Every change reaches `main` through a pull request that passes `secret-scan` and is approved by an approver ([L-0039](laws/L-0039-merge-authority.md)). Changes to the protected core, listed in [`.github/CODEOWNERS`](.github/CODEOWNERS), always need that approval. Agents open and merge pull requests as the factory's GitHub App, never as a person:

```sh
scripts/as-factory.sh git push -u origin my-branch
scripts/as-factory.sh gh pr create --fill
```

## Running tasks

The orchestrator runs every recorded task through the containment, with a real model. An approver starts it in a terminal, where it asks for the keychain's password, and records tasks from another:

```sh
bun src/orchestrator/cli.ts start                                # runs until Ctrl-C; also runs the approvals channel
bun src/orchestrator/cli.ts record task.toml --by @your-handle --follow  # records the task, follows it, prints the outcome
```

The task file states the task's id, lane, kind, base, model, deadline minutes, budget, acceptance criteria and instructions; [`src/orchestrator/task-file.ts`](src/orchestrator/task-file.ts) describes its format and how large a budget one model call needs, and [`src/orchestrator/record.ts`](src/orchestrator/record.ts) what `record` refuses. `--follow` says when each of the task's sessions starts and ends, and once the task has submitted or closed, prints the outcome, the pull request, the task's spend and its refusals; the event log records each step. Ctrl-C in the orchestrator's terminal stops it starting sessions and waits for the running ones; a second Ctrl-C stops them.

The commands an operator runs, and where the factory keeps its state, are in [docs/operations.md](docs/operations.md).
