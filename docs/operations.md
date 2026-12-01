# Operating the factory

The commands a person runs to operate the factory. Each section gives the command's usage as the command prints it, and what it is for. For the rest of a command's behaviour, read the source file the section names.

## Where state lives

The control plane keeps its state on the host, outside every sandbox and workspace, so no agent can write it ([L-0005](../laws/L-0005-halt.md)). The state directory defaults to `$XDG_STATE_HOME/straight-facts`; set `STRAIGHT_FACTS_STATE` to use another directory (`src/control-plane/state.ts`).

In it, the event log is `events.sqlite` and the halt file's directory is `halt/`. `openEventLog` creates the state directory, private to its user, if it is missing.

## Halt

Source: `src/halt/cli.ts`. Serves [L-0005](../laws/L-0005-halt.md) and [decision 0002](decisions/0002-containment-runtime.md) §4.

```
usage: bun src/halt/cli.ts <factory|lane:<id>|repo:<owner>/<name>> --by @handle [--reason text] | lift <scope> --by @handle | status
```

Raises a halt on a scope, lifts one, or shows the halts in force. A scope is `factory`, `lane:<id>` or `repo:<owner>/<name>`. Raising prints how many containers it stopped; `status` prints `no halt in force` or the halted scopes. The name `control-plane` is reserved, so raise a halt as yourself.

An approver lifts a halt by replying `/lift` on its approvals issue, where GitHub says who replied. `lift` here is the fallback for when GitHub can't be reached: it trusts the handle it is given, so anything that can run it on this machine can lift a halt ([decision 0002](decisions/0002-containment-runtime.md) §7).

## Approvals channel

Source: `src/approvals/cli.ts`. Serves [decision 0002](decisions/0002-containment-runtime.md) §5 and [L-0006](../laws/L-0006-reserved-actions.md).

```
usage: bun src/approvals/cli.ts sync | watch [--every seconds]
```

A pass delivers pending interruptions and in-force halts as issues, then records the approvers' replies and lifts the halts they lift. `sync` makes one pass; `watch` makes a pass every `--every` seconds (default 30; a whole number, at least 5).

Run one watcher: two would each deliver a pending interruption before either recorded it, and post it twice. Where the last pass read comments up to is kept in `approvals-cursor.json` in the state directory. If a pass fails with one issue it goes on with the others, and `sync` then exits 1. The roster is read on each pass.

## Recording a task

Source: `src/orchestrator/cli.ts`. Serves [decision 0007](decisions/0007-orchestrator.md) §2, [L-0008](../laws/L-0008-lane-charter.md), [L-0009](../laws/L-0009-task-kinds.md), [L-0019](../laws/L-0019-acceptance-criteria.md) and [L-0027](../laws/L-0027-budgets.md).

```
usage: bun src/orchestrator/cli.ts record <task file> --by @handle
```

An approver records a task: the command checks the task file and, if the task passes, appends `task.recorded` to the event log under the approver's handle, prints the task's lane, kind and resolved base, and exits. `src/orchestrator/task-file.ts` describes the task file's TOML format and how large a budget one model call needs; `src/orchestrator/record.ts` lists the codes with which a task is refused, in the order they are checked. A refused task is recorded only as `task.refused`, with its code, and the command exits 1; a malformed file, or a handle not on the roster, records nothing. It starts no model proxy and reads no keychain. It fetches `main` into the control plane's clone of the repository, `clones/<owner>/<name>.git` in the state directory. Fetches into a clone wait for one another, by the lock file `sf-fetch.lock` in it; a fetch that waits two minutes fails, naming the file, which can be removed if no fetch is going.

Nothing runs a recorded task yet: the orchestrator that starts its sessions is decision 0007's step 2. A task recorded with this command can't then be run with the hand-run command below, which records the task itself and refuses an id already recorded.

## Running a task by hand

Source: `src/launcher/run.ts`. Serves [lane-0002](../lanes/0002-orchestration.md)'s first success criterion and [L-0019](../laws/L-0019-acceptance-criteria.md).

```
usage: bun src/launcher/run.ts <task file> --by @handle
```

A person runs one recorded task, with a real model, through the containment. The task file is the one `record` takes, described in `src/orchestrator/task-file.ts`; the command refuses a task with the same checks and codes as `record`.

The command checks the task before it starts the model proxy, so a refused task never asks for the keychain's password. It prints the outcome, the pull request, the task's spend and its refusals. Run `bun src/approvals/cli.ts watch` alongside; this command doesn't run it.

The command holds the machine-wide lock `runs/active.lock` in the state directory, with its process id and task id, until it exits, so one run at a time goes on a machine, whatever its task. A second run command stops with an error naming the task of the first and the lock file. Each run's model proxy reads spend from the event log once, when it starts, so two runs at once could together exceed a lane's or the factory's budget (L-0027); the lock stays until the orchestrator runs every task under one proxy. A lock left behind by a run that no longer goes is removed by hand. SIGINT or SIGTERM stops the task's session and records the run as interrupted; a second signal exits at once.

## Images

Source: `src/images/images.ts`. Serves [L-0028](../laws/L-0028-dependencies.md) and [decision 0002](decisions/0002-containment-runtime.md) §6.

```
usage: bun src/images/images.ts unpublished | push <sandbox|gateway> <amd64|arm64> | publish-index <sandbox|gateway> | verify-pins [base-checkout] | rescan <report.json>
```

Builds, publishes and checks the factory's two images, the sandbox and the gateway, from the pins in `images/images.toml`. The source says where each subcommand runs:

- `unpublished`, `push` and `publish-index` run in the publishing workflow on main (`.github/workflows/images.yml`).
- `verify-pins` runs in CI. It checks each pin's attestation, that its commit is on main, and whether it was built from the current inputs.
- `rescan` runs in the scheduled rescan (`.github/workflows/rescan.yml`). It scans each pinned image and reports the pin's age; the report is written to the file named on the command line.
