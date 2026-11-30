# Operations

The commands a person runs to operate the factory. Each section gives the command's usage as its source states it. The source is the authority; read it for the details this page leaves out.

## Where state lives

The control plane keeps its state on the host, outside every sandbox and workspace ([L-0005](../laws/L-0005-halt.md)), in the state directory: `$XDG_STATE_HOME/straight-facts`, which is `~/.local/state/straight-facts` when `XDG_STATE_HOME` is unset. Set `STRAIGHT_FACTS_STATE` to use another directory. It is defined in [`src/control-plane/state.ts`](../src/control-plane/state.ts).

In it:

- `events.sqlite`: the event log.
- `halt/`: the halt file's directory.
- `approvals-cursor.json`: where the approvals channel last read comments up to.
- `runs/<task id>.lock`: held by a running task; see [Running a task by hand](#running-a-task-by-hand).

Every command below reads the same directory, so set the same `STRAIGHT_FACTS_STATE` for all of them.

## Halt

[`src/halt/cli.ts`](../src/halt/cli.ts)

```sh
bun src/halt/cli.ts <scope> --by @handle [--reason "text"]
bun src/halt/cli.ts lift <scope> --by @handle
bun src/halt/cli.ts status
```

A scope is `factory`, `lane:<id>` or `repo:<owner>/<name>`. Raising a halt stops the containers in that scope; `status` shows what is halted. An approver lifts a halt by replying `/lift` on its approvals issue; `lift` here is the fallback for when GitHub can't be reached, and it trusts the handle it is given.

Serves [L-0005](../laws/L-0005-halt.md) and [decision 0002 §4](decisions/0002-containment-runtime.md#4-halt-l-0005).

## Approvals channel

[`src/approvals/cli.ts`](../src/approvals/cli.ts)

```sh
bun src/approvals/cli.ts sync
bun src/approvals/cli.ts watch [--every seconds]
```

`sync` makes one pass; `watch` makes a pass every `--every` seconds (default 30, at least 5). A pass posts pending interruptions and in-force halts as issues, then records the approvers' replies and lifts the halts they lift. Run one watcher only: two would post a pending interruption twice.

Serves [L-0006](../laws/L-0006-reserved-actions.md) and [decision 0002 §5](decisions/0002-containment-runtime.md#5-changes-pushes-and-reserved-actions-l-0006-l-0024-l-0031).

## Running a task by hand

[`src/launcher/run.ts`](../src/launcher/run.ts)

```sh
bun src/launcher/run.ts <task file> --by @handle
```

Runs one recorded task through the containment with a real model, and prints the outcome, the pull request, the task's spend and its refusals. Run the approvals channel alongside it. The task file's format, what the command refuses, and how large a budget one model call needs are described in the source's header comment. The command holds `runs/<task id>.lock` in the state directory until it exits; a lock left by a run that no longer goes can be removed.

Serves [lane-0002](../lanes/0002-orchestration.md) (success criterion 1) and [L-0019](../laws/L-0019-acceptance-criteria.md), which requires the task's acceptance criteria.

## Images

[`src/images/images.ts`](../src/images/images.ts)

```sh
bun src/images/images.ts unpublished | push <sandbox|gateway> <amd64|arm64> | publish-index <sandbox|gateway> | verify-pins [base-checkout] | rescan <report.json>
```

Builds, publishes, verifies and rescans the factory's sandbox and gateway images, which are pinned in `images/images.toml`. These subcommands are run by the publishing and rescan workflows and by CI, not by hand in ordinary operation.

Serves [L-0028](../laws/L-0028-dependencies.md) and [decision 0002 §6](decisions/0002-containment-runtime.md#6-images-l-0028).
