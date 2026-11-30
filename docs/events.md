# Event log reference

The event log is the factory's record of truth ([L-0016](../laws/L-0016-event-log.md)): an append-only, hash-chained log stored in SQLite and written through `EventLog.append` in [`src/event-log/event-log.ts`](../src/event-log/event-log.ts). This page lists every event type the code under `src/` appends (test files excluded), when each is appended, and the payload it writes.

## What every event carries

Besides its payload, every event carries these fields. `append` takes `type`, `actor`, `lane`, `task` and `payload`; the log fills in the rest.

| Field | Always present | Holds |
| --- | --- | --- |
| `seq` | yes | Position in the log: 1 for the first event, then one more than the newest event's `seq`. |
| `id` | yes | A unique event id. A random UUID unless the log was opened with another generator. |
| `ts` | yes | The time of the append, as an ISO 8601 string (`toISOString()`), from the log's clock. |
| `type` | yes | Dotted lowercase name, such as `area.name`. Each segment starts with a letter and may contain lowercase letters, digits, `_` and `-`. |
| `actor` | yes | Who caused the event: a non-empty string, which is an agent id, an approver's handle or `control-plane`. |
| `lane` | no | The lane id, or `null` when the appender gave none. When given it is a non-empty string. |
| `task` | no | The task id, or `null` when the appender gave none. When given it is a non-empty string. |
| `payload` | yes | A JSON value, stored in canonical form. Every event below writes a JSON object. |
| `prevHash` | yes | The `hash` of the previous event; for the first event, 64 zeros. |
| `hash` | yes | SHA-256, in hex, of the canonical JSON of the event's other fields: `seq`, `id`, `ts`, `type`, `actor`, `lane`, `task`, `payload` and `prevHash`. |

The log refuses `UPDATE` and `DELETE`, and any insert that is not the next event chained to the newest one. `verify()` recomputes the chain from the stored rows and reports the first event that does not match.

Each entry below gives the actor, lane and task the appender sets. "Lane and task: none" means both are `null`.

## Types by area

- [Tasks and launches](#tasks-and-launches)
- [Model calls](#model-calls)
- [Changes](#changes)
- [Approvals](#approvals)
- [Halts](#halts)
- [Interruptions](#interruptions)

## Tasks and launches

### `task.recorded`

- **Appended by:** [`src/launcher/run.ts`](../src/launcher/run.ts), in `runTask`.
- **When:** A checked task is about to be launched. It is appended after the task id has been checked again for earlier use and before the workspace is made and the task launched.
- **Actor, lane, task:** the approver's roster handle (`by`); lane and task are the task file's.

| Payload field | Present | Holds |
| --- | --- | --- |
| `repo` | always | The repository the task runs against. |
| `kind` | always | The name of the task's kind. |
| `base` | always | The base commit: the newest `main` commit if the task file says `main`, otherwise the commit it names. |
| `model` | always | The task's model. |
| `budget` | always | An object `{ money_usd, tokens }`: the task's budget in US dollars and in tokens. |
| `deadline` | always | The task's deadline, as an ISO 8601 string: the recording time plus the task's `deadlineMinutes`. |
| `acceptance` | always | The task's acceptance criteria, as an array of strings. |
| `instructions` | always | The task's instructions, as written in the task file. |

### `task.refused`

- **Appended by:** [`src/launcher/run.ts`](../src/launcher/run.ts), in `refuseTask`.
- **When:** `checkTask` refuses a task before anything runs, or `runTask` finds that another run recorded the task id first. A task id counts as used if the log holds any event for that task other than a task refusal.
- **Actor, lane, task:** `control-plane`; the task file's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `code` | always | One of `no_criteria`, `undeclared_kind`, `no_lane`, `reused_id`, `unknown_model`, `halted`, `secret`, `base_not_on_main`. |

### `task.run_ended`

- **Appended by:** [`src/launcher/run.ts`](../src/launcher/run.ts), in `finish`.
- **When:** A run ends, however it ends, including when the launch failed or was refused.
- **Actor, lane, task:** `control-plane`; the task file's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `reason` | always | Why the run ended: `submitted`, `no_submission`, `deadline`, `halted`, `failed` or `interrupted`. |
| `pull_request` | always | The `pull_request` of the task's latest control-plane submission event, or `null` if the task has none. |
| `follow_ups` | always | The number of follow-up prompts sent after a turn ended without a submission: 0 or 1. |

### `launch.refused`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `launchTask`.
- **When:** The launch is refused: a halt covers the task's lane or repository (checked at the start, again after the halt file is rewritten, and again once the session is ready), the latest image rescan does not clear an image, or the deadline passed while the task was being launched.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `code` | always | `halted`, `image_flagged` or `deadline`. |
| `images` | only when `code` is `image_flagged` | An array with one object per flagged image: `image` (the image name), `reference` (its pinned reference), `flag` (`missing`, `old` or `critical`) and `critical` (an array of strings, empty unless `flag` is `critical`). |

### `image.pin_stale`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `launchTask`.
- **When:** Once per image whose pin is judged stale each time a task is launched, after the rescan report is assessed and before the launch can be refused over a flagged image.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `image` | always | The image name. |
| `reference` | always | The image's pinned reference. |
| `age_days` | always | The pin's age in whole days. |

### `sandbox.started`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `launchTask`.
- **When:** After the task's sandbox process has been started and before the launcher waits for the agent session to be ready.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `model` | always | The task's model id. |
| `sandbox` | always | The sandbox image reference the control plane is configured with. |
| `gateway` | always | The gateway image reference the control plane is configured with. |
| `deadline` | always | The task's deadline, as an ISO 8601 string. |

### `sandbox.stopped`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `launchTask`.
- **When:** The task's sandbox process has exited and the task's gateway network has been stopped.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `reason` | always | Why the session ended: `exited`, `stopped`, `deadline` or `halted`. |
| `exit_code` | always | The sandbox process's exit code. |
| `wall_ms` | always | Milliseconds from just after the sandbox was started to its exit, rounded. |

### `sandbox.kill_failed`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `launchTask` through `killUntilExited`.
- **When:** The launcher has killed a task's sandbox three times and, after each kill, waited 5 seconds without the sandbox having exited. It keeps killing until the sandbox exits.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `reason` | always | Why the kill was requested: `stopped`, `deadline` or `halted`. |

## Model calls

These events are appended by the model proxy, [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts). In all three, the actor is `control-plane` and lane and task are those of the task the call was made for.

### `model.reserved`

- **Appended by:** [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts), in `#handle`.
- **When:** A `/v1/messages` call has passed the request checks, the token count and the budget checks, and is about to be forwarded to the model API.

| Payload field | Present | Holds |
| --- | --- | --- |
| `reservation` | always | A random UUID naming the reservation; the later `reservation` field of the settling event carries the same value. |
| `model` | always | The id of the model the call asked for. |
| `counted_input` | always | The input token count the proxy obtained from `count_tokens`. |
| `max_tokens` | always | The call's `max_tokens`. |
| `reserved_nano_usd` | always | The amount reserved, in nano-USD. |
| `reserved_tokens` | always | The number of tokens reserved. |

### `model.call`

- **Appended by:** [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts), in `#settle`.
- **When:** A reserved call is settled, once per reservation: the model API could not be reached, answered with an error status, answered in full, or its answer was cut short or ended.

| Payload field | Present | Holds |
| --- | --- | --- |
| `reservation` | always | The `reservation` value of the call's reservation event. |
| `provider` | always | The string `anthropic`. |
| `model` | always | The model the API reported, if it reported one; otherwise the model the call asked for. |
| `status` | always | The upstream HTTP status; 0 when the model API could not be reached. |
| `settled` | always | How the cost was set: `usage` (priced from the usage the API reported), `reservation` (the reserved amount, when no complete usage was read or the call did not reach an answer) or `zero` (the API answered with a non-success status). |
| `usage` | always | `null` unless the settlement read complete usage; otherwise an object `{ input, output, cache_write_5m, cache_write_1h, cache_read }` of token counts. |
| `cost_nano_usd` | always | The cost charged to the call, in nano-USD. |
| `tokens` | always | The tokens charged to the call. |
| `latency_ms` | always | Milliseconds from the proxy receiving the request to settling it, rounded. |
| `request_sha256` | always | SHA-256, in hex, of the request body forwarded upstream. |
| `response_sha256` | always | SHA-256, in hex, of the response body read; of the empty string when no body was read. |

### `model.refused`

- **Appended by:** [`src/model-proxy/proxy.ts`](../src/model-proxy/proxy.ts), in `#recordRefusals`.
- **When:** The proxy refuses a call, with at most one record a second per task. The first refusal is recorded at once. Refusals within the next second are held back and recorded together when that second ends (or when the task is unregistered or the proxy stops), as one event with the latest code and their count.

| Payload field | Present | Holds |
| --- | --- | --- |
| `code` | always | The refusal code: one of `not_json_object`, `field_not_allowed`, `model_not_in_policy`, `beta_not_listed`, `tools_malformed`, `server_tool`, `server_block`, `source_not_inline`, `file_reference`, `max_tokens_invalid`, `stream_invalid`, `number_out_of_range`, `count_failed`, `count_rate_limited`, `over_budget` or `halted`. For a grouped event, the code of the latest refusal. |
| `count` | always | How many refusals the event stands for. |

## Changes

### `change.refused`

- **Appended by:** [`src/changes/submit.ts`](../src/changes/submit.ts), in `submitWork`.
- **When:** A submission of the task's work is refused. Only the code is recorded, never text the agent wrote.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `code` | always | One of `invalid`, `references`, `media`, `halted`, `empty`, `too_large`, `bundle`, `not_on_base`, `author`, `headers`, `codeowners`, `workflows`, `writes`, `lockfile`, `secret`, `not_fast_forward`. |
| `workspace` | only when `code` is `not_fast_forward` | How the branch's head reached the sandbox: `fast_forwarded`, `fetched` or `failed`. |

### `change.pushed`

- **Appended by:** [`src/changes/submit.ts`](../src/changes/submit.ts), in `submitWork`.
- **When:** The task's branch has been pushed, before the pull request is opened or updated.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch name, `sf/<task id>`. |
| `commit` | always | The commit pushed as the branch's head. |

### `change.submitted`

- **Appended by:** [`src/changes/submit.ts`](../src/changes/submit.ts), in `submitWork`.
- **When:** The branch's pull request has been opened or updated, which completes the submission.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch name, `sf/<task id>`. |
| `commit` | always | The commit pushed as the branch's head. |
| `commits` | always | The number of commits the control plane judged in the submission. |
| `paths` | always | The number of paths the submission changes, as checked against the task kind's allowed writes. |
| `lockfile_rewritten` | always | `true` if the control plane added a commit of its own that points a lockfile back at the public registry, otherwise `false`. |
| `workspace` | always | `unchanged` if the control plane added no commit; otherwise how that commit reached the sandbox: `fast_forwarded`, `fetched` or `failed`. |
| `pull_request` | always | What the publisher returned for the pull request, as a string. |

### `change.delivered`

- **Appended by:** [`src/changes/update.ts`](../src/changes/update.ts), in `updateFromMain`.
- **When:** `main` (and the task's branch, if it exists) has been delivered to the task's sandbox, and the sandbox has it. The next delivery bundles only what is newer than the commits recorded here.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `main` | always | The `main` commit delivered. |
| `branch` | always | The task's branch head delivered, or `null` if the task's branch does not exist on the remote. |

### `change.synced`

- **Appended by:** [`src/changes/catch-up.ts`](../src/changes/catch-up.ts), in `catchUp`.
- **When:** The control plane has merged `main` into the task's branch cleanly and pushed the merge to the branch. The merge is judged first, as a submission's net change is, and a halt is checked again before the push. It is appended before the merge is handed to a running session's sandbox.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch name, `sf/<task id>`. |
| `commit` | always | The merge commit pushed as the branch's new head. |
| `main` | always | The `main` commit that was merged in. |

### `change.conflicted`

- **Appended by:** [`src/changes/catch-up.ts`](../src/changes/catch-up.ts), in `catchUp`.
- **When:** The control plane cannot catch the task's branch up with `main` cleanly, and leaves the branch alone. It is appended once for each `main` commit and branch head: if the log already holds one for the task with the same `main` and `head`, no further event is appended.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `branch` | always | The task's branch name, `sf/<task id>`. |
| `head` | always | The branch's head commit at the time. |
| `main` | always | The `main` commit the branch was to be caught up with. |
| `reason` | always | `conflict` (the merge is not clean), `writes` (the merge's net change touches a path the task kind may not write), `workflows` (it touches a CI workflow or action), `codeowners` (the base commit's CODEOWNERS can't be read exactly) or `media` (the merge shows an image or other media from outside the repository that `main` did not). |

## Approvals

The approvals channel is [`src/approvals/channel.ts`](../src/approvals/channel.ts); the executor that carries out approved actions is [`src/approvals/executor.ts`](../src/approvals/executor.ts). An approval request's `request` field is a random UUID set when the request is made; `comment` is a GitHub comment id and `issue` a GitHub issue number.

### `approval.request_refused`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `requestApproval`.
- **When:** A task's request for approval is refused before an issue is opened. Only the code is recorded.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `code` | always | `halted` (a halt covers the task), `too_many` (the task already has the maximum number of open requests), `references` (the request mentions people or other repositories) or `secret` (the scanner found a secret or personal data). |

### `approval.requested`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `requestApproval`.
- **When:** A request has passed its checks and an issue for it has been opened.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request's id. |
| `issue` | always | The number of the issue opened for the request. |
| `action` | always | The action asked for. For a budget raise: `{ kind: "budget_raise", money_usd, tokens }`. Otherwise: `{ kind, hosts, methods, read_only }`, the last three arrays of strings. |
| `cites` | always | An array of request ids: the refusals still standing for the same task and action kind, which the issue cites. Empty if there are none. |

### `approval.granted`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `decide`.
- **When:** An approver replies `/approve until YYYY-MM-DD` on a request that has no decision yet, and no refusal by another approver still stands for the same task and action kind.
- **Actor, lane, task:** the approver's roster handle; the request's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request's id. |
| `comment` | always | The id of the approving comment. |
| `until` | always | The date, `YYYY-MM-DD` (UTC), through which the approval holds. |

### `approval.refused`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `decide`.
- **When:** An approver replies `/refuse` on a request that has not already been refused.
- **Actor, lane, task:** the approver's roster handle; the request's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request's id. |
| `comment` | always | The id of the refusing comment. |

### `approval.withdrawn`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `decide`.
- **When:** Either an approver replies `/withdraw` on a request they refused, or an approver's `/approve` is accepted while refusals of the same task and action kind by that same approver still stand. In the second case one event is appended for each such refusal, before the approval is recorded.
- **Actor, lane, task:** the approver's roster handle; the lane and task of the request whose issue the replying comment is on. In the `/approve` case that is the request being approved, not the one whose refusal is withdrawn.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The id of the request whose refusal is withdrawn. |
| `comment` | always | The id of the comment that caused the withdrawal: the `/withdraw` comment or the `/approve` comment. |

### `approval.blocked`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `decide`.
- **When:** An approver replies `/approve` on a request with no decision, but a refusal of the same task and action kind by a different approver still stands. It is recorded so that the approver is told once and the reply is not read again.
- **Actor, lane, task:** `control-plane`; the request's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The id of the request the approver tried to approve. |
| `comment` | always | The id of the `/approve` comment. |

### `approvals.closed`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `syncChannel`.
- **When:** An approvals issue has been closed, or, with `gone` set, GitHub no longer has the issue and no pass should try it again.
- **Actor, lane, task:** `control-plane`; lane and task: none.

| Payload field | Present | Holds |
| --- | --- | --- |
| `issue` | always | The issue number. |
| `gone` | only when GitHub no longer has the issue | The boolean `true`. |

### `reserved.taken`

- **Appended by:** [`src/approvals/executor.ts`](../src/approvals/executor.ts), in `ApprovalExecutor`.
- **When:** The task's session has carried out an approved action. Before acting, the executor checks the approval with GitHub, and does not act if the approval has expired, a halt covers the task, or a refusal of the same thing still stands.
- **Actor, lane, task:** `control-plane`; the task's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request's id. |
| `comment` | always | The id of the approving comment. |
| `approver` | always | The approver's roster handle. |
| `action` | always | The action carried out, in the same form as the `action` of the request event. |

### `reserved.failed`

- **Appended by:** [`src/approvals/executor.ts`](../src/approvals/executor.ts), in `ApprovalExecutor`; and [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `syncChannel`.
- **When:** An approved action was not carried out. The executor appends it with `expired` when the approval's date has passed when the task's session looks at it, and with `failed` when carrying the action out throws. The channel pass appends it with `expired` for a granted request that has no outcome once the approval's date has passed.
- **Actor, lane, task:** `control-plane`; the request's lane and task.

| Payload field | Present | Holds |
| --- | --- | --- |
| `request` | always | The request's id. |
| `code` | always | `expired` or `failed`. |

## Halts

Halt events are appended by [`src/halt/halt.ts`](../src/halt/halt.ts), except the report event, which the approvals channel appends. A scope is `factory`, `lane:<id>` or `repo:<owner>/<name>`. Lane and task are none for all three.

### `halt.raised`

- **Appended by:** [`src/halt/halt.ts`](../src/halt/halt.ts), in `raiseHalt`.
- **When:** A halt is raised, before the halt file is rewritten and the scope's containers are killed.
- **Actor:** `by`: an approver's roster handle, or `control-plane`.

| Payload field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The halted scope. |
| `reason` | always | The reason given, cut to its first 500 characters. |

### `halt.lifted`

- **Appended by:** [`src/halt/halt.ts`](../src/halt/halt.ts), in `liftHalt`.
- **When:** An approver lifts a halt, before the halt file is rewritten. The approvals channel passes the comment of the `/lift` reply; the halt command's local fallback passes none.
- **Actor:** the approver's roster handle.

| Payload field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The scope lifted. |
| `comment` | only when the lift came with a comment id | The id of the comment that asked for the lift. |

### `halt.reported`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `reportHalts`.
- **When:** The channel pass has opened an issue for a halt scope still in force whose newest raise has not been reported yet.
- **Actor:** `control-plane`.

| Payload field | Present | Holds |
| --- | --- | --- |
| `scope` | always | The halt's scope. |
| `raised` | always | The `seq` of the scope's newest raise event. |
| `issue` | always | The number of the issue opened. |

## Interruptions

Lane and task are none for both interruption events. The actor is `control-plane`.

### `interruption.pending`

- **Appended by:** [`src/launcher/launcher.ts`](../src/launcher/launcher.ts), in `interruptOnce`.
- **When:** A task launch finds an image that needs an approver's attention: the image is flagged by the latest rescan, or its pin is stale. It is appended at most once for each combination of `category`, `reference` and `flag` already in the log; later occurrences write only the other launch events. Fields whose value is undefined are left out.

| Payload field | Present | Holds |
| --- | --- | --- |
| `category` | always | `image_flagged` or `image_pin_stale`. |
| `reference` | always | The image's pinned reference. |
| `flag` | only when `category` is `image_flagged` | `missing`, `old` or `critical`. |
| `image` | always | The image name. |
| `decision` | always | A sentence stating what needs deciding. |
| `options` | always | An array of two strings: the choices. |
| `recommendation` | always | A sentence recommending one choice. |
| `evidence` | always | For `image_flagged`: `{ flag, critical, report_scanned_at }`, where `critical` is an array of strings and `report_scanned_at` is the rescan report's time or `null`. For `image_pin_stale`: `{ age_days }`. |

### `interruption.delivered`

- **Appended by:** [`src/approvals/channel.ts`](../src/approvals/channel.ts), in `deliverInterruptions`.
- **When:** The channel pass has opened an issue for a pending interruption that has no delivery recorded.

| Payload field | Present | Holds |
| --- | --- | --- |
| `interruption` | always | The `seq` of the pending interruption event. |
| `issue` | always | The number of the issue opened. |
