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

## Running a task by hand

Until the orchestrator exists, an approver runs one recorded task at a time through the containment, with a real model:

```sh
bun src/approvals/cli.ts watch                       # in another terminal: the approvals channel
bun src/launcher/run.ts task.toml --by @your-handle  # records the task, runs it, prints the outcome
```

The task file states the task's id, lane, kind, base, model, deadline, budget, acceptance criteria and instructions; [`src/orchestrator/task-file.ts`](src/orchestrator/task-file.ts) describes its format and how large a budget one model call needs, and [`src/orchestrator/record.ts`](src/orchestrator/record.ts) what the command refuses. The command checks the task first; only then does the model proxy start and ask for the keychain's password. It prints the outcome, the pull request, the task's spend and its refusals; the event log records the run. Ctrl-C stops the task's session and records the run as interrupted; a second Ctrl-C exits at once.

The commands an operator runs, and where the factory keeps its state, are in [docs/operations.md](docs/operations.md).
