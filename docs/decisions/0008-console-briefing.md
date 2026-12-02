# 0008: The console briefs the approver in plain words

- **Status:** accepted when merged.
- **Level:** policy. It changes no law. It changes how [decision 0005](0005-console.md)'s surfaces present what they show: the rooms, station names and lamps of its §4, and the Desk of its §5. What they show, and where it comes from, stays as decision 0005 and [lane-0003](../../lanes/0003-console.md) have it. It is how lane-0003 meets its criterion 6. `src/read-model/`, `src/factctl/` and the console's server are protected core, so each step's pull request needs the approver's review ([L-0039](../../laws/L-0039-merge-authority.md) §3). Nothing described here exists yet.

## Context

On 2026-12-02 the approver said of the console: "lots of data but not a lot of human friendly context that helps me navigate". Screenshots of the console on `main`, and of the Vision that #58 adds, showed why:

1. **The Desk misses what waits on the approver.** It said "Nothing waits on you" while t-tests-0002 was verified and its pull request, #57, waited for the approver's merge. The Desk counts only approval requests.
2. **Internal words with no key.** Orders, Cells, Gates, Assay, Dock and Main; lamps reading IDLE and OFF NORMAL; "quiet"; "Lifted (L-0037 §2)"; law badges such as `L-0005 CI RUNTIME`; "chain verified"; "event 794".
3. **Codes instead of sentences.** "t-tests-0001: approval.request_refused: references event 391" says nothing of what happened, whether it matters, or what to do.
4. **Placeholders.** "not recorded" appears ten or more times on a page.
5. **Repetition.** "No work linked: no merged pull request serves it, and no task's record names it." appears eight times on one page, and "MET: NOT RECORDED" once per criterion.
6. **Verifier sessions shown as tasks.** `t-tests-0002--v1` and its runs `--v1--r1` to `--r3` are listed as tasks, each with "title not recorded".
7. **The task page reads well:** its acceptance criteria marked met, its spend, its pull request. It is the model for the rest.

Asked how to fix it, the approver chose: a home page that is a briefing, then compact lanes; station names in plain words; the raw detail folded under each item; and a new criterion 6 for lane-0003. He also chose how a finished lane is brought to him (§1, and Alternatives).

## Decision

### 1. Home is a briefing

`/` and `factctl home` show, in this order:

1. **A headline sentence:** "1 thing needs you", "3 things need you", or "Nothing needs you".
2. **Needs you.** Exactly these, and nothing in progress:
   - **a task that is verified and not closed:** "Pull request #N is verified and awaits your review", with its title, its verification result (k of k criteria met), its recorded spend, and a link to its task page. It clears when the log records the merge (`change.merged`, or `task.closed` with outcome `merged`, from decision 0007's step 4, #60) or when `main`'s first-parent history, which the read model reads (#58), holds the squash commit ending "(#N)", whichever comes first. A local `main` that hasn't been pulled delays the second;
   - **each interruption that a recorded fact shows is still unanswered** (`interruption.pending`, L-0032 §3), as the Desk's slip with its decision, options, recommendation and evidence. By category:
     - `image_flagged`, an unreadable rescan report included, clears at the next `images.cleared`;
     - `budget_hold`, the first hold of a lane's or the factory's tasks for a budget ([decision 0007](0007-orchestrator.md) §6), clears once no task of its `reference` (`lane:<id>` or `factory`) is still held with that code, by the tasks' states;
     - `image_pin_stale` has no event that answers it. It is shown apart, in a fold "Raised, no answer recorded", and counts toward neither Needs you nor the blue lamp (§2);
   - **each open approval request,** as the Desk's slip, with "no expiry until granted";
   - **a halt in force:** its scope, since when, and that it is lifted on the approval channel ([L-0005](../../laws/L-0005-halt.md) §6);
   - **an open lane whose every criterion is built** ([decision 0005](0005-console.md) §6), once: "<Lane title>: all N criteria built. Close the lane once you've checked they're met." A lane closes when its criteria are shown to be met ([L-0008](../../laws/L-0008-lane-charter.md) §4), and setting `status: closed` in its charter is the approver's change (L-0008 §2). It clears when the charter is closed. Partial progress shows on the lane's row only, and the briefing never asks the approver to attest a single criterion.
     - Limit: it fires only when every criterion derives "built". A criterion that cites no decision step, as lane-0002's criterion 1 does today, never derives built, so its lane never prompts; the approver closes it from its lane row;
   - **a task the orchestrator holds for a budget,** `lane_budget` or `factory_budget` (decision 0007 §3, §6), which only an approver can raise ([L-0027](../../laws/L-0027-budgets.md) §5). While a `budget_hold` interruption is uncleared, the tasks held with that code for its `reference` are listed inside its slip and not as items of their own, so the headline counts one thing per cause. A task held for a halt is covered by the halt's item;
   - **an open lane's budget, or the factory's, fully spent;**
   - **an open lane's window, or the factory's, closed or not given:** `record` refuses every task for it (L-0027 §1);
   - **a broken hash chain, or a log or checkout that can't be read.**
3. **Moving now.** Each task that is working, at its checks, or being verified, with how long it has been there.
4. **Waiting to start.** Queued and held tasks; a held task shows "Held" with its reason, a budget or a halt. A note says "Queued tasks start when the orchestrator runs (`bun src/orchestrator/cli.ts start`)". The orchestrator records no start or stop, and every figure comes from the event log and git only (lane-0003 criterion 1), so the briefing makes no claim about whether it is running.
5. **Recently.** The ten newest events whose type is in the phrasebook's list of notable types (§2), newest first, each as a sentence with its date and time. The list holds the task lifecycle (`task.*`); `change.submitted`, `change.merged`, `change.closed` and `change.conflicted`; gate results; verdicts; approvals; interruptions; and halts. It never holds `model.*`, `sandbox.*`, `reserved.*`, `change.pushed` or `verification.run`. A link leads to the Ledger, which lists the full event log.
6. **Lanes.** One row per open lane: its title in plain words, criteria built of the total with a small bar, the criteria still open by their short titles, its recorded spend and its budget, days left, and a link to the lane page. The full view of lane, criterion and work, #58's Vision cards, moves to the lane page (`/lane/<id>`, `factctl lane <id>`).
7. **Closed lanes,** one line each.
8. **Merged work linked to no criterion,** in #58's fold.
9. **The count of interruptions,** as one line (L-0032 §4, decision 0005 §5), and the Desk's "Waiting quietly" list, in a fold.

### 2. Plain words

- **Stations:**

  | Internal name | Shown as |
  |---|---|
  | Orders | Queued, or Held with its reason |
  | Cells | Working |
  | Gates | Checks |
  | Assay | Verifying |
  | Dock | Awaiting your review |
  | Main | Merged |

  Dock is "Awaiting your review", not "Ready to merge": decision 0005 §4 defines it as awaiting an approver's review (L-0039), and the log doesn't record whether a pull request can merge.
- **Lamps:**
  - red "Stopped";
  - blue "Needs you", lit exactly when Home's Needs you list isn't empty;
  - amber "Hit a problem";
  - green "Running";
  - white "Idle".

  The console's header, page title and favicon follow the same rule.
- **One phrasebook,** in the read model, turns every event type, and every code and reason value that `docs/events.md` documents, into a sentence. It also names the notable event types that Recently lists. `factctl`'s text and the console both use it.
- **Every plain term has a one-line definition,** on hover in the console (an HTML `title` or `abbr`), and the Rulebook room lists them all in a glossary.
- **Money is "recorded spend",** never "cost".
- **Times** are formatted by the renderer, in the machine's time zone. Projections and the JSON keep ISO times in UTC.
- **Internal names stay** in the events, in the JSON (`--json`, `/api/*.json`), and in decisions 0005 and 0007.

### 3. Details fold

- **Every item leads with a sentence.** Its event numbers, hashes, codes, per-step event links and "not recorded" placeholders sit in a `<details>` fold on that item.
- **L-0032 §1's five things per lane** (progress, budget, breaker, open decisions, recent defects) stay shown on the lane page. Inside a fold counts as shown, and "not recorded" is still never shown as zero ([L-0003](../../laws/L-0003-report-truthfully.md) §5).
- **No repetition.** A criterion with no work says "Nothing yet", once. "Met" is said once per lane, never per criterion: an open lane's criteria are for the approver to check when closing it, and a closed lane shows that it closed, and when.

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
| A "Met on" line per criterion in the charter, which the briefing asks the approver to add | New charter syntax, and seven items in Needs you today. The approver chose to close a finished lane instead (§1). |
| Never ask about a finished lane | Nothing prompts the approver to close a lane whose criteria are all built. |

## Build order

Each step is one pull request and carries its tests.

1. **Plain words and folds,** §2 and §3, across every page and `factctl`'s text, with verifier sessions and runs moved to their task's page, and the repetition removed. Tests:
   - the test reads `docs/events.md`, and every event type and every code and reason value it documents has a sentence in the phrasebook;
   - no page shows a station's or lamp's internal name, and each plain term has its definition;
   - a verifier session or run is shown on its task's page and in no list of tasks.
2. **The briefing,** §1 and §4. Tests:
   - a verified task awaiting merge, an open approval request, an uncleared `image_flagged` interruption and a halt in force each appear under "Needs you", and a task still in progress, a cleared interruption and an `image_pin_stale` one do not;
   - the blue lamp is lit exactly when "Needs you" isn't empty;
   - Moving now lists only tasks working, at their checks or being verified; Recently lists only notable events, newest first, at most ten;
   - `/desk` and `/vision` redirect to `/`, and the removed commands and routes are gone.

## Consequences

- Decision 0005 §4's displayed station names and its §5's Desk change. Its §4 rule that blue is lit only for the four reasons of L-0032 §2 is amended: blue is lit exactly when Home's Needs you list isn't empty. Each step's pull request adds a one-line pointer to this decision in those sections.
- Nothing records an answer to an interruption raised for a stale image pin, so §1 shows it apart and never counts it. An answer event for interruption issues, as `approvals.closed` is for approval requests, is work for the approvals channel, outside lane-0003's scope.
- Lane-0003 gains criterion 6, built by steps 1 and 2.
