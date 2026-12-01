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

`factctl halt` (below) raises a halt and shows the halts in force with the same arguments, through the same code. It does not lift one, so `lift` is only here.

## factctl

Source: `src/factctl/factctl.ts`; the read model it prints is in `src/read-model/`. Serves [decision 0005](decisions/0005-console.md), [L-0032](../laws/L-0032-reporting.md) §1 and [lane-0003](../lanes/0003-console.md).

```
usage: bun src/factctl/factctl.ts <command> [--json]
  floor [--at <event>]
  lane <lane id> [--at <event>]
  task <task id> [--at <event>]
  desk [--at <event>]
  ledger [--type <type>] [--task <task id>] [--lane <lane id>] [--limit <n>] [--at <event>]
  rules
  halt status [--at <event>]
  halt <factory|lane:<id>|repo:<owner>/<name>> --by @handle [--reason text]
  console [--port <n>]  (serves the rooms at http://127.0.0.1:<n>/; default 7151)
```

Prints one room of the status surface. `floor` shows every lane with its lamp, budget, wall-clock window, tasks and their stations, and the factory's halts, budget and supervision under [L-0037](../laws/L-0037-bootstrap-supervision.md); `lane` and `task` show one lane or one task; `desk` what waits on the approver; `ledger` the event log, filtered, with the result of verifying its hash chain; `rules` every law with its enforcement state, the amendments and the decisions; `halt status` the halts in force and the sessions a halt would stop. A fact the event log or the checkout doesn't hold is printed as `not recorded`.

`--json` prints the projection itself, the same JSON the console shows. `--at <event>` shows the factory as of that event, with times such as days left computed for that event's time; charters and laws are always read as they are in the checkout. `rules` reads only the checkout.

It reads the event log in the state directory through a read-only connection, and never creates it: with no log there, a room that reads it says so and exits 1. A room whose log fails verification prints the break and exits 1. A usage error exits 2.

`factctl halt <scope>` raises a halt as the halt command does: the halt is recorded as `halt.raised`, the halt file is rewritten and the scope's containers are killed, and it prints how many it stopped. It takes only an approver's roster handle, and refuses `control-plane`. Like the halt command, it reads only the roster to do so, so a charter, budget file or other part of the checkout that fails to load doesn't keep a halt from being raised. It never lifts a halt: `factctl halt lift` is refused and writes nothing ([decision 0005](decisions/0005-console.md) §3). Nothing else it does writes.

### The console

Source: `src/console/server.ts` (the server and its guards), `src/console/html.ts` (escaping) and `src/console/render.ts` (the pages). Serves [decision 0005](decisions/0005-console.md) §3 and §4, and [lane-0003](../lanes/0003-console.md) criteria 4 and 5.

`factctl console` serves the same rooms as pages, and runs until it is stopped: open the address it prints in a browser. A port outside 1 to 65535 is a usage error; a port in use is reported, and the command exits 1. Each page draws a projection of the read model and computes no figure of its own. `/api/<room>.json` returns the JSON `factctl <room> --json` prints, for `floor`, `desk`, `halt`, `rules`, `ledger` (with the ledger's filters as query parameters), `lane/<id>` and `task/<id>`. Every room takes `?at=<event>`. The Floor and the Desk reload every 10 seconds; no other room does, and no replay does.

- It listens on 127.0.0.1 only, and refuses any request whose `Host` is not exactly `127.0.0.1:<port>`, so open it at that address, not at `localhost`.
- It answers GET, and POST to `/stop` only. A halt is accepted only from its own Stop page: the `Origin` must be its own, and the form must carry the token the server made when it started. A raised halt is answered with a redirect to the Stop page, which shows it, so reloading the page sends nothing again.
- Its pages run no script and load nothing but its own stylesheet and icon. No link, form, image or stylesheet reference on any page names another host: each is a path on the console, and the content security policy refuses loads from anywhere else. Approval issues and pull requests are named by number ("approvals issue #41", "pull request #7"), not linked. Recorded text is shown as recorded, escaped, so an address in it appears as text, never as a link.
- A log or checkout that exists but can't be read is shown as a fault, with the reason, and never as "no event log".
- The Stop page raises a halt through the same code as `factctl halt`. It reads only the roster and the log to do so, so a charter or budget file that fails to load doesn't keep a halt from being raised. A halt is recorded in the log, so while the log can't be written no halt can be raised, here or with `bun src/halt/cli.ts`; the page then says so and why. It does not lift a halt. It holds no credential.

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
