# The event log

The factory's record of truth ([L-0016](../laws/L-0016-event-log.md)): an append-only, hash-chained log of events in SQLite, written through `EventLog.append` in [`src/event-log/event-log.ts`](../src/event-log/event-log.ts), or through `EventLog.appendIf`, which appends only if a check over the log holds, made in the same write transaction. This page is for someone reading the log or building on it. It lists every event type that code under `src/` (outside test files) appends, when each is appended, and the payload it writes.

## What every event carries

Besides its payload, every event carries these fields (`LoggedEvent` in [`src/event-log/event-log.ts`](../src/event-log/event-log.ts)). The caller supplies `type`, `actor`, `lane` and `task`; the log sets the rest.

| Field | Holds |
| --- | --- |
| `seq` | Position in the log: the newest event's `seq` plus one, starting at 1. |
| `id` | A unique event id; by default `crypto.randomUUID()`. |
| `ts` | The time of the append, as an ISO 8601 string (`Date.toISOString()`), from the log's clock. |
| `type` | Dotted lowercase name. It must match `^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$`. |
| `actor` | Who caused the event: a non-empty, well-formed string. Every event below is appended with `control-plane` or an approver's roster handle as its actor; each entry says which. |
| `lane` | The lane id, or `null` if the caller gave none. When given, it is a non-empty string. |
| `task` | The task id, or `null` if the caller gave none. When given, it is a non-empty string. |
| `payload` | A JSON value, stored in canonical form (object keys sorted). Every payload below is an object. |
| `prevHash` | The previous event's `hash`; for the first event, 64 zeros. Stored as `prev_hash`. |
| `hash` | SHA-256, in hex, of the canonical JSON of the event's other fields (`seq`, `id`, `ts`, `type`, `actor`, `lane`, `task`, `payload`, `prevHash`). |

Storage refuses `UPDATE` and `DELETE`, and any `INSERT` that is not the next `seq`, chained to the newest event's hash. `EventLog.verify()` recomputes the chain. [L-0016](../laws/L-0016-event-log.md) states the law, and the comment at the top of [`src/event-log/event-log.ts`](../src/event-log/event-log.ts) states what the storage can and cannot detect.

In the entries below, "Actor" gives the value the code passes as `actor`, and "Lane and task" says whether `lane` and `task` are set; when they are not, they are `null`. A field marked "always" is written by every append of that type. Payload fields the code never writes are not listed.

The types are grouped by the part of the factory that appends them:

- [Tasks](#tasks)
- [Launching and sandboxes](#launching-and-sandboxes)
- [Model calls](#model-calls)
- [Changes](#changes)
- [Approvals](#approvals)
- [Halts](#halts)

## Tasks

### `task.refused`

Source: [`src/orchestrator/record.ts`](../src/orchestrator/record.ts) (`refuseTask`, called by `checkTask` and `recordTask`). `checkTask` is run by `record` ([`src/orchestrator/cli.ts`](../src/orchestrator/cli.ts)).

Appended when a task is refused before it is recorded; the refusal is thrown after the append. `checkTask` checks, in this order: no acceptance criteria, a kind not in the taxonomy, a lane with no open charter, a `serves` naming a number the lane charter's Success criteria section doesn't number, an id already used, a model not in the price policy, a halt covering the task's lane or repository, a lane wall-clock window that has closed or that its charter doesn't give, the same of the factory's, a money or token budget that doesn't fit what remains of the lane's budget, the same of the factory's, a secret or personal data found in the task file by the scanner, and a base commit that is not on `main`. `recordTask` repeats the id check, in the same transaction as its append of `task.recorded`. Nothing else is written to the payload.

Actor: `control-plane`. Lane and task: both set, from the task file.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | One of `no_criteria`, `undeclared_kind`, `no_lane`, `unknown_criterion`, `reused_id`, `unknown_model`, `halted`, `lane_window`, `factory_window`, `lane_budget`, `factory_budget`, `secret`, `base_not_on_main`. `reused_id` is given when the log already holds any event with this task id other than a `task.refused`. A window closes at the start of its start date (UTC) plus its weeks. What remains of a budget is the budget less the spend the log records: each settled `model.call`'s cost, and each `model.reserved` without a settlement in full. |

### `task.recorded`

Source: [`src/orchestrator/record.ts`](../src/orchestrator/record.ts) (`recordTask`, called by `record`).

Appended with `EventLog.appendIf`, only if the log still holds no event of the task's id but a `task.refused`; the check and the append are one transaction, so two commands recording one id can't both record it. When the check fails, `task.refused` with `reused_id` is appended instead. `record` appends it right after `checkTask`, and exits, or, with `--follow`, follows the task. The orchestrator reads it from the log: it runs only tasks whose first `task.recorded` is an approver's and gives `deadline_minutes`.

Actor: the operator's approver roster handle (`checked.by`). Lane and task: both set, from the task file.

| Field | Present | Holds |
| --- | --- | --- |
| `repo` | always | The repository the task works on. |
| `kind` | always | The task kind's name. |
| `base` | always | The base commit, with `main` resolved to the commit it was at when the task was checked. |
| `model` | always | The model id from the task file. |
| `budget` | always | An object: `money_usd` (number of US dollars) and `tokens` (number), from the task file. |
| `deadline_minutes` | in records from decision 0007's step 1 on | A whole number: the minutes the task's doer sessions may run, all together (decision 0007 §3), from the task file. |
| `deadline` | only in older records, from the hand-run command before that step | ISO 8601 string: the time of the append plus the task's `deadline_minutes`. Such records have no `deadline_minutes`, and the orchestrator doesn't run them. |
| `acceptance` | always | The task file's acceptance criteria, as an array of strings. |
| `serves` | in records from decision 0005's open question 5 on | The numbers of the lane's success criteria the task serves, as the task file's `serves` gives them; an empty array when it gives none, and the task is upkeep. Each is one of the numbered items of its lane charter's Success criteria section. The pull request the task's submissions open ends with a `Serves: <lane> #<n>` line for each (`withServes`, [`src/changes/publish.ts`](../src/changes/publish.ts)). |
| `instructions` | always | The task file's instructions text. |

### `task.session_started`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`#start`, called by `Orchestrator.pass`).

Appended when the orchestrator starts a session of a queued or held task, before the launch. The task's state becomes `working`.

Actor: `control-plane`. Lane and task: both set, from `task.recorded`.

| Field | Present | Holds |
| --- | --- | --- |
| `role` | always | `doer`. |
| `session` | always | The session's number: 1 for the task's first, then one more than the task's sessions before it. |
| `purpose` | always | `work` for the first session; `rework` for the one session after a failing `ci` gate or verdict (decision 0007 §4), whose prompt's note says what failed; `conflict` for a session after a catch-up recorded the branch's head as conflicted with `main` (`change.conflicted`, decision 0007 §5), whose prompt's note names the conflict and tells the agent to run `update_from_main`, merge, resolve and call `submit_work`; `retry` for any other later one, after a session that failed, was lost, or was refused for flagged images, whose note, after a rework or conflict session, says what that session was started for. |
| `minutes` | always | The minutes the session may use: the task's `deadline_minutes` less the `minutes` of its ended sessions. The launcher kills the session this long after its launch starts. |

### `task.session_ended`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`#start`, once its session has stopped; and `Orchestrator.recover`, for a lost session).

Appended once a session's sandbox has stopped, or its launch has failed; and, when the orchestrator starts, for each session the log shows started and not ended (decision 0007 §1), after its `sandbox.stopped`.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `role` | always | `doer`. |
| `session` | always | The session's number, as in its `task.session_started`. |
| `reason` | always | Why it ended; see below. |
| `pull_request` | always | The `pull_request` value of the latest `change.submitted` event for this task whose actor is `control-plane` and whose `pull_request` is a string; `null` if there is none. |
| `minutes` | always | The minutes it used: from the session's first `sandbox.started` to the `sandbox.stopped` after it, from the events' `ts`; 0 if its sandbox never started. For a `lost` session with no `sandbox.stopped`, to the last of its own events after its `sandbox.started`: `model.reserved`, `model.call`, `model.refused`, `change.submitted`, `change.refused`, `change.pushed`, `change.delivered`, `approval.requested` and `approval.request_refused`, by `control-plane`; 0 with none. A number of minutes, with fractions. |
| `follow_ups` | always | The follow-up prompts sent after a turn ended without a submission: 0 or 1. 0 for a lost session. |

`reason` is one of:

- `submitted`: a `change.submitted` by `control-plane` was recorded for the task after the session's `task.session_started`, whatever came after it;
- `interrupted`, `lane_window` or `factory_window`: the orchestrator stopped the session, at its second SIGINT or SIGTERM, or because the lane's or the factory's wall-clock window closed;
- `closed`: the orchestrator stopped the session because it found the task's pull request merged or closed (`change.merged`, `change.closed`), which closed the task;
- `no_submission`: the agent's turn ended without a submission after one follow-up, and no approval request of the task's was open;
- `deadline`: the launcher refused the launch with code `deadline`, or killed the sandbox at its deadline;
- `halted`: the launcher refused the launch with code `halted`, stopped the sandbox for a halt, or the session ended while a halt covered the task's lane or repository;
- `budget`: the session would have ended `no_submission` or `failed`, and the task's last `model.call` or `model.refused` after the session started was a `model.refused` with code `over_budget`;
- `image_flagged`: the launcher refused the launch because the latest rescan report doesn't clear the images. The task is queued again, with no retry spent, and the orchestrator starts no session until a report it reads later clears them;
- `failed`: any other end: the launch failed, or the runtime exited by itself. The task is queued again and retried a minute after this end, or five minutes after its second such end;
- `lost`: the orchestrator recorded it at its start, the session having been started by an orchestrator that crashed. The task is retried as after `failed`.

### `task.held`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`#hold`, called by `Orchestrator.pass`).

Appended when the orchestrator would start a session or a verification of a task, or read its gates, but can't, at most once per task and code. A verification a halt ended is held too. The task's state becomes `held`; it starts once the hold no longer applies, and the gates are read again, or the verification started again, after a halt is lifted.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | `halted`: a halt covers the task's lane or repository, or the factory. `lane_budget`: what the session may spend doesn't fit what remains of its lane's budget after the lane's spend and the unspent budgets of the lane's running sessions; it is checked in money and in tokens. For a doer session that is the task's unspent budget, its recorded budget plus every `reserved.taken` budget raise less its spend; for a verification, the fixed cap of `tasks/verifier.toml`; a running verification counts its cap less its spend. `factory_budget`: the same, of the factory's budget and every running session. The halt is checked first; the budgets only when the session limits leave room. |

### `task.closed`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`#close`; and `Orchestrator.watch`, for a merged pull request).

Appended when the orchestrator closes a task it won't run again, and when it finds the task's pull request merged or closed on GitHub while the task is open. The task's state becomes `closed`, for good. A task closed `not_done` with a pull request gets no more catch-ups, and its pull request gets a closing comment (`change.commented`) unless it was closed; the pull request stays open.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `outcome` | always | `merged`, after the task's `change.merged`; otherwise `not_done`. |
| `reason` | when `outcome` is `not_done` | For a task waiting to start: `no_lane` (its lane has no open charter), `undeclared_kind` (its kind isn't in the taxonomy), `lane_window` or `factory_window` (the window has closed); before a doer session, `deadline` (its sessions used its `deadline_minutes`); and before a doer session after its first, `budget` (what remains of its budget, its recorded budget plus every `reserved.taken` budget raise less its spend, has no money or no tokens left). After a session: its `task.session_ended` reason, unless that was `submitted`, `image_flagged`, `failed` or `lost`; and `failed`, after the task's third `failed` or `lost` session. After its gates and verification (decision 0007 §4): `criteria` (a verdict found a criterion `not_checkable`), `gates` or `verdict` (a `ci` gate or a verdict failed after the task's rework session), `verifier_no_verdict`, `verifier_deadline` or `verifier_budget` (a verification ended without a verdict: its turn ended twice without one, its minutes ran out, or its budget did), or `verifier_failed` (after the task's third verification that failed or was lost). After its pull request was closed without merging: `closed`, after the task's `change.closed`. |
| `pull_request` | when `outcome` is `not_done` and the task has a pull request, in records from decision 0007's step 4 on | The task's pull request, as in `task.session_ended`: the one the closing comment is posted on. |

### `task.run_ended`

No code appends it now. The hand-run command, `src/launcher/run.ts`, appended it once at the end of each run until decision 0007's step 2 replaced the command with the orchestrator, and older logs hold it; `taskState` still reads it.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `reason` | always | `submitted`, `no_submission`, `deadline`, `halted`, `failed` or `interrupted`, chosen as `task.session_ended`'s are. |
| `pull_request` | always | As in `task.session_ended`. |
| `follow_ups` | always | As in `task.session_ended`. |

## Gates and verification

Decision 0007 §4. Each is appended by the orchestrator, [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts), or by the verifier's host tools, [`src/orchestrator/run-tool.ts`](../src/orchestrator/run-tool.ts) and [`src/orchestrator/verdict.ts`](../src/orchestrator/verdict.ts). Actor: `control-plane`. Lane and task: both set, the task being the verified task's id. Nothing the verifier or the doer wrote is recorded, except as a SHA-256.

### `gate.result`

Appended once a task's doer session has submitted, for each `ci` gate of the task's kind and net change (`gatesFor()`), when GitHub Actions' check run of the same name on the branch's head has concluded, or the fixed wait (an hour, from when the wait began) has passed. If the gates themselves can't be worked out within the wait, the branch or its head being gone, say, one result is appended for the gate `gate-list`, `timed_out`, and the task's gates fail as for a timed-out gate. The task's state becomes `gating`. The gates are read again after a halt held the wait, or after the orchestrator restarts, so a head can have several results per gate; the latest counts.

| Field | Present | Holds |
| --- | --- | --- |
| `head` | always | The commit judged: the branch's head. |
| `gate` | always | The gate's id from `tasks/taxonomy.toml`, or `gate-list` when the gates couldn't be worked out. |
| `result` | always | `passed` for the conclusion `success`; `failed` for any other conclusion; `timed_out` if no check run concluded within the wait. |
| `conclusion` | always | GitHub's conclusion, or `null` when `timed_out`. |

### `verification.started`

Appended before a verifier session is launched, once every `ci` gate passed on the head. The task's state becomes `verifying`.

| Field | Present | Holds |
| --- | --- | --- |
| `verification` | always | The verification's number: 1 for the task's first. |
| `session` | always | The verifier session's id, `<task>--v<n>`: its sandbox events, model calls and proxy registration are under this id. |
| `head` | always | The commit it judges. |
| `model` | always | The first model in `tasks/verifier.toml` that differs from the task's. |
| `runtime`, `auth` | always | From `tasks/verifier.toml`: `omp` and `api_key`. |
| `minutes`, `run_minutes` | always | Its session minutes and run minutes, from `tasks/verifier.toml`. |
| `budget` | always | Its cap: `money_usd` and `tokens`, from `tasks/verifier.toml`. |

### `verification.run`

Appended once a run of the verifier's `run` tool has ended and its run sandbox, gateway, networks and copy are gone. The run sandbox's own `sandbox.started` and `sandbox.stopped` are under its id, `<task>--v<n>--r<m>`, with purpose `run`.

| Field | Present | Holds |
| --- | --- | --- |
| `verification` | always | The verification's number. |
| `run` | always | The run's number within the verification, from 1. |
| `command_sha256` | always | The SHA-256 of the command, hex. The command stays out of the log. |
| `exit_code` | always | The command's exit code; `null` if it was killed. |
| `timed_out` | always | Whether it was killed at its time limit: 15 minutes, or the run minutes left if fewer. |
| `output_bytes` | always | How many bytes it printed, stdout and stderr together. The output stays out of the log. |
| `cut` | always | Whether more was printed than the verifier was given (the last 64 KiB). |
| `wall_ms` | always | The run sandbox's wall time, which is charged to the verification's run minutes. |

### `verification.run_refused`

Appended when the `run` tool refuses a command; nothing is run.

| Field | Present | Holds |
| --- | --- | --- |
| `verification` | always | The verification's number. |
| `code` | always | `invalid` (not a command), `busy` (another run of the verification is under way), `halted`, `minutes` (its run minutes are spent), `too_many` (no run id fits), or `failed` (the run sandbox couldn't be run). |

### `verification.verdict`

Appended by `submit_verdict` once the verdict's comment is posted on the task's pull request. One per verification.

| Field | Present | Holds |
| --- | --- | --- |
| `verification`, `session`, `head` | always | As in `verification.started`. |
| `criteria` | always | Each criterion's value, criterion 1 first: `met`, `not_met` or `not_checkable`. |
| `gates` | always | Each manual gate's value: objects of `gate` and `value`, `passed` or `failed`. |
| `outcome` | always | `pass` when every criterion is `met` and every gate `passed`; `criteria` when any criterion is `not_checkable`; otherwise `fail`. |
| `reasons_sha256` | always | The SHA-256 of the canonical JSON of every value, reason and piece of evidence. The comment shows the same reasons and evidence, each in a verbatim block; an edit to them no longer matches. |
| `comment`, `comment_id` | always | The comment's link and GitHub's id for it. |
| `earlier` | always | Every earlier verdict on the task: objects of `verification`, `outcome`, `head` and `comment`. |

### `verification.verdict_refused`

Appended when `submit_verdict` refuses a verdict; nothing is posted.

| Field | Present | Holds |
| --- | --- | --- |
| `verification` | always | The verification's number. |
| `code` | always | `invalid` (not a verdict on the task's criteria and gates), `missing` (it leaves out a criterion or a gate), `references` (it mentions a person or another repository), `media` (it shows images or other media), `secret` (the scanner flagged it), `halted`, or `already` (the verification's verdict is recorded). |

### `verification.ended`

Appended once the verifier session has stopped, or, with reason `lost`, when an orchestrator starts and finds a verification started and not ended, after removing its sandboxes and recording them stopped. The verifier's workspace is removed.

| Field | Present | Holds |
| --- | --- | --- |
| `verification`, `session` | always | As in `verification.started`. |
| `reason` | always | `verdict`; `no_verdict` (its turn ended twice without one, after a follow-up); or, as `task.session_ended`'s are chosen, `deadline`, `budget`, `halted`, `failed`, `lost`, `interrupted`, `lane_window`, `factory_window`, `closed` or `image_flagged`. After `halted`, `interrupted` or `image_flagged` the verification starts again on the same head; after `failed` or `lost`, too, up to the task's third such end. |
| `minutes` | always | The verifier session's minutes, from its `sandbox.started` to its `sandbox.stopped`. They don't count against the task's `deadline_minutes`. |
| `run_minutes`, `runs` | always | The wall time and number of its recorded runs. |

### `task.verified`

Appended when a verdict on the branch's current head passed and every `ci` gate passed on that head. The task's state is `done` while that head is the branch's.

| Field | Present | Holds |
| --- | --- | --- |
| `head` | always | The head verified. |
| `verification` | always | The number of the verification whose verdict passed. |

## Launching and sandboxes

### `launch.refused`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`refuse` in `launchTask`).

Appended when `launchTask` refuses a task, immediately before it throws. The sites are:

- `halted`: a halt in the log covers the task's lane or repository, checked at the start; again after the rescan report is assessed, from the scopes of the halt file that `writeHaltFile` rewrites from the log; and a third time once omp in the sandbox has signalled it is ready. The third refusal comes after `sandbox.started` has been appended, and the sandbox is stopped before it is thrown.
- `image_flagged`: the rescan report couldn't be looked for (`RescanUnreadable`: listing the rescan's runs or the latest run's artifacts, or downloading its report, failed, as when GitHub can't be reached or refuses the App's token); or, after the image assessment, at least one of the two images the task would run (`sandbox`, `gateway`) is flagged. A run with no `rescan-report` artifact, or a report that doesn't parse, is a missing report.
- `deadline`: after the rescan and the halt-file rewrite, the session's deadline, its launch's start plus its minutes, has already passed.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | `halted`, `image_flagged` or `deadline`. |
| `images` | only when `code` is `image_flagged` | An array with one object for each flagged image, with `image` (`sandbox` or `gateway`), `reference` (the image reference), `flag` and `critical`; empty when the report couldn't be looked for. `flag` is `missing` if there is no usable rescan report or the report has no entry for that image and reference; `old` if the report's `scannedAt` is more than 8 days before now; `critical` if the report entry lists critical findings. They are checked in that order. `critical` is an array of strings, the entry's critical finding ids when `flag` is `critical`, and empty otherwise. |
| `unreadable` | only when the report couldn't be looked for | `true`. No interruption is made for it here; the orchestrator makes one once the report has stayed unreadable for 10 minutes. |

### `image.pin_stale`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`launchTask`).

Appended during a launch, after the first halt check and before the flagged-image check, once for each image that the latest rescan report lists, for the same reference, with a pin more than 31 days old. It is not deduplicated: every launch that reaches the assessment appends it again, and does so even if the launch is then refused for another reason. A task still starts on account of a stale pin alone.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `image` | always | `sandbox` or `gateway`. |
| `reference` | always | The image reference the task would run. |
| `age_days` | always | Whole days (rounded down) from the report entry's `pinnedAt` to the time of the launch. |

### `interruption.pending`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`interruptOnce`, called by `launchTask`, `checkImages` and `interruptUnreadable`, and by the orchestrator's `#hold` in [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts)).

Appended, unless the log already holds an `interruption.pending` event by `control-plane` whose payload has the same `category`, `reference` and `flag` (absent on both but for a flagged image), for an image the rescan assessment flags or finds stale, for a rescan report that has stayed unreadable, and for the first `task.held` with code `lane_budget` of a lane's tasks, or with code `factory_budget` of any task. Anyone else's `interruption.pending`, which the approvals channel doesn't deliver, counts for nothing. For a flagged image or an unreadable report, only the `interruption.pending` events after the control plane's latest `images.cleared` count, so each hold of the images interrupts once. The launcher calls it for each stale image, and for each flagged image before the launch is refused. The orchestrator calls `checkImages`, which does the same for each flagged image, while a task waits to start, at most once a minute; and `interruptUnreadable` once the report has been unreadable, at every check, for 10 minutes. The approvals channel later delivers it as an issue.

Actor: `control-plane`. Lane and task: neither is set.

The payload is the interruption's own fields with any undefined value left out. There are four shapes.

| Field | Present | Holds |
| --- | --- | --- |
| `category` | always | `image_flagged`, `image_pin_stale` or `budget_hold`. |
| `reference` | always | The image reference; `rescan.yml` for an unreadable report; for `budget_hold`, `lane:<lane id>` or `factory`. |
| `flag` | only when `category` is `image_flagged` | `missing`, `old` or `critical`, as in `launch.refused`; or `unreadable`. |
| `image` | unless `category` is `budget_hold`, or `flag` is `unreadable` | `sandbox` or `gateway`. |
| `decision` | always | Text stating the decision for the approver. |
| `options` | always | An array of strings: two for an image or an unreadable report, three for `budget_hold`. |
| `recommendation` | always | Text. |
| `evidence` | always | An object. For a flagged image: `flag`, `critical` (an array of strings, as above) and `report_scanned_at` (the report's `scannedAt`, or `null` if there is no report). For an unreadable report: `unreadable_minutes`, whole minutes since the first check that found it so. For `image_pin_stale`: `age_days`, the same number as in `image.pin_stale`. For `budget_hold`: `remaining`, an object of `money_usd` and `tokens`, what remains of the lane's or the factory's budget after its spend and the running sessions' unspent budgets, negative when they promise more than remains; and `held`, the ids of the tasks held with that code, of the lane or of any lane. |

### `images.cleared`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`recordImagesCleared`, called by the orchestrator's `refreshImages` in [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts)).

Appended when an orchestrator's check finds that the latest rescan report clears both images, after its last check found them flagged or the report unreadable, or a launch was refused for them. Image interruptions are deduplicated only against those after it.

Actor: `control-plane`. Lane and task: neither is set.

| Field | Present | Holds |
| --- | --- | --- |
| `sandbox` | always | The sandbox image reference the report cleared. |
| `gateway` | always | The gateway image reference the report cleared. |

### `sandbox.started`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`launchTask`).

Appended once the session's sandbox process has been started (after the task's gateway is up and the workspace is filled), before the launcher waits for omp to signal that it is ready. It is not appended if the launch fails before that point. A verifier session's is under its own id, `<task>--v<n>`, with purpose `verification`; a run sandbox's ([`src/launcher/run-sandbox.ts`](../src/launcher/run-sandbox.ts)) under `<task>--v<n>--r<m>`, with purpose `run`, the image references and minutes only.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `model` | always | The task's model id. |
| `sandbox` | always | The sandbox image reference. |
| `gateway` | always | The gateway image reference. |
| `purpose` | in records from decision 0007's step 2 on | The session's purpose, as in `task.session_started`, or `verification` or `run`. A `work` session's workspace holds the task's branch at its base; any other doer's, the branch's head as fetched from the remote, with `main` at `refs/sf/main`, or the base if the branch isn't there; a verifier's, the verified task's branch at the head it judges, with `main` at `refs/sf/main`. |
| `minutes` | in records from decision 0007's step 2 on | The minutes the session may run, as the orchestrator gave them. |
| `deadline` | always | The session's deadline, its launch's start plus its minutes, as an ISO 8601 string. |

### `sandbox.stopped`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`launchTask`); and [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`Orchestrator.recover`), for a lost session.

Appended once the session's sandbox process has exited, after the task token is unregistered from the model proxy and the task's network has been stopped. When the orchestrator starts, it is also appended, with reason `lost`, for each session the log shows started and not ended whose sandbox started and has no `sandbox.stopped`, after the orchestrator has removed the task's containers and networks.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `reason` | always | The reason the launcher set first, while the sandbox was still running; `exited` if it set none. `stopped`: the launcher stopped the session (`Session.stop`, or giving up on omp starting or taking its host tools). `deadline`: the task's deadline timer killed it. `halted`: the launcher stopped it on seeing a halt once omp was ready. `exited`: the sandbox exited with no reason set, which is what happens when it exits on its own or is killed from outside the launcher, as a halt's `docker kill` does. `lost`: the orchestrator that started the session crashed, and the next one removed its sandbox. |
| `exit_code` | always | The sandbox process's exit code; `null` when `reason` is `lost`. |
| `wall_ms` | always | Milliseconds, rounded, from the moment the session's sandbox process had been started (the clock is read after `startSandbox` returns, before `sandbox.started` is appended) to the moment the process had exited, the task token was unregistered, and the task's network stop had finished. It does not include the launcher's earlier steps (the rescan, the gateway start, filling the workspace), and it includes the network stop. When `reason` is `lost`: from the `ts` of the session's `sandbox.started` to the restart, an upper bound on the sandbox's time. |

### `sandbox.kill_failed`

Source: [`src/launcher/launcher.ts`](../src/launcher/launcher.ts) (`killUntilExited`, called from `kill` in `launchTask`).

Appended when the launcher kills the session's sandbox (`docker kill`) and it has still not exited after the third kill, each followed by a 5-second wait. Each kill loop appends it at most once; the loop goes on killing afterwards until the sandbox exits. A kill loop is started by the deadline timer or by a stop of the session.

Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `reason` | always | The reason given to the kill that started this loop: `deadline`, `stopped` or `halted`. It can differ from `reason` in `sandbox.stopped`, where the first reason set stays. |

## Model calls

All three are appended by `ModelProxy` in [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts), for requests that reach the proxy from a task's gateway, with `control-plane` as the actor, and with the task and lane the proxy has registered for the request's token.

### `model.reserved`

Source: [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts) (`#handle`).

Appended for a `POST /v1/messages` call that has passed the halt check, the request checks, the budget check on the cheapest outcome, the `count_tokens` rate limit, the `count_tokens` call, and the budget check on the full reservation; just before the request is forwarded to the model API.

| Field | Present | Holds |
| --- | --- | --- |
| `reservation` | always | A random UUID that the call's `model.call` repeats. |
| `model` | always | The id of the model in the price policy that the request named. |
| `counted_input` | always | The input token count that `count_tokens` returned. |
| `max_tokens` | always | The request's `max_tokens`. |
| `reserved_nano_usd` | always | The upper bound on the call's cost, in nano-USD, from `reserve` in `src/model-proxy/policy.ts`. |
| `reserved_tokens` | always | The upper bound on the call's tokens: `counted_input` plus a 10% margin, rounded up, plus `max_tokens`. |

### `model.call`

Source: [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts) (`#settle`, called by `#handle`, `#settleFrom` and `#relay`).

Appended once for each reserved call, when it is settled, which is the first of: the model API could not be reached; it answered with a non-2xx status; a non-streamed answer was read in full, or its body could not be read; a streamed answer ended, failed, or was cancelled by the client.

| Field | Present | Holds |
| --- | --- | --- |
| `reservation` | always | The `reservation` of the call's `model.reserved`. |
| `provider` | always | The string `anthropic`. |
| `model` | always | The `model` the response reported, if it reported one; otherwise the request's model id (which is also what is written when the API could not be reached, answered non-2xx, or its body could not be read). |
| `status` | always | The HTTP status of the model API's response; `0` if the API could not be reached. |
| `settled` | always | How the cost was settled; see below. |
| `usage` | always | An object with `input`, `output`, `cache_write_5m`, `cache_write_1h` and `cache_read` (token counts) when `settled` is `usage`; `null` otherwise. |
| `cost_nano_usd` | always | The cost in nano-USD that the ledger is settled at: 0 when `settled` is `zero`; the usage priced at the model's rates when it is `usage`; the reservation's `reserved_nano_usd` when it is `reservation`. |
| `tokens` | always | The token count settled in the same way: 0; the usage's input, cache-write and output tokens added together, without its cache reads, which count in `cost_nano_usd` but toward no token budget ([decision 0002](decisions/0002-containment-runtime.md) §3); or the reservation's `reserved_tokens`. |
| `latency_ms` | always | Milliseconds, rounded, from the first line of the proxy's request handler (before the halt check, the body parse and the `count_tokens` call) to the point where the call is settled, as listed above: for a streamed answer that is when the stream ends, fails or is cancelled, so it includes the whole stream. |
| `request_sha256` | always | SHA-256, in hex, of the JSON body forwarded to the model API (the checked request with standard routing added). |
| `response_sha256` | always | SHA-256, in hex, of the response text: the error text for a non-2xx answer (of the empty string if it could not be read), the whole answer for a non-streamed call, the bytes relayed so far for a stream; of the empty string if the API could not be reached or a non-streamed body could not be read. |

`settled` is:

- `zero`: the model API answered with a non-2xx status.
- `usage`: the answer was complete (a non-streamed answer with a model and usage, or a stream that reached `message_stop`), its usage reports standard routing (`service_tier` is absent or `standard`, and `inference_geo` is absent, `global` or `not_available`), and the model it reported is in the price policy.
- `reservation`: every other case: the API could not be reached; a body could not be read; the answer or stream was incomplete or had no usage; the reported routing was not standard; or the reported model is not in the price policy.

### `model.refused`

Source: [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts) (`#recordRefusals`, called by `#refuse` and `#flushRefusals`).

Appended when the proxy refuses a `POST /v1/messages` or `POST /v1/messages/count_tokens` request that has a registered task token. Requests for another path or method, with an unknown token, or whose body is not JSON are answered with an error and not recorded; a request from a task under a halt is refused, and recorded, before its body is read. Records are rate-limited to one a second for each task:

- The first refusal for a task, when it has no refusal window open from the last second, is appended at once with `count` 1, and opens a window.
- Refusals within 1 second of the window's start are held back. Their number, with the code of the latest, is appended as one event when that second ends; when the task's next refusal arrives after the window; when the task is unregistered; or when the proxy is stopped. A window with nothing held back appends nothing.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | The code of the refusal, or of the latest held-back refusal when `count` is more than 1. One of: the request checks' codes (`not_json_object`, `field_not_allowed`, `model_not_in_policy`, `beta_not_listed`, `tools_malformed`, `server_tool`, `server_block`, `source_not_inline`, `file_reference`, `max_tokens_invalid`, `stream_invalid`, `number_out_of_range`); `halted` (a halt covers the task's lane or repository); `over_budget` (the task's, its lane's or the factory's budget cannot cover the call, either at the cheapest outcome or at the full reservation, or the lane has no budget); `count_failed` (`count_tokens` failed or returned no valid count); `count_rate_limited` (the task has used its `count_tokens` allowance: a burst of 5, refilled at one a second, shared by `count_tokens` requests and the `count_tokens` call each `/v1/messages` request makes). |
| `count` | always | How many refusals the event stands for: 1 for an immediate record, otherwise the number held back. |

## Changes

The change events are appended by the control plane for a task's branch and pull request: the first six from [`src/changes/`](../src/changes), and `change.merged`, `change.closed` and `change.commented` by the orchestrator ([`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts)). Their payloads hold only fixed codes, commit ids, counts, names and links; nothing the agent wrote.

### `change.refused`

Source: [`src/changes/submit.ts`](../src/changes/submit.ts) (`refuse` in `submitWork`).

Appended each time `submitWork` refuses a submission, whatever the reason; a refusal can come after `change.pushed` (the `halted` refusals after the push). An error other than the output limit being hit is thrown without a record. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | The refusal code, below. |
| `workspace` | only when `code` is `not_fast_forward` | How the task branch's head reached the sandbox: `fast_forwarded`, `fetched` or `failed`. |

`code` is one of:

- `invalid`: the title is empty, longer than 200 characters or has a control character; or the body is longer than 20,000 characters or has a control character other than tab, line feed and carriage return.
- `references`: the title, the body or a judged commit's message mentions a person or references another repository.
- `media`: the title or body embeds an image or other media; or a judged commit makes a Markdown file show an outside image that the commit its change is measured from did not.
- `halted`: a halt covers the task's lane or repository: at the start, before the push, after the push, or after the control plane's own commit has been handed back (the last two leave the work on the branch with no pull request opened or updated); and also before handing back the branch's head on a `not_fast_forward`.
- `empty`: the sandbox has no commits since the task's base.
- `too_large`: the sandbox's export reported `too_large`; or the new objects exceed 500 commits, 64 MiB in total or 16 MiB for one object; or git output being read passed its size limit.
- `bundle`: the sandbox's commits could not be bundled, or the bundle could not be read.
- `not_on_base`: the work does not build on the task's base commit.
- `author`: a judged commit is not authored and committed as the factory bot.
- `headers`: a judged commit has a header other than tree, parent, author and committer.
- `codeowners`: the base commit's `CODEOWNERS` can't be read exactly.
- `workflows`: a judged commit or the net change touches a CI workflow or action.
- `writes`: a judged commit or the net change touches a path outside what the task's kind may write, or `lanes/carried.toml`, the approver's record of how merged work links (decision 0005 §6), which no task may change.
- `lockfile`: a changed package file still names the sandbox's gateway.
- `secret`: the scanner found a secret or personal data in the commits' changes or file names, in their messages, identities or headers, or in the pull request's title or body.
- `not_fast_forward`: the task's branch exists and is not an ancestor of the commit to push.
- `pull_request_ended`: the task's pull request was merged or closed, and the factory opens no second pull request for a task. It is checked three times. First, before the work is exported: the log records a `change.merged` or `change.closed` by `control-plane` for the task. Second, just before the push: the publisher finds the branch's pull requests on GitHub all merged or closed, so a merged pull request's deleted branch isn't brought back. Third, after the push: the publisher finds the same when it would open or update the pull request; the work is then on the branch, with no pull request opened. Only pull requests from the factory's own repository count: a fork's pull request whose branch has the same name is left out.

### `change.pushed`

Source: [`src/changes/submit.ts`](../src/changes/submit.ts) (`submitWork`).

Appended right after the control plane has pushed the checked work to the task's branch, before any commit of its own is handed back to the sandbox and before the pull request is opened or updated. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch, `sf/<task id>`. |
| `commit` | always | The commit pushed: the head of the work, which is the commit with the lockfile rewrite if there was one. |

### `change.submitted`

Source: [`src/changes/submit.ts`](../src/changes/submit.ts) (`submitWork`).

Appended once the pull request has been opened or updated, as the last step of a successful submission. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch, `sf/<task id>`. |
| `commit` | always | The commit pushed (the head). |
| `commits` | always | The number of commits judged: those the work adds beyond `main` and the task's branch. |
| `paths` | always | The number of distinct paths changed, counting each judged commit's own change and the net change from the newest `main` commit the work contains. |
| `lockfile_rewritten` | always | `true` if the control plane added a commit that points a lockfile back at the public registry; otherwise `false`. |
| `workspace` | always | `unchanged` if no commit was added; otherwise how that commit reached the sandbox: `fast_forwarded`, `fetched` or `failed`. |
| `pull_request` | always | The pull request's URL. |

### `change.delivered`

Source: [`src/changes/update.ts`](../src/changes/update.ts) (`updateFromMain`).

Appended when the `update_from_main` tool has fetched `main` and the task's branch and the sandbox has taken the delivery (its result is `delivered` or `branch_moved`). It is not appended when a halt stops the delivery, or when the sandbox's result is `lacking` (after the retry with only the base, when there is one) or `failed`. Later deliveries bundle only what is new beyond the commits this event records. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `main` | always | The commit of `main` that was delivered. |
| `branch` | always | The commit of the task's branch that was delivered, or `null` if the branch does not exist on the remote. |

### `change.synced`

Source: [`src/changes/catch-up.ts`](../src/changes/catch-up.ts) (`catchUp`), which the orchestrator calls for each task with an open pull request once `main` or the branch's head has moved (decision 0007 §5), through the task's running doer session if it has one.

Appended after a clean catch-up has pushed a merge of `main` into the task's branch: the merge is clean, its net change passes the kind's `writes`, the workflow rule and the media check, and no halt covers the task. It comes before the merge is handed back to a running sandbox. The merge moves the branch's head: a done task awaits its gates on it, and is done again once every `ci` gate passed there, on the verdict of the head it caught up, if that head was the one the control plane last pushed (decision 0007 §5). Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch, `sf/<task id>`. |
| `commit` | always | The merge commit pushed. |
| `main` | always | The commit of `main` merged in. |
| `head` | in records from decision 0007's step 4 on | The branch's head that `main` was merged into: the merge's first parent. |

### `change.conflicted`

Source: [`src/changes/catch-up.ts`](../src/changes/catch-up.ts) (`catchUp`).

Appended when a catch-up finds the branch can't be brought up to date cleanly, and the branch is left alone, unless the log already has a `change.conflicted` event by `control-plane` for the same task with the same `main` and `head`. If `head` is the branch's head as the control plane last pushed it, the orchestrator queues a `conflict` session for the task (decision 0007 §5): its state becomes `queued`, at once if it was submitted or done, or when its running session ends. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch, `sf/<task id>`. |
| `head` | always | The commit the branch was at. |
| `main` | always | The commit of `main` it was tried against. |
| `reason` | always | `conflict` (the merge is not clean); `codeowners` (the base commit's `CODEOWNERS` can't be read exactly); `workflows` (the merge's net change from `main` touches a CI workflow or action); `writes` (it touches a path outside what the task's kind may write); `media` (it makes a Markdown file show an outside image that `main` did not). |

### `change.merged`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`Orchestrator.watch`, and before a task's step).

Appended when the orchestrator finds the task's pull request merged on GitHub, a closed task's included, whatever the task is doing: at `Orchestrator.watch`, every minute; before it takes a task's next step, which it takes only once a read made since the task's last step ended finds the pull request open; and before it closes a task whose session ended without submitting. It stops reading it after this. A task still open is then closed, `merged` (`task.closed`), and gets no more catch-ups: its state is `closed`, `merged`, from this event on; its running doer or verifier session is stopped, ending `closed`, and its gate wait ends. A task already closed stays as it was closed. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `pull_request` | always | The task's pull request, as in `task.session_ended`. |
| `merge_commit` | always | The commit GitHub reports the merge made on `main`, or `null` if it reports none. |

### `change.closed`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`Orchestrator.watch`, and before a task's step).

Appended when the orchestrator, reading the task's pull request as for `change.merged`, finds it closed without merging. It stops reading it after this. A task still open is then closed, `not_done`, reason `closed`, and gets no more catch-ups: its state is `closed`, `not_done`, reason `closed`, from this event on; its running session and gate wait stop as for `change.merged`. A task already closed stays as it was closed. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `pull_request` | always | The task's pull request. |

### `change.commented`

Source: [`src/orchestrator/orchestrator.ts`](../src/orchestrator/orchestrator.ts) (`#comment`).

Appended once the factory's App has posted the closing comment on the pull request of a task closed `not_done`: the `pull_request` of its `task.closed`, for any reason but `closed`. The comment is the reason's fixed text (`closingComment` in [`src/orchestrator/branch-sync.ts`](../src/orchestrator/branch-sync.ts)), and says that the pull request stays open and is no longer brought up to date with `main`. The orchestrator posts it when it closes the task, and, until this event, a `change.merged` or a `change.closed` is recorded, again at each `Orchestrator.watch`, so a post GitHub refused is made again, but none on a pull request already merged or closed. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `pull_request` | always | The pull request commented on. |
| `comment`, `comment_id` | always | The comment's link and GitHub's id for it. |

## Approvals

The approvals channel in [`src/approvals/channel.ts`](../src/approvals/channel.ts) and the executor in [`src/approvals/executor.ts`](../src/approvals/executor.ts) append these. State is replayed from them; see `channelState`.

In the `approval.*` payloads, `request` is the request's id (a UUID the control plane makes when it opens the request's issue), `issue` is the GitHub issue number, and `comment` is the GitHub id of the approver's comment.

### `approval.request_refused`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`requestApproval`).

Appended when the control plane refuses an agent's approval request, before an issue is opened. It checks in this order: a halt covers the task's lane or repository; the task already has 5 requests open (not closed and without an outcome); the request's decision, options, recommendation or evidence mention a person or reference another repository; the scanner found a secret or personal data in that text. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `code` | always | `halted`, `too_many`, `references` or `secret`. |

### `approval.requested`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`requestApproval`).

Appended after the request's issue has been opened. Actor: `control-plane`. Lane and task: both set. The agent's own text is not in the payload.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The new request's id. |
| `issue` | always | The issue number. |
| `action` | always | The action asked for, as `actionJson` writes it: an object with `kind` `budget_raise`, and `money_usd` and `tokens`; or with `kind` `network_widen`, and `hosts`, `methods` and `read_only` (arrays of strings). |
| `cites` | always | An array of the ids of requests for the same task and action kind that were refused and not withdrawn; empty if there are none. |

### `approval.granted`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`decide`).

Appended when a person whose GitHub login matches an approver on the roster replies `/approve until YYYY-MM-DD` on an open request's issue (not closed, with no outcome), the date is a real date, not past and within 366 days, the request has no decision recorded yet, and no other approver's refusal of the same task's same action kind stands (refused and not withdrawn). The approver's own standing refusals do not prevent it: each is withdrawn first (`approval.withdrawn`). Actor: the approver's roster handle. Lane and task: both set, from the request.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request approved. |
| `comment` | always | The approving comment's id. |
| `until` | always | The last day of the approval, `YYYY-MM-DD`, UTC. |

### `approval.refused`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`decide`).

Appended when an approver on the roster replies `/refuse` on an open request's issue, unless the request's latest decision is already a refusal. It can follow an approval. Actor: the approver's roster handle. Lane and task: both set, from the request.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request refused. |
| `comment` | always | The refusing comment's id. |

### `approval.withdrawn`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`decide`).

Appended at either of two sites, with the actor the approver who wrote the comment:

- An approver's `/approve` that is not blocked: once for each of that approver's own standing refusals of the same task and action kind on other requests, before `approval.granted`. `request` is the refused request.
- A `/withdraw` reply, on a request's issue, by the approver whose refusal is the request's latest decision, if it is not already withdrawn. `request` is that request. The issue is then closed.

Lane and task: both set, from the request in the comment's issue (for the first site too, so not necessarily those of the withdrawn request).

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request whose refusal is withdrawn. |
| `comment` | always | The id of the comment that caused it. |

### `approval.blocked`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`decide`).

Appended when an approver's valid `/approve` on a request with no decision is stopped because another approver's refusal of the same task's same action kind still stands. The control plane then replies on the issue, and the record means it does so once. Actor: `control-plane`. Lane and task: both set, from the request.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request the approval was written on. |
| `comment` | always | The id of the blocked comment. |

### `reserved.taken`

Source: [`src/approvals/executor.ts`](../src/approvals/executor.ts) (`ApprovalExecutor.#poll`).

Appended, from the process that runs the task's session, after an approved action has been carried out: the request's decision is a grant not past its `until`, no halt covers the task, no other standing refusal of the same thing exists, GitHub bears out the approving comment, and the action was applied without error. Actor: `control-plane`. Lane and task: both set.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request carried out. |
| `comment` | always | The approving comment's id. |
| `approver` | always | The approver's roster handle. |
| `action` | always | The action, in the form written by `approval.requested`. |

### `reserved.failed`

Sources: [`src/approvals/executor.ts`](../src/approvals/executor.ts) (`ApprovalExecutor.#poll`) and [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`syncChannel`).

Appended when an approved action will not be carried out: 

- `expired`, by the executor, when it polls a task's granted request whose `until` day has passed and which has no outcome; or by `syncChannel`, for an open granted request with no outcome whose `until` has passed.
- `failed`, by the executor, when applying the action threw.
- `session_ended`, by `syncChannel`, for an open request with no outcome and no refusal whose task's session has ended, once every reply on its issue has been read.

Actor: `control-plane`. Lane and task: both set, from the request.

| Field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request. |
| `code` | always | `expired`, `failed` or `session_ended`. |

### `approvals.closed`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`syncChannel`).

Appended for an issue the channel has finished with. Actor: `control-plane`. Lane and task: neither is set. It is appended:

- after the issue was closed on GitHub, for a request whose outcome is recorded, for a halt issue whose halt is no longer in force, for a halt issue after its halt was lifted, and for a request issue after a `/withdraw`; or
- with `gone` set, when GitHub says the issue no longer exists, on replying to it or closing it, in the first three cases above.

| Field | Present | Holds |
| --- | --- | --- |
| `issue` | always | The issue number. |
| `gone` | only when GitHub no longer has the issue | `true`. |

### `interruption.delivered`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`deliverInterruptions`).

Appended after the channel has opened an issue for an `interruption.pending` event by `control-plane` that has no delivery recorded. Actor: `control-plane`. Lane and task: neither is set.

| Field | Present | Holds |
| --- | --- | --- |
| `interruption` | always | The `seq` of the `interruption.pending` event. |
| `issue` | always | The number of the issue opened for it. |

### `halt.reported`

Source: [`src/approvals/channel.ts`](../src/approvals/channel.ts) (`reportHalts`).

Appended after the channel has opened an issue for a halt in force. For each scope in force it takes the newest `halt.raised` event for that scope, and reports it unless a `halt.reported` already names its `seq`. Actor: `control-plane`. Lane and task: neither is set.

| Field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The halt's scope. |
| `raised` | always | The `seq` of the `halt.raised` event reported. |
| `issue` | always | The number of the issue opened. |

## Halts

Both are appended in [`src/halt/halt.ts`](../src/halt/halt.ts). The halt in force is replayed from them: a scope is halted from a `halt.raised` until a `halt.lifted` whose actor is on the approver roster.

### `halt.raised`

Source: [`src/halt/halt.ts`](../src/halt/halt.ts) (`raiseHalt`).

Appended when a halt is raised, after the scope is validated and the actor is checked to be `control-plane` or an approver, before the halt file is rewritten and the containers are killed. In `src/`, it is called only through `raiseHaltAsApprover`, which refuses `control-plane` as the actor, by the halt command, [`src/halt/cli.ts`](../src/halt/cli.ts), by `factctl halt`, [`src/factctl/factctl.ts`](../src/factctl/factctl.ts), and by the console's Stop page, [`src/console/server.ts`](../src/console/server.ts). Actor: the `by` handle. Lane and task: neither is set.

| Field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The validated scope: `factory`, `lane:<id>` or `repo:<owner>/<name>` (the `repo:` form in lowercase). |
| `reason` | always | The reason given, cut to its first 500 UTF-16 code units; each caller passes the empty string when no reason is given. |

### `halt.lifted`

Source: [`src/halt/halt.ts`](../src/halt/halt.ts) (`liftHalt`).

Appended when a halt is lifted, after the scope is validated and the actor is checked to be an approver, before the halt file is rewritten. It has two callers: the approvals channel, on an approver's `/lift` reply on a halt's issue (the halt must still be in force), which passes the reply's comment id; and the halt command's `lift`, which passes none. Actor: the approver's handle. Lane and task: neither is set.

| Field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The validated scope lifted. |
| `comment` | only when the channel lifted it | The id of the `/lift` comment. |
