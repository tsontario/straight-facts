# Operating the factory

The commands a person runs to operate the factory. Each section gives the command's usage as the command prints it, and what it is for. For the rest of a command's behaviour, read the source file the section names.

## Where state lives

The control plane keeps its state on the host, outside every sandbox and workspace, so no agent can write it ([L-0005](../laws/L-0005-halt.md)). The state directory defaults to `$XDG_STATE_HOME/straight-facts`; set `STRAIGHT_FACTS_STATE` to use another directory (`src/control-plane/state.ts`).

In it, the event log is `events.sqlite` and the halt file's directory is `halt/`. `openEventLog` creates the state directory, private to its user, if it is missing. It also holds the orchestrator's lock, `orchestrator.lock`; the approvals cursor, `approvals-cursor.json`; the control plane's clones, under `clones/`; and the sessions' workspaces, under `workspaces/`.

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
  home [--at <event>]
  flow [--at <event>]
  lane <lane id> [--at <event>]
  task <task id> [--at <event>]
  ledger [--type <type>] [--task <task id>] [--lane <lane id>] [--limit <n>] [--at <event>]
  rules
  halt status [--at <event>]
  halt <factory|lane:<id>|repo:<owner>/<name>> --by @handle [--reason text]
  console [--port <n>]  (serves the rooms at http://127.0.0.1:<n>/; default 7151)
```

Prints one room of the status surface. `home` is the briefing ([decision 0008](decisions/0008-console-briefing.md) §1): how many things need the approver, then each of them (a verified pull request awaiting review, an open approval request, a halt in force, an interruption a recorded fact shows unanswered, a task held for a budget, an open lane whose criteria are all built, a budget spent, a window closed or not given, a broken hash chain); the tasks working, at their checks or being verified, with how long each has been there; the queued and held tasks; the ten newest notable events, as sentences; one line per open lane, with its criteria built of the total, those still open, its recorded spend and days left; and, apart, the closed lanes, merged work linked to no criterion, interruptions nothing answers, granted requests not yet carried out, and the count of interruptions. `flow` shows every lane with its lamp, budget, wall-clock window, tasks and their stations, and the factory's halts, budget and supervision under [L-0037](../laws/L-0037-bootstrap-supervision.md); `lane` shows one lane: its charter, each success criterion with its status and the work linked to it (below), its lamp, budget, window and tasks; `task` one task; `ledger` the event log, filtered, with the result of verifying its hash chain; `rules` every law with its enforcement state, the amendments and the decisions; `halt status` the halts in force and the sessions a halt would stop. A fact the event log or the checkout doesn't hold is printed as `not recorded`.

A criterion's status is worked out from the work linked to it ([decision 0005](decisions/0005-console.md) §6): `not started` with none, `in progress` once a merged pull request or a task is linked, and `built` once every decision step it cites has a merged pull request that builds it. A criterion cites steps in a sentence of its own, `Built by [decision 0007](…) steps 1 and 2.`; without one, each decision it links is cited whole, and a link to a section (`§`) cites nothing. Neither surface shows `met`: the approver attests that, by closing the lane; `home` asks for it once every criterion of an open lane is built. A pull request is linked by the `Serves: <lane> #<n>` and `Builds: decision NNNN step N` lines at the end of its body, which the squash merge keeps in `main`'s history; the read model reads them from the checkout's `main` with git, never from GitHub, and `home` lists merged pull requests linked to nothing and links that name nothing. Titles link work as `decision NNNN step N` and `lane-NNNN, criterion N` only up to the commit `title_links_before` in `lanes/carried.toml` names. If git can't read the history, only the history is "not recorded", with the reason listed. A task is linked by its file's `serves`; a task recorded before `serves` shows its serves as "not recorded", apart from upkeep. A verified task's pull request leaves `home` once the log records its merge, or once `main`'s history holds its squash commit, whichever is first; such a task is not shown as moving either.

`--json` prints the projection itself, the same JSON the console shows. `--at <event>` shows the factory as of that event, with times such as days left computed for that event's time; charters, laws, decisions and `main`'s history are always read as they are in the checkout now, and both surfaces say so. `rules` reads only the checkout.

It reads the event log in the state directory through a read-only connection, and never creates it: with no log there, a room that reads it says so and exits 1. A room whose log fails verification prints the break and exits 1. A usage error exits 2.

`factctl halt <scope>` raises a halt as the halt command does: the halt is recorded as `halt.raised`, the halt file is rewritten and the scope's containers are killed, and it prints how many it stopped. It takes only an approver's roster handle, and refuses `control-plane`. Like the halt command, it reads only the roster to do so, so a charter, budget file or other part of the checkout that fails to load doesn't keep a halt from being raised. It never lifts a halt: `factctl halt lift` is refused and writes nothing ([decision 0005](decisions/0005-console.md) §3). Nothing else it does writes.

### The console

Source: `src/console/server.ts` (the server and its guards), `src/console/html.ts` (escaping) and `src/console/render.ts` (the pages). Serves [decision 0005](decisions/0005-console.md) §3 and §4, and [lane-0003](../lanes/0003-console.md) criteria 4 and 5.

`factctl console` serves the same rooms as pages, and runs until it is stopped: open the address it prints in a browser. A port outside 1 to 65535 is a usage error; a port in use is reported, and the command exits 1. Each page draws a projection of the read model and computes no figure of its own. `/` is Home and `/flow` the Flow; `/desk` and `/vision`, the rooms Home replaced, redirect to `/`. `/api/<room>.json` returns the JSON `factctl <room> --json` prints, for `home`, `flow`, `halt`, `rules`, `ledger` (with the ledger's filters as query parameters), `lane/<id>` and `task/<id>`. Every room takes `?at=<event>`. Home and the Flow reload every 10 seconds; no other room does, and no replay does. The header's lamp, the page title and the icon are blue ("Needs you") exactly when Home lists something that needs the approver, unless something stops work, which is red. A charter is drawn from its Markdown: paragraphs, lists, bold and inline code; anything else, HTML included, shows as text, and a link shows its text only.

- It listens on 127.0.0.1 only, and refuses any request whose `Host` is not exactly `127.0.0.1:<port>`, so open it at that address, not at `localhost`.
- It answers GET, and POST to `/stop` only. A halt is accepted only from its own Stop page: the `Origin` must be its own, and the form must carry the token the server made when it started. A raised halt is answered with a redirect to the Stop page, which shows it, so reloading the page sends nothing again.
- Its pages run no script and load nothing but its own stylesheet and icon. No link, form, image or stylesheet reference on any page names another host: each is a path on the console, and the content security policy refuses loads from anywhere else. Approval issues and pull requests are named by number ("approvals issue #41", "pull request #7"), not linked. Recorded text is shown as recorded, escaped, so an address in it appears as text, never as a link.
- A log or checkout that exists but can't be read is shown as a fault, with the reason, and never as "no event log": it is the one thing that needs the approver, and the lamp is blue.
- The Stop page raises a halt through the same code as `factctl halt`. It reads only the roster and the log to do so, so a charter or budget file that fails to load doesn't keep a halt from being raised. A halt is recorded in the log, so while the log can't be written no halt can be raised, here or with `bun src/halt/cli.ts`; the page then says so and why. It does not lift a halt. It holds no credential.

## Approvals channel

Source: `src/approvals/cli.ts`. Serves [decision 0002](decisions/0002-containment-runtime.md) §5 and [L-0006](../laws/L-0006-reserved-actions.md).

```
usage: bun src/approvals/cli.ts sync | watch [--every seconds]
```

A pass delivers pending interruptions and in-force halts as issues, then records the approvers' replies and lifts the halts they lift. `sync` makes one pass; `watch` makes a pass every `--every` seconds (default 30; a whole number, at least 5).

The orchestrator makes the same pass every 30 seconds, so `watch` refuses to start, and a watcher started earlier stops before its next pass, exiting 1, while an orchestrator holds its lock. Run one watcher, and none beside the orchestrator: two would each deliver a pending interruption before either recorded it, and post it twice. Where the last pass read comments up to is kept in `approvals-cursor.json` in the state directory. If a pass fails with one issue it goes on with the others, and `sync` then exits 1. The roster is read on each pass.

## The orchestrator

Source: `src/orchestrator/cli.ts` and `src/orchestrator/orchestrator.ts`. Serves [decision 0007](decisions/0007-orchestrator.md) §1, §3, §4 and §6, [L-0005](../laws/L-0005-halt.md), [L-0008](../laws/L-0008-lane-charter.md), [L-0009](../laws/L-0009-task-kinds.md), [L-0019](../laws/L-0019-acceptance-criteria.md), [L-0020](../laws/L-0020-independent-verification.md) and [L-0027](../laws/L-0027-budgets.md).

```
usage: bun src/orchestrator/cli.ts start
```

The one process that starts sessions. An approver starts it in a terminal and leaves it running. It takes the lock `orchestrator.lock` in the state directory, and refuses to start while another orchestrator holds it; a lock left by one that no longer runs is taken over. If it refuses though no orchestrator runs, another process has taken the old one's process id: remove the lock file. It reads the roster, taxonomy, charters, factory budget, price policy, images file, `policy/orchestrator.toml` and `tasks/verifier.toml` from this checkout, so a change to any of them takes effect when it is restarted. It starts the one model proxy, which asks for the keychain's password, and asks Anthropic whether the key is accepted for each model in the price policy, stopping if it isn't.

At start, before anything else, it finishes each session a crashed orchestrator left running: it removes the task's containers and networks, records the session ended `lost`, charging its minutes only up to its last model call or tool use, and queues the task again. A verification it finds running is ended `lost` the same way, with its run sandboxes, whose containers and networks are found by their ids' prefix, `<task>--v<n>--r`, recorded or not, and started again. Then it runs the approvals pass every 30 seconds, and looks at the queue every 10 seconds and whenever a session ends. It starts the oldest queued task of the highest-priority lane with room: at most 3 sessions at a time, verifier sessions included, 2 in one lane (`policy/orchestrator.toml`). A task waits, recorded as held, while a halt covers it, or while its unspent budget doesn't fit what remains of its lane's or the factory's budget after the running sessions' unspent budgets; the first budget hold of a lane, or of the factory, is delivered as an approvals issue. While a task waits to start, it reads the latest rescan report at most once a minute; while the report doesn't clear the images, or can't be read, it starts no session, and tasks stay queued. A flagged image is delivered as an approvals issue once per hold: once the images are cleared (`images.cleared`), the next hold is delivered again. A report that can't be read, because GitHub can't be reached or refuses the App's token, is delivered as an issue of its own only once it has lasted 10 minutes. A task closes, not done, when its lane's or the factory's window has closed, a running session included, or when its sessions have used its deadline minutes. A session that failed to launch, or whose runtime exited by itself, is retried a minute after it ended, then five minutes after a second failure, in a workspace filled from the task's branch; the task closes at its third. Any end of a session but a submission closes the task, not done, with the session's reason.

A session that submits leaves its task to its gates and its verification (decision 0007 §4). The orchestrator reads the conclusions of GitHub Actions' check runs on the branch's head for each `ci` gate (`secret-scan`, `checks`), every 30 seconds for up to an hour, as the factory's App with a token for "Checks" read only; a gate still unconcluded after the hour is `timed_out`, and so is the gate list itself, `gate-list`, if the gates can't be worked out within it. Once every one has passed, it starts a verifier session, `<task>--v<n>`, on the first model in `tasks/verifier.toml` that differs from the doer's, with that file's instructions, budget and minutes: the verifier reads the work with file tools, runs commands on copies of its workspace in run sandboxes with no tools and no model (`run`), and records its verdict (`submit_verdict`), which the App posts as a comment on the pull request. A verification counts against its lane's and the factory's budget with its fixed cap, and is held when it doesn't fit, or while a halt covers it; a verification a halt stopped starts again after the lift. A passing verdict on the branch's head, with every `ci` gate passed there, records `task.verified`: the task is done, and its pull request waits for an approver's review. A first failing gate or verdict gets one `rework` session, whose prompt says what failed (a retry of it, after its launch failed or it was lost, is told the same, and counts as the rework); a second closes the task, not done, `gates` or `verdict`; a criterion the verifier finds not checkable closes it, `criteria`. `docs/events.md` lists what each step records.

It prints a line when each session starts and ends, and when a task is held or closed. The first SIGINT or SIGTERM stops it starting sessions and waits for the running ones to end; a second stops them, and each task closes `interrupted`.

## Recording a task

Source: `src/orchestrator/cli.ts`. Serves [decision 0007](decisions/0007-orchestrator.md) §2, [L-0008](../laws/L-0008-lane-charter.md), [L-0009](../laws/L-0009-task-kinds.md), [L-0019](../laws/L-0019-acceptance-criteria.md) and [L-0027](../laws/L-0027-budgets.md).

```
usage: bun src/orchestrator/cli.ts record <task file> --by @handle [--follow]
```

An approver records a task: the command checks the task file and, if the task passes, appends `task.recorded` to the event log under the approver's handle, prints the task's lane, kind and resolved base, and exits. `src/orchestrator/task-file.ts` describes the task file's TOML format and how large a budget one model call needs; `src/orchestrator/record.ts` lists the codes with which a task is refused, in the order they are checked. A refused task is recorded only as `task.refused`, with its code, and the command exits 1; a malformed file, or a handle not on the roster, records nothing. It starts no model proxy and reads no keychain. It fetches `main` into the control plane's clone of the repository, `clones/<owner>/<name>.git` in the state directory. Fetches into a clone wait for one another, by the lock file `sf-fetch.lock` in it; a fetch that waits two minutes fails, naming the file, which can be removed if no fetch is going.

A task file may name the lane's success criteria the task serves, by their numbers in its charter: `serves = [2, 4]`. A number the charter's Success criteria section doesn't number refuses the task with `unknown_criterion`; a task that names none is upkeep. The pull request the task's submissions open ends with a `Serves: <lane> #<n>` line for each, written by the control plane; any line of the agent's own that starts `Serves:` or `Builds:` is dropped, so only the approver's record links a task's work to a criterion. `factctl lane` and the console's lane pages read those lines from `main` once it is merged.

A recorded task is run by the orchestrator, now or when it next runs. With `--follow`, the command first checks that an orchestrator is running, and records nothing if none is. After recording, it says when each of the task's sessions starts and ends, when the task is held, and which approvals issue it waits on; once the task has submitted or closed, it prints the outcome, the pull request, the task's spend, the follow-ups and the refusals, and exits 0 if the task submitted, 1 otherwise. If the orchestrator stops first, it says so and exits 1; the task goes on when an orchestrator runs again. Ctrl-C stops following only.

## Images

Source: `src/images/images.ts`. Serves [L-0028](../laws/L-0028-dependencies.md) and [decision 0002](decisions/0002-containment-runtime.md) §6.

```
usage: bun src/images/images.ts unpublished | push <sandbox|gateway> <amd64|arm64> | publish-index <sandbox|gateway> | verify-pins [base-checkout] | rescan <report.json>
```

Builds, publishes and checks the factory's two images, the sandbox and the gateway, from the pins in `images/images.toml`. The source says where each subcommand runs:

- `unpublished`, `push` and `publish-index` run in the publishing workflow on main (`.github/workflows/images.yml`).
- `verify-pins` runs in CI. It checks each pin's attestation, that its commit is on main, and whether it was built from the current inputs.
- `rescan` runs in the scheduled rescan (`.github/workflows/rescan.yml`). It scans each pinned image and reports the pin's age; the report is written to the file named on the command line.
