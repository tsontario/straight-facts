# 0005: The console and `factctl`

- **Status:** accepted when merged.
- **Level:** policy. It changes no law. It is the design for the status surface that [L-0032](../../laws/L-0032-reporting.md) §1 requires. Two of its parts touch the protected core ([L-0001](../../laws/L-0001-protected-core.md) §2): a read-only way of opening the event log (`src/event-log/`), and the halt command's move into `factctl` (`src/halt/`). It leaves out anything that records human time, which [L-0033](../../laws/L-0033-objective-metrics.md) §4 protects (§5). Nothing described here exists yet.

Drafted by the assistant at the approver's request. The screens were first drawn as mock-ups on a private design canvas that the approver holds. Every task, figure and decision on those mock-ups is invented sample data. This record states the design in words, so it stands without them.

## Context

Art. VIII §3 says the factory "keeps an always-current account of its state that a human can consult at any time". L-0032 §1 says what that account shows for each lane: progress against its success criteria, budget spent and remaining, breaker state, open decisions, and recent defects.

No such surface exists. As of 2026-11-29 the approver learns the factory's state from pull requests, a terminal, and `bun src/halt/cli.ts status`.

On 2026-11-29 the approver asked for a design:

- a command line, provisionally named `factctl`, and a full graphical console;
- a console that follows how work gets done along a lane, and is not one table for each kind of record;
- any platform: native macOS, a web app, or another language such as Rust.

The laws already fix part of the answer:

- **Language.** The control plane and its extensions are TypeScript on Bun. Another language or runtime needs an amendment ([L-0014](../../laws/L-0014-stack.md) §1, §3).
- **State.** Runtime state is derived by replaying the event log. State kept anywhere else is a cache that can be rebuilt ([L-0016](../../laws/L-0016-event-log.md) §3).
- **Figures.** Every metric the factory reports about itself is computed from recorded data, never estimated ([L-0003](../../laws/L-0003-report-truthfully.md) §5).
- **Interruptions.** The factory interrupts a person for four reasons only, and adds other reporting only when an approver enables it (L-0032 §2, §5).
- **Attention.** The instrumentation that records human time and interruptions is protected core (L-0033 §4).
- **The halt.** Any approver can raise one. Only an approver lifts one, and a lift is an approval ([L-0005](../../laws/L-0005-halt.md) §1, §6).
- **Approvals.** They travel as replies in the private approvals repository ([decision 0002](0002-containment-runtime.md) §5).

What the event log records on `main` today is fourteen kinds of event:

- halts: `halt.raised`, `halt.lifted`;
- model calls: `model.reserved`, `model.call`, `model.refused`;
- sessions: `sandbox.started`, `sandbox.stopped`, `sandbox.kill_failed`, `launch.refused`;
- images: `image.pin_stale`;
- submissions: `change.submitted`, `change.refused`, `change.pushed`;
- interruptions: `interruption.pending`.

That is what the code on `main` writes. Most of it is written only when a session runs through the launcher, and no orchestrator does that yet. As of 2026-11-29 there is no event log at the control plane's default path on the approver's Mac.

The log does not yet record a task or its acceptance criteria, a gate's result, a verifier's verdict, an approval request or its answer, a review, a merge, a defect, a breaker's state, or human time. Each gateway's decisions go to that gateway's own log, not to the event log ([decision 0004](0004-sentinel.md) names the same gap).

Two pieces of planned work fill part of this. [Lane-0002](../../lanes/0002-orchestration.md)'s criterion 1 has the orchestrator record each step of a task as an event. Step 6b of decision 0002 builds the approval channel.

## Decision

### 1. One read model, two surfaces

```mermaid
flowchart LR
  LOG[(Event log)] -- "read-only" --> RM[Read model<br/>control plane]
  GIT[(Charters, laws, taxonomy<br/>in git)] --> RM
  RM -- "projections" --> CLI[factctl]
  RM -- "the same projections, as JSON" --> SRV[Console server<br/>loopback only]
  SRV --> UI[Console<br/>in a browser]
  CLI -- "halt" --> HALT[raiseHalt<br/>src/halt/]
  SRV -- "halt" --> HALT
  HALT -- "halt.raised" --> LOG
```

- **The read model** is control-plane code. It turns the event log, up to a given event, and the declarative files in git into projections: the floor, a lane, a task, the desk, the ledger and the rulebook. It keeps no state. Anything it caches can be rebuilt from the log (L-0016 §3).
- **It cannot write.** It opens the log read-only. Today `EventLog.open` creates the file and can append, so a read-only way of opening is added to `src/event-log/`, which is protected core.
- **Both surfaces print projections.** Neither `factctl` nor the console computes a figure of its own. `factctl <room> --json` prints the projection itself, and the console's server returns the same JSON.
- **Nothing is estimated.** A fact the log doesn't record is shown as "not recorded", never as zero and never as a guess (L-0003 §5).
- **Replay.** Every projection takes an event number and shows the factory as of that event. Replay moves only the log's position: charters and laws are shown as they are in the checkout, and the surface says so.
- **Nothing from outside.** The read model reads the log and the checkout, and nothing else. It never calls GitHub or a model provider. What GitHub knows, such as a review or a merge, reaches a surface only as an event the control plane recorded.
- **Core and extension.** The read model and the halt are core. The console is an extension (Art. IV §6). Its contract is the projections, with a version. The capabilities it declares under [L-0012](../../laws/L-0012-extension-capabilities.md) §1 are reading projections and raising a halt. No extension contract exists yet, so this is recorded as intent.

### 2. The platform

A local web console, written in TypeScript and served by the control plane on the approver's Mac, with `factctl` as the control plane's command line.

- **The law.** L-0014 fixes the language. A Swift or Rust console starts with an amendment.
- **The factory can build it.** The sandbox image holds Bun and git, and a task that writes code reaches only the npm registry. A Swift application needs macOS and Xcode, which no sandbox has. A Rust one needs a toolchain and a registry that the taxonomy doesn't list.
- **One set of types.** The projections are TypeScript types shared by the read model, `factctl`, the server and the page.
- **The browser.** The page's code is TypeScript, bundled by Bun. It runs in a browser, not on Bun. L-0014 §1 says components are "written in TypeScript and run on Bun". The assistant reads the page as within what the law is for, which is one language and one toolchain, but outside its letter. The approver rules on it (open question 1).
- **`factctl`** is one entry point with a subcommand for each room (§4). Today's halt command, `bun src/halt/cli.ts`, becomes `factctl halt` with the same arguments.
- **Dependencies.** The design needs no framework. Anything added passes the supply-chain gate ([L-0028](../../laws/L-0028-dependencies.md)).
- **Typefaces.** The mock-ups load three typefaces from Google. The console may not (§3). It uses the system's typefaces unless the three are shipped with it. Their licenses have not been checked against the list in `supply-chain.yml`.
- **Signals.** The page's title and icon carry the factory's lamp, so a pinned tab shows it. The console sends no notifications. L-0032 plans a single channel for interruptions, and the console is not that channel.

### 3. What a surface may do

- **Read** everything the read model shows.
- **Raise a halt.**
  - `factctl halt <scope> --by @handle [--reason "text"]` takes what the halt command takes today. The console's Stop screen asks for the same three things.
  - Both call `raiseHalt` in `src/halt/`. A halt from the console is recorded, written to the halt file and enforced exactly as one from the command line.
  - From a surface, `raiseHalt` accepts only a roster handle. Nothing authenticates that handle on either surface. This is the known limit of decision 0002 §7.
- **Nothing else.** Neither surface lifts a halt, approves, refuses, or changes a charter. Approvals and lifts stay on the channel of decision 0002 §5. The Desk shows each open decision in full, the exact reply that would answer it, and where the log records one, a link to its issue in the approvals repository. The approver posts the reply there.

The console's server:

- listens on loopback only;
- refuses any request whose `Host` is not its own address, which defeats DNS rebinding;
- accepts a halt only as a `POST` whose `Origin` is its own and which carries a token issued when the server started, so another page open in the same browser can't raise one;
- sends a content security policy that lets its pages load from, and connect to, only itself;
- holds no credential: no GitHub token and no provider key. The log it reads is meant to hold no secret ([L-0025](../../laws/L-0025-secrets.md)), and holds hashes of model calls, not their content (decision 0002 §3).

A sandbox can't reach it. A task's network is internal, and its gateway forwards only to the hosts of its profile and to the model proxy (decision 0002 §2).

### 4. What the console draws

The console is organised by how work moves, not by kinds of record.

**A lane is a line with six stations.** A task rides it from left to right.

| Station | A task is here when | Recorded today? |
|---|---|---|
| Orders | it is recorded with its lane, kind, base commit and acceptance criteria, and has no session yet | No. Lane-0002's orchestrator records it. |
| Cells | a session is working on it in a sandbox | Yes: `sandbox.started`, `sandbox.stopped`, `launch.refused`, and its model calls. |
| Gates | its work is submitted and its kind's gates are running | Partly: `change.submitted`, `change.refused`, `change.pushed`. Gate results are not events. |
| Assay | the independent verifier is judging it ([L-0020](../../laws/L-0020-independent-verification.md)) | No. Lane-0002's criterion 2. |
| Dock | its pull request waits for an approver's review ([L-0039](../../laws/L-0039-merge-authority.md)) | No. Reviews are not events. |
| Main | it is merged | No. Merges are not events. |

**Two views of one lane.**

- The Floor shows every lane by flow: which task is at which station, and which of them needs the approver.
- A lane's own screen shows it by what its charter asks: each success criterion with the tasks that serve it. Work that serves no criterion is listed apart, as upkeep.

  Value is verified progress on criteria (L-0033 §1). So on this screen a merged task counts for nothing until a criterion is shown to be met.

**A task's screen is its traveler:** the tag that rode with it down the line.

- It lists the task's acceptance criteria ([L-0019](../../laws/L-0019-acceptance-criteria.md)), each marked shown or not yet.
- It carries one stamp for each station passed. Every stamp opens the events behind it ([L-0030](../../laws/L-0030-traceability.md)).
- While a session runs, the screen also shows the session's time and spend against the task's budget.

**Panel and paper.** State that the machine reports is drawn as a dark instrument panel, with lamps and gauges. Anything a person reads, signs or decides is drawn as paper: a charter, a traveler, a decision slip, an amendment. The approver can tell at a glance whether they are looking at a measurement or a document.

**Five lamps.**

| Lamp | Means |
|---|---|
| White | idle |
| Green | running |
| Blue | needs the approver |
| Amber | off normal: a refusal, a retry, a failed verdict, a stale pin |
| Red | stopped: a halt, a tripped breaker, a spent budget |

- Blue means "needs the approver" and nothing else. It is lit only for the four reasons of L-0032 §2.
- Every lamp carries a word, and an off-normal state has its own shape. Colour is never the only signal.

**Quiet lanes fold.** A lane where nothing needs the approver and nothing is off normal is drawn as one line of text.

**Rooms.** Every room shows the command that prints it.

| Room | Shows | Command | What it needs |
|---|---|---|---|
| Floor | every lane as a line, and the factory's halt state, budgets and supervision ([L-0037](../../laws/L-0037-bootstrap-supervision.md)) | `factctl floor` | Budgets, halts and sessions: today. Tasks at stations: lane-0002. |
| Lane | the charter, each criterion with its tasks, the budget, the breaker | `factctl lane <id>` | Charter and budget: today. Criteria progress and breaker state: not recorded. |
| Task | the traveler, and the session while it runs | `factctl task <id>` | Sessions, model calls and submissions: today. The rest: lane-0002. |
| Desk | what waits on the approver, each as a full decision slip, and what waits quietly | `factctl desk` | `interruption.pending`: today. Approval requests: step 6b. |
| Stop | the scope, what it will stop, the reason, and what a stop looks like afterwards | `factctl halt` | Today. |
| Ledger | the event log, filtered, with the result of verifying its chain | `factctl ledger` | Today. |
| Rulebook | every law with its enforcement state, the five laws L-0037 waits on, amendments and decisions | `factctl rules` | Today, from git. |

The design names three later rooms and does not design them: the plant (images, pins and gateways), the proving ground (evaluation suites and experiments), and the library (shared memory).

### 5. The Desk and attention

- **Two lists.**
  - "Waiting on you" holds the interruptions recorded under L-0032 §2. Each is drawn as a slip with the decision, the options, the factory's recommendation and the evidence (L-0032 §3), and the date it expires.
  - "Waiting quietly" holds what blocks no work, such as a proposal. It is shown and never pushed.
- **The count of interruptions** is computed from the log and shown (L-0032 §4).
- **Human time is not part of this decision.** A browser can time how long a slip stays open. Deciding what that measures defines a protected metric (L-0033 §4): it has to handle an idle tab, and the time an approver spends reading on GitHub or on a phone. Until a decision defines it, both surfaces show the count of interruptions and "time: not recorded".
- **The objective is shown with its guardrails** (L-0033 §5): escaped defects, time from defect to detection, cost, and breaker trips. Only cost is recorded today.

## Alternatives

| Option | Why not |
|---|---|
| A native macOS application in Swift | It needs an amendment to L-0014, and a second toolchain. No sandbox can build or test it. A menu-bar lamp and system notifications are its real advantages, and are worth revisiting once the console exists. |
| Rust, as a terminal interface or a native shell around a web view | The same amendment. A shell around a web view still needs the web console inside it. |
| A terminal interface only | It fits L-0014. It is poor at the two things the design leans on: showing a lane as a line in space, and reading a long decision slip with its evidence. `factctl` covers the terminal. |
| A hosted dashboard | It puts the factory's state on a server outside the approver's Mac, and needs sign-in. Nothing needs remote access today. |
| GitHub as the console: projects, issues and pull-request lists | Nothing to build. But it shows GitHub's state, where L-0032 §1 asks for a surface "derived from the event log". It would put factory state in a public repository, and it can't stop the factory. GitHub stays the place for reviews and approvals. |
| One table for each kind of record | It is what the approver asked not to get. It answers "what records exist", not "where is the work, and what needs me". |

## Build order

Each step is one pull request and carries its tests. Every task belongs to a lane ([L-0008](../../laws/L-0008-lane-charter.md) §3), so the work needs one. A charter is proposed separately, as lane-0003.

1. **The read model and `factctl`,** from what `main` records today: `factctl floor`, `ledger`, `rules` and `halt`. Tests:
   - every projection is rebuilt from a recorded log and compared;
   - the read model's connection refuses a write;
   - `factctl ledger` reports a broken chain;
   - a fact the log lacks prints as "not recorded";
   - `factctl halt` passes the halt's own tests.
2. **The console's server, and the Floor, Ledger, Rulebook and Stop rooms.** Tests:
   - it listens on loopback only;
   - a request with a foreign `Host` or `Origin`, or without the token, is refused;
   - its pages name no other host;
   - a halt raised through it stops a sandbox within 60 seconds and records `halt.raised`;
   - every other request leaves the log unchanged;
   - each figure equals what `factctl --json` prints for the same log;
   - a sandbox can't reach its port.
3. **With lane-0002's task events:** the lines and their stations, a lane by its criteria, and the traveler. Tests:
   - the recorded log of a task run end to end with a scripted model shows the task at each station in turn;
   - a task whose gate or verdict failed is never shown as done.
4. **With step 6b's approval events:** the Desk. Tests:
   - an open request shows its decision, options, recommendation and evidence, and the reply that would answer it;
   - an answered or expired request leaves the list.
5. **Later, each with its own decision:** timing human attention, approving from the console, and a native shell.

## Open questions

1. **L-0014 and the browser.** Does TypeScript that Bun bundles for a browser satisfy "run on Bun"? If not, the choices are pages rendered entirely on the server, or an amendment that names the browser.
2. **The name.** `factctl` is the approver's working name. Decision 0002 §4 calls the halt command `straight-facts halt`, and L-0005's Enforcement section names `src/halt/cli.ts`. One command line should carry one name.
3. **Who is stopping?** `--by @handle` is typed, not proven. Raising a halt only tightens, so this matters less than it would for a lift. The record still names someone who may not have acted.
4. **Should the console ever approve?** The mock-ups show an Approve button and a `factctl approve` command. This decision adopts neither. An untested idea: the browser signs an approval with a passkey held on the approver's Mac, and the control plane verifies the signature against a key listed with the roster. That could authenticate an approval against a session on the approver's own Mac, which a reply on GitHub cannot (decision 0002 §7). It would change decision 0002 §5, and probably [L-0004](../../laws/L-0004-approver-roster.md). Nothing about it has been tried.
5. **Which criterion does a task serve?** The lane screen needs each task to name the lane criterion it serves, or none. Lane-0002's task record doesn't carry that. It also needs an event that records a criterion as shown, with its evidence. Who records that, and on what evidence, is undecided (L-0008 §4).
6. **Is a proposal an interruption?** The Desk lists a proposal under "waiting quietly". If L-0032 §2.1 counts a proposed lane or amendment as a request for approval, it is recorded as an interruption and moves to the first list. The console shows what the log says. The rule belongs to L-0032.
7. **Gateway decisions.** The task screen would show what a task's gateway refused. Those decisions are in each gateway's own log. Decision 0004 asks the same question.
8. **What is protected?** The read model computes what the approver relies on, and will compute the objective (L-0033 §4). The assistant's suggestion: list the read model and the console's server in `.github/CODEOWNERS` from the start, and leave the pages unlisted. Until [L-0037](../../laws/L-0037-bootstrap-supervision.md) lifts, every pull request needs an approver either way.

## Consequences

- L-0032 §1 gets its first mechanism. What that moves in the law's Enforcement section is the approver's change, as each step lands.
- Step 1 delivers, for the projections, the test L-0016 plans: state rebuilt from a recorded log and compared.
- Lane-0002's events get a reader before they are designed. The stations need each task step recorded with its task and lane, gate results and verdicts as events, and a review and a merge as events. This changes nothing in lane-0002's charter.
- The host gains a listening port. The guards in §3 are its whole defence, and each has a test.
- There are two ways to raise a halt, and one function behind both.
- Until steps 3 and 4, the console shows less than the mock-ups: budgets, halts, sessions, submissions, the ledger and the rulebook, with everything else marked "not recorded".
- Until sessions run through the launcher, the log is empty or nearly so. A console built before then shows the rulebook, the charters, budgets with no spend recorded, and the Stop screen.
