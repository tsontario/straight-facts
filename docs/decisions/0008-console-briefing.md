# 0008: The console briefs the approver in plain words

- **Status:** accepted when merged.
- **Level:** policy. It changes no law. It changes how [decision 0005](0005-console.md)'s surfaces present what they show: the rooms of its §4, the station names and lamp words of its §4, and the Desk of its §5. What they show, and where it comes from, stays as decision 0005 and [lane-0003](../../lanes/0003-console.md) have it. It is how lane-0003 meets its criterion 6. `src/read-model/`, `src/factctl/` and the console's server are protected core, so each step's pull request needs the approver's review ([L-0039](../../laws/L-0039-merge-authority.md) §3). Nothing described here exists yet.

## Context

On 2026-12-02 the approver said of the console: "lots of data but not a lot of human friendly context that helps me navigate". Screenshots of the console on `main`, and of the Vision that #58 adds, showed why:

1. **The Desk misses what waits on the approver.** It said "Nothing waits on you" while t-tests-0002 was verified and its pull request, #57, waited for the approver's merge. The Desk counts only approval requests.
2. **Internal words with no key.** Orders, Cells, Gates, Assay, Dock and Main; lamps reading IDLE and OFF NORMAL; "quiet"; "Lifted (L-0037 §2)"; law badges such as `L-0005 CI RUNTIME`; "chain verified"; "event 794".
3. **Codes instead of sentences.** "t-tests-0001: approval.request_refused: references event 391" says nothing of what happened, whether it matters, or what to do.
4. **Placeholders.** "not recorded" appears ten or more times on a page.
5. **Repetition.** "No work linked: no merged pull request serves it, and no task's record names it." appears eight times on one page, and "MET: NOT RECORDED" once per criterion.
6. **Verifier sessions shown as tasks.** `t-tests-0002--v1` and its runs `--v1--r1` to `--r3` are listed as tasks, each with "title not recorded".
7. **The task page reads well:** its acceptance criteria marked met, its spend, its pull request. It is the model for the rest.

Asked how to fix it, the approver chose: a home page that is a briefing, then compact lanes; station names in plain words; the raw detail folded under each item; and a new criterion 6 for lane-0003.

## Decision

### 1. Home is a briefing

`/` and `factctl home` show, in this order:

1. **A headline sentence:** "1 thing needs you", "3 things need you", or "Nothing needs you".
2. **Needs you.** Exactly these, and nothing in progress:
   - a task that is verified and not closed: "Pull request #N is ready for you to merge", with its title, its verification result (k of k criteria met), its cost, and a link to its task page;
   - each open approval request: the Desk's slips today, each with when it expires;
   - a halt in force: its scope, since when, and that it is lifted on the approval channel ([L-0005](../../laws/L-0005-halt.md) §6);
   - a lane criterion whose cited decision steps are all built and that no charter records as met ([decision 0005](0005-console.md) §6): "Criterion N of lane-XXXX is built. Whether it is met is yours to attest", since only the approver attests a criterion met;
   - a task the orchestrator holds for a budget, `lane_budget` or `factory_budget` ([decision 0007](0007-orchestrator.md) §3, §6), which only an approver can raise ([L-0027](../../laws/L-0027-budgets.md) §5). A task held for a halt is covered by the halt's item.
3. **Moving now.** Each task that is working, at its checks, or being verified, with how long it has been there. Queued tasks, with "Queued tasks start when the orchestrator runs (`bun src/orchestrator/cli.ts start`)". The orchestrator records no start or stop, and every figure comes from the event log and git only (lane-0003 criterion 1), so the briefing makes no claim about whether it is running.
4. **Recently.** About ten of the newest notable things, newest first, each a sentence with its local date and time. `model.call`, `model.reserved` and `model.refused` are never listed one by one; if at all, they are summed per session. A link leads to the room that lists the full event log.
5. **Lanes.** One row per open lane: its title in plain words, criteria built of the total with a small bar, the criteria still open by their short titles, spend of budget, days left, and a link to the lane page. The full view of lane, criterion and work, #58's Vision cards, moves to the lane page (`/lane/<id>`, `factctl lane <id>`).
6. **Closed lanes,** one line each.
7. **Merged work linked to no criterion,** in #58's fold.

### 2. Plain words

- **Stations:**

  | Internal name | Shown as |
  |---|---|
  | Orders | Queued |
  | Cells | Working |
  | Gates | Checks |
  | Assay | Verifying |
  | Dock | Ready to merge |
  | Main | Merged |

- **Lamps:** white "Idle", green "Running", blue "Needs you", amber "Needs a look" (was "off normal"), red "Stopped".
- **One phrasebook,** in the read model, turns every event type and every refusal or reason code into a sentence. `factctl`'s text and the console both use it.
- **Every plain term has a one-line definition,** on hover in the console (an HTML `title` or `abbr`), and the Rulebook room lists them all in a glossary.
- **Internal names stay** in the events, in the JSON (`--json`, `/api/*.json`), and in decisions 0005 and 0007.

### 3. Details fold

- **Every item leads with a sentence.** Its event numbers, hashes, codes, per-step event links and "not recorded" placeholders sit in a `<details>` fold on that item.
- **L-0032 §1's five things per lane** (progress, budget, breaker, open decisions, recent defects) stay shown on the lane page. Inside a fold counts as shown, and "not recorded" is still never shown as zero ([L-0003](../../laws/L-0003-report-truthfully.md) §5).
- **No repetition.** A criterion with no work says "Nothing yet", once. "Met" is shown per criterion only where it is recorded; otherwise it is said once per lane.

### 4. Rooms

- **Home replaces the Vision and the Desk at `/`.** `/desk`, and `/vision` if it exists, redirect to `/`. `factctl home` replaces `factctl vision` and `factctl desk`. `/api/home.json` replaces `/api/vision.json` and `/api/desk.json`. The old commands and routes are removed, with every caller, test and document updated.
- **Navigation:** Home, Flow, Ledger, Rulebook, Stop.
- **Verifier sessions and runs** (`<task>--v<n>`, `<task>--v<n>--r<m>`, decision 0007 §2) are never shown as tasks. They appear on their task's page, under Verifying.

### 5. Unchanged

Both surfaces stay read-only over the log. The console listens on loopback only and its pages name no other host (lane-0003 criterion 5). Every figure comes from the log and git (criterion 1).

## Alternatives

| Option | Why not |
|---|---|
| A separate "Today" room beside the Vision and the Desk | More rooms to keep consistent. |
| Keep the layout, and add a key to the terms | Nothing would say what to do first. |
| Keep the raw facts in the JSON only | Lost to someone in the browser. |
| Keep the station names | They have to be learned. |

## Build order

Each step is one pull request and carries its tests.

1. **Plain words and folds,** §2 and §3, across every page and `factctl`'s text, with verifier sessions and runs moved to their task's page, and the repetition removed. Tests:
   - every event type in `docs/events.md` and every refusal code has a sentence in the phrasebook;
   - no page shows a station's or lamp's internal name, and each plain term has its definition;
   - a verifier session or run is shown on its task's page and in no list of tasks.
2. **The briefing,** §1 and §4. Tests:
   - a verified task awaiting merge, an open approval request and a halt in force each appear under "Needs you", and a task still in progress does not;
   - `/desk` and `/vision` redirect to `/`, and the removed commands and routes are gone.

## Consequences

- Decision 0005 §4's displayed station names and its §5's Desk change. Each step's pull request adds a one-line pointer to this decision in those sections.
- Lane-0003 gains criterion 6, built by steps 1 and 2.
