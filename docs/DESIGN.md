# Design

Why my-pizza-team is shaped the way it is. [ARCHITECTURE.md](ARCHITECTURE.md) says
*what* is where; this document says *why*. Both describe the current state — where
either disagrees with the code, the code is right and the doc is a bug.

## Philosophy

- **Simplicity first** — Minimal dependencies, clear module boundaries, no unnecessary abstraction.
- **Type safety** — Strict TypeScript with no `any` types. Shared interfaces ensure consistency across modules.
- **Testability** — Hono's `app.request()` enables fast integration tests without network I/O.
- **Documentation as code** — Every module, file, and public API is documented. Docs describe the current state, not a history of changes.

## Principles

1. **One responsibility per file** — Each file has a single, clearly stated purpose in its header comment.
2. **Explicit over implicit** — Dependencies are declared in `package.json` and pinned by `package-lock.json`; which Node runs mpt is a saved, visible setting (`~/.config/mpt/runtime.json`), not whatever is first on PATH.
3. **Layered architecture** — the daemon handles HTTP, `shared/` provides types, the CLI consumes the API. No circular dependencies.
4. **Web Standards** — Use native `Request`/`Response`, `fetch`, and other Web APIs rather than Node.js-specific abstractions.
5. **The daemon coordinates; harnesses execute** — The daemon owns all state and expresses *intent*. What an agent does inside its own process (Pi sessions, slash commands, permission prompts) belongs to its harness. The one piece of mechanism the daemon owns is tmux, and it is the *only* component that touches it — see "The Daemon Is the Supervisor".
6. **Teammates never move tasks** — Teammates execute work; the daemon executes flow (admission + advance); humans/the leader make judgment moves. See "The Work Model".
7. **Fail loudly** — a missing piece must surface as an error that names its fix, never as a symptom (a teammate that never appears, a chat nobody answers). This one principle drives the version handshake, `mpt doctor`, failed-spawn reporting, and the permission-system warning.
8. **Polling never disturbs the reader** — a background refresh or stream frame must not unmount, remount, or rewrite anything that didn't change, so a text selection (or a scroll position, a draft) survives it. See "Polling Never Disturbs the Reader".
9. **Focus follows the page, not the URL** — a route change that is a new page puts the keyboard on its heading; one that isn't (a tab, a query, anything while you're in the dock) leaves focus alone. See "Focus Follows the Page, Not the URL".

---

## The Work Model

```
todo (implicit)  →  [ active states, ordered ]  →  done (implicit)

WorkflowConfig = { states: [ { name, type: "teammate" | "manual",
                                persona?, completion?: "once" | "poll",
                                pollEvery?, pollTimeout?, onTimeout?: "manual" | "fail" } ] }
```

- **`todo` / `done`** are implicit buckets present in every workflow and never
  declared. `todo` is the admission queue; `done` is terminal. An active state may
  not be named `todo` or `done`.
- **Teammate state** — worked by teammates. Landing a task here enqueues a WorkItem.
  Its **completion** says when the state is finished: `once` (the default) — one
  run, done or failed; or `poll` — a series of one-shot checks, each ending done,
  failed or **wait** ("not yet"), the daemon queuing the next check after
  `pollEvery` until one is done or `pollTimeout` runs out (see "Polling States").
  Either way a WorkItem is one run: a poll state repeats WorkItems, it never keeps one open.
- **Manual state** — worked by a human (or the leader). No WorkItem, no persona:
  moving the card onward *is* the completion (e.g. a review gate).

The teammate type used to be called `agent`, the one place MPT said "agent" for
"teammate". `"type": "agent"` is a **deprecated alias**
(`DEPRECATED(worker→teammate)`, like the persona kind `worker` — "Personas"): a
workflow.json that says it loads as `teammate` with one warning per run
(`daemon/workflow-aliases.ts`, the map in `shared/types.ts`), a write body may still
send it, and the file says `teammate` the next time it's saved — never rewritten on
load. `GET /api/workflows` counts `teammateCount`, with `agentCount` as a deprecated
duplicate.

**Who moves tasks:**

| Actor | Powers |
|---|---|
| **Teammate** | Claim, complete, fail, comment. **Never moves tasks.** |
| **Daemon** | Two mechanical rules: **advance** (a COMPLETE WorkItem moves its task to the next state) and **admission** (below). |
| **Human / leader** | Move any task to any position (rework, skip, shelve). Entering a teammate state cancels any active WorkItem and enqueues a fresh one — re-entry ≡ first entry. |

**Admission (CONWIP, WIP = 1 per story).** The next task (story order) is pulled
from `todo` into the first active state *only when the story has no task anywhere
in the active section.* One task in flight per story stops commits stacking up
while an earlier task awaits (or fails) review. Rework keeps the token: moving a
task backward never admits another. Admission runs after completion/advance,
judgment moves, task creation/deletion, a story's activation (pending → active), and daemon load — and, for
every story that `dependsOn` it, whenever a story reaches `done` or is archived or
deleted (a missing dependency counts as satisfied). A judgment
move excludes the just-moved task from the admission it triggers — moving a task to
`todo` shelves it rather than bouncing it straight back in.

*Why:* when teammates owned both executing work *and* executing transitions, every
unhappy path was bespoke — rework required a teammate to rediscover a task it
thought was finished, and the transition decision hung off parsing the model's
final message. With teammates never moving tasks, re-entering a state is
indistinguishable from entering it the first time, every path is the happy path,
and there is no transition matrix or per-edge permission to configure. The daemon
(not an LLM) executes both mechanical rules, so the happy path has no model in its
critical section.

**Changing and deleting workflows.** A story's workflow can be switched at any
time, *except* when that would strand a task: a switch is refused while a task
sits in an active state the new workflow lacks (the refusal names the task and
state). `todo` and `done` exist in every workflow, so tasks there never block, nor
do tasks in a state both workflows share. The check lives in the store
(`updateStoryDetails`), so the UI, the API and the leader's `edit_story` get the
same rule. Deleting a workflow is guarded the same way: refused for the team's
default, the last workflow, and any workflow an open story names. A delete moves
the folder to `workflows/.deleted/<name>-<timestamp>/` rather than removing it,
and done/archived stories that named it fall back to the default workflow —
harmless, since none of their tasks is in flight.

*Why:* a task in a state its workflow doesn't have has no next state and no
persona, so neither daemon rule could move it — exactly the bespoke unhappy path
the model avoids. Refusing the change up front keeps every task's position valid.

Teammates are **generalists**: every teammate works every teammate state, and the
state persona does the specializing. With WIP = 1 per story there is no
stage-level parallelism to exploit, and specialists would add a stall mode
("nobody works this state").

## The WorkItem: the Unit of Agent Execution

The WorkItem queue is the single, legible record of what **will** happen (`READY`),
**is** happening (`IN_PROGRESS`, and `MORIBUND` when an agent goes quiet), and
**did** happen (`COMPLETE`/`FAILED` in the Inbox; `CANCELED` in the audit trail).
Every stuck state has exactly one recovery action: cancel a READY item, force-fail
a MORIBUND one (optionally re-enqueuing), move or re-run a failed task.

A WorkItem is deliberately **dumb and terminal-only**: it carries identity, a
`ref` (the backing WorkDef's id), a directory (affinity), a state, a read flag,
and timestamps. It never moves backward — retrying is a *new* item. All rich
detail (goal, comments, outcome) lives on the **ref**, never on the item.

The WorkItem **drives** its work: the daemon reacts to a terminal state. `COMPLETE`
advances a board task to its next workflow state (freeing the CONWIP token when it
reaches `done`); `FAILED`/`CANCELED` leaves the work in place with no active item —
"stuck" until a human re-runs, moves, or edits it. `WAITED` — a poll state's check
that found the work not done yet (see "Polling States") — leaves it in place too,
but not stuck: the state runs its next check later. The daemon posts no comment on a
state change: the agent writes its own completion or failure comment first.

*Why:* one queue, one lifecycle, terminal-only transitions. It replaces several
ad-hoc mechanisms (capability matching, assigned-story scoping, a `return` bundle,
task substatus) with one object, and makes "what happened / how do I get it back on
track" obvious.

## Errored Sessions Retry

A teammate's run can end because the **model call** failed — a Bedrock 503
`ServiceUnavailableException`, "Could not load credentials from any providers" —
not because the agent finished or gave up. Pi reports it as a final assistant
message with `stopReason: "error"` (empty content, zero tokens, an `errorMessage`).
Read as a normal `agent_end`, that posted `[done] Work complete. Summary:` with an
empty summary and set COMPLETE, so scheduled jobs silently did nothing.

So an errored session is **neither a completion nor a give-up**:

- The harness detects it (`summarizeRun` → `sessionError`; only the run's *final*
  assistant message counts, a human abort doesn't, and an empty-but-successful
  reply is still a completion) and calls the state route with
  `FAILED` + `sessionError`. It posts nothing itself.
- The daemon (`Store.failWorkItemForSessionError`) owns the retry: with retries
  left it posts `[retry] Attempt n/N failed: <error>. Retrying in 5m…`, marks this
  attempt FAILED **and read**, and enqueues attempt n+1 — a *new* WorkItem (a
  WorkItem never moves backward) held READY until its backoff (`retryAt`) passes
  **and** the readiness probe reports ready (no point retrying into expired
  credentials). Once retries run out the attempt stays FAILED, **unread** — it
  lands in the Inbox — with `[failed] <error> after N attempts`.
- Policy: `retry: { maxRetries: 3, backoffMinutes: [1, 5, 15] }` in config.json
  (`resolveRetry`; 0 disables retrying; the last backoff repeats).
- Each errored attempt records its **error kind** (`errorKind`: `throttle`,
  `5xx`, `auth`, `context`, `other`) — the harness's classification when it sends
  one, else the daemon's reading of the text (`classifyModelError`) — and both
  comments name it: `[retry] Attempt 1/4 failed: <error> (throttled). …`. The
  kind is what the team-wide failover trips on ("Model Failover").
- Board tasks keep their position while a retry waits (the retry is just the
  task's next WorkItem); Solitary/Scheduled WorkDefs work the same.

*Why the daemon posts these comments* (the exception to "the agent writes its own
comment"): the retry decision and attempt count are the daemon's, and putting
them on the thread is what makes the attempts visible. Intermediate attempts are
marked read because they aren't news — the retry is; only the final outcome
should notify. A plain FAILED (the `fail` tool, a human) is never retried: that
was a decision, not an outage.

## Polling States

Some workflow states finish on an **external signal**, not when a teammate stops
typing: a CR state should create the CR, keep checking it for comments, post
revisions, and only finish once the CR is approved. A teammate state therefore has
a **completion** mode (`WorkflowState.completion`):

- `once` — the default, and exactly what every state did before: one run, which
  ends done (advance) or failed (stuck).
- `poll` — the state is a series of one-shot **checks**. Each check ends **done**
  (advance), **failed**, or **wait** (not yet). After a wait the daemon queues the
  next check once `pollEvery` (e.g. `"15m"`, at least `MIN_POLL_EVERY`, 1m) has
  passed, until a check is done or `pollTimeout` (default `DEFAULT_POLL_TIMEOUT`,
  7d, counted from entering the state) runs out. Then `onTimeout` applies:
  `manual` (the default) stops polling — no further check is queued — and leaves
  the task in the state flagged as needing a human, who marks it done (moves it on)
  or failed; `fail` fails it. Nothing is failed automatically under `manual`.

Durations are `parseDuration` strings (shared/duration.ts): `<n><unit>` parts,
units `s m h d w`; a bare number is refused as ambiguous. `validateWorkflow`
refuses a bad value, a poll field on a `once` state (it would silently do nothing),
and a `pollTimeout` shorter than `pollEvery`. On a **manual** state the fields are
ignored with a load warning, as a persona is: a manual state has no teammate.
The rule lives in one place, shared/poll-config.ts `pollConfigError`: the
daemon's `validateWorkflow` and the web UI's workflow editor (Single run vs Poll
until complete) both run it, so the editor can't accept what a save would refuse.

**WorkItems stay one-shot.** The state does the repeating; no teammate is held
between checks, and each check is a fresh WorkItem and a fresh session. Continuity
between checks comes from the **task thread**: the poll prompt states the contract
("Each run is one check; read the thread for what earlier checks did; post what you
did; finish with done when complete, wait if it isn't yet, fail if it can't be
done.") and quotes the teammate comments since the task entered the state as
"Earlier Checks".

**Wait is a terminal state, `WAITED`, not an outcome on `COMPLETE`.** Every
consumer of `COMPLETE` reads it as *finished*: the Story source advances the task,
an external source's `onItemTerminal` writes the outcome back, the Inbox and the
live announcements call it done, run history shows "Complete", the harness reports
`completed`. An outcome field would need each of them — plugins included — to check
it, and one that didn't would read a wait as done, failing unsafe. A new state fails
safe: a consumer that switches on `COMPLETE`/`FAILED` simply ignores it. `WAITED`
is terminal (the directory lease frees, the item is never reused), counts as a run
(Execution Count), and is created **read** — a wait isn't news; the outcome that
finally comes is (the same reasoning as an intermediate retry).

The agent ends a check with `POST /api/agents/work-items/:id/state`
`{ state: "WAITED", reason }`. Only a board task in a poll state may wait; anywhere
else the daemon refuses (400) and the item stays in flight, so the agent can still
finish it. The claim reply says `completion: "poll"` for a poll state, and the Pi
harness offers its `wait_for_next_check({ reason, details })` tool only then (Pi's
active tool set). Both are **additive**: an older harness never sends `WAITED` and
ignores `completion`, so no protocol bump (see "One Protocol, One Version"). The
agent writes its own `[wait]` comment, as it does for done and fail — after the
daemon accepts the wait, so a refused one leaves no misleading line.

**The task's poll record** (`TaskPollRecord`: `state`, `startedAt`, `lastCheckAt`,
`lastWaitReason`, `checks`) lives on the story's task entry next to its position
(`stories/<id>.json`, cached in `tasks.poll`), so it survives a restart like the
position does. Landing in a poll state starts a fresh record (re-entry ≡ first
entry: moving the task back in restarts the clock); landing anywhere else drops
it. On boot, the Story source's reconcile doesn't re-enqueue a poll-state task whose
latest item is `WAITED`: when the next check runs is the poll schedule's call, not a
restart's.

**The poll schedule** runs on the daemon tick (the Story source's `tick`, every
30s; `StorySource.runPollChecks`) — no timer per task. A task is *polling* while its
record is for the state it sits in, it hasn't timed out, its latest item is
`WAITED` and none is in flight; its story isn't pending (nor waiting on a
dependency) and it isn't pending itself. Then, at each tick:

- a check is **due** at the last check's end + `pollEvery`, and is queued as a new
  WorkItem through the normal enqueue path (so persona, story directory, CONWIP and
  claim work as for any item). **At most one** check is in flight per task;
- **readiness gating** works as for schedules (see "Readiness Gating", the same
  `canEnqueueNow` gate — so it applies only while a teammate is online): a due
  check while not ready isn't queued; the record is marked `heldForReadiness` with
  the probe's reason (`heldReason`, for display) and retried every tick. On
  recovery **exactly one** check is queued — missed intervals collapse — and the
  rhythm resumes from that check's end. A check that ran clears any hold;
- **timeout:** once `startedAt` + `pollTimeout` has passed and the last check
  waited, `onTimeout` applies and `timedOutAt` stops polling. `fail` turns that
  last check's WorkItem from `WAITED` into `FAILED` (unread, so it reaches the
  Inbox) — failing the check that last ran rather than inventing a run — so the
  task is stuck as after any failed run; `manual` leaves it for a human. Either way
  the daemon posts a `[timeout]` comment (the agent can't: none is running). The
  timeout is **never applied while held**: a timeout that falls due while not ready
  holds too, and on recovery one final check runs first; the timeout applies only
  if that check also waits (a done check advances as usual).

Polling stops when the task leaves the state (its record goes), its check is
canceled or failed (the latest item is no longer `WAITED`), or the story goes
pending; a story switched to a workflow without the state is guarded by the
workflow-switch check. A daemon restart resumes from the persisted record: a check
that came due while the daemon was down is simply due, once.

**Check now** (`POST /api/tasks/:id/check-now`, the task page's button) queues a
check immediately, outside the rhythm, if none is in flight. It is refused (409)
outside a poll state, for a pending task or story, and while the team isn't ready
— with the probe's reason in `readiness` rather than queuing a check that would
fail. A timed-out task's extra check doesn't resume polling; moving the task back
into the state does (it restarts the clock).

**The example: a CR state.** The demo team (mpt-demo-team `fixtures/team/`, and
MPT's copy in `tests/fixtures/demo/team/`) ships it as the `cr-review` workflow —
MPT has no built-in workflows to put it in:

```json
{ "states": [
  { "name": "in_progress",   "type": "teammate", "persona": "demo-coder" },
  { "name": "leader_review", "type": "manual" },
  { "name": "cr", "type": "teammate", "persona": "cr",
    "completion": "poll", "pollEvery": "15m", "pollTimeout": "7d", "onTimeout": "manual" }
] }
```

with a `cr` persona (`personas/cr.md`) that is the contract in words: each run is
one check; no CR for this task yet → create it and post its id to the thread;
otherwise read its comments and approval status; unaddressed comments → address
them, post a revision and a summary; approved → done; waiting on reviewers or a
revision just posted → wait with a one-line reason; rejected or abandoned → fail
with why. It names `cr` only as the example tool — the same persona fits any code
review system. Beside it, the cheap `approval-poll` workflow (`pollEvery: "1m"`,
persona `approval-watcher`: "wait until `approved.txt` exists in your working
directory, then done") stands an external signal in for a review, so the demo and
the e2e suite can watch a poll state without one: `tests/e2e/poll-flow.test.ts`
runs it on a scripted Pi — a check waits; with readiness forced not-ready
(`POST /api/readiness`) Check now is refused and the due check is held; on
recovery exactly one check runs; the signal file plus Check now finishes the task.

*Deferred:* a cheap per-state "did anything change?" command run before a model
is started, so a check with nothing new costs no tokens (TODO.md).

## Work Matching: Directory Affinity

Which agent works which item is decided by a soft **directory bias**, never a hard
gate. There are no capabilities, skills, or requirements. Each agent registers a
working `directory` (its pi cwd); a WorkDef (or its story) has an optional
`directory` copied onto its WorkItem. `getNextWorkItem` picks the oldest eligible
`READY` item by tier:

1. item `directory` == agent `directory` (my repo's work)
2. item has no directory (anyone's)
3. item `directory` != agent `directory` **and no online agent has that dir**
   (nobody's coming for it — the agent cds there and fails the item if it can't)

Directories are compared after `normalizeDirectory`: `~` expanded, trailing
slash stripped, and **symlinks resolved to the real path** (`fs.realpathSync`),
so `/home/u/repo` and `/local/home/u/repo` (via a `/home/u` symlink) match. A path
that doesn't exist or can't be read on the daemon's machine falls back to the
string form — normalization never throws. It's applied at write time *and* at
compare time in `getNextWorkItem`, so rows stored before resolution (or before
the path existed) still match without a migration.

Tier 3 is presence-based, not timed: if an online agent with the matching
directory exists, the item waits for it. `Story.pending` and unmet story
dependencies are independent gates (their items are never offered).

### Exclusive directory leases: one teammate per directory

Affinity decides *who* gets work; the **directory lease** decides *whether* it's
handed out at all. With `exclusiveDirectories` on (the default), a READY item
with a directory is skipped while another **active** WorkItem's directory
overlaps it. Active means `IN_PROGRESS` or `MORIBUND`; `COMPLETE`, `FAILED` and
`CANCELED` free the lease. Overlap means the same path or one inside the other,
compared by **path segment** after `normalizeDirectory` on both sides:
`/ws/mpt-dev` and `/ws/mpt-dev/my-pizza-team` conflict, `/ws/foo` and
`/ws/foobar` don't. The rules:

- **Only WorkItem directories lease.** A teammate's registered directory still
  drives the affinity tiers, but it never takes or blocks a lease.
- **No directory, no lease.** Items without a directory never take one and are
  never blocked, so they run in parallel with anything. This includes triage
  items when no leader is registered. Triage items that inherit the leader's
  directory do lease it.
- **Blocked items stay READY.** Nothing is re-queued. Once the lease frees, the
  oldest blocked item is picked up by the normal tiers.
- **MORIBUND keeps the lease.** A teammate that reconnects resumes its item
  without colliding with a newcomer in the same checkout. Nothing times a
  MORIBUND item out (see "Reaping"). A human releases a stuck lease by
  **force-failing** the item on the Queue page (optionally re-enqueuing it).
- **Claim is atomic.** `claimWorkItem` re-checks the lease inside a
  `BEGIN IMMEDIATE` transaction. Two agents offered overlapping items in the same
  instant can't both claim; the loser gets a 409 ("directory busy") and polls
  again.
- **Visible.** `GET /api/work-items` attaches `blockedBy` to a blocked READY
  item, and the Queue page reads "waiting — directory busy (<teammate>, <item>)".

*Why:* CONWIP only serializes the tasks *within* a story. Two standalone tasks,
two stories, or a story and a task aimed at one checkout used to run at once,
which meant clashing edits and tangled commits. The lease is coarse on purpose:
parent/child paths conflict because a commit in the parent repo sweeps up the
child's edits. Setting `exclusiveDirectories: false` (Config → Teammates)
restores unrestricted parallelism for teams that use separate worktrees.

The claim prompt tells the agent to `cd` into the directory and **read that repo's
AGENTS.md** before starting, since Pi only auto-loads project context from its
startup cwd.

*Why:* the only matching signal that ever mattered was "where the work happens."
Making it a *bias* rather than a filter retires the path-string bug class
(symlinks, mounts, trailing slashes) — a false-negative match merely loses the
preference; it never strands work. The directory *lease* (below) is the one place
a directory gates work, and it compares WorkItem directories only. Accepted
trade-off: any teammate can be pointed anywhere the process user can write.

### Favorite Directories

Since every piece of work names a directory, typing paths is the most repeated
chore in the UI. Every directory field is one component (`DirectoryInput`) that
offers the team's **favorites** first, then **recently used** directories, then
any caller extras (e.g. story homes in Spawn).

- **Favorites live in team config** (`favoriteDirectories`), normalized with
  `normalizeDirectory` — the same `~`/symlink resolution affinity uses — so a
  favorite is the same string agents register and WorkItems carry.
- **Recent is derived, not tracked**: online teammates' directories, then recent
  WorkItem directories, then story directories. Nothing extra to persist or
  drift. (An earlier version replaced favorites with an auto-maintained
  "recent capabilities" map; capabilities are gone, and an auto list alone
  never let you pin the handful of repos you actually use.)
- **Edited where used.** A star on each suggestion adds/removes a favorite
  immediately; the Config page lists them too. Favorites have their own
  endpoint and `PUT /api/config` ignores the field, so saving a Config draft
  loaded before a star was clicked can't silently undo it.

## WorkDefs & Parents: One Model for All Work

Every unit of work is a **WorkDef**: purely *authored* content (Goal / Acceptance
Criteria / Additional Context + `directory`, and an optional `persona` on
Solitary/Scheduled ones), stored as
markdown+frontmatter under `tasks/<id>/` with its own `comments.jsonl` and
`attachments/`. A WorkDef names its **parent** — the *enqueuer* that decides when it
emits WorkItems — and its type is derived from that parent, never stored:

| Parent | Type | Emits a WorkItem when |
|---|---|---|
| a **Story** (`stories/<id>.json`) | Board | its workflow position enters a teammate state (first entry or rework) |
| a **Schedule** (`schedules/<id>.json`) | Scheduled | the 5-field cron fires |
| a **Thought** (`thoughts/<id>.md`) | Triage | the triage sweep finds the note's text changed since its last analysis |
| an **external source** (`parentKind: external`, `parentSource`) | External | its sync reports a new revision of the item (see "Work Sources" below) |
| none | Solitary | you press **Run** |

All of them funnel through one `enqueueFor(workDefId)`; a teammate works "the next
thing" without caring where it came from.

**Invariant: `workdef.md` is authored content only.** All mutable runtime state
lives elsewhere — workflow status on the Story (`tasks: [{id, status}]`), cron and
`lastEnqueuedAt` on the Schedule — so the daemon never rewrites a `workdef.md`
except on an explicit edit. Frontmatter carries only structural metadata (title,
`parent`, directory, `persona`, `status: archived` when archived, and
`pending: true` while pending — activating is itself an explicit edit).
The one exception is a **mirrored** WorkDef: its content is authored in an
external system, so the daemon rewrites its `workdef.md` — but only from that
source's sync, never from an MPT edit (see "External sources" below).

**One route family per concern.** WorkDef operations — get/update/delete, enqueue,
comments, attachments, token usage — live under `/api/work-defs/:id` for *every*
kind, board tasks included. Only story-parent operations with no WorkDef analog live
under `/api/tasks` and `/api/stories/:id/tasks` (create-in-story, reorder, move,
delete-from-story).

*Why:* the WorkItem is the universal execution unit, so the thing that *defines*
work should be universal too; a separate board-task type duplicated comments,
attachments, and routes for no gain. Each WorkItem is self-contained — story-level
context plus the WorkDef's own goal and criteria carry continuity, so there is no
"result" field or "previous task" context threaded between tasks.

## Work Sources: WorkDef Kinds as Plugins

A **Work Source** is the plugin that owns one WorkDef kind — the *parent* in the
table above — and decides when its WorkDefs want a WorkItem. All four built-ins
(Story, Schedule, Thought, Solitary) now run on it, and the core supports an
external (pull-only) source — Jira, Asana, Taskei — through the same seam (see
"External sources" below), loaded from a team's plugin packages ("Plugin
packages" below) or, in development, the in-repo fixture. The interface is `daemon/sources/types.ts`; the registry
(`daemon/sources/registry.ts`, one per Store) maps a WorkDef to its source by
`parent.kind` — an `external` parent by its `parent.source` — with no parent =
the `"task"` source.

**Where the daemon branches on kind today** (the audit this design starts from;
✅ = through a source hook now, ⏳ = still inline, falls back when no source/hook):

| Where | Story | Schedule | Thought | Solitary | Hook |
|---|---|---|---|---|---|
| cron/readiness firing (`startTimers` → `runScheduler`) | — | ✅ `sources/schedule.ts` | — | — | `tick` |
| external pull (`startTimers` → `syncWorkSource`) | — | — | — | — | `sync` (+ `syncEveryMs`, `syncTimeoutMs`) |
| thread write-back (`addCommentForRef`) | — | — | — | — | `onComment` (→ `{ externalId }`) |
| thread read (`ingestExternalDefs` → `ingestExternalComments`) | — | — | — | — | `sync` → `ExternalDef.comments` |
| triage sweep timer (`runTriageSweep`) | — | — | ✅ `sources/thought.ts` | — | `tick` + `tickEveryMs` |
| `loadFromDisk`: admission + queue reconcile on startup | ✅ `sources/story.ts` | — | — | — | `reconcile` |
| `enqueueFor`: title/directory | ✅ story's directory | default | ✅ note title, leader dir | default | `resolveItem` |
| "once per revision" stamp (`triagedVersion`) | — | — | ✅ via `enqueueRevision` | — | `ctx.enqueueRevision` |
| `isWorkItemEligible` | ✅ story active + ready, teammate state | default | ✅ note active | ✅ `sources/task.ts` | `isEligible` |
| `setWorkItemState` (advance + admission) | ✅ advance, new position returned | — | — (result is `propose_work`) | — | `onItemTerminal` |
| claim prompt (`routes/agents.ts buildClaimPrompt` → `Store.buildPromptFor`, `prompt.ts`) | ✅ story + persona framing | base | ✅ triage prompt | base | `buildPrompt` (a triage-mode external item: the daemon's triage prompt) |
| assignment row at claim (`claimWorkItem`) | ✅ recorded | — | — | — | `onItemClaimed` (release on terminal/cancel/force-fail is the daemon's, unconditional) |
| `activateWorkDef` | ✅ enqueue in a teammate state, else admission | nothing (default) | nothing (default) | ✅ enqueue | `onActivate` |
| Run (`POST /api/work-defs/:id/enqueue` → `Store.runWorkDef`) | default | default | ✅ Triage now | ✅ refuse pending/in-flight | `run` |
| features (`featureForWorkDef`, `isWorkDefVisible`, `activeFeatureItems`) | ⏳ `workDefType` | ⏳ | ⏳ (always on) | ⏳ | — |
| routes: `propose_work` (agents.ts — any triage subject: a note's container or a triage-mode mirror), work-defs cron edit / triage-owned PUT·DELETE, `deleteSchedule` unparenting | — | ⏳ | ⏳ | — | — |

**The interface** (every hook optional; a missing hook means Solitary behavior):

```ts
interface WorkSource {
  id: string; apiVersion: 1;
  init?(ctx): void | Promise<void>;          // once, at registration
  tick?(ctx, now: Date): void;                // the daemon's timer (Schedule fires, Thought sweeps)
  tickEveryMs?(ctx): number | null;           // that timer's interval; default 30s, null = none
  label?: string;                             // display name ("Jira"); default the id
  mode?: "work" | "triage";                   // external: work the items (default) or triage them
  sync?(ctx): Promise<ExternalDef[]>;         // pull-only external sources: every item it has now
  syncEveryMs?(ctx): number | null;           // that poll's interval; default 60s, null = on demand
  syncTimeoutMs?: number;                     // one sync's budget; default 30s
  reconcile?(ctx): void;                      // the daemon just loaded from disk (Story: admission + queue)
  isEligible?(def, ctx): boolean;             // may a READY item still be handed out?
  resolveItem?(def, ctx): { title?; directory? };  // at enqueue
  buildPrompt?(def, base, ctx): string;       // at claim, given the daemon's base prompt
  onActivate?(def, { enqueue? }, ctx): WorkItem | null;  // a pending def was activated
  run?(def, ctx): RunResult;                  // the author pressed Run
  onItemClaimed?(def, item, memberId, ctx): void;         // leased (sync, inside the claim transaction)
  onItemTerminal?(def, item, ctx): ItemTerminalOutcome | void | Promise<void>;  // after COMPLETE/FAILED/
                                              // CANCELED; a sync { newStatus?, completed? } goes back to the agent
  onComment?(def, comment, ctx): { externalId }? | Promise<…>;  // a comment landed on its thread (write-back);
                                              // the posted comment's id, so it isn't pulled back in
}
// SourceContext: sourceId, teamDir, config(), options() (the source's own settings), log(), listWorkDefs(),
//   hasActiveItem(defId), enqueue(defId) → the single enqueueFor,
//   enqueueRevision(defId, revision, { force?, cursor? }), kv (sources/<id>.json),
//   upsertDef(ExternalDef) → the read-only mirror, readiness.canEnqueueNow()
// ExternalDef: { externalId, revision, title, goal, acceptanceCriteria?,
//   additionalContext?, directory?, url?, mode?, comments? }
// ExternalComment: { externalId, author, createdAt, body, channel? }
```

Defaults for a missing hook are Solitary's (eligible, the def's own title and
directory, the base prompt, nothing on terminal, Run = `runSolitary`: refuse a
pending or in-flight def, else enqueue) — except `onActivate`, whose default is
to do nothing (a Scheduled def waits for its cron; a triage def is never pending).

**Enqueue once per revision.** Triage was the prototype for what an external
source needs: a note is analysed once per edit, not once per sweep. That rule is
now core, `ctx.enqueueRevision(defId, revision)` (`daemon/sources/revision.ts`):
an in-flight item refuses; a `revision` equal to the one last handed over refuses
unless `force` (Triage now); otherwise it enqueues through `enqueueFor` and
stamps the revision **at enqueue** — so a change landing mid-run is due again
afterwards, and a failed run doesn't retry on its own. Revisions are opaque
(equality only), so a Jira `updated` or an etag works. The stamp lives in the
source's own `kv` (`sources/<id>.json`, key `revision:<defId>`) by default; the
Thought source passes a cursor onto the note's `triagedVersion` frontmatter so
nothing moved on disk. Triage's other rules — quiet period, empty, archived —
stay in the Thought source in front of the helper.

**Thought is always on.** It has no feature toggle (`featureForWorkDef` maps a
Triage WorkDef to none), so the Thought source is always registered; turning
auto-triage off (`triage.enabled: false`) only drops its timer and makes the
sweep a no-op — Triage now still works.

**Story is a source too.** `daemon/sources/story.ts` (`StorySource`) owns the
board's queue *policy*: CONWIP admission (WIP = 1 per story, `admitDependents`
for `dependsOn`), every position change (leaving a position cancels the
in-flight item; landing in a teammate state enqueues one — re-entry ≡ first entry;
the story's open/done follows its tasks), advancing on COMPLETE
(`onItemTerminal`, whose `{ newStatus, completed }` is what the agent's
state call returns), eligibility, the story-directory fallback, the persona +
story prompt, and admission + reconciliation on load (`reconcile`). Story
*persistence* — `stories/<id>.json`, the SQLite story/task cache, assignment
rows — stays in the Store and reaches the source as `StorySourceDeps`, and the
Store's board methods (`moveTask`, `updateTaskStatus`, `runAdmission`) are thin
entry points into it. So the core queue functions (`enqueueFor`,
`getNextWorkItem`/`isWorkItemEligible`, `claimWorkItem`, `setWorkItemState`,
cancel/force-fail, `activateWorkDef`) have no kind branches left; they only call
hooks. The claim's base prompt (`routes/agents.ts`) is kind-free too: framing is
the source's `buildPrompt`.

Refinements over the first sketch: the daemon owns the **timer** and calls each
source's `tick` (so `stopTimers` stops everything, and tests drive a source
synchronously) rather than each source starting its own in `init`; a source picks
its interval with `tickEveryMs` (Thought: the triage interval). The per-source kv
and `enqueueRevision` arrived with the Thought migration; `reconcile`,
`onItemClaimed`, and `onItemTerminal`'s outcome with the Story migration; `upsertDef`,
`label`, `syncEveryMs`/`syncTimeoutMs`, and CANCELED in `onItemTerminal` with the
external-source groundwork (below).

### External sources: pull only, mirrored, once per revision

A source that declares `sync` is **external** — the seam for Jira, Asana,
Taskei. They arrive as plugin packages ("Plugin packages" below); the in-repo
**fixture source** (`daemon/sources/fixture.ts`: a folder of markdown files, one
per item, a content hash as the revision) is the reference one, registered by
tests or by `config.dev.fixtureSource` (development only). The contract:

- **Pull only.** The daemon calls `sync()`; the source returns every item it has
  *now*. MPT never creates, edits, or deletes an external item: `PUT`/`DELETE
  /api/work-defs/:id` on a mirror and a `type: "External"` create are 409 with
  "change it in <source>". Status and comments flow back only through write-back.
- **Mirrored.** Each item becomes a read-only local WorkDef,
  `<sourceId>~<encoded externalId>` (namespaced, so sources can't collide with
  each other or authored defs; file-system safe and injective —
  `daemon/sources/mirror.ts`), with `parent: { kind: "external", id: externalId,
  source }` and a `url`. It's an ordinary WorkDef on disk, so prompts, the thread,
  attachments, Run, and the UI work offline and need no special case. Its
  `workdef.md` is written **only by sync** (or `ctx.upsertDef`) — the documented
  exception to "authored-only": the content is authored, just elsewhere. The
  runtime state stays out of it, in `sources/<id>.json`: `mirror:<defId>` (the
  revision mirrored — an unchanged one is no write), `revision:<defId>` (last
  handed to a WorkItem), `vanished:<defId>`.
- **One WorkItem per revision.** After mirroring, the daemon runs
  `enqueueRevision(defId, revision)`: a new revision enqueues once; an unchanged
  one never re-runs, however often it syncs; a revision that lands while an item
  is in flight waits for it and runs on the next sync. **Readiness** holds new
  revisions (mirrored, not enqueued, nothing stamped) until the daemon can
  enqueue again, like a Schedule's hold — no backlog, one run on recovery.
- **Vanished → archived, never deleted.** An item sync no longer reports has its
  mirror archived (its thread is history) and a still-READY item withdrawn; an
  in-flight one finishes. If it comes back it's restored. A mirror a *person*
  archived stays archived (its content kept current) and doesn't run.
- **Write-back.** `onComment` fires for every comment added to a mirror's thread
  (a person's, the teammate's completion summary, the daemon's `[retry]`), and
  `onItemTerminal` for COMPLETE, FAILED, and CANCELED (the agent, a person's
  cancel, a forced fail). Both are fire-and-forget: called right after the fact
  (so a closing comment arrives before the state change after it), an async
  hook's promise is never awaited, and a throw or rejection is logged — the
  agent protocol never waits on, or fails because of, the external system.
  A comment that came *from* the source never fires `onComment` ("A mirrored
  thread" below).
- **Isolation.** Each sync runs under `syncTimeoutMs` (default 30s) in
  `SyncRunner` (`daemon/sources/sync.ts`): a source that throws, rejects, times
  out, or returns garbage is logged and backed off (30s, doubling, capped at
  30 min; **Sync now** — `POST /api/sources/:id/sync` — ignores the
  backoff); a sync still running is never started twice; each source has its
  own timer and state, so one failing or slow source never stalls the daemon or
  another. (This is in-process isolation; running a plugin in a Worker or
  subprocess is part of the deferred package-loading work.)
- **A generic UI.** Each registered external source gets a read-only Work
  tab (`/work/source/<id>`): its mirrors with the external link, last
  revision, latest WorkItem state, and run count. A mirror's detail is the
  ordinary WorkDef page with editing off and **Open in <source>**. No source,
  no tab.

#### A mirrored thread: pulled, deduped, never echoed

The mirror's thread mirrors the item's too. A source reports an item's
comments as `ExternalDef.comments` — `{ externalId, author, createdAt, body,
channel? }`, `channel` naming one of the source's threads (SIM-T's
Correspondence and Worklog; Taskei has one list) — and after mirroring the
item the daemon merges them into its `comments.jsonl`
(`daemon/sources/comments.ts`, `Store.ingestExternalComments`):

- **Merged, not replaced.** A comment the thread already has is skipped, by the
  source's comment id per item; the rest are appended oldest first as `{ from:
  author, body, at: createdAt, external: { source, id, channel, author } }`.
  Omitting `comments` leaves the thread alone (a source may fetch threads only
  for items that changed); a comment missing from the list isn't deleted, and
  an edit isn't re-read — the thread stays append-only.
- **Not content.** A comment isn't a revision: it never rewrites `workdef.md`,
  never enqueues a WorkItem, and is merged even on an unchanged revision or a
  person-archived mirror. A source keeps comment activity out of its
  `revision`, or every comment re-runs the item.
- **Never echoed.** Inbound comments are appended directly, not through
  `addCommentForRef`, so `onComment` doesn't fire for them (and `notifyComment`
  refuses anything marked `external`, belt and braces).
- **MPT's own posts come back once.** `onComment` may return — or resolve with —
  `{ externalId }`, the id the source gave the posted comment; the daemon
  records it in the source's kv (`wroteback:<defId>:<commentId>`), so when sync
  reports it the merge skips it: it's already in the thread, as the MPT
  comment. While an async write-back is in flight, that item's new comments
  wait for the next sync (bounded at two minutes, so a hung hook can't freeze
  the thread) — a sync racing the post would otherwise see it before its id
  is known. A source that can't learn the id filters its own posts out itself.
- **Shown with where it came from.** The Thread sorts by each comment's own
  time (a pulled comment is appended at sync, dated when written) and badges
  an inbound one with its source and channel. The triage prompt leaves them
  out of "Earlier Analysis"; surfacing them in the prompts is TODO.md.

*Why on `ExternalDef`, not a separate hook:* the source already fetches the
item in `sync`, the merge is idempotent, and "omitted = unchanged" lets a
source skip the extra calls when it wants — one path, no new timer. *Why
dedupe on the thread, plus kv for write-backs:* inbound comments carry their
id in the file that holds them, so nothing can drift; only MPT's own posts,
which are in the thread under MPT's comment, need a separate record. Additive
(optional fields, a widened return type), so `WORK_SOURCE_API_VERSION` stays 1.

#### Triage mode: the mirror is the triage subject

A source can mark its items **triage-only** — `mode: "triage"` on the
`WorkSource`, or per item on its `ExternalDef` (the item's wins; default
`"work"`). A triage-mode item isn't worked; a teammate *triages* it, exactly as
Auto Triage does a note ("Auto Triage: a Note Is a Parent"): it posts an analysis
with `propose_work`, and you accept or reject each proposal. Accepting creates
the real work and never starts it; nothing ever runs the external item itself.
The motivating case is a ticket queue (a resolver group's tickets) you want
turned into proposed tasks rather than handed straight to a teammate.

- **The read-only mirror is the subject.** No container is created: the
  mirrored WorkDef's own thread (`comments.jsonl`) holds the analyses,
  proposals, and appended decisions — the same structured-comment model, the
  same fold. The created work's `origin` names the mirror (`{ workDef,
  proposal }`, frontmatter `originWorkDef`), as a note's names the note.
- **A new revision is the turn.** Enqueueing is unchanged — once per revision
  from the sync loop, behind readiness — so an item is re-triaged when it
  changes in the external system and never otherwise. **Run** on it is
  **Triage now**: force a run of the revision currently mirrored (the only way
  to retry a failed one).
- **The daemon owns how it runs.** The mode is recorded with the mirror (kv
  `mode:<defId>` in `sources/<id>.json`, refreshed on every sync — so it
  survives a restart and a source can flip it without a new revision). For a
  triage-mode mirror the daemon, not the source, decides the WorkItem title
  ("Triage: <title>"), its directory (the mirror's, else the leader's — the
  note rule), the prompt (the item's triage persona — required, see "Work Source personas" — + the mirror's *current*
  content, open stories, earlier analyses, and what you decided), and Run
  (`daemon/sources/external-triage.ts`). The source's other hooks —
  eligibility, write-back of comments and terminal states — still apply; the
  analysis and decisions aren't comments, so nothing is written back about
  proposals (write-back of proposals is out of scope).
- **Decisions by WorkDef.** `propose_work` takes any triage subject's item
  (a note's container or a triage-mode mirror) and still refuses any other; the
  accept/reject routes for a mirror are `/api/work-defs/:id/triage/…`, sharing
  the note routes' logic.
- **The UI is the note's, on the mirror's page.** The mirrored WorkDef's page
  leads with a **Triage** tab — the item read-only with **Open in <source>**
  beside the same analysis/proposal components a note's triage page uses — and
  its Run is **Triage now**. Its row on the source's Work tab wears a note's
  triage badge, and a finished triage run lands in the Inbox linking to that
  tab. A question is answered where the item lives: a new revision is the turn.

*Why the mirror, not a container like a note's?* A note needs a container
because a note isn't a WorkDef; a mirror already is one, with a thread, and its
content is kept current by sync — which is exactly what the prompt should read.
Adding the mode is additive (optional fields), so `WORK_SOURCE_API_VERSION`
stays 1.

*Why pull only, and a mirror:* the external system stays the source of truth
for *what* the work is — two-way editing would need conflict resolution MPT has
no business owning — while MPT owns *running* it. A local copy (not a live
fetch at claim time) keeps a claim, a prompt, or the UI from depending on the
external system being up, and lets the thread live where every other thread does.
The revision is the source's own change marker, so "has it changed?" needs no
diffing and an etag works as well as a timestamp.

**Invariants** — what a source can't change, by construction:

- The daemon still owns the queue, leases, retries, readiness, and directory
  matching. A source decides *when* and contributes *what*; it never leases.
- Every WorkItem is created by the single `enqueueFor`; `ctx.enqueue` is it.
- Pending WorkDefs never enqueue (`enqueueFor` refuses them, whatever the source).
- `workdef.md` stays authored-only: a source's runtime state lives in its own
  files (a Schedule's `lastEnqueuedAt`/`heldForReadiness` in `schedules/<id>.json`,
  a note's `triagedVersion` in the note, anything else in `sources/<id>.json`).
- A source's failure is contained: a throwing `tick` is logged and the other
  sources still tick; a failing `onItemTerminal` or `onComment` never undoes the
  state change or the comment; a failing or slow `sync` backs only itself off.
- External sources are pull only: their WorkDefs are mirrors, written by sync alone;
  their threads are append-only, and a comment from the source is never written back to it.

*Why:* per-kind `if (def.parent?.kind === …)` branching was spread through
store.ts, features.ts, prompt.ts, and the routes, so adding a kind meant touching
all of them. Naming the hook points makes each kind one file, and makes "a kind
from somewhere else" a plugin rather than a fork — which "Plugin packages"
below makes real: third-party sources load from npm, git, or a local folder.

### Plugin packages: declared per team, like pi's

A team declares plugin packages in its own `config.json` — `packages`, per team
rather than per machine, because what a team pulls work from (its Jira project,
its tracker) is a property of the team. Each entry is a spec string or
`{ source, config }`, in pi's forms: `npm:<name>[@version]`; git as
`git:<host>/<path>[@ref]`, `https://…[@ref]`, or `ssh://…[@ref]` (the ref is
after the last `@` in the path, so `ssh://git@host/…` works); or a local path
(absolute, `./`, `../`, `~/`; relative to the team dir). `daemon/plugins/spec.ts`
parses them into npm / git / local specs, each with an **identity** — the npm
name, the git URL without ref or `.git`, the resolved absolute path — so
equivalent declarations load once (the first wins). A bad entry is a returned
error, logged and skipped; it never stops the daemon.

**Per-source settings.** The object form's `config` reaches every source the
package provides as `ctx.options()` (frozen; `{}` for built-ins and sources
registered in code without `options`; replaced only by a settings Save, which
re-inits the source). **Secrets are referenced, never inline:**
a source takes an env var *name* (`"tokenEnv": "JIRA_TOKEN"`) and reads
`process.env`, so config.json stays shareable.

#### Plugin settings: configSchema and preview

A plugin may *describe* its settings — `WorkSource.configSchema`, a plain JSON
Schema subset (an object of string / number / integer / boolean / enum /
string-array fields, nested objects one level deep) with UI hints (`title`,
`description`, `placeholder`, `default`, and `format: "env-var"` for a secret
reference, which must be a variable *name*) — so the Config page can render a
form instead of asking people to hand-edit JSON, and the daemon can say *which
field* is wrong. Why a subset and an in-house validator
(daemon/sources/config-schema.ts): a settings form needs nothing more, the
subset maps one-to-one onto inputs, and a full JSON Schema engine would be a
heavy dependency for it. A schema outside the subset is reported, not enforced.

**Where a source's settings live.** A package entry has one `config`, but a
package can ship several sources (MPTSimWorkSources: `sim-t` and `taskei`).
The model: **a schema per source, describing that source's block**, and
`configScope` says where the block is — `"package"` (the default; the whole
`config`, as every single-source plugin already reads it) or `"source"`
(`config[<sourceId>]`, the recommended layout for multi-source packages, and
what MPTSimWorkSources already reads). `ctx.options()` and a factory's
`options` stay the whole `config` either way, so no existing plugin or config
changes meaning; the scope only tells the daemon which part to validate, edit,
and write back (`withSourceConfigBlock` keeps the sibling sources' blocks).

**Validation never refuses a source.** At load the loader checks each source's
block against its schema and logs the mismatches (`[plugins] … warning:`),
recording them in `PluginLoadStatus.warnings`; the source still loads — it
may well cope (defaults), and refusing it would turn a typo into an outage.
Drafts are a different matter: a preview (and a save) of invalid settings is
refused with the field errors.

**Preview: what it would pull, with no side effects.** `WorkSource.preview(ctx,
draftOptions)` returns `{ items, warnings?, note? }` for draft settings,
before they're saved. No side effects is enforced, not just asked for:
`previewSource` (daemon/sources/preview.ts) hands the hook a restricted
context whose `options()` is the draft, whose `upsertDef` / `enqueue` /
`enqueueRevision` do nothing (logged, and surfaced as a warning), and whose kv
writes land in a scratch overlay that is thrown away. It's bounded by
`syncTimeoutMs`, and runs whether the source is on or off — checking settings
before switching a source on is the point. Without a `preview`, an external
source is previewed by running its `sync` on that context: right for a sync
that reads `ctx.options()` and has no side effects of its own. A plugin whose
sync writes elsewhere, pages through a kv cursor (it would see only the
delta), or captured its settings in its factory (the draft wouldn't reach it)
implements `preview`. Both are optional fields, so `apiVersion` stays 1.

**Saving: re-init in place, not a restart.** The Config page saves through
`PUT /api/sources/:id/config` (daemon/routes/sources.ts): validated like a
preview, written into the package entry's `config` in config.json (the
source's block per `configScope`, every other entry and key kept), then
**re-initialized**: its `ctx.options()` swapped (the same ctx object reads the
new frozen settings, so one a source kept from its first `init` sees them),
`init` called again and awaited (bounded by `syncTimeoutMs`), its sync backoff
forgotten — the failures were about the old settings — and, if it's switched
on, a sync started at once. Every source of the package is re-inited, since
they all read that one `config`. So **`init` may run more than once and must be
idempotent**. Re-init deliberately isn't teardown-and-re-register: the source
object, its kv, its mirrors, and the daemon's timers are untouched, so a Save
can't orphan anything; the price is that a factory's `options` argument and the
intervals read at `startTimers` (`syncEveryMs`, `tickEveryMs`) still need a
restart. A re-init that throws keeps the new settings saved — the person just
asked for them — and marks the source errored (`initError`) until a later
save succeeds. **Secrets stay out of the browser:** the list redacts
secret-looking values and shows env-var references only by name (and whether
the variable is set); a redacted value sent back unchanged keeps the stored
one. **Preview is rate-limited** per source (one at a time, then a short
cooldown): it calls the external system, and a mashed button must not become a
stampede. **Saves go to the team's config.json**, the only file the daemon
reads; a demo team's `plugins.local.json` overlay is merged into it by the demo
repo's setup script, so a UI save lasts until that team is reset — copy settings
worth keeping back into the overlay.

**The Sources tab: one place per source.** Config → Sources (the UI over these
routes) is where a plugin is switched on/off, set up, previewed, and saved —
and it's the *only* control for an external source's toggle: Config → General
→ Work items keeps the built-in kinds and links there, rather than offering a
second switch that could drift from the first. The two sit on different
timescales, so they save differently: a source's on/off applies at once (like
the disconnect it can turn into), sent as a `PUT /api/config` naming just that
feature built from the daemon's *current* config, so a click doesn't also save
another tab's unsaved draft; its settings have their own **Save** (`PUT
/api/sources/:id/config`), never the page-wide one. The form is generated from
the schema and is only a draft-shaper — an emptied input *unsets* the key
(the default applies) rather than writing `""`, keys the schema doesn't name
are kept as they are, and validity is the daemon's call (its field errors are
shown inline). A schema outside the subset falls back to the JSON editor a
schema-less source gets, rather than a half-right form. Preview always sends
the *unsaved* draft — "what would these settings pull?" is the question you
ask before saving.

**Installing** is `mpt plugins add|list|remove|update` (cli/plugins.ts), the
same split as pi's `pi install`: the CLI fetches and edits config.json, the
daemon only loads. npm and git packages go under `<teamDir>/packages/`, installed
with `--omit=peer` so the host package a plugin peer-depends on resolves to the
daemon's own copy. A package is validated (manifest present, entries exist,
personas lint) before config.json changes, so a bad add leaves nothing behind. **Pinning**
follows the spec: an npm version or a git tag/commit is pinned and `update`
leaves it alone; no version, no ref, or a branch ref follows upstream.
**Build-system agnostic:** the contract for a git package is that it installs
and builds with plain npm against the user's configured registry, or ships its
`mpt.sources` entries prebuilt (committed) — MPT never detects Brazil or any
other build system. A prebuilt package with no runtime dependencies needs no npm
at all; a failed npm step quotes npm's stderr and restates the contract.

**Loading** (`daemon/plugins/loader.ts`) happens once, at startup — adding or
removing a package needs a restart (a package's *settings* don't: see "Saving"
above). A local path loads in place; an npm or git package loads from
the copy under `<teamDir>/packages/`. **Install on start, pi-style:** a
configured npm/git package whose install dir is missing (a fresh clone of the
team's config) is installed by the daemon before loading, through the same code
as `mpt plugins add` but without touching config.json — each on its own, bounded
by a timeout, attempted once per startup; a failure is that package's load
status and the rest still load. Local paths are never installed or modified. The package's package.json
`"mpt": { "sources": [...] }` lists entry files and `"mpt": { "personas": [...] }`
persona files (either, or both; "Persona packages" below); other keys under `"mpt"`
are ignored, leaving room for plugin kinds that aren't Work Sources. Each entry is
`import()`ed and its default export is a `WorkSource` or a factory
`(options, { teamDir })` returning one. Plugins register after the built-ins
through the same registry checks (apiVersion, duplicate id, file-safe external
id), so a plugin can't shadow `task` or another plugin. **One bad plugin never
stops the daemon:** every failure — bad spec, missing install or manifest, a
throwing or hanging import or factory, a refused registration — is logged with
`[plugins]`, recorded in that package's status (`GET /api/sources`
`plugins`, `mpt doctor`), and skipped. Isolation is by error handling, not by
process: a plugin runs in the daemon with its permissions (TODO.md "Isolation").

**Host types, pi-style.** A plugin gets its types and constants from the host,
not from a copy of its own: it imports from `my-pizza-team/plugin` (the
package's `./plugin` subpath export, `plugin/index.ts` — the `WorkSource` /
`SourceContext` types and the types in their signatures, plus
`WORK_SOURCE_API_VERSION` and `SOURCE_ID_PATTERN`; nothing store-internal) and
declares `"peerDependencies": { "my-pizza-team": "*" }`. That is pi's model for
its extensions, and for the same reason: a bundled copy would carry stale
constants and types that drift from the daemon actually running it. Before the
first plugin import the loader registers a Node resolve hook
(`module.registerHooks`, daemon/plugins/host-resolve.ts) that answers
`my-pizza-team/plugin` with the running daemon's own module — so it resolves
for a plugin that installed nothing (installs use `--omit=peer`; a local folder
may have no `node_modules`), and a plugin that did install its own copy still
gets the host's. Types are erased at runtime, so only the constants actually
travel through the hook; the published `.d.ts` are for the author's editor and
`tsc`. docs/PLUGINS.md "Writing a Work Source plugin" is the author-facing version.

## Pending: Write, Review, Activate

A WorkDef can be saved as **pending**: written, read, and revised by you or the
assistant, but invisible to the machinery that turns work into WorkItems. Then
**Activate** ends pending, in one direction only, and locks the definition.
(Until this was renamed it was called a *draft*, and Activate was *Publish*;
see "Old spellings" below.)

- **A pending WorkDef never gets a WorkItem, and the refusal lives in one place.**
  `enqueueFor` is already the single WorkItem creator, so it refuses a pending
  WorkDef — which covers Run, the scheduler, board admission, a move into an
  teammate state, boot-time reconcile, and re-enqueue, including any path added
  later. The routes and the scheduler also check for pending so they can give a
  clear reason (a Run on a pending WorkDef is a 409 that says "activate it first";
  a pending cron child doesn't hold its schedule for readiness).
- **On the board a pending task holds its place.** Admission takes a story's next
  `todo` task in order. If that task is pending, nothing is admitted and the story
  waits. Tasks in a story are *sequential*: step N+1 may assume step N's commit,
  so skipping past a pending task would run work out of order — the failure CONWIP
  exists to prevent. A pending task dragged straight into a teammate state keeps the
  CONWIP token with no WorkItem, which is the same "hold" made visible on its card.
- **Activating hands it to its parent's normal rule** rather than inventing a
  new one: a Solitary task is enqueued (the default for creating one;
  `enqueue: false` activates without running), a board task re-runs admission (or,
  if it already sits in a teammate state, gets its WorkItem there), and a Scheduled
  job waits for its next cron firing.
- **Active means locked.** After activating, a PUT that touches the
  definition (title, goal, criteria, context, directory) is refused. The
  definition is what a WorkItem *ran*: editing it afterwards would make the thread
  and Inbox describe work nobody did. Revisions go where they already went —
  a comment on the thread, then Run (or a move back into a teammate state), so the
  next attempt's prompt carries the change on top of an unchanged definition. A
  scheduled job's cron lives on its Schedule, not the definition, so it stays
  editable.
- **Absent means active.** Only pending WorkDefs write `pending: true`, so every
  WorkDef from before pending existed is active with no migration. Triage
  containers are never pending — their note is their definition.
- **The assistant writes pending work; you activate it.** `add_task`,
  `create_task`, and `create_schedule` take `pending`, and `get_task` /
  `edit_task` revise a pending task, so the assistant can write work up for
  review. `activate_task` exists, but its guidance is to use it only when you
  ask: the point of pending is that a human reads it first.
- **Old spellings.** A `workdef.md` with the pre-rename `draft: true` is from
  before 0.36.0 and is refused at startup (see "Upgrading from before 0.36.0"). For
  one release the API still accepts `draft: true` in create requests
  (WorkDefs, board tasks, a story's inline `tasks[]`) and `POST
  /api/work-defs/:id/publish` as aliases, so an older Pi extension keeps working
  against a newer daemon; responses only carry `pending`. Both aliases go in the
  next release.

*Why a flag and not another parent or a separate store?* A pending WorkDef is the
same authored document in the same place, with the same thread and attachments:
you may want to discuss it before it runs. Only *whether its parent may enqueue
it* changes, and that is exactly the one question `enqueueFor` answers.

### Pending stories: the same word, reversible

A story has the same three-stage lifecycle as everything else — **pending →
active → archived** — but for a story pending is a **hold**, so it goes both ways
(active ⇄ pending). It replaced two older mechanisms: the story `paused` flag and
the **backlog** (a `backlog/` directory a story — and every story that
transitively depended on it — was moved into).

- **Pending stops new work, not running work.** `runAdmission` admits nothing
  for a pending story and `getNextWorkItem` never offers its READY items. A task
  already IN_PROGRESS is left alone: it finishes, its COMPLETE advances it as
  usual, and a READY item that advance creates simply waits. Cancelling the
  in-flight run would throw away work for no gain; the hold is about what comes
  *next*.
- **Dependents just wait.** A story that `dependsOn` a pending story isn't ready
  (its dependency isn't done), so it waits on the board where it is. The backlog
  instead moved the whole dependency chain off the board so nothing looked
  broken; a waiting dependent isn't broken, and moving it lost its place.
- **A flag in `stories/<id>.json`, not a directory.** Pending is a state of a
  live story, so it stays in `stories/`, loaded and indexed like any other — a
  pending story is just a row on Work → **Pending**, and toggling is one field
  write, not a file move plus a reload. The UI, API (`pending` on create/PUT,
  `POST …/pending|activate`), and the assistant's `create_story` / `edit_story`
  all say *pending*.
- **Old files are refused, not migrated.** 0.26–0.36 rewrote `paused` and
  `backlog/<id>.json` on load; a team that still has them is from before 0.36.0
  and the daemon won't start on it (see "Upgrading from before 0.36.0"). For one
  release the API still accepts `paused` as an alias of `pending`.

### Archived stories: a flag in place, too

Archiving a story used to move `stories/<id>.json` to `archived/<id>.json` — the
last lifecycle state still stored as a directory once `backlog/` became the
`pending` flag. Now an archived story stays in `stories/<id>.json` with
`archivedAt` (the flag) and its `synopsis` written in, the way an archived WorkDef
keeps `status: archived` and an archived thought keeps its status.

- **One place per story, whatever its state.** Its file never moves, so nothing
  that names it by path (its tasks' WorkDefs, comments, attachments, usage rows)
  has to follow it, and archiving is a field write, not a move.
- **Still off the board.** `loadFromDisk` skips an archived story and its tasks,
  so the board, CONWIP admission, and reconcile never see it; a story that
  `dependsOn` it treats it as done (it's missing from the active cache). The
  story routes treat it as not found, and create refuses its id, so it can't be
  clobbered or edited. `GET /api/archived` and Work → **Archived** read it by the
  flag; their shape is unchanged, and archiving is still one-way.
- **Old files are refused, not migrated.** Up to 0.36.x a legacy
  `archived/<id>.json` was moved into `stories/` on load; one still there is from
  before 0.36.0 (see "Upgrading from before 0.36.0"). Nothing reads `archived/`.

### Pending schedules: reversible, no catch-up

A **Schedule** (the cron parent of a Scheduled job) is pending the way a story
is: a reversible hold (active ⇄ pending), a `pending: true` field in
`schedules/<id>.json`. It is how you pause a recurring job without deleting it.

- **Two flags, one rule: a job fires only when both are active.** The Schedule's
  `pending` is the reversible "don't fire" switch; the child WorkDef's `pending`
  is the one-way "definition still under review" state from above. Either one
  stops the job. They're checked in that order — `runScheduler` skips a pending
  Schedule outright, then leaves pending children out of an active Schedule's
  firing — so a pending Schedule wins over any active child, and a pending child
  never fires through an active Schedule. Creating a job "as pending" (New
  Scheduled Job's **Save as pending**, `create_schedule` with `pending: true`)
  still means a pending *definition*: that's the reviewable, editable state, and
  its one **Activate** is all it takes to start. The Schedule toggle (**Make
  pending / Activate** on the Schedule page and the job's page, `POST
  /api/schedules/:id/pending|activate`, the assistant's `set_schedule_pending`)
  is for pausing and resuming an active job afterwards. **Run now** is a manual
  run, not the cron, so a pending Schedule doesn't block it (a pending
  definition does).
- **Pending means invisible to the scheduler.** No cron firing, no
  `lastEnqueuedAt` advance, and no readiness hold — a held occurrence is cleared
  the moment the Schedule goes pending, so it can't come back as a catch-up run.
- **Reactivating resumes at the next occurrence; nothing is back-filled.** The
  scheduler never replays missed minutes anyway (`isCronDue` only asks "does
  *this* minute match?"), but two edges could still fire something skipped:
  the held-for-readiness marker (cleared above) and the activation minute itself
  (a 09:00 cron activated at 09:00:20 would otherwise fire on the 09:00:30 tick,
  though 09:00 was passed over while pending). So activating stamps
  `resumedAt`, and the cron cursor is the later of `lastEnqueuedAt` and
  `resumedAt`: only a minute strictly after it can fire. A week of pending is
  zero runs, then the next scheduled one.
- **Absent means active.** Schedules written before this have no `pending`
  field and keep firing; there is nothing to migrate.

## Execution Count: Derived, not Counted

Every WorkDef view carries `executionCount` — how many WorkItems were created for
it — and `lastRunAt`, the latest one's enqueue time. The Tasks page uses them to
find the work nobody has started yet: count 0 is "never run".

- **Derived from `work_items`, never stored.** `enqueueFor` is already the single
  WorkItem creator, so the WorkItem table *is* the record of every run; one
  `GROUP BY work_def_id` (indexed) answers the whole list in a single query. A
  stored counter would be a second copy that has to be kept in step on every
  enqueue, cancel, and delete, and the obvious place for it — `workdef.md` — is
  off limits by the "authored content only" invariant ("WorkDefs & Parents").
- **CANCELED doesn't count; everything else does.** A cancel withdraws an attempt
  (a human cancels a READY item; a board move cancels the item it supersedes), so
  it isn't a run of the work. READY and in-flight items *do* count: work that is
  queued or running is not "something to do". FAILED counts — it ran.
- **Archiving changes nothing.** An archived WorkDef keeps its count; the lists
  already decide whether to show archived defs.
- **It is as durable as the WorkItem table.** WorkItems are runtime state in
  `state.db`, kept across restarts but not rebuilt from the team dir (the same
  holds for the Inbox's history). Deleting `state.db` resets every count to 0,
  which is acceptable for a sort/filter aid; the usage ledger remains the durable
  record of what ran.
- **Templates have none.** A template never emits WorkItems ("Task Templates").

## Auto Triage: a Note Is a Parent

A teammate reads each note you've changed and replies with an analysis of it. The
note is the parent that enqueues that work, so triage needed no new machinery: the
thread, attachments, usage, and the Inbox entry are a WorkDef's, and "whose turn is
it" is answered by the note itself.

**The subject is a note or a triage-mode mirror.** Everything below is written
for a note, the first subject, but the machinery is about a *triage subject*: a
WorkDef whose thread holds analyses, proposals, and decisions, and whose content
the prompt reads fresh at claim time. There are two kinds (`triageSubjectOf`):

| | A note | A triage-mode external item |
|---|---|---|
| The WorkDef | `triage-<noteId>`, a container created lazily | the read-only mirror `<source>~<id>` itself |
| Content in the prompt | the note's current text | the mirror's current content (kept current by sync) |
| The turn | you edit the note (a new version, past the quiet period) | the item changes in its source (a new revision) |
| Enqueued by | the hourly sweep (`ThoughtSource.tick`) | the sync loop, once per revision (`enqueueRevision`) |
| Created work's origin | `{ thought, proposal }` | `{ workDef, proposal }` |
| Where you decide | `/thoughts/:id/triage` | the mirror's **Triage** tab |

The instructions (a triage persona), `propose_work` and its validation, the
structured-comment + appended-decision model, the fold, the badge, "accepting
creates, never starts", and the Inbox row are shared, not duplicated.

*Why the mirror's revision is the turn.* The turn rule exists so a subject is
re-read when *you* have said something new, and never otherwise. For a note that
signal is its text moving on; for an external item the only thing that can say
something new is the external system, and its revision is already exactly that
marker — the one the sync loop uses to run a work-mode item once per
revision. Reusing it means no second cursor, no sweep, and no quiet period (the
source decides when an item is "done being edited" by when it reports a new
revision), and the same readiness hold and "an in-flight run defers the next
revision" rules apply for free. It also tells you where to answer a question:
in the item's source, since the mirror is read-only. Details in "External
sources" — "Triage mode: the mirror is the triage subject".

- **The WorkDef is a container, not authored work.** `triage-<noteId>` is created
  lazily the first time a note is due, and holds nothing but a title and its parent.
  The instructions live **once**, in the persona config `triage.persona` selects
  (unset = `builtin:triage`; formerly `triage.md` — see "Personas"), and the prompt is assembled at claim time from those plus the
  note's *current* text, its group name, the open stories, and any earlier analysis.
  Copying the note into `workdef.md` would mean rewriting an authored file on every
  edit, which "WorkDefs & Parents" forbids. The *WorkItem* title is resolved at
  enqueue ("Triage: <the note's first line>"), so the queue and Inbox read as the
  note rather than as `triage-th-1790…`.
- **Turns: you edit the note, the teammate comments.** A note is due when it is
  active, non-empty, has no run in flight, and its text has moved on since the
  version last handed over — which is stamped **at enqueue**, on the note (as a
  Schedule keeps `lastEnqueuedAt`). Stamping then, rather than when the analysis
  lands, is what makes an edit *during* a run survive: it lands after the stamp, so
  the next sweep sees it. It also means a **failed run counts as analyzed**, so a
  note that breaks triage doesn't cost a run every hour; **Triage now** retries it.
- **An hourly sweep, not a Schedule.** A Schedule enqueues one WorkDef; a sweep
  enqueues many, so it's a daemon timer beside the scheduler. It skips notes edited
  in the last few minutes (`quietMinutes`), so it never reads a half-written
  thought — they go in the next pass. On by default, and every non-archived,
  non-empty note is eligible, so the first sweep covers the whole board.
- **It runs like any other work.** In the leader's directory (the one place with
  project context; with no leader registered it has none, so any teammate may take
  it), at no special priority — the queue is oldest-first within directory tiers.
- **The note owns it.** Archiving a note archives its WorkDef and cancels a queued
  run; deleting one deletes the thread; restoring brings it back. The generic
  WorkDef verbs refuse a triage container (409 naming the note) so nothing can edit
  a thread out of step with what it's about; "Run" on one means Triage now.

**Proposals are structured comments; decisions are appended.** The analysis is a
comment in the note's triage thread carrying an `outcome` — `proposals`, `nothing`
("a reference note; nothing to create"), or `question` (it needs one thing from you
first) — plus, for `proposals`, the work itself: `task`, `story-task`, `story`, or
`schedule`, each with the fields that kind needs. Structured so accepting creates the
real thing without parsing prose, and posted through the teammate's `propose_work`
tool, which **validates** (the story exists, the cron parses, `proposals` carries at
least one) and hands back a fixable message rather than writing a broken line.

Your accept/reject is a `kind: "decision"` line **appended to the same
`comments.jsonl`**. So one append-only file holds the conversation *and* its history,
current state is a fold over it (a proposal no decision names is pending), and
`getCommentsForRef` simply filters decisions out — every existing reader is
unchanged. Decisions are **not comments and not turns**; only editing the note is a
turn.

- **Accepting creates; it never starts anything itself.** What happens next is
  whatever that kind of work does when you create it by hand: a `task` waits for
  **Run**, a `schedule` waits for its cron, and a story task enters its story's
  workflow — which, exactly as when you add a task to a story yourself, may admit it
  and queue it straight away. Triage-created work is not a special case of the board.
- **Rejecting is one click, no reason.** To steer the next analysis, edit the note.
  The next run's prompt lists earlier proposals and what you did with each, so a
  rejected idea isn't offered again.
- **Both directions are linked:** the decision names what it created, and that
  WorkDef's frontmatter carries `origin: {thought, proposal}`.
- **The badge is the latest analysis's outcome, not a count** — and nothing once
  every proposal in it has been decided.

**Notes stay clean; triage lives on its own page.** A note's view gains nothing at
all. Its whole triage footprint is a small badge on the card and list row, which
opens `/thoughts/:id/triage`: the note read-only on the left (with **Edit note** back
to it — `?note=` selects and centres it), the latest analysis and its pending
proposals on the right with **Accept / Edit / Reject**, and earlier rounds below.
**Edit** opens the proposal's fields in the same widgets the create forms use and
sends them as overrides, so one gesture covers "nearly right, but…". Every terminal
run is in the **Inbox** whatever its outcome — that's the notification, and the row
links to the triage page rather than the container WorkDef. Because the badge shows
an outcome rather than a count, and because notes are for thinking, nothing about
triage interrupts writing one.

*Why not a comment thread on notes?* It's the same thing built twice. A WorkDef
already has an append-only thread, attachments, a cost tally, and an Inbox row, and
"a note is an enqueuer" is exactly what a parent is.

*Why not a separate proposals file?* `comments.jsonl` is append-only, which reads
like a reason to put mutable state elsewhere — but a decision isn't a mutation, it's
the next event. Appending it keeps one file, one order, and one history.

## Task Templates: a Mold, not Work

A **Template** is a reusable mold for a Solitary task — "investigate a ticket",
"research a package". It carries the same authored fields as a WorkDef but is
deliberately **not** one: no parent, no runtime state, no WorkItem, no thread.
Creating a task "from" a template copies its fields onto a new Solitary WorkDef.
It lives at `templates/<id>/template.md`, reusing the WorkDef serializer, with files
as the source of truth (no SQLite index).

*Why:* a template is authoring convenience, not a unit of work. Folding it into the
WorkDef model (a fourth parent kind, a "don't enqueue" flag) would leak a non-work
concept into the listing, matching, and lifecycle machinery a template must stay
out of. Sharing the file format avoids drift without coupling the concepts.

*Being deprecated:* the web UI no longer shows templates — no Templates tab, no
"task from template" entry point. The daemon's template API and files are left
as they are until the deprecation finishes.

## Work: One Surface, Lifecycle Tabs

Board, Tasks, and Schedule were three nav items; they are now sub-tabs of one
**Work** item, next to **Pending** and **Archived**. The kind tabs (Board,
Tasks, Schedule) show **active** work only; Pending and Archived gather every
kind's held and retired work in one place.

*Why:* "what's waiting for me to activate?" and "where did that retired job go?"
are questions about lifecycle, not kind. Answering them per kind meant a Pending
tab for stories, a filter for tasks, a badge for schedules, and an Archived drawer
on two pages. Splitting by lifecycle once keeps every kind tab about the work in
play, and each tab hides with its feature toggle (Pending/Archived while any kind
is on; the nav item when none is). Pending and Archived are each **one list**,
not a section per kind: a type badge and filter chips carry the kind, so the
list reads newest first across everything.

## Feature Toggles: Start Small, Never Strand Work

A team can switch the **Stories**, **Tasks** (Solitary tasks and Templates), and
**Schedules** kinds off in `config.features`. Thoughts, Context, and the Inbox are
always on, so "everything off" is still a working team: notes in, triage out.

- **New teams start with Tasks only; existing teams keep everything.** A missing
  `features` block means *all on*, so no team loses a kind it was using and nothing
  is migrated. Only `mpt setup`, creating a team, writes the small default. That's
  why the block isn't in `DEFAULT_CONFIG`: defaults are merged under every existing
  config, where it would silently switch kinds off.
- **Off is enforced by the daemon, in one place.** The UI hides, but the API
  refuses (daemon/features.ts, middleware ahead of every route), so the CLI, the Pi
  tools, and a stale browser tab all hit the same wall with the same message. It's a
  403, not a 404: the client must be able to say "switched off", not "missing".
- **Switching off requires the kind to be empty.** Hiding live work would strand
  it — a story nobody can see still holds teammates and its queue slot. So turning a
  kind off is refused while it has active items and names how many to archive or
  delete; archived items don't count, since they're history, not work.
- **What's already running finishes.** The queue, the Inbox, the agent protocol,
  and a WorkDef's thread are never gated. The guard makes this rare (a kind is only
  turned off empty), but a hand-edited config must not leave a claimed item unable
  to complete.
- **The assistant isn't offered what's off.** The daemon's refusal is the
  backstop, but a model shown `create_story` will reach for it, so the Pi leader
  drops a switched-off kind's tools from its active tool set and says in its system
  prompt what's off. It polls `/api/status` (before every run, and every 10s)
  rather than being pushed a change: it already reads status, and a toggle flip is
  rare. Every client words the refusal the same way — "Stories are disabled —
  enable them in Config (features.stories)" — so the fix is always named.
- **The UI hides entry points and explains dead ends.** Nav links, quick-create,
  and triage Accept drop out for a disabled kind, but its pages show a "turned off —
  enable it in Config" notice rather than redirecting: a bookmark or an Inbox link
  should say why it's gone, not silently land somewhere else. The Config page asks
  for the active-item counts up front, so the toggle you can't turn off is greyed
  out with what to clear, instead of failing on Save.
- **A toggle belongs to a Work Source, not a hard-coded kind.** Each source may
  declare a `toggle` (daemon/sources/types.ts `SourceToggle`): its `features.<name>`
  key, any extra routes to gate, and an optional `activeItems()` that counts what
  blocks switching it off (default: its non-archived WorkDefs). daemon/features.ts
  reads only the registry: the 403 gate (the source's routes, plus its WorkDefs
  under `/api/work-defs`), hiding its WorkDefs from the list, the 409 turn-off
  guard, and the `features` / `featureUsage` that `/api/status` and `/api/config`
  report. So a plugin source gets on/off for free. The built-ins keep their
  historical keys — story → `stories`, task → `tasks` (which also owns Templates),
  schedule → `schedules` — so configs read exactly as before and nothing is
  migrated; Thought declares no toggle, so it can't be switched off. A flag for a
  source that isn't registered is left alone on disk but isn't accepted in a PUT.
- **Every external source is switchable by default.** A source that declares
  `sync` and no `toggle` gets `{ feature: <its id> }` from the registry
  (daemon/sources/registry.ts `effectiveToggle`), gating its
  `/api/sources/<id>/defs` and `/sync` routes — so a team can stop a
  plugin without uninstalling it. The effective toggle lives on the registry
  *entry*, never written onto the plugin's (possibly frozen) object; `toggle:
  null` opts out (always on). Additive, so `WORK_SOURCE_API_VERSION` stays 1.
  Feature names are one flag each: a built-in's name (`stories`, `tasks`,
  `schedules`) is reserved for that built-in, and a name another source
  already uses is refused — registration throws, the plugin loader logs it and
  records the package's error, like a duplicate id. Silently namespacing would
  have meant a config key the author never wrote.
- **Off means disconnected, not just hidden.** A switched-off external source
  isn't synced (even **Sync now** is refused), isn't ticked, and its
  `ctx.upsertDef` / `enqueue` / `enqueueRevision` do nothing, so no path brings
  in new mirrors or WorkItems; a sync already in flight has its result dropped.
  In-flight WorkItems still finish (the agent protocol is never gated). Its
  timer keeps running, so switching it back on resumes on the next interval —
  and a `PUT /api/config` that turns it on also syncs it at once.
- **Disconnecting is the one opt-in past the guard, for external sources only.**
  A mirror isn't yours to archive one by one — sync owns it — so the 409
  would leave an external source with live mirrors stuck on. `POST
  /api/sources/:id/disconnect` (rather than a flag on `PUT /api/config`:
  it's one explicit action with its own confirm, it needs none of the config
  body, and the CLI or a script can call it alone) switches the feature off
  *first* — so an in-flight sync can't re-mirror — then archives, never
  deletes, every non-archived mirror, cancels their READY items (write-back
  sees CANCELED, as for a vanished item) and leaves IN_PROGRESS/MORIBUND ones
  to finish, and saves config.json. Each archived mirror is marked
  `disconnected:<defId>` in the source's kv, so switching the source back on
  restores those the source still reports — like a vanished item coming back —
  without re-running a revision already handed over; one a person archived
  stays archived. Without the opt-in the 409 stands (its message names the
  route); the built-ins keep exactly the old guard.
- **The Config page lists what the server says is switchable.** `GET
  /api/config` carries `featureSources` (each toggle's source, label, and
  whether it's external) next to `featureUsage`, so the Work items list is the
  built-ins under their own labels plus each plugin source under its `label`,
  with no hard-coded names. External sources are switched on the **Sources**
  tab instead (one control per source; see "Plugin settings: configSchema and
  preview"), where switching off one still holding mirrors offers **Turn off
  and archive N items** behind a confirm dialog. A switched-off source's Work tab
  hides and its page shows the "turned off" notice (`/api/status`
  `externalSources[].feature`).

## Task Ordering: the Story Owns It

A task has three independent concerns: its **id** (a stable key like `auth-3` —
the number is a creation counter, not a position), its **title**, and its
**order** within the story. The story owns order *and* status in one list:
`tasks: [{ id, status }]`. On load the daemon reconciles that list against the
board WorkDefs on disk: listed entries first, then any orphan appended as `todo`,
dangling ids ignored. A WorkDef directory is named by id only, so it never
encodes order and never drifts when the title changes.

*Why:* order and position are properties of the collection. One list means a
reorder or advance is a single-file write — atomic, hand-editable, git-friendly —
that never renames directories (where comments and attachments live).

## Reaping: MORIBUND, not a Guess

A claim is a lease kept alive by heartbeats. When the reaper sees a silent agent
it does **not** declare failure or hand the work to someone else — it moves the
agent's `IN_PROGRESS` items to `MORIBUND` and keeps the lease. The agent
reconnecting restores them; a human who's sure it's gone force-fails them
(optionally re-enqueuing). A daemon restart does the same to anything left
`IN_PROGRESS`, since a fresh daemon holds no live connections, and so does an
agent deregistering (or being dismissed) mid-item.

*Why:* a heartbeat can false-positive (a hung-but-alive agent mid-commit).
Auto-re-enqueuing on a guess risks two agents doing the same work; MORIBUND makes
reaping honest and puts the recovery decision with the human.

## Stalled Teammates: Progress, not Pulse

Reaping catches an agent that stops heartbeating. It can't catch one that keeps
heartbeating while it is stuck. On 2026-11-14 a teammate ran `node --test … |
grep …` through Pi's bash tool, a test never settled, and the process slept at 0%
CPU for 13 hours. The heartbeat stayed fresh, the status said "working", and
nothing in MPT noticed. So the harness also reports **progress**: with every
heartbeat it sends `activity` (`idle`, `model`, or `tool` with the tool's name,
start time and a short preview of its input) and `lastProgressAt` (the last time
a model turn or tool call completed, or a run started or ended). The heartbeat is
the carrier because it keeps flowing while a tool runs. Session stats only arrive
after a turn.

The rule is in one place, shared/stall.ts `stallOf`. A teammate is **stalled**
when all of these hold:

- it is live (status `working`; the reaper has made a silent one `offline`);
- it holds a claimed `IN_PROGRESS` item;
- it isn't `idle` by its own report;
- nothing has progressed for more than `stallMinutes`.

The threshold is the workflow state's `stallMinutes` if set (a state known for
long builds can allow more, or 0 for never), else the team's (default 30; 0 =
off). The claim counts as a start, so a fresh claim never looks stalled because
of the previous session's progress. A harness that reports no activity (an older
one) is measured by its session stats' `at`; one that reports neither (an `mpt
agent` teammate today) is never flagged, since a guess from the claim alone
would flag every long run. That's coarser, but it is additive: nothing about the
protocol version changes.

*Why a flag, not a state:* a long build is legitimate, and only a human can tell
a slow build from a hung one. Stalled is computed on read (`Store.getMemberStall`),
never stored. It is not a member status and not a work item state, and nothing is
failed, retried or killed because of it. It clears by itself as soon as progress
resumes. It appears in `GET /api/agents` (`stalled`), `/api/status` (`stalled`)
and `mpt status`. The Team tab, the teammate page, the Inbox note and the
Interrupt action build on it (below).

*Why previews are short and redacted:* the preview is for recognizing the stuck
call ("bash `node --test …`"), not for auditing it. The harness picks one
identifying field (bash's command, a file tool's path; never file contents),
collapses it to one line, redacts obvious secrets (`*_TOKEN=…`, `--password …`,
`Bearer …`) and cuts it to 120 characters (agent-protocol.ts
`cleanActivityPreview`). The daemon runs the same cleanup again on receipt, so a
harness that skips it can't store more.

### What you see, and Interrupt

*Seen where you already look, without cluttering it.* The Team tab row keeps its
one status icon: stalled replaces the working spinner with an amber ⚠, and the
tooltip says for how long and on what. It is the one status with a color of its
own (the shape still carries it: see "Teammate Status: Shape, not Color"), because
it asks for a look. The row gets no new buttons, since rows are for scanning. The
teammate page, where you go to act, has the callout and the actions.

*One note per episode.* Because the flag is computed on read, nothing fires when a
teammate stalls. A 30-second check beside the reaper (`Store.checkStalls`) hands the
stalls it sees to daemon/stall-notes.ts. An episode is named by the teammate and
when its progress stopped (`stall-<memberId>-<since>`), so however many checks see
it and however long it lasts, it is one Inbox note and one `[stalled]` comment on
the work item's thread. An episode no longer seen is marked over. It isn't raised
again: a stall that cleared by itself asks nothing more. One seen again after that
(a restarted daemon hearing the same stuck call once heartbeats resume) is reopened
quietly, with no second comment.

*Interrupt is the agent's, not the daemon's.* The daemon could kill a process if it
knew which one, but it doesn't (the agent may be on another host, in another
harness), and killing it from outside would leave the agent's run waiting on a
tool that vanished. So Interrupt is an agent-realized directive (`interrupt`,
declared by the `interrupt` capability, like `set-model`). The harness aborts the
run the way its own Escape does. For Pi that is `ctx.abort()`, whose bash tool
kills the command's whole process group, so a test runner's workers go too. The
aborted run's end is not the item's completion: the item stays claimed. Once the
run has settled, the harness sends the agent a nudge as the item's next run: "Your
last command (`…`) was interrupted by the user after 13h with no progress. It likely
hung. Find out why (e.g. a test that never settles), re-run with a timeout, then
continue your task." (runtime/interrupt.ts, harness-agnostic). An interrupt is
never done twice: a second click while one is pending returns it, and the harness
realizes each directive once. A harness that can't (an older one, `mpt agent`) gets
409 `unsupported`, and the UI suggests Pair.

### Prevention: a default command timeout

Detection and Interrupt fix a hang after it's noticed. Two small things make one
less likely. Every teammate work prompt carries one line in its completion
section: run tests, builds and other long commands with a timeout, and never start
a watch/serve mode the task didn't ask for (daemon/personas/builtins.ts
`LONG_COMMAND_GUIDANCE`). It's in the daemon's prompt, so it reaches every harness
and persona. And a harness that can applies a **default timeout** to commands that
set none. Pi's bash tool takes an optional `timeout` with no default of its own,
so the Pi teammate fills it in its `tool_call` hook (harnesses/pi/src/command-timeout.ts)
with `commandTimeoutMinutes`: the work's workflow state's value if set, else the
team's, else 60 (0 = off). The daemon resolves it and sends it in the claim (and
the team's value in the registration reply, for commands outside an item); both
are additive, and a harness that hears nothing uses the default.

*Why never shorten an explicit timeout:* the agent knows its command. A `timeout`
it chose, shorter or longer, is kept; the default only fills a gap. When a
defaulted command does time out, the error says so: it was MPT's default
(`commandTimeoutMinutes`), and a command that needs longer should be re-run with
an explicit, larger `timeout`. The agent can tell "my limit" from "the team's", and
knows how to ask for more.

*Why the default is long, and why stalls are still flagged, not killed:* the
timeout is a backstop for a command that will never end, not a budget. A long
build is legitimate, so 60 minutes is far above a normal test run, and a state
that runs longer can raise it. Past that, the stall flag and a human decide. The
daemon never kills a command on its own guess: it can't see the process, and only
a person can tell a slow build from a hung one.

## Team Size: Declared, not Clicked

The team's size is a **number you declare** (`minTeammates`), not a button you
press per teammate. The daemon counts online pool teammates plus *inbound* spawns —
`spawn` directives still pending, or realized within the last 60s
(`SPAWN_REGISTER_GRACE_MS`) whose teammate hasn't registered yet. A window opens
seconds before its agent registers, and counting only pending spawns read that gap
as a shortfall and queued a second batch; past the grace an unregistered spawn stops
counting, so one that never started is still replaced. It queues spawns for the
shortfall on the heartbeat tick right after the reaper (so a lost teammate is
replaced on the same tick), when the number changes, and when a leader registers.

It is **one-directional**: the daemon spawns up to the floor but never dismisses
anyone. Ending a teammate stays a human act, so a reconciler can never kill work in
flight.

**The team starts when its leader does.** The pool waits for a leader even when
the daemon can open tmux windows itself. The daemon often runs as a login service;
without this, every login would start agents before anyone started the assistant — agents
nobody can chat with, reset, or expected. Starting the leader is the "start the
team" step — `mpt assistant` (alias `mpt lead`), or the daemon itself when the web UI asks
(`POST /api/assistant/start`): both are a human asking now.
A one-off spawn from the Spawn dialog is a human asking now, so it isn't held.

**Nor does it queue spawns the daemon can't realize.** When the daemon can't reach
tmux (or the default harness isn't spawnable), the pool queues nothing and says why
(`spawnBlocked`, flagged in the Team tab) — the spawns would only fail, a fresh
batch every tick ("The Daemon Is the Supervisor").

**Default: half of `maxTeammates`** (rounded down), *derived* while unset rather
than written to config, so raising the cap raises it too — until you declare a
size (0 included), which always wins. "Use default" clears the declaration.

*Why:* "spawn a teammate" was the wrong shape for the only question a user has —
*how big is my team?* A declared floor is idempotent, survives restarts (it's
config), self-heals after a crash, and lives in one place: the same
convergent-state reasoning as admission.

**One-off, directory-homed spawns stay available** alongside the floor. Pool
teammates start in the leader's directory; "put someone in *that* repo" is a
different question (affinity), so the Team tab keeps a Spawn dialog. Such a
teammate counts toward the floor. The leader is not part of the pool.

## Workflows

Workflows live as directories under `workflows/` (`workflow.json` + a persona
markdown file per teammate state). A story must name its `workflow` at creation — the
UI offers a picker; there is no implicit selection. When no valid workflow exists on
disk, the built-in `DEFAULT_CONFIG.workflows` (`in_progress` → `review`) is used.
Files in an older transition-matrix shape are skipped rather than half-loaded.

*Why:* implicit defaults caused confusion once multiple workflows existed; making
the choice explicit ensures the creator picks the right one.

## The Daemon Owns the Prompt

When an agent claims a WorkItem, the response carries a `prompt` — the complete,
ready-to-use message assembled by `buildTaskPrompt` — and only minimal `workItem`
metadata (`{ id }`) for bookkeeping. Order: state persona (board work) → Story
(board work) → working-directory instruction → Task (Goal / Acceptance Criteria /
Additional Context) → comments from the team lead → completion guidance. There are no transition
instructions, because teammates don't transition. (The former Reference Context
section went with the context library; 0.34–0.36's persona migration inlined attached
entries into Additional Context — "Personas: One Library, Selected by Reference".)

*Why:* the prompt is mostly workflow knowledge the daemon already owns. Assembling
it in each harness caused drift and duplication. One canonical, testable prompt is
identical across harnesses; a wording change is a single edit. Raw ingredients are
not returned separately — they'd duplicate the prompt. Only delivery-specific
framing may be added by a harness, and today none is.

Persona files are user-authored but embedded verbatim, so the prompt's structure
is defended twice: the builder **normalizes** authored headings (fence-aware) so
they nest under its `##` sections — the durable guarantee — and saving a persona
**lints** it (`workflow-lint.ts`): an unbalanced code fence is an error (it would
swallow the rest of the prompt); shallow headings and stray `---` are warnings.

## Personas: One Library, Selected by Reference

> **Status: built (Unified Personas story).** The library (`personas/<id>.md`,
> `builtin:*`, package personas), `resolvePersona` on every prompt path, `persona`
> on Solitary/Scheduled WorkDefs, Work Source personas (default + per-source +
> per-WorkDef, triage persona required), the WorkItem snapshot and in-flight chips,
> persona packages and the Context library's removal are all in (the on-load
> migration shipped in 0.34–0.36 and is gone since — "Upgrading from before 0.36.0"). Deferred follow-ups are in TODO.md "Personas". The text below keeps the
> original problem statement ("today" means before this story) for the rationale.

*How an agent behaves* is defined in four disconnected places today: a workflow
state's `workflows/<wf>/<state>.md`, the team's single `triage.md` (also used by
triage-mode external sources), a context-library entry tagged `persona` picked
by the `assistant_persona` SQLite setting, and nothing at all for standalone
tasks, schedules, or Work Sources. Beside them sits the **context library**
(`context/<id>.md`), attached to stories, tasks, and templates as a "Reference
Context" section of the prompt.

The design collapses all of it into one concept: **a persona is the only
behaviour/context object in MPT.** Everything that needs an agent to behave a
certain way *references a persona by id*; nothing embeds instructions of its own.
The context library is removed.

### The model: `personas/<id>.md`

A persona is a markdown file under the team dir with frontmatter, the same shape
a context entry has today (`shared/frontmatter.ts` serializes both):

```markdown
---
title: Implementer
description: Careful, minimal changes; builds and tests before finishing.
tags: [coding, brazil]
kinds: [teammate]          # optional UI hint: assistant | teammate | triage
---
You are the **implementer** …
```

- **`title`** (required; defaults to the first `# ` heading, then the id),
  **`description`** (one line, shown in pickers), **`tags`** (free-form, for
  filtering).
- **`kinds`** is a **hint for pickers only**: the Assistant picker lists
  `assistant` personas first, the triage picker `triage`, the state/task/schedule
  pickers `teammate`. It never restricts: any persona can be selected anywhere. A
  missing `kinds` means "show everywhere, sorted after the hinted ones". *Why not
  enforce it:* a persona is prose; the daemon can't verify that "reviewer" text
  is unsuitable for triage, and a guard that only checks a label would block
  legitimate reuse while catching nothing.
- The **body** is what is injected into the prompt, verbatim apart from heading
  normalization ("The Daemon Owns the Prompt").
- Files are the source of truth (no SQLite index), like templates: the library is
  a directory listing, small enough to read on demand.

**Why personas replace the context library rather than sit beside it.** The two
were different in name only — same file format, same editor, and the assistant
persona *was* a context entry with a tag. What the library was used for splits
cleanly in two, and MPT should only own one half:

- **How to do the work** — role, voice, process, checklists ("you are the
  reviewer; never edit code; check X, Y, Z"). That belongs to a persona, and
  MPT owns it.
- **What the project is** — conventions, architecture, build commands. That
  belongs to the *project*, in its AGENTS.md / README / docs, where the teammate
  already reads it (the prompt's Working Directory section tells it to) and where
  it is versioned with the code it describes. A copy in MPT goes stale silently.

Keeping both concepts would mean keeping two pickers, two attachment models
(selected persona vs. attached-many context), and two prompt sections that
authors could never tell apart. Removing one is the simplification.

### Ids and origins: team, built-in, package

Every persona has an **origin**, and the id says which:

| Origin | Id | Where it lives | Writable |
|---|---|---|---|
| **team** | `<id>` — a slug, `^[a-z0-9][a-z0-9-]{0,63}$` | `personas/<id>.md` in the team dir | yes |
| **built-in** | `builtin:<name>` | constants in `daemon/personas/builtins.ts` | no |
| **package** | `<package-name>/<id>` | a plugin package's `personas/*.md` | no |

The grammar is unambiguous by construction: a team id contains neither `:` nor
`/`; a built-in id is the only one with `:`; a package id is the only one with
`/`, split on the **last** `/` (so a scoped npm name like
`@acme/mpt-personas/reviewer` works — the package part may contain `/`, the
persona part may not). In URLs the id is always `encodeURIComponent`ed
(`/config/personas/%40acme%2Fmpt-personas%2Freviewer`).

**Built-ins** wrap the defaults that exist today, unchanged in wording, so a team
that never touches personas gets byte-identical prompts:

| Id | Body | Used when |
|---|---|---|
| `builtin:assistant` | `DEFAULT_ASSISTANT_PERSONA` | no `assistant.persona` is set (or it doesn't resolve) |
| `builtin:triage` | `DEFAULT_TRIAGE_INSTRUCTIONS` | no `triage.persona` is set (or it doesn't resolve) |
| `builtin:teammate` | a generic teammate framing (today's one-line "You are working in the … state" text, generalized so it reads correctly outside a workflow state) | only as the **fallback** for a teammate reference that doesn't resolve (below), and as a starting point to duplicate |

The constants move to `daemon/personas/builtins.ts` and are re-exported from
their current homes for the prompt tests.

**`worker` became `teammate`, with deprecated aliases.** The agents doing
board work are "teammates" everywhere else, so the kind hint, the built-in
(`builtin:worker` → `builtin:teammate`), `?kind=` and Pi's `--ppt-worker` flag
(→ `--ppt-teammate`) were renamed. The old spellings keep working — persona files
and references are user-owned and committed, and a customized spawn template is
the user's text, so a rename that broke them would be an outage for no gain. Each
alias is normalized on read (never by rewriting a file the user didn't save; saving
writes the new spelling) and logs one deprecation warning per run naming the
replacement. All alias handling sits in one marked place per layer — the maps and
pure helpers in `shared/types.ts`, `daemon/personas/aliases.ts` (and
`daemon/workflow-aliases.ts` for the workflow state type `agent` → `teammate`, "The
Work Model"), the UI's `currentPersonaId`, the harness's `teammate-flag.ts` — each tagged
`DEPRECATED(worker→teammate)`, so removing them later is mechanical.

**Package personas** are namespaced by the package's package.json **`name`**,
not its spec identity. *Why not the identity* (the npm name, git URL, or absolute
path, `daemon/plugins/spec.ts`): the same package installed from npm, from git,
or from a local checkout during development would get three different persona
ids, and every reference in workflow.json would break when a team switches how it
installs a package. The `name` is stable across install methods and readable. A
package that ships personas must have a `name` (`mpt plugins doctor` ✗ without
one). Two *different* packages (different identities) with the same `name` is a
load error on the second package's personas — the first wins, as the loader's
dedupe already does for identities.

**Read-only, duplicate to customize.** Built-in and package personas can't be
edited or deleted through MPT: `PUT`/`DELETE` answer 409 "read-only — duplicate
it to customize". **Duplicate** (`POST /api/personas/:id/duplicate`) copies the
body and frontmatter into a new team persona (id from the title, `-2`… on
collision) with `duplicatedFrom: <id>` in its frontmatter, purely informational —
there is no inheritance, so a later package update does not flow into the copy
(TODO.md "Personas — composition/inheritance").

### References: select, don't embed

Each consumer stores **a persona id**, never a body:

| Consumer | Where the reference lives | Unset means |
|---|---|---|
| Workflow teammate state | `workflow.json`: `{ "name": "review", "type": "teammate", "persona": "reviewer" }` | no persona block — today's one-line state framing |
| Triage (notes) | `config.json` `triage.persona` | `builtin:triage` |
| Assistant | `config.json` `assistant.persona` | `builtin:assistant` |
| Solitary / Scheduled WorkDef | `workdef.md` frontmatter `persona` | no persona block |
| External mirror (work or triage mode) | person's override: the source's kv `persona:<defId>`; source's suggestion: `ExternalDef.persona` → mirror frontmatter | falls through to the source |
| Work Source | `config.json` `sourcePersonas.<sourceId>.{persona, triagePersona}` (daemon-held); a source may declare `defaultPersona` / `triagePersona` | see "Work Source personas" |

A `persona` on a **manual** state is ignored with a load warning (manual states
have no WorkItem). A `persona` on a **board** WorkDef is refused (400 "board
tasks get their persona from the workflow state") — per-board-task overrides are
a non-goal (TODO.md).

**`assistant.persona` replaces the `assistant_persona` setting.** That setting
lives in SQLite `settings`, which is runtime state: never committed, invisible in
the team's git history, lost with `state.db`, and different on every clone of a
team. Who the assistant is, is team configuration, so it moves to config.json's
`assistant` block. `PUT /api/assistant/persona` is **kept**, because
it is an *action*, not just a setting: it validates the id, writes
`assistant.persona`, and ends the current chat session ("Nothing is destroyed;
sessions are the unit of history"). Its body is unchanged (`{ personaId }`); only
the id space changes (persona ids, not context-entry ids). `assistant_sessions.persona_id`
/ `persona_title` keep their denormalized meaning.

**Why `persona` on the WorkDef is allowed (authored-only invariant).** It *is*
authored content — a choice the author made about how the work should be done —
so it belongs in `workdef.md` frontmatter beside `directory`. A **mirror's**
`workdef.md` is written only by sync, so a person's override of a mirror can't
live there: it goes in the source's kv (`sources/<id>.json`, `persona:<defId>`),
which is committed, survives re-syncs by construction, and is where every other
piece of per-mirror runtime state already lives. The source's own suggestion
(`ExternalDef.persona`) is content, so sync writes it into the mirror's
frontmatter like the rest of the item.

### Work Source personas: default + per-WorkDef override

A source *may* say how its items should be worked; the team *may* override it per
source; a person *may* override it per item:

```
work-mode mirror:   kv persona:<defId> → ExternalDef.persona → sourcePersonas.<id>.persona
                    → WorkSource.defaultPersona → none
triage-mode mirror: kv persona:<defId> → ExternalDef.persona → sourcePersonas.<id>.triagePersona
                    → WorkSource.triagePersona → (required — see below)
```

- **`WorkSource.defaultPersona?: string` and `triagePersona?: string`** are new
  optional fields (additive, so `WORK_SOURCE_API_VERSION` stays 1). Usually a
  package persona id from the same package (`mpt-source-jira/jira-worker`).
- **The per-source setting is daemon-held**: `config.json`
  `sourcePersonas: { "<sourceId>": { "persona"?, "triagePersona"? } }`, written by
  `PUT /api/sources/:id/persona`. *Why not in the package's `config`:* that block
  is the plugin's, validated against the plugin's `configSchema`, passed to the
  plugin as `ctx.options()`, and saving it re-inits the source. A persona is how
  *MPT* runs the items, not a setting the plugin reads; mixing it in would make
  every plugin's schema either declare it or warn about it, and a persona change
  would needlessly re-init the source. *Why config.json and not SQLite:* it is
  team configuration, so it is committed and shared like the rest.
- **Triage-mode sources MUST have a triage persona.** Triage instructions are the
  *whole* job of a triage run; silently borrowing the notes' triage persona means
  a ticket queue gets advice written for personal notes. So a source whose
  `mode` is `"triage"` with no `triagePersona` (declared or per-source), or one
  whose id doesn't resolve, **does not sync**: it reports
  `initError: "triage-mode source <id> needs a triage persona — set one on Config
  → Sources, or declare triagePersona"`, shown on Config → Sources and ✗ in
  `mpt plugins doctor`. The check runs at registration, on every per-source save,
  and when a persona is deleted or a package's personas change (startup). A
  work-mode source whose `sync` returns an individual item with `mode: "triage"`
  needs one too: that item is mirrored but **not enqueued** (nothing stamped, like
  a readiness hold), and the source's status carries the same message, so fixing
  it runs the item on the next sync. *A startup seed fills it* for a triage
  plugin that names none (below), so nothing that works today stops working — but the
  requirement itself is explicit.
- **The team's notes triage persona (`triage.persona`) is not a fallback** for
  external triage, for the reason above.

### Resolution: one `resolvePersona`, never fails a claim

`daemon/personas/resolve.ts` exports the single resolver every prompt builder
uses:

```ts
type PersonaOrigin = { kind: "team" } | { kind: "builtin" } | { kind: "package"; name: string; identity: string };
type PersonaVia = "workflow-state" | "task" | "schedule" | "workdef"   // a mirror's own (override or suggestion)
                | "source-setting" | "source-default" | "triage" | "assistant";
interface ResolvedPersona {
  id: string; title: string; origin: PersonaOrigin; body: string;
  via: PersonaVia;
  /** Set when the requested id didn't resolve and a built-in stood in. */
  fallbackFrom?: string;
}
resolvePersona(ref: string | undefined, opts: { via: PersonaVia; fallback: BuiltinId | null }): ResolvedPersona | null;
```

The callers walk their own chain (the tables above) to pick `ref` and `via`;
`resolvePersona` turns the one id into a body. A chain is just "first non-empty
id", so it lives with the caller (the Story source for states, the external
source glue for mirrors) and stays testable as a pure function.

**A missing id never fails a claim.** A reference to a deleted team persona, an
uninstalled package, or a mistyped id is logged once per id per daemon run
(`[personas] workflow 'default' state 'review' names persona 'reviewr', which
doesn't exist — using builtin:teammate`) and resolved to the consumer's built-in
(`builtin:teammate` for teammates, `builtin:triage` / `builtin:assistant`), with
`fallbackFrom` set so the UI can show it. *Why fall back rather than drop the
block:* the author asked for *a* persona; a generic one is closer to their intent
than none, and the chip ("builtin:teammate — stands in for missing 'reviewr'")
makes the problem visible without stalling the queue ("Fail loudly" is satisfied
by the log, the chip, and the "Used by"/doctor views; failing the claim would
turn a typo into an outage). The one exception is the triage-mode requirement
above, which is checked *before* anything is enqueued, so it never reaches a
claim.

### Prompt composition

`resolvePersona` feeds every prompt the daemon builds:

| Prompt | Builder | Persona block |
|---|---|---|
| Board work | `buildWorkDefPrompt` via `StorySource.buildPrompt` | `## Your Role: <state>` + body (unchanged position: first) |
| Solitary / Scheduled | `buildWorkDefPrompt` | `## Your Role` + body, first — only when a persona is set |
| Work-mode mirror | `buildWorkDefPrompt`, then the source's `buildPrompt(def, base)` | as Solitary; the daemon composes it *before* the source's hook, so a plugin can wrap the prompt but never needs (or gets) a persona API |
| Note triage | `buildTriagePrompt` | `## Your Role: Triage` + body (replaces `instructions ?? DEFAULT_TRIAGE_INSTRUCTIONS`) |
| Triage-mode mirror | `buildExternalTriagePrompt` (`daemon/sources/external-triage.ts`) | same, with the source's triage persona |
| Assistant system prompt | `composeSystemPrompt` (`routes/assistant.ts`) | mode framing, then body |

Every body goes through `normalizeInstructionMarkdown(body, 3)` as today. For
a harness that applies the persona itself the block moves to its system prompt
("The persona in the system prompt", below).
**The "Reference Context" section is removed** from `buildWorkDefPrompt` along with
`WorkDefPromptInput.contextEntries`; 0.34–0.36's migration moved its text into
Additional Context, so a migrated task's prompt carried the same words.

**Chat framing stays system-level** ("Assistant Chat Model" point 7): the
`ASSISTANT_CHAT_FRAMING` prefix is the daemon's and is never part of a persona —
so any persona works in either view and a persona author never writes delivery
mechanics.

### The persona in the system prompt

The role block (`## Your Role…` plus the body) opens the work prompt, which a
harness delivers as a **user message**. That is weaker guidance than the system
prompt, and in a long run compaction can summarize it away. A harness that can
put the persona in its system prompt says so, and the daemon hands it the
persona separately:

- **A capability, declared at registration.** `capabilities:
  ["persona-system-prompt"]` (shared/agent-protocol.ts
  `PERSONA_SYSTEM_PROMPT_CAPABILITY`) in the `POST /api/agents/register` body.
  The daemon keeps it per registration, in memory like the instance id; every
  (re-)registration states it afresh.
- **The claim carries the persona.** `POST /api/agents/claim/:workItemId`
  returns `persona`: the resolved id (a team id, `builtin:*`, a package id, or
  null when a board state names none), its title and body, for board work the
  state and — with no persona — the one-line state framing, the role block as
  the daemon renders it (`prompt`), and `inline`. Null when the work has no role
  (a Solitary task with no persona).
- **The prompt leaves the block out — only for that harness.** The base prompt
  is built without it (`buildWorkDefPrompt`'s `inlinePersona: false`), so a
  Work Source hook wraps a role-less base; a built-in source that rebuilds the
  prompt (Story, triage) still opens with the block, which the claim route takes
  off the front — rendered by the same functions (`renderRoleBlock`,
  `renderTriageRoleBlock`, via `Store.claimRoleFor`), so it matches exactly. If
  the block is still in the prompt (a hook kept it elsewhere), `inline` is true
  and the harness adds nothing: the role is never said twice.
- **Everyone else is unchanged.** A harness that doesn't declare it (`mpt
  agent`'s ACP teammates, an older Pi extension) gets the prompt byte-identical
  to before, `persona.inline: true`. An older daemon ignores `capabilities`
  and sends no `persona`, so a new harness gets the inline block and adds
  nothing. Additive both ways; no protocol bump.

**Pi.** The teammate holds the claim's persona for exactly that work item, and
its `before_agent_start` hook writes it as its own prompt *section*
(`systemPromptOptions.sections.teammate_persona`) rather than replacing the
system prompt, so Pi patches only that section when it changes. A teammate can
reuse one session across items, so the hook sets the section or *removes* it on
every run: it is dropped whenever the item ends (completed, failed, waited, or
failed for a retry — the retry is a new claim) and replaced by the next claim.
Runs on the held item (a resume nudge, a pairing turn) keep it. A Pi without
prompt sections gets the text appended to the system prompt instead. The id is
exposed (`TeammateLoop.personaId`) for other parts of the extension to key on.

**What records it.** Nothing about the snapshot changes: the claim records the
resolved persona on the WorkItem as before (next section), so the persona chip
and run history show what the run got whichever way it was delivered.

### Persona settings

A persona is prose, but a role often comes with guardrails a harness can apply
mechanically: which tools it may call, which skills it may use, which model it
runs on, and what it needs to be present. A persona generated from an external
agent spec, for instance, loses those guardrails if only its text is carried
over. So a persona may carry four optional, **harness-neutral** frontmatter
fields (`PersonaSettings`, shared/agent-protocol.ts):

```yaml
tools: { allow: ["read", "grep", "mcp__code-search__*"], deny: ["bash", "write"] }
skills: ["code-review", "style-guide"]   # absent = every skill; [] = none
model: "strong"                          # an alias the team config maps to a model
requires: { mcp: ["code-search"] }       # needed, checked — never started
```

- **Names as the harness sees them.** Tool entries are the tool names the
  harness exposes, or patterns where `*` matches any run of characters — no
  other glob syntax, so every harness matches them the same way. Absent `allow`
  is every tool, an empty one none; `deny` wins over `allow`.
- **The daemon parses, checks and delivers; the harness enforces.** The fields
  are typed by one reader (daemon/personas/settings.ts `readPersonaSettings`)
  that also produces the lint findings, so the parser and the linter can't
  disagree. They travel on the `Persona` (every `/api/personas` response, the
  assistant's `GET /api/assistant/persona`), the `ResolvedPersona`, and the
  claim's `persona` — only the fields a persona sets, so a persona without
  settings yields the same payload as before. *Why not enforce in the daemon:*
  the daemon never sees a tool call; only the harness can. How much of it a
  harness applies (and how it reports what it can't) is the harness's business.
- **How Pi enforces `tools` and `skills`** (harnesses/pi/src/persona-scope.ts).
  The persona *narrows* Pi's active tool set before every run and never widens
  it; the tool calls it doesn't permit are blocked in `tool_call` too, because a
  codemode-exposed tool is callable whether or not it is active (nested calls go
  through `tool_call` like any other). MPT's protocol tools are exempt — one
  list, `MPT_PROTOCOL_TOOLS` — so no persona can leave a teammate unable to
  report, fail or wait; their presence stays with their own managers (feature
  toggles, the poll-only wait tool). The tools a persona took away are put back
  when no persona with a policy is held, and a persona change is computed from
  that full set, so one item's scope never leaks into the next. Skills are
  scoped by trimming the run's skill listing and refusing `/skill:<name>`; the
  skill files are still on disk, so this scopes what is offered, not what can be
  read. What can't be applied (a pattern matching nothing, an unloaded skill, a
  denied protocol tool) is posted once on the work item's thread at claim.
- **`model` is an alias, resolved by the daemon per harness**
  (shared/model-aliases.ts). Model ids are harness- and machine-specific, and
  a persona (often from a package) must stay portable, so it names a kind of
  model and the team config maps it: `"modelAliases": { "pi": { "strong":
  "<provider>/<model>" } }`. Keyed by harness like `harnesses`, but its own
  top-level block: a `harnesses` entry replaces the built-in start templates
  wholesale, so aliases there would mean restating start commands to name a
  model. At claim the daemon resolves the alias for the claiming member's
  registered harness and sends both (`ClaimPersona.model` + `modelId`); the
  leader gets the same for its assistant persona. *Why resolve in the daemon:*
  the config lives there, one resolution serves every harness, and an unmapped
  alias is reported in one place — no model is set and the run's thread gets one
  `[persona model]` comment naming the key to add — rather than by each harness.
  `"personaModels": false` switches the whole feature off (null `modelId`, no
  comment): a deliberate choice is not a problem. Lint warns about an alias no
  harness maps (a typo); `mpt doctor` lists aliases in use with no mapping for
  the default harness.
- **How Pi applies `model`** (harnesses/pi/src/persona-model.ts): `pi.setModel`
  to the claim's `modelId` at claim — awaited before the work prompt is sent,
  so the first run already uses it — and back to the previous model when the
  item ends, so it never leaks into the next item (a fresh session starts on
  Pi's default anyway). It is applied once per item, not per run: a model
  someone picks with `/model` while pairing stands. A model Pi doesn't know,
  can't find unambiguously, or can't use (no credentials) keeps the current
  model and is said once on the thread. The assistant applies its persona's
  model once per persona and model id (a later `/model` stands; a persona
  change ends the chat session anyway), warning in its window instead. Usage
  and the Team tab need nothing new: a run's usage records the model its
  assistant messages name, and `setModel` fires `model_select`, which re-reports
  the session's model. The persona's model is one input of the agent's
  effective model: a user's pin wins over it ("Choosing a Model").
- **`requires.mcp` is checked, never acted on.** MCP servers are the user's
  harness configuration (credentials, commands, per-project trust), so MPT
  never starts, installs or registers one — a persona that could would be a
  way to run arbitrary commands from a package. The Pi harness
  (harnesses/pi/src/persona-mcp.ts) compares the claim's list with the servers
  its Pi has once per item at claim and posts one comment naming what's missing
  (or disabled), then carries on: a missing server degrades the work, it
  doesn't make it impossible, and the thread is where the person who can fix it
  looks. Pi's runtime API lists only extension-registered servers, so the
  harness also reads Pi's `mcp.json` files (user-level, and the project's when
  trusted) read-only, the way Pi does. `mpt doctor` makes the same check ahead of
  time for personas in use (cli/doctor.ts `personaMcpFacts`), against the
  user-level file and the `.pi/mcp.json` of the team's project and favorite
  directories. *Why not in the daemon (or the persona page):* which servers
  exist depends on the harness and on the working directory, neither of which
  the daemon can see cheaply or correctly; the UI only lists the requirement.
- **Linted like the body** ("Linting: one linter for every persona"): a wrong
  shape or a non-`*` pattern is an **error** (the save is refused; a package
  persona is marked `lintError`), and the bad field or pattern is left out of
  the typed settings. A `deny` that cancels an `allow` entry, an empty `allow`,
  an empty `skills` and an unknown sub-key are **warnings**. Given the team's
  model aliases, an unknown `model` is a warning too.
- **The frontmatter grammar.** The other keys are one-line scalars and lists;
  these are nested, so shared/frontmatter.ts reads a small YAML subset for them
  (flow collections, quoted or plain scalars, one level of block style) and
  writes flow style back, list items quoted. Unknown keys stay ignored.
- **Editing.** `POST /api/personas` and `PUT /api/personas/:id` take the four
  fields; on PUT an absent field is kept and null removes it. The editor sends
  only the fields you changed, so a value it can't show exactly (an explicit
  empty `allow`) survives an edit of something else.

### The in-flight persona: a snapshot on the WorkItem

While a teammate works, the UI shows which persona it's using. That needs a
record, not a recomputation: re-resolving at display time would show today's
persona for yesterday's run, and a deleted persona would vanish from history.

- **At claim**, inside the claim transaction, the daemon records the
  `ResolvedPersona` it used on the WorkItem: new `work_items` columns
  `persona_id`, `persona_title`, `persona_origin` (`team` | `builtin` |
  `package:<name>`), `persona_via`, `persona_fallback_from` — all NULL when the run
  had no persona. Added with the existing `ALTER TABLE … ADD COLUMN` pattern.
  *Why at claim, not enqueue:* the prompt is built at claim, so that is the
  persona the agent actually got; a READY item has no persona yet. A retry is a
  new claim and records afresh.
- **A snapshot, never rewritten.** Editing, renaming, or deleting the persona
  later changes nothing recorded. `WorkItem.persona?: { id, title, origin, via,
  fallbackFrom? }` is returned by every API that returns WorkItems — `/api/agents`
  (each member's current item), the queue / in-flight lists, and a WorkDef's run
  history.
- **The chip.** Wherever a working teammate is shown — the teammates view, Queue
  in-flight rows, a WorkDef/task's run history, the Watch/pair terminal header — a
  persona chip shows the recorded title and links to `/config/personas/:id`
  (read-only view for built-in and package personas). If the id no longer
  resolves, the chip shows the recorded title, unlinked, marked "deleted". No
  persona, no chip. The chip's text and link are a pure helper in `ui/src/lib`
  (tested there).
- WorkItems are runtime state (`state.db`), so this history lasts as long as the
  queue's own — the same lifetime as the run it describes.

### Linting: one linter for every persona

`daemon/workflow-lint.ts` (`validateInstructionMarkdown`, renamed
`validatePersonaMarkdown` and moved to `daemon/personas/lint.ts`) applies to
**every** persona, whatever it's used for — an unbalanced code fence swallows the
rest of *any* prompt:

- **Team personas** are linted on save (`POST`/`PUT /api/personas`): an error
  refuses the save with the message; warnings are returned and saved.
- **Package personas** are linted at load. A warning goes to
  `PluginLoadStatus.warnings`; an error marks that persona `lintError` and the
  package's status `error`, `mpt plugins doctor` shows ✗ — but the persona still
  loads and references still resolve to it ("Validation never refuses a source"
  applies: refusing it would turn a packaging mistake into fallback prompts
  across the team, which is no more correct and much less visible).
- **Built-ins** are linted by a test.
- **Settings** (`tools`, `skills`, `model`, `requires`; "Persona settings") are
  linted the same way, on save and at load (`validatePersonaSettings`).

### "Used by" and delete protection

`GET /api/personas/:id` includes **`usedBy`**, computed on demand by scanning the
references above: workflow states (`{ kind: "workflow-state", workflow, state }`),
`triage.persona`, `assistant.persona`, Solitary/Scheduled WorkDefs, mirror
overrides and suggestions, and `sourcePersonas`. It's a small scan (workflows,
config, WorkDef frontmatter already indexed at load), so there's no reverse index
to keep consistent.

**`DELETE /api/personas/:id` refuses a persona in use** — 409 with the `usedBy`
list, so the UI can link each user to re-point it. There is no force flag: the
person re-points the users first, and a reference only ever dangles because
something outside MPT changed (a hand-edited file, an uninstalled package), which
the fallback handles. Built-in and package personas are never deletable (they're
read-only); a package persona disappearing on `mpt plugins remove` is reported by
`remove` as "N references will fall back to built-ins" (listed), not blocked —
the CLI edits config.json and doesn't hold the daemon's view.

### Persona packages

A plugin package (see "Plugin packages") may ship personas, alongside its sources
or instead of them:

```json
{
  "name": "acme-mpt-personas",
  "mpt": { "personas": ["personas/*.md"], "sources": ["./dist/index.js"] }
}
```

- **`mpt.personas`** lists files or globs relative to the package root; only a `*`
  in the **last** path segment is supported (`personas/*.md`, `docs/reviewer.md`)
  — enough for the use, and it needs no glob dependency. Each file's base name is
  the persona's id within the package (the team-id grammar applies).
- **A package may ship only personas** — `"sources"` becomes optional; a manifest
  with neither is an error. Personas need no code, so a persona-only package never
  runs npm's build (`entriesCommitted` treats it as prebuilt), fits the
  "build-system agnostic" contract with nothing to build, and is safe to load:
  markdown is read, never `import()`ed.
- **`mpt plugins add|update`** validate personas like entries (files exist,
  frontmatter parses, ids are valid, lint has no errors) before config.json
  changes, so a bad add leaves nothing behind. **`list`** shows a persona count
  per package. **`doctor`** lists each package's personas with ✓/✗ (lint error,
  missing `name`, duplicate `name`, a triage-mode source whose triage persona
  doesn't resolve).
- **`PluginLoadStatus`** gains `personas: string[]` (the full ids it registered),
  beside `sources`; persona problems join `error` / `warnings` as above. A package
  whose personas all loaded and which has no sources is `loaded`.
- **Loaded once, at startup**, like sources (TODO.md "Hot reload" applies);
  `update` needs a restart to show new persona text. Running items keep the
  snapshot they started with.
- **`config` doesn't apply to personas** — they're static text (templating is a
  non-goal).
- **Files stay inside the package.** A pattern is resolved against the package
  root and each match's real path (symlinks followed) must still be inside it —
  the same rule as a source entry, for the same reason: a manifest can't point
  the daemon at arbitrary files. A literal file that's missing, a file outside,
  a `*` before the last segment, or two files with the same base name (id) are
  errors on that package; a glob that matches nothing is a warning (the package
  may legitimately ship none yet).
- **Removing a package whose personas are in use** isn't blocked: `mpt plugins
  remove` runs the same "Used by" scan as the daemon (`personaUsage`, over the
  files — `daemon/personas/usage-disk.ts`) before deleting it, and lists each
  reference with what it will fall back to (`builtin:teammate` / `builtin:triage` /
  `builtin:assistant`; a triage-mode source's triage persona has no fallback, so
  that source stops syncing until re-pointed).

### Routes

| Method | Path | |
|---|---|---|
| GET | `/api/personas` | the whole library: team, built-in, package (`?kind=` sorts hinted first) |
| POST | `/api/personas` | create a team persona (id from title, or given); linted |
| GET | `/api/personas/:id` | one persona + `origin` + `readOnly` + `usedBy` |
| PUT / DELETE | `/api/personas/:id` | team only (409 for read-only; 409 + `usedBy` for delete-in-use) |
| POST | `/api/personas/:id/duplicate` | copy any persona into the team library |
| PUT | `/api/workflows/:name/states/:state` | `{ persona: id \| null }` |
| PUT | `/api/sources/:id/persona` | `{ persona?, triagePersona? }` → `sourcePersonas` (re-checks the triage requirement) |
| PUT | `/api/work-defs/:id/persona` | a mirror's override (`{ persona: id \| null }`, into the kv); Solitary/Scheduled set `persona` through the ordinary WorkDef create/update |
| PUT | `/api/assistant/persona` | kept (see above) |

`:id` routes match the encoded id (`/api/personas/:id{.+}`), since package ids
contain `/`.

**Removed outright:** `/api/context*`, `GET`/`PUT
/api/workflows/:name/instructions/:state` and `GET`/`PUT
/api/triage/instructions`. *Why no shim:* the only clients are this repo's UI and
harness, which changed in the same story; a shim that writes a persona when an
old client PUTs instructions would have to invent ids and could overwrite a
shared persona. For one release they answered 410 Gone naming the replacement
(what "Fail loudly" asks for); those stubs have since been deleted, so the paths
now 404 like any unknown route. The UI's redirects from pre-Work and pre-Config
URLs (`/board`, `/tasks`, `/schedule`, `/pending`, `/backlog`, `/archived`,
`/templates`, `/work-items/*`, `/workflows`, `/context`, `/config/context`) were
removed at the same time.

The same "Fail loudly" reasoning covers the **attachment fields**: a request that still sends a
non-empty `context` (story create/update, add task) or `contextRefs` (WorkDef or
template create/update) is refused with 400 and the same message, rather than the
field being silently dropped — an old client that thinks it attached reference
text must learn it didn't.

Smaller decisions made while building it:

- **A WorkDef's `persona` is not part of its locked definition.** Activating a
  WorkDef locks *what* is to be done (title, goal, criteria, context, directory);
  the persona is *how*, like a schedule's cron, so `PUT /api/work-defs/:id
  { persona }` is accepted on an active Solitary or Scheduled def. A persona id is
  checked on write (400 when it doesn't resolve) — the claim-time fallback is for
  references that go stale later, not for typos at the point of entry. The same
  check applies to `triage.persona` on `PUT /api/config` and to `PUT
  /api/assistant/persona` (404, as before).
- **The snapshot is written inside the claim transaction**: `claimWorkItem(id,
  memberId, persona?)` records the `PersonaRef` the caller resolved, so a run's
  record and its lease commit together. The claim route resolves it once with
  `Store.resolveWorkPersona(def)` (each kind's chain in one place) and hands the
  same body to the base prompt, so the recorded persona is the one the prompt
  carried (a triage-mode mirror's triage prompt gets it too, through
  `buildPromptFor(def, base, persona)`).
- **Work Source personas, as built** (`daemon/sources/persona.ts`, pure; the
  Store supplies the inputs):
  - *The source's status* keeps one error field: `GET /api/sources` `initError`
    is the init failure, else the persona problem — so existing clients show it
    unchanged — and `personaError` carries the persona problem alone for a UI
    that wants to say "pick a triage persona" rather than "fix the settings".
    It is computed on demand from the live config and library, which is how
    "the check runs on every save and when a persona is deleted" holds without
    hooks in each of those paths.
  - *A refused sync is not a failure.* `SyncRunner` asks a `blockedReason` before
    calling `sync`; a triage-mode source without a triage persona is skipped
    (`"misconfigured"`) without counting a failure or backing off, so the next
    tick after the fix syncs. `PUT /api/sources/:id/persona` also kicks a sync
    when the triage persona changed, so the fix shows at once.
  - *A cleared entry stays.* Clearing both fields leaves `sourcePersonas.<id>:
    {}` in config.json: the seed's guard is "no entry", so an empty entry is what
    stops the startup seed from refilling a choice a person removed.
  - *The seed only covers package sources* (they are the existing triage plugins);
    an in-daemon source such as the dev fixture declares its `triagePersona`
    (`dev.fixtureSource.triagePersona`). The seed runs after `loadPlugins` and
    commits on its own (`mpt: seed triage personas for triage-mode sources`).
  - *A triage-mode item already queued* when its source loses its triage persona
    still claims: it resolves to `builtin:triage` (via `source-default`) rather
    than failing the claim, per "never fails a claim".
  - *Unknown declared personas* are a `PluginLoadStatus` warning at startup
    (`checkDeclaredSourcePersonas`) and ⚠ in `mpt plugins doctor`. The doctor
    resolves team and built-in ids against the team dir; it can't load package
    personas, so a package id is listed as "resolved by the daemon at startup"
    rather than reported missing.
- **Workflow state personas on `PUT /api/config`** are checked like `PUT
  /api/workflows/:name/states/:state` — a string, on a teammate state, that resolves —
  but only when the reference *changed*. The config form re-sends every workflow on
  any save, so refusing an unchanged reference that went stale (a hand-deleted
  persona) would block unrelated edits; the claim-time fallback covers it.
- **`builtin:assistant` is reworded by one line**: it no longer offers to "curate
  the shared context library" (there is none, and the harness's `list_context` is
  gone); it offers to choose the persona standalone tasks and schedules work with.
- **`GET /api/assistant/persona`** keeps `personaId` (the selection, null when unset
  or it no longer resolves) and `entry` (the selected persona, the pre-persona field
  name), and adds `persona` — what the assistant actually runs as (the built-in
  when unset).
- **Notices** live in the SQLite `settings` table (runtime, like the read state of
  the Inbox): `/api/status` carries `notices: [{ id, message }]`, and `DELETE
  /api/notices/:id` dismisses one.

The Pi harness's assistant tools follow: `list_context` becomes **`list_personas`**
(feeding the new `persona` param), `create_story` / `add_task` lose their `context`
params, and `create_task` / `create_schedule` / `edit_task` gain an optional
`persona`.

### Upgrading a pre-persona team

0.34–0.36 migrated the pre-persona layout on load, losslessly and in one commit
(`mpt: migrate to personas`): workflow state files and `triage.md` became team
personas selected where they were used, persona-tagged context entries became
personas, attached context was inlined into each task's Additional Context under
a `### Reference: <title> (from the former context library, …)` heading, and
`context/` was archived to `context.migrated/` with a one-line notice. That
migration is gone; a team still in that layout is refused at startup — see
"Upgrading from before 0.36.0". The notice a 0.36 migration left in `state.db`
still shows (`/api/status` `notices`) until it's dismissed.

### Where it lives

`daemon/personas/` — `library.ts` (team files: list/read/write, the frontmatter
shape), `builtins.ts`, `packages.ts` (personas loaded from plugin packages, fed by
`daemon/plugins/loader.ts`), `resolve.ts` (`resolvePersona`, `usedBy`), `lint.ts`;
routes in `daemon/routes/personas.ts`. `daemon/store/context.ts`,
`daemon/routes/context.ts`, `resolveTaskContext`, the Config → Context tab, and
`ui/src/components/board/ContextSelector.tsx` are deleted. The UI gets Config →
Personas (`/config/personas`, `/config/personas/:id`), persona pickers on
workflow states, Triage, the Assistant, Task and Schedule create/edit, per-source
and per-mirror pickers, the triage-persona-required error on Config → Sources,
and the in-flight chips.

### Deferred

Composition/inheritance, templating variables (`{state}`, `{directory}`),
per-board-task overrides, and a public registry/marketplace are non-goals here;
they and the open questions are in TODO.md "Personas".

## Comments

Lead ↔ teammate communication is **comments on the work** (the WorkDef), not a
real-time channel, stored append-only in `tasks/<id>/comments.jsonl`. Because they
live on the ref rather than the WorkItem, they persist across attempts: rework
arrives with the reviewer's feedback, and completion summaries land where the Inbox
links. Agents read and write them through `/api/agents/comments/:workItemId`
(resolved to the ref); the UI uses `/api/work-defs/:id/comment(s)`.

---

## One Protocol, One Version

The daemon and the Pi extension are one protocol shipped as one artifact. They
live in one repo, the root `package.json` owns the version, `harnesses/pi/package.json` (and
`package-lock.json`) are generated from it (`npm run sync-version`, enforced by `tests/version.test.ts`),
shared definitions are generated into the extension (`npm run sync-shared`), and the
`mpt` npm package **ships the extension's source** and writes it out on `mpt setup`.

**The wire types have one source.** The UI imports the daemon's types from `shared/`
directly. The extension can't — `mpt setup` copies it outside the repo, where a
relative import into `shared/` would not resolve — so instead of hand-mirroring the
protocol it gets generated copies: the constants it needs from `shared/types.ts`, and
`shared/agent-protocol.ts` (`PROTOCOL_VERSION`, the feature toggles, and the agent
routes' reply types) copied verbatim. That file has no imports, which is what makes a
verbatim copy self-contained; `shared/protocol.ts` re-exports it, and extends it
where the daemon sends more than a harness may rely on. Drift fails `npm run check`
and both test suites. Hand copies had already drifted both ways — the extension's
`WorkflowConfig.states` was `string[]` after the daemon moved to `WorkflowState[]`,
and `shared/protocol.ts` still described an inbox `chat` flag the daemon had stopped
sending.

*Why:* when the two halves shipped separately, they drifted and nothing noticed —
an old extension kept running while streaming no transcript and recording no
usage, and a cross-cutting feature was a dozen commits across two repos released
in lockstep by hand.

**The version handshake** makes any remaining skew loud. `POST /api/agents/register`
carries `protocolVersion`, `harness`, and `harnessVersion`. The daemon **gates on
the protocol version only**: one it can't serve is refused with 409 and the fix
named, and the agent isn't registered at all rather than left half-working. Build
versions are *reported, never gated* — gating them would reject the whole team on
every patch release until people learned to ignore it — and surface as a Team-tab
row marker plus a banner that names the fix that can clear the skew. A missing
`protocolVersion` means a pre-handshake harness: accepted and flagged, so upgrading
the daemon first doesn't strand a running team.

**`mpt upgrade` moves both halves.** After `npm install -g` (with the configured
Node's own npm — see "One Node, Saved Once") it rewrites the managed extension by
invoking the **newly installed** copy (the hidden `mpt write-extension-internal`) —
the running process still carries the old bundled copy. Pi loads a local package from its path without copying, so no
re-registration or `npm install` is needed (the extension has no `dependencies`;
its peers are supplied by Pi). Only an existing managed directory is refreshed: a
developer on a registered checkout, or someone who never ran setup, doesn't get a
managed install created behind their back. Running agents keep the old code until
their Pi restarts, which the handshake surfaces.

**Skew has a direction, and so does its fix.** The banner compares versions
(ui/src/lib/team.ts `harnessSkew`, semver):

- *The agent is behind the daemon* (the usual case after `mpt upgrade`): the agent
  must load the new extension. **A new session doesn't** — Pi caches an extension's
  module across `ctx.newSession()` (its loader clears the cache only on a reload), so
  rolling the session runs the same old code. What does is an in-place reload, Pi's
  `ctx.reload()` (what `/reload` does), which also keeps the session. So the
  banner's **Restart** sends a `reload-extension` self-directive, only to agents
  whose harness declared `RELOAD_EXTENSION_CAPABILITY`; the Pi teammate realizes it
  once idle (no run in flight, no item held, not paired — the reloaded instance's
  loop would know nothing of them), and re-registers with its new version. An
  agent whose harness can't (one older than the capability, the leader, `mpt
  agent`) gets the by-hand fix instead: `/reload` in its Pi window, or quit and
  start it again. The old Restart rolled the session and so never cleared the skew.
- *The agent is ahead of the daemon*: the daemon is the stale side (an install or
  `mpt setup` the running daemon predates). Restarting agents can't help, so the
  banner offers no Restart and says to restart the daemon (`mpt stop && mpt start
  --daemon`, or the service).

**One Node, saved once.** mpt is `<node> <package entry>`, and several things
outlive the shell that installed it: the launchd/systemd service, teammate
callbacks (`{mpt}`), the next `mpt upgrade`. They must agree on a Node that will
still exist next month, so the choice is asked once (setup/install/upgrade) and
saved to `~/.config/mpt/runtime.json`, with `MPT_NODE`/`--node` as overrides. The
path is kept as typed, never symlink-resolved — `/opt/homebrew/bin/node` survives
`brew upgrade`, its Cellar target doesn't — and version-manager paths (nvm, fnm,
volta, …) are warned about, not refused. Upgrades use *that* Node's npm, because a
global install only lands where the service looks if the same Node's npm did it.

## Setup Is One Command

Before `mpt setup`, a working team took six unchecked steps (binary, Pi, extension,
permission system, tmux + trust + a leader, service), and a missing one showed up
later as a symptom. Now: `mpt setup`, `mpt start --daemon`, then **Start the assistant** in the web
UI (or `mpt assistant`); `mpt doctor` re-checks any time.

- **`mpt setup` prints every change before making it**, is idempotent, and records a
  manifest so `--uninstall` undoes exactly what it did — without it, uninstall would
  have to guess which registrations were ours.
- **The managed extension lives at a stable path** (`~/.my-pizza-team/pi-extension/`).
  Pi identifies a local package by *resolved absolute path*, so a per-team path
  would mint one package identity per team, and two registrations load the
  extension **twice** (duplicate tools, two directive pollers, two heartbeats).
  Setup therefore resolves conflicting registrations rather than ignoring them,
  comparing *resolved* paths — `pi install` records paths relative to the settings
  file, so string matching would miss every conflict.
- **A development checkout wins.** If `…/harnesses/pi` is registered, someone is
  editing it; silently replacing it would make their edits stop taking effect with
  no indication why. Setup removes its *own* registration instead and says so.
- **Uninstall doesn't restore what setup removed** (a dead path, the archived
  standalone repo) — that would re-create the broken state — and it never revokes
  project trust, which other tools may rely on.
- **Settings writes preserve every field mpt doesn't own** and are atomic
  (temp-file + rename).
- **The permission system is recommended, not installed.** Without
  `@gotgenes/pi-permission-system` autonomous teammates stop at the first prompt;
  the extension warns loudly at teammate start and `doctor` prints the install
  command. Setup doesn't auto-install it, which would couple mpt to a third party's
  publishing.

**`mpt doctor` is read-only** (so it's also setup's dry run) and every non-ok
check carries its fix. Two calibrations: a Pi older than `TESTED_PI_VERSION`
**warns** rather than fails, because there is no extension-API version to negotiate
and the surface used is small and stable; and only genuine breakage sets a non-zero
exit code. Its checks must never contradict each other — enforced by a property
test over `evaluate()`.

## Upgrading from before 0.36.0

**0.36.0 is the oldest version a team can upgrade from** (`MIN_UPGRADE_FROM_VERSION`).
Up to 0.36.x every older layout was migrated on load — story `paused` and
`backlog/`, `archived/<id>.json`, `draft: true` WorkDefs, the context library,
`triage.md` and workflow state files becoming personas, every pre-versioning
`state.db` shape, usage kept only in the database or `task.json`, the
`.pi-pizza-team` directory name, and the old compiled binary's `mpt upgrade`
bridge. A team that has started once on 0.36.x has none of that left, so the
migrations are gone; what remains is a check that refuses to misread a team that
skipped 0.36.

- **Refuse, don't guess.** Before the Store opens anything, the daemon looks
  (read-only; `daemon/layout-check.ts` `findPreCutoffLayout`) for exactly the
  formats the removed code used to rewrite, and on any of them exits non-zero
  with one message — what it found, and "This team was last run on a version
  older than 0.36.0. Install my-pizza-team 0.36.x (`npm i -g my-pizza-team@0.36`),
  start it once to migrate, then upgrade again." `mpt doctor` fails a "Team
  layout" check with the same fix, and the Pi extension prints it when it finds
  only a `.pi-pizza-team`. *Why not keep migrating?* Each migration was code that
  every boot ran and every refactor had to keep working, for layouts no current
  team has; the one supported path (0.36.x migrates, losslessly and in one commit)
  already exists.
- **Only what the migrations handled.** Nested folder-per-story leftovers
  (`backlog/<id>/<id>.json`, `archived/<id>/story.json`) are from even older
  layouts the migrations never touched, and real teams carry them, so they don't
  trigger the refusal. Neither do the leftovers 0.36.x left in place on purpose
  (a `backlog/`/`archived/` file whose id was already in `stories/`; `triage.md` or
  a state file once the persona was set), nor a `context/` beside a
  `context.migrated*` archive (a folder someone made since). One exception can
  survive a 0.36 start: it read `draft: true` as pending but rewrote it only on
  save, so the finding says to change it to `pending: true` by hand.
- **The database is refused too, never rebuilt.** `state.db` is a cache rebuilt
  from files — except `work_items`, the Inbox history. 0.36.0 is the last release
  before `PRAGMA user_version`, so its database reads as version 0; migration 1
  takes exactly that shape to today's. A version-0 database in an older shape
  (`preCutoffSchemaFindings`: a missing table or column, a column or table 0.36.0
  had already dropped, `token_usage`'s old foreign key) gets the same error from
  `migrateSchema` rather than a silent rebuild that would lose that history. A
  fresh team (no `state.db`) is created at the current version as before.
- **The old binary.** Releases up to 0.36.x carried a bridge script under the
  compiled binary's asset names, so a ≤0.27 binary's `mpt upgrade` could move
  onto the npm package. Such an install is older than 0.36.0 as well: it moves
  by hand (README "Upgrading from before 0.36.0"), and `mpt doctor` still flags
  a service that launches a program with no entry script.

## Unmanaged Windows Are Shown, Never Reaped

The Team tab lists the windows in the team's terminal container that nothing MPT
knows accounts for: not an online member's window, not the leader's, and not one a
spawn is starting up in or a dismiss is closing (`GET /api/teammate-pool`
`unmanagedWindows`, daemon/unmanaged-windows.ts). Each says whether an agent appears
to run in it (the backend's `windowActivity`: tmux `#{pane_current_command}`, herdr
`pane process-info`). Closing one is a button, and the close route acts only on a
label a fresh scan still lists, so a window that has since become a teammate's is
refused rather than killed.

*Why:* after a reboot, herdr's own session restore relaunched teammate panes MPT
never saw again; they ran agents, used the machine, and nothing said they existed.
Showing them answers "why are 9 agents running when MPT has 6?". Reaping them
automatically would be wrong: a window MPT can't account for may be one the user
opened on purpose, and — as with dismissing a teammate ("Team Size") — ending a
process stays a human act. The scan is cached for a few seconds (the Team tab polls
every 10), so polling never becomes a terminal scan per request.

## The Daemon Is the Supervisor

The daemon owns tmux: it creates the session, opens a window per teammate, types
the harness's start command into it, and kills it on dismiss. Start commands are
**team config** (`harnesses.<name>.teammate` / `.leader`, with built-in defaults
for Pi), not extension code.

A dismiss closes the window, but only after the agent has exited by itself (or a
grace period ran out), with C-c before the kill and never in the same breath: the
agent gets to flush. Only a dismiss closes a window. A teammate that crashes or is
quit keeps its window, because the error on screen is the most useful thing left.

*Why:* while tmux lived in the extension, adding a harness meant an extension
release and nothing could spawn without a leader process. With the daemon as
supervisor, a harness is a config entry, and the extension shrinks to what only Pi
can do in-process: transcript mirroring, chat bubbles, permission handling, and
session control.

- **No shell.** Every tmux call is an argv array. The extension's old sanitizer
  *stripped* unsafe characters instead of quoting, so `/Users/t/My Project` became
  `/Users/t/MyProject` and the teammate started in the wrong directory or none.
  Only the command typed by `send-keys` is a shell string, and it is quoted
  properly.
- **The daemon is the only terminal owner.** Whether it can reach tmux depends on
  how it was launched — under launchd/systemd there may be no `tmux` on PATH (the
  service copies the user's PATH for this reason). It probes once at startup and
  reports the result on `/health`. There used to be a fallback — directives left
  pending for the leader, which realized them with its own copy of the tmux code —
  but two places touching the terminal multiplexer is one too many, and the groundwork
  for a pluggable terminal backend needs exactly one. So a spawn the daemon can't
  realize fails at once with the reason and a fix, the pool queues none while it
  can't, and `mpt doctor` fails its Spawning check. A dismiss still stops the agent
  (its tombstone needs no tmux); only the window close fails. The Pi leader runs no
  tmux at all: its `/ppt-spawn`, `/ppt-dismiss`, `/ppt-hop` and `/ppt-status` are
  daemon calls, and a structure test in the extension fails if a tmux command
  creeps back. The window-location flags (`--ppt-terminal`, `--ppt-terminal-session`,
  `--ppt-terminal-window`; the older `--ppt-tmux-*` still accepted) stay, as opaque
  metadata the agent reports and only the daemon reads.
- **One tmux server: the user's default.** The daemon never passes `-L`/`-S`, so
  `tmux attach -t mpt` finds the team. But "default" depends on the environment
  (`$TMUX`, `$TMUX_TMPDIR`), so `/health` names the socket the daemon resolved and
  `mpt doctor` warns when the shell's differs — otherwise windows would open on a
  server nobody attaches to, which looks exactly like nothing spawning.
- **A directive that can't be realized is marked `failed` with its reason** rather
  than left pending (which would retry every 2s, saying nothing). Failures show in
  the Team tab beside pending spawns.
- **A teammate reset goes to the teammate, not the daemon or the leader.** It used
  to be the leader typing Pi's `/new` into the teammate's window; the daemon knowing
  each harness's commands is exactly the coupling this removes, and the leader
  doing it was a second tmux owner. The daemon asks the teammate for a
  `new-session` (see "Leader Directives"), and the teammate rolls its own session.
- **`mpt assistant`** (alias `mpt lead`) starts the leader in the project directory with the harness's
  `leader` template, and is idempotent — two leaders would both answer the chat —
  so a re-run attaches instead of starting another. Inside tmux it moves the
  calling client (`switch-client`) rather than nesting an attach; selecting the
  window alone left a client in another session where it was. The rule is the
  same under herdr, **never nest one terminal in another**: inside a pane of the
  team's herdr it focuses the leader tab; inside tmux, or a different herdr server,
  it prints the attach command (herdr refuses a nested launch, and a herdr client
  inside a tmux window is a terminal in a terminal nobody asked for); only a plain
  terminal is attached.
- **The web UI can start the leader too** (`POST /api/assistant/start`), because
  the daemon is the one that opens windows: telling a new user to go to a terminal
  and run `mpt lead` was the last step the UI couldn't do. It is the same start
  (daemon/leader-start.ts), just as idempotent — a connected leader counts as
  running, wherever it was started — and refused with the reason and fix when the
  terminal is unreachable or the harness can't lead. It answers with the terminal
  and its attach command, so the UI's "still nothing?" hint names the right one. Only *start*: stopping or restarting the
  agent you're chatting with stays a deliberate act at its terminal. Because nobody
  is attached to answer Pi's "Trust project folder?" prompt, the built-in leader
  template passes `-a`, like the teammate's; an override of `harnesses.pi.leader`
  needs `-a` too to be startable from the UI.
- **Every window gets the agent env file** (`agentEnvFile`, see "The Agent
  Environment Is a File"), passed with `-e` rather than typed into its shell.
- **One interface, not tmux calls everywhere.** Every caller reaches the terminal
  through `TerminalBackend` (daemon/terminal/backend.ts), chosen in one place
  (`getTerminalBackend`), so an alternative to tmux — herdr (docs/herdr.md) — is a
  second implementation, not a branch in the spawner, the leader start, the focus
  route, `mpt assistant` and doctor. It addresses windows by their labels
  (`session`, `window`), never by a backend's IDs, because herdr's are
  server-assigned and change; tmux addresses windows by name anyway.
- **The terminal is a team choice, and a window stays where it was opened.**
  `terminal` in config (tmux by default, or herdr; a backend that can't run here —
  herdr missing or too old — refuses spawns with its reason, never silently opening
  them in tmux instead) picks where *new* windows open. Each agent reports which backend and window it is
  in (`terminal`, `terminalSession`, `terminalWindow` metadata, filled from the
  template's `{terminal*}` placeholders), and dismiss and `/ppt-hop` go to *that*
  backend, not the configured one: switching the setting mid-day must not strand
  the windows already open, nor send a Ctrl-C to a same-named window in the other
  terminal. Older agents reported only `tmuxSession`/`tmuxWindow`, which is read as
  tmux, since tmux was all there was. The UI and `mpt doctor` warn while agents
  started under the other backend are still online. The container name keeps its
  key, `tmuxSession`, for both backends rather than gaining an alias: renaming it
  would touch every config.json, `/health` reader and the menu bar app, for a word.
- **tmux stays the default; herdr is an option, not a migration.** tmux is everywhere
  mpt runs (macOS, Linux, WSL), every existing team and the menu bar app assume it,
  and it needs no server management: a team that never touches `terminal` sees no
  change. herdr is a terminal workspace manager built for coding agents: a JSON CLI
  over a socket (no screen-scraping of `tmux` output formats, typed errors), a
  workspace/tab UI meant for watching many agents, and its own agent-state
  detection, which mpt doesn't use yet (TODO.md). What it costs is a server mpt may
  have to start (`herdr server` doesn't daemonize), IDs it assigns rather than names
  mpt chooses, and a restart that restores tabs but not their processes — each
  handled in the backend, not its callers (docs/herdr.md). So it's the team's choice,
  validated like any config, and a backend that can't run refuses with its reason
  rather than falling back to the other one: a silent fallback would open windows
  where the user isn't looking.

## The Agent Environment Is a File

Variables every agent needs — a switch that turns on an MCP server's write tools,
an account id — live in one file the team names (`agentEnvFile`), in systemd's
`EnvironmentFile=` syntax: `KEY=value` lines, `#` comments, optional quotes, no
shell expansion. Every window mpt opens gets them: the daemon re-reads the file
each time it opens a teammate's window, `mpt lead` reads it for the leader's, and
both pass the variables with `tmux new-window -e` (or `new-session -e` for a fresh
session's first window), or under herdr with `tab create --env` (`workspace create
--env` for the first) — a herdr pane gets the server's environment plus `--env`, never
the calling CLI's. `mpt install` points the systemd unit at the same file
(`EnvironmentFile=-<path>`), so the daemon process has them too; launchd can't read
one, so its plist gets the values copied in at install time.

*Why:* none of the obvious places reach a spawned teammate. A shell rc file isn't
read by the service manager that starts the daemon, and a tmux server snapshots its
environment when it starts — ours live for weeks — so `new-window` hands a teammate
whatever the environment was then, not what it is now. Users worked around it from
their login script (`tmux set-environment` on every login, re-adding
`EnvironmentFile=` after each `mpt install` regenerated the unit). Passing the file
explicitly per window makes the answer independent of when the tmux server or the
daemon started, and an edit applies to the next teammate with no restart.

- **Re-read per window, not cached.** The daemon reads the file again for every
  spawn rather than once at start-up: caching it would rebuild the very snapshot
  problem above one layer up (the daemon, too, runs for weeks). Reading a small file
  every few minutes costs nothing; a stale variable costs a teammate with its write
  tools missing and no error to say so.
- **One syntax, every consumer.** systemd's format, so the unit, mpt, and a shell
  (`set -a; . file`) all read the same file. No `export`, no expansion: what's
  written is what the agent sees. A file already kept for a systemd unit (or sourced
  from `~/.zshenv`) is pointed at unchanged; mpt doesn't invent a format of its own.
- **Never a value in a shell string or a log.** `-e KEY=VALUE` is an argv element;
  the values never pass through `send-keys`. Messages name the file, line numbers
  and keys, never values — they may be secrets.
- **A bad file never blocks a spawn.** It's all-or-nothing: a missing file or any
  invalid line means the window opens without it (a half-applied file is worse than
  none), and the daemon log, `mpt lead` and `mpt doctor` say why.
- **Unset means no change**: no `-e`, no `EnvironmentFile=`. A key removed from the
  file can linger in a session created with it (`new-session -e` sets the session's
  environment); every new window's `-e` overrides it for the keys still there.

## Harness Tiers, and Why Not MCP

**Pi is the only fully supported harness.** Support is designed in tiers:

| Tier | Mechanism | What you get | Harnesses |
| --- | --- | --- | --- |
| **0 — text-driven** | the daemon owns tmux and delivers prompts | spawn, dismiss, prompt delivery | any CLI agent (not built) |
| **1 — supervised (ACP)** | `mpt agent` drives the agent over the Agent Client Protocol | work loop, fresh sessions, permissions, watch view, usage | Kiro, Claude Code — **experimental** |
| **2 — native** | + an in-process adapter: pairing, steering, chat, leading | full fidelity | Pi |

Any agent can also speak the HTTP protocol directly (README's shell loop).

**Tier 1 is ACP, from outside the agent.** Most coding agents now speak the Agent
Client Protocol — JSON-RPC over stdio, built for editors: sessions, streamed updates,
permission requests *to the client*, cancellation. So a non-Pi teammate needs no
adapter inside it: `mpt agent` is an ACP client to the agent and a daemon-protocol
client to the daemon, through the same `runtime/` the Pi extension uses. It runs **in
the teammate's tmux window**, not in the daemon, so teammates still survive a daemon
restart and re-register. The choices it makes:

- **Completion is the turn ending**, as for Pi: `end_turn` completes the item with the
  reply after the last tool call as its summary. **Giving up is explicit** — the
  prompt names `mpt agent fail "<why>"`, which any shell-capable agent can run — and
  anything else (another stop reason, an error, the agent dying) fails the item with
  the reason, so nothing hangs.
- **A fresh session per item**, and the session mode set explicitly: an agent
  otherwise inherits the user's own defaults (Claude's `defaultMode`).
- **Permissions are answered by the supervisor** — allow once while autonomous, never
  "always" — rather than disabled in the agent, which keeps forwarding them to the
  web UI during pairing possible.
- **Usage in tokens and dollars only.** Kiro reports credits, which nobody can price;
  they aren't recorded.
- **Experimental, behind `experimental.harnesses`.** The daemon refuses to spawn or
  register them without it, and says how to opt in.

*Why not an MCP server:* one was built (`mpt-mcp-server`, archived at tag
`archive/mpt-mcp-server`) and retired. An MCP server can only expose *tools*, and
tools are passive: the model calls one if and when it decides to. Nothing in MCP can
poll for a directive and make an agent act, mirror a transcript, or approve a
permission prompt — which is why that repo grew its own per-harness sidecar
supervisor, which then drifted a protocol generation behind. The supervisor now
lives in `mpt`, once, for every harness; an MCP or CLI tool surface only makes sense
as the reporting half of a loop the daemon already runs.

The extension's own seam mirrors this: the repo root's `runtime/` implements the
daemon *protocol* with no external imports, no relative *value* imports, and no
mention of Pi (enforced by `tests/runtime-purity.test.ts`); everything else in the
extension is Pi-specific. The no-value-imports rule is what keeps those modules loadable — and
so testable — under plain Node, whose resolver doesn't remap `./x.js` to `./x.ts`
the way Pi's loader does. Its one exception is the import-free
`../shared/agent-protocol.ts` (the protocol definitions above), imported by its `.ts`
name, which Node resolves as written. It lives at the root, not inside the extension,
because `mpt agent` (`agent/`, `cli/`) is a second consumer and core code shouldn't
import from inside a harness. The extension still has to be self-contained for
`mpt setup`, so `npm run sync-shared` copies each module verbatim into
`harnesses/pi/src/runtime/` — the same generate-and-check-for-drift approach as its
`shared/` copies ("One Protocol, One Version"). The one cross-directory import,
`../shared/agent-protocol.ts`, resolves to the original at the root and to the
generated copy in the extension, so the copy needs no rewriting.

## One Host, One Leader

A team runs on one machine with one leader. Multi-host support existed in the
schema but was never configured, and it taxed everything — above all, the daemon
had to *designate* one of several leaders as the chat agent. It was removed: the
leader-directive channel is singular (`/api/leader/directives`), readiness is a
team-level fact, and the chat simply goes to the leader.

**One leader is enforced, not assumed.** Role detection makes any bare `pi` in the
team directory a leader, and every leader polls the chat, so a second one answers
every message too. That happened: after a desktop reboot herdr's session restore
relaunched three teammate panes as plain `pi --session …`, and each message got
four replies. So the daemon refuses a leader registration while another leader is
live (409 `leader_already_connected`), and the refused Pi stays inactive with one
warning. "Live" is the reaper's own threshold, so a crashed leader blocks a
replacement no longer than it would stay on the Team tab; "the same leader" is the
same process, told by a per-process instance id sent at registration, because all
Pi leaders share the member id `leader`.

## Readiness Gating

Credentials, VPN, and network are properties of the machine, so readiness is one
**team-level** fact, produced by the optional `readinessProbe` command. The
**daemon** runs it every 30s (exit 0 = ready; otherwise the first output line is
the reason). While the team is not ready, the cron scheduler **holds** due
scheduled work instead of enqueuing it, sets `heldForReadiness` on the Schedule,
and doesn't advance its cursor — so on recovery the job fires **exactly once**
(missed occurrences collapse into one catch-up run). `POST /api/readiness` remains
so a harness can report too.

- **The daemon runs the probe, not an agent.** An unreported team must count as
  ready (a fresh daemon knows nothing), so when the leader ran the probe, a machine
  too wedged for the leader to start was treated as *healthy* and kept being fed
  work. The daemon is running whenever it matters.
- **A probe that can't run means not ready.** A probe confirms the machine can
  work; one that can't launch confirms nothing. A hung probe is timed out.
- **Gating applies only while an agent is online.** With none connected the queue
  simply waits; readiness is about connected-but-unable, not absent.
- **Only the scheduler, automatic retries and poll checks are gated** — the work
  the daemon starts on its own clock. Solitary and board work are human-initiated
  and still run (and may fail visibly). A retry of an errored session (see "Errored
  Sessions Retry") waits for ready before it's handed out.
- **A poll state's next check is held exactly like a Schedule** (see "Polling
  States"): a check that falls due while not ready isn't queued; the task's poll
  record is marked `heldForReadiness` (with the probe's reason, for the card), as
  the Schedule is; on recovery **exactly one** check runs — missed intervals
  collapse, as missed cron occurrences do — and the rhythm restarts from its end.
  Both go through the same gate, `ctx.readiness.canEnqueueNow()`. One addition
  schedules don't need: a poll state's `pollTimeout` is **never applied while
  held** — the recovery check runs first, and the timeout applies only if it also
  waits — so an outage can't time a task out. **Check now** is refused while not
  ready, with the reason, rather than queuing a check that would fail.

The motivating case: a cloud desktop whose credentials expire overnight shouldn't
wake up to a pile of FAILED cron runs.

## Leader Directives

The daemon asks for agent-lifecycle actions through one queue — "an ask to do
something about an agent":

```
GET  /api/leader/directives      # the pending queue
POST /api/leader/directives      # { action, memberId?, params? }
PUT  /api/leader/directives/:id  # { status }
```

A directive has an `action` (`spawn`, `dismiss`, `new-session`, `resume-session`,
`set-model` — "Choosing a Model"),
an optional `memberId`, `params` (e.g. spawn `name`/`cwd`), and a `status`. The
daemon realizes `spawn` and `dismiss` itself — always; one it can't is failed with
the reason, never handed on — and the target agent realizes `new-session` and
`resume-session` (below). Despite the queue's name, nothing is left for the leader:
it doesn't poll it, and it never touches tmux. Its `/ppt-spawn` creates a `spawn`
directive like the UI's (waiting briefly to report the name, or the failure's
reason), `/ppt-dismiss` is the UI's dismiss, and `/ppt-hop` asks the daemon to
select the window (`POST /api/agents/:id/focus`) — one place touches the terminal
multiplexer, which is what a pluggable terminal backend will need. Three rules
hold:

1. **Intent, not mechanism, crosses the channel.** A directive says *what*; its
   realizer decides *how*.
2. **Harness metadata is opaque.** `Member.metadata` is supplied at registration
   (e.g. the agent's tmux window) and relayed verbatim so the realizer knows where
   to deliver. The daemon never interprets it.
3. **The daemon owns identity, so it assigns spawn names.** A `spawn` always
   carries a daemon-generated adjective-noun `params.name`; the tmux window, the
   registered member, and the UI label all use it.

**Self-handled actions.** `new-session` and `resume-session` roll an agent's own
session: the chat agent's, to follow a chat "new" or "resume", and a teammate's, on
**Reset** in the Team tab. (`reload-extension`, the skew banner's Restart, is
self-handled too — see "One Protocol, One Version".) They are filtered out of
the leader queue and polled by the target agent itself (`GET /api/agents/:id/directives`;
a reset is created with `POST` there), because "switch to this exact session file"
needs in-process APIs (Pi's `newSession()` / `switchSession()`, available only on
command contexts; a fresh ACP session for `mpt agent`), not keystrokes.

**A teammate reset** keeps what typing `/new` into the window did. A Pi teammate
rolls its session at once, even mid-run (`/ppt-reset-session`), and deregisters on
the way out — unlike the between-items `/ppt-fresh-session`, which skips that — so
an item it held goes MORIBUND for a human to recover in the Queue, and the fresh
session re-registers and picks up new work. An `mpt agent` teammate has nothing to
do when idle (every item opens a fresh ACP session anyway); mid-item it cancels the
turn and fails the item with a comment saying it was reset. Every agent the daemon
serves polls for it: protocol v6 made teammates do so, and became the floor
(`MIN_PROTOCOL_VERSION`) when the leader stopped typing `/new` into an older
teammate's window — a v5 teammate is refused at registration ("restart the agent")
rather than left with a Reset that silently does nothing. An older UI's
`reset-session` POST is translated to the same `new-session`.

*Why:* one concept, one queue, one poll — new asks are new *actions*, not new
endpoints.

## Choosing a Model

The user can change an agent's model from the web UI, and the daemon fails
over when model calls are throttled or failing ("Model Failover"). Both are asks to
the agent — a `set-model` self-directive (above) — because only the harness can
switch its model, and only between runs.

- **Model ids are opaque.** The harness reports the models it can use right now
  (`AvailableModel`: `ref`, `id`, `name`, `provider`; Pi: its registry's
  `getAvailable()`, the models with credentials, not the whole catalogue, with
  `ref` = `provider/id`) at registration and again when the list changes
  (`POST /api/agents/:id/models`). The daemon stores them per agent (in memory,
  like capabilities) and lists them for the UI; whatever comes back as a model is
  validated by the harness. No provider logic in the daemon or the UI.
- **`set-model` `{ model, reason?, source: "user" | "failover" | "default" }`.**
  The agent realizes it **between runs**: one that arrives while a run is in
  flight waits for it to settle (Pi: `agent_settled`, after its own retries and
  follow-ups) — switching mid-run would split one answer across two models. The
  agent then checks the model (known and available), switches, and marks the
  directive `done`, or `failed` with the reason, its preferences untouched. The
  resulting `model_select` re-reports the session stats, so the Team tab's model
  follows. A newer ask supersedes a pending one (cancelled).
- **A user's choice is a pin.** A done `set-model` with source `user` is the
  agent's pin: persisted by the daemon (the settings table, so it outlives the
  agent's sessions, a Team-tab Reset and a daemon restart), returned as
  `modelPin` in every registration reply so each new session starts on it,
  cleared by `model: null`, and dropped when the agent is dismissed. It is set
  when the agent reports done, so it is never a model the harness refused.
- **One resolution, on the harness side** (Pi: harnesses/pi/src/model-choice.ts
  `ModelPreferences.resolve`):

      effective = probe ?? substitute(pin ?? persona model ?? team default ?? harness default)

  The persona's model (its alias resolved by the daemon, "Persona settings")
  applies to the work item it was claimed with (the assistant persona's, to the
  leader); the team default and the failover substitute arrive as `set-model`
  with source `default` / `failover`. The substitute replaces the resolved
  model only when it is one of the failed ones, and a failover probe runs one
  work item on the primary ("Model Failover"). *Why the harness:* it is where every input
  meets — the claim, the pin from registration, the directives — and where the
  switch happens; the daemon sends inputs, not an answer it would have to keep
  in step with every run.
- **Old harnesses keep working.** `set-model` is handed only to an agent whose
  harness declared the `set-model` capability; for any other the model routes
  answer 409 `unsupported` ("not supported by this harness") instead of queueing
  an ask nothing would realize. Everything is additive: no protocol bump.
- **In the UI, where you look at one agent.** The model chip sits in the
  teammate page's header (`/teammates/:id`), not on the Team tab's rows: a
  picker on every row would invite changing models by accident, and the page is
  where you watch what the model is doing. It shows the effective model (what the
  session reports running), a 📌 for a pin and a "failover" mark while a
  substitute is in effect, with a tooltip saying why; a pick shows "switching to
  …" until the agent reports the directive, then the new model — or the agent's
  reason. The assistant's model is on Config → General's Assistant card, beside
  its persona, applied at once like the persona. The phone view shows the chip
  read-only. The UI never interprets a model id: it lists what the harness
  reported and sends back its `ref`.
- **Routes.** `POST /api/agents/:id/model` `{ model | null }` (the assistant too,
  by the leader's id); `POST /api/agents/model` `{ model, scope: "teammates" }`
  pins every live teammate (naming those that can't); `GET /api/agents/:id/model`
  — supported, models, pin, the live model, the latest ask — and `GET
  /api/agents` carries `modelSwitching`, `models` and `modelPin` per agent.
- **The team default is an ask too** (`defaultModel`, per harness, beside
  `modelAliases` for the same reason: not inside `harnesses`, whose entries
  replace the start templates). The daemon doesn't write it into a start
  command: when an agent registers with no pin (and no set-model already
  pending), it is sent a `set-model` with source `default` — teammates and the
  assistant alike (daemon/default-model.ts) — and again when a user clears a pin,
  since a pinned agent was never sent it. The daemon can't know which model a
  fresh session runs (registration clears the session stats), so it always
  asks; the harness's switch is idempotent. *Why not on the start command:* the
  templates are harness-specific and user-editable, and an ask goes through the
  same check-and-report path as every other model change, so a default the
  harness can't use fails visibly instead of crashing the start. A changed
  default reaches running agents only when asked — Config → Models' **Apply to
  all teammates now** (`POST /api/agents/model/default`), offered after the
  save — which sends every live unpinned agent its harness's default (or `null`,
  dropping an earlier one). Pinned agents (or ones with a user pick pending) are
  left alone: the pin wins anyway. `mpt doctor` cross-checks the default and the
  alias targets against the live agents' reported models.

## Model Failover

When calls to the team's model keep being throttled or failing with 5xx, the
daemon switches the **whole team** to the next model of a configured chain, and
back once the first one works again (daemon/failover.ts). Off by default:

    "failover": { "enabled": false, "on": ["throttle", "5xx"], "after": 2, "windowMinutes": 10,
                  "chain": ["<model or alias>", ...], "revertAfterMinutes": 30 }

- **Error kinds.** Every errored session carries a kind ("Errored Sessions
  Retry"). The Pi harness reads it off Pi's formatted provider error (the HTTP
  status in "<provider> API error (429)", Bedrock's exception-class prefixes
  "Throttling error:" / "Service unavailable:", the stopReason —
  harnesses/pi/src/model-error.ts) and sends it with the model the call was
  on; the daemon falls back to the provider-neutral text rule
  (`classifyModelError`, shared/agent-protocol.ts) for a harness that sends
  none. Neither side knows a vendor beyond what its own harness formats.
- **One state, team-wide.** Throttling is usually per account, not per agent,
  so the failover is one state for the team (persisted in `settings`, so it
  survives a restart), not per agent: switching one agent off a throttled
  account while its neighbours keep hammering it helps nobody. A quota or a
  capacity limit is shared by everyone calling through it, so the evidence is
  too: two teammates' throttles are one signal about one pool, which is why
  failures are counted across agents and one trip moves everyone. Per-agent
  failover would also make each agent rediscover the same outage, paying a
  failed attempt apiece.
- **A chain that crosses pools.** The chain is only as good as its entries'
  independence: a fallback served from the same capacity pool, quota or
  provider as the primary is throttled by the same cause, and failing over to
  it just spends the trip threshold again. So the guide recommends a chain
  whose entries sit in *different* pools or with different providers (another
  region, another account, another vendor's model of the same class), and
  aliases let a chain name a class (`strong`) rather than one id. MPT can't
  check this — model ids are opaque and it knows no provider — so it is
  advice, not a rule.
- **Trip.** `after` failures of an `on` kind on the chain's *current* entry
  within `windowMinutes`, across all agents, move the team to the next entry.
  Chain entries are model ids or `modelAliases` names, resolved per harness. A
  failure on another model doesn't count (an agent still on a model the team
  already left, or one outside the chain); one whose model is unknown counts
  against the current entry. **`auth` and `context` never trip**, whatever
  `on` says (the config refuses them): another model wouldn't fix expired
  credentials — readiness handles those — or a prompt too big for the window.
- **Substitute, not override.** The agents are told with a `set-model`
  (source `failover`) that carries `replaces`, the failed entries. A harness
  declaring `model-failover` substitutes only while the model it resolves —
  pin, persona (per work item), default or its own — is one of them, so a
  pinned agent on a failed model moves too and one on a healthy model stays.
  An older set-model harness would apply the substitute unconditionally, so it
  is sent one only when the daemon's view of its model (pin ?? team default ??
  session model) failed. The claim's persona model is substituted by the
  daemon as well, for any harness. Failover asks supersede only earlier
  failover asks: a user's pick pending isn't lost to one.
- **Retry now.** On each switch, retries held in backoff after an `on`-kind
  failure are released (`retryAt` = now). *The attempt rule:* the failed
  attempt counted once, when it failed; releasing moves only `retryAt` — the
  retry keeps its attempt number, nothing is refunded and nothing added, so no
  item ever runs more than `retry.maxRetries + 1` times. The readiness gate
  still applies.
- **Escalate.** The substitute tripping moves on down the chain; at the end
  the team stays on the last entry (`exhausted`) and normal retries carry on.
- **Revert, half-open.** `revertAfterMinutes` after a switch, the next claim
  by a `model-failover` harness is the **probe**: its claim carries
  `failoverProbe` and that one item runs on the primary. A run whose model
  calls work (COMPLETE, WAITED, or a FAILED the agent chose) ends the failover
  and every agent sent a substitute is sent `model: null`; an `on`-kind failure
  re-arms the timer; any other ending (auth, context, cancelled) says nothing
  about the primary, so the next claim probes again. *Why a probe, not a
  timer:* switching everyone back on a timer would re-throttle the whole team
  at once if the primary is still saturated; one item finds out first.
- **Ending by hand.** **End failover now** (the Team tab's banner, Config →
  Models; `POST /api/failover/end`) ends it at once. Switching the policy off,
  or a chain that no longer reaches the model in use, ends it too.
- **What you see.** `GET /api/failover` (and `failover` in `/api/status`):
  active, from → to, since, the trips, the next probe. Because the failover is
  one team-wide state, it is told **once, where the team is**, never per agent:
  - the Team tab's small banner ("Failover: <from> → <to> since <time>
    (<kind>)", linking to Config → Models, with **End now**), the same line on
    the phone's Team tab and in `mpt status` (shared/failover.ts
    `failoverLine`) — not a mark on every row, which would say the same thing
    N times and bury the rows' own status (the teammate chip's failover mark
    stays on the teammate's page, shown only on an agent actually running the
    substitute);
  - **one Inbox note per episode** (daemon/failover-notes.ts), with a line per
    trip, escalation, exhaustion and end: the episode is the news, and a note
    per agent or per failure would flood the Inbox exactly when the team is
    struggling. A new line marks it unread again, so a revert is noticed too;
  - on a work item's thread, **one** `[failover] retried on <to> after <kind>
    on <from>` comment per thread and chain entry — the thread says why this
    run's model differs from the last attempt's, without repeating on every
    retry — and on the probe that reverts it, a comment saying so.

## One Agent to Talk To

There is no dedicated "assistant" process. **The leader is the agent you chat
with.** A leader already runs, and nobody types in its session — its polling is
extension timers, not agent turns — so its Pi session contains *only*
the chat. That keeps sessions-as-conversations (snapshots, resume) meaningful, and
removes an entire concept: no assistant spawn, no reserved name, no "assistant
offline" dead end.

With one leader there is nothing to designate: `GET /api/assistant/inbox?agentId=`
is an identity check — the leader drains the queue; any other agent gets an empty
list, since draining it would lose the message.

**Users meet the assistant; the code keeps "leader".** Every word a user reads —
the UI, the in-app guide, `mpt --help` and the CLI's output, `mpt doctor`, the Pi
extension's notifications — says *assistant*, and the primary command is
`mpt assistant` (`mpt lead` stays as an alias). "Leader" described the role from
the team's side (the agent that once spawned teammates); the user only ever meets
the agent they talk to, and two names for one thing made the onboarding read like
two steps. The internal names didn't change — the member name `leader`, the tmux
window `LEADER_WINDOW`, `--ppt-lead`, the `leader` harness template key,
`/api/leader/*`, `leaderPresent` — because they're protocol, config and muscle
memory, and renaming them would break running teams for no user-visible gain. The
few a user can still see (the tmux window name, the config key) are explained in
the guide's glossary. `tests/user-visible-naming-ui.test.ts` parses the UI's
sources and fails on any prose string or JSX text that says "leader", so it can't
creep back.

## Assistant Chat Model (a mirror of the Pi session)

The chat is a chatbot, not a request/response form. One inversion makes it work:
**the Pi session is the conversation; the daemon mirrors it.** That is what lets
you chat from the web UI **or** the leader's terminal, interrupt mid-answer, and
resume an old conversation with its context intact.

1. **Sending never blocks.** `POST /api/assistant/messages` always succeeds and
   appends a `queued` message. The extension pulls the inbox and hands messages to
   Pi, steering them into a run in flight. Interleaving is Pi's job, which is why
   there is no turn machine, composer lock, debounce, or typing ping.
2. **Receipts are honest.** `queued` (nobody has it) → `delivered` (handed to Pi;
   it may be waiting on the current tool batch) → `read` (a run that sees it has
   started): ⧗ / ✓ / ✓✓.
3. **The agent just talks.** There is no send-message tool. The extension mirrors
   the agent's own prose into bubbles, split on blank lines (never inside a code
   fence or list; runts merge into a neighbour, except questions, which keep their
   own bubble). Prose before a tool call mirrors immediately, so long answers
   arrive progressively. Routing bubbles through a tool made replies stilted and
   the tmux transcript a wall of tool calls.
4. **Both surfaces are one conversation.** Anything typed in the leader's terminal
   is mirrored in as a user message with `origin: "tui"`, marked with a terminal
   glyph.
5. **Thoughts are ephemeral.** Reasoning streams to a capped in-memory buffer,
   readable behind the `…` — never persisted or snapshotted, cleared when the next
   run starts.
6. **Nothing is destroyed; sessions are the unit of history.** "New chat", a
   persona swap, or resuming another session *ends* the current session, writing
   `assistant/sessions/<id>.md`, and opens a new one. The active session's snapshot
   is also refreshed on the heartbeat tick and at shutdown, so a crash loses
   minutes, not a conversation. Resuming asks the agent to switch back to the
   recorded Pi session file; a session with no recorded file is readable but not
   restorable.
7. **Chat behavior is system-level, not per-persona.** The system prompt is always
   `ASSISTANT_CHAT_FRAMING` (be brief, blank lines separate bubbles, the user may
   interrupt) followed by the persona body or `DEFAULT_ASSISTANT_PERSONA`. Personas
   are about voice and role, never delivery mechanics.
8. **Docked is the chat, full page is the terminal.** The dock's size picks how
   the user sees the assistant (ui/src/lib/assistant-mode.ts `assistantView`):
   docked — a side column, the Bottom panel, the floating panel below `lg`, the
   phone — it's the bubble chat above, the minimal view; at **Full page**
   (`dockFillsCenter`) it's the terminal, which is *exactly* the teammate
   watch/pair experience (see "Watching and Pairing with a Teammate") through one
   shared code path — not an assistant-only lookalike — opening with the session
   so far, tool calls and thinking included: the maximal view. One control
   instead of two: the team-wide `assistant.chatMode` setting that used to pick
   the view separately was removed, and with it the mixed combinations (a
   terminal squeezed into a column, bubbles stretched across the page). An old
   config.json that still has it loads cleanly; `applyTeamConfigDefaults` drops
   the key, so the next save leaves it out. Since one session is now seen both
   ways, switched per browser at any moment, there's one framing — the chat's
   (short paragraphs read fine in a transcript); the terminal-only framing went
   with the setting. The two views' composers share **one unsent draft**
   (ui/src/lib/assistant-draft.ts, a module-level store read through
   `useAssistantDraft`): switching size swaps one composer for the other, and
   text typed but not sent must not vanish with it. Sending from either clears it.
   It's text only (neither composer takes attachments; a chat quote stays the
   chat's), and the assistant's only — a teammate's pair composer keeps its own.
   Each pair composer has one source for its whole life: `AgentTerminal` keys
   it by agent and source (`pairComposerKey`), so moving from one teammate's
   page to another's, or between a teammate and the assistant, is a fresh
   composer — text typed for one is never shown to, or sent to, another. A
   failed send keeps the text (and its error) to retry.
9. **Terminal view is the teammate pipeline, not a copy of it.** The leader wires
   its session with the same `attachTranscriptMirror` a teammate uses
   (harnesses/pi/src/session-transcript.ts), the daemon stores and streams it
   through the same transcript store and routes keyed by agent id, and the dock
   renders the same `AgentTerminal` (TranscriptView + PairComposer) as a
   teammate's page — so entry kinds, clipping, collapse, watch semantics (only
   while watched, opening with a backfill of the current session) and live
   streaming are the same by construction;
   a difference is a bug. The leader's mirror is always attached and streams
   whenever the terminal view is watching (unwatched it costs nothing), which is
   why toggling Full page needs no restart. **The one
   deliberate difference is input.** A teammate's composer opens only after
   *Pair*, because pairing pauses its work loop and release settles its held
   work item; the leader has neither, so its composer is always open and
   `POST /api/agents/<leader>/messages` skips pairing. Its messages go to the
   assistant inbox — how the leader receives every chat message, so the
   conversation record, receipts, and session history stay whole whichever
   view you use — carrying the composer's `queue`/`steer` mode, and the leader
   hands them to Pi with the same `deliverWebMessage` a paired teammate uses
   (tagged `web`; queue → followUp, steer → steer mid-run). Chat-composer
   messages carry no mode and are steered, as before. Reading an *earlier*
   session always shows the chat record, since a transcript has no history.

---

## The Shell: a Dock and a Center

The app is two regions: a **dock** for the things you keep an eye on *while* looking
at something else — a column on the left by default, or the right, or a panel across
the bottom — and a **center** that shows one thing at a time.

| Column | What's there |
| --- | --- |
| **Dock** (`SideDock`) — a header, then three tabs | Header: `+` (New Story / Solitary Task / Scheduled Job) then the queue summary. Tabs: **Assistant** (the chat with the leader), **Team** (the teammates; team size, spawn), and **Help** (the guide section for the page in the center — see "Help Comes to You") |
| **Center** (nav + `<main>`) | board, tasks, schedule, thoughts, task detail, inbox, a teammate's live view, config (incl. workflows and context) |

*Why a dock, not a page:* talking to the assistant and watching the team happen
alongside whatever is in the center. `/assistant` is just a redirect that opens
the tab.

*Why one dock with tabs, not a sidebar on each side:* two always-open columns
squeezed the center, and in practice you look at one at a time. **Tab badges** win
most of the visibility back: unread replies on Assistant; the online count and an
amber dot (a team size it can't meet) on Team. Both tab bodies stay mounted, so a
half-typed message survives a peek at the team, and the dock owns the data behind
the badges so they stay live on either tab or collapsed.

**The queue: a summary in the dock, the list in the center.** What must always be
visible about work in flight is the *summary* — "2 waiting · 1 at risk". So the
dock's header row carries it (aligned with and tinted like the nav, above both
tabs because it belongs to both): the counts, at-risk in amber, a hover preview,
and a link to the full list. The `+` sits immediately left of it — `+ │ Queue …`
reads as "add work to the queue". The list and its recovery actions are a center
view: the **Queue** tab on the home page, before the Inbox, because that's where it
sits in a piece of work's life (in flight → finished).

The dock collapses to an icon rail (remembered in `localStorage`) carrying both
tabs' essentials. It sits on the **Left** by default, the **Right**, or the
**Bottom** (the header's **Dock position** menu, remembered per browser — where a
panel sits is screen and taste, not team config). On the Right it is drawn after the
center with CSS `order` but stays first in the DOM, so the tab order and landmarks
don't change with it; its border, resize handle and rail tooltips move to the edge
facing the center (`lib/dock-layout.ts`). At the **Bottom** the shell stacks — the
center (nav and page) above, the dock running the full width below, by the same
`order` trick — and the dock trades its width for a height (dragged by the top edge,
saved apart from the side width: a good height and a good width are different
numbers). The header and tab rows stay as they are; the rail becomes a thin bar of
the same items in a row. *Why the chat keeps a measure there:* a full-width panel
would stretch each line across the screen, so the bubbles and composer stay a
readable width in the middle. Below the `lg` breakpoint it becomes a floating corner panel —
for a narrow desktop window. A phone gets a different shell altogether (next).

**Full page** (the header's ⤢, remembered like the rest) is for a long chat or a big
team: the dock takes over the center, on either side, but **the NavBar stays** across
the top. *Why keep the nav:* full page is a bigger view of the dock, not a different
app — one click on a section is still the way back to the work, and the queue badges
stay in sight. *Why the page stays mounted* (`hidden`, not unmounted): a half-filled
form or a scrolled board survives a look at the chat, the same promise the tabs make.
And the element tree doesn't change between modes — only classes do — so the dock's
chat stream and team polling never reconnect. It's left by **Restore** and by
**going to another page** — a NavBar link or a teammate in the dock — because you
went there to see it. *Why not Esc:* at Full page the assistant is its Pi terminal,
and in Pi Esc aborts the agent — a user reaching for that must not have the view
shrink out from under them instead (the terminal itself adds no Esc behavior). The skip link's target is the page,
so in full page it restores the dock and then skips to the page's heading. The resize
handle hides; the saved width waits for the column's return.

The **Team tab is teammates only.** The leader is the agent behind the Assistant
tab; listing it on Team too would show one agent twice. It shows up on Team only
through the amber dot when no leader is connected to grow the team.

**The nav belongs to the middle.** The NavBar spans only the center column: it only
ever changes what's in the middle. The rule for the middle is *one thing at a time,
and whatever put it there is highlighted* — a nav tab for pages, a teammate row for
a teammate's live view. The center is a container-query context, so the nav adapts
to the room the dock leaves rather than to the viewport.

**A page's section is what it *is*, not its URL.** `/work-defs/:id` is shared by
standalone work and triage runs, so the nav lights the item for the WorkDef's type
(Solitary/Scheduled → Work, Triage → Thoughts). **Back means back**: it returns to the
page you came from (router history); only with no in-app history (a fresh tab)
does it fall back — to that same section's list — and pages you've just created
or deleted replace their history entry so Back never lands on a stale form or a
deleted item (`ui/src/lib/nav-section.ts`).

## Help Comes to You

A guide you have to leave the page to read gets read once, if at all: you lose the
thing you were looking at, and with it the reason you asked. So every screen has a
**?** that brings the guide to it — the section about *that* page, in the dock's
**Help** tab, beside the page (`ui/src/lib/help.ts` `helpForPath`,
`components/help/HelpPanel`).

- **The dock, not a popover.** The dock is already "what you keep beside the center"
  (see "The Shell: a Dock and a Center"); help is one more of those. A popover would
  cover what it explains, and close the moment you clicked the page to try it.
- **A section, not a page.** The ? opens the heading for the screen and what's under
  it (`lib/guide.ts` `guideSection`) — "The Queue", not all of "Tasks and runs".
  Links in it to other sections stay in the panel; **Open full guide** (or a
  Shift-click on the NavBar's ?) goes to `/help/<topic>#<section>` for the rest.
- **One map, tested.** Which section explains which screen is one table in
  `lib/help.ts`, and a test checks every section it names is a real heading — so
  renaming a heading can't quietly break a ?. A stale anchor shows the whole topic
  rather than nothing.
- **One renderer.** The panel and the Help page render the same markdown with the
  same component (`components/help/GuideMarkdown`), so a section reads the same in
  both; only the heading levels move (the panel's section heading is an h2 — the
  page beside it owns the h1) and the panel drops the anchor ids (they'd duplicate
  the page's when both are on screen).
- **A peek costs nothing.** Opening it remembers where you were — the dock's tab,
  whether it was collapsed, and the focused element — and closing it (Esc, ✕, or
  `?` again) puts all three back. `?` works anywhere you aren't typing
  (`isTypingTarget`: not in a field, an editor, or a dialog). Focus moves to the
  section's heading on open, so a screen reader reads it at once. The tab itself is
  remembered like the dock's other tabs; what it shows follows the page you're on.
- **On the phone** there's no dock to put it in (see "A Phone Is a Peek"), so the
  header's ? opens the phone view's section of `/m/help` instead.
- **Down to the field.** A form's non-obvious fields — workflow, persona, directory,
  pending, the order a story's tasks run in, cron, acceptance criteria, team size —
  each carry one line saying what the field *does* (not how to fill it in), wired to
  the field with `aria-describedby` so a screen reader hears it on focus, and ending
  in **Learn more**, which opens that field's section in the same panel
  (`components/ui/field-hint`). The copy is one module (`lib/field-help.ts`), not
  strings in each form: the same field reads the same on every form, and a test holds
  each hint to one short line and every Learn more to a real heading. A hint inside a
  modal (Spawn, Team size) has no Learn more — the dock can't be reached behind it.
  A cron field also reads itself back in words as you type ("Every weekday at 9:00"),
  because five fields of digits and stars are easy to get subtly wrong; it describes
  the field rather than announcing each keystroke.

## An Empty Screen Teaches

A new team's first look at every list is an empty one, so the empty screen is where
the UI does most of its teaching. A blank — or "No stories yet." — tells you nothing
you couldn't see, and leaves you to work out where things come from. So every list
says, when it's empty, **what goes there and how to fill it**
(`components/ui/empty-state` `EmptyState`, copy in `lib/empty-states.ts`): an icon, a
short title, one sentence, the **real next step**, and **Learn more** into the guide
section (the dock's Help panel; on the phone, its page under `/m/help`).

- **The action does the thing.** Not a hint to go and find the `+`: **New story**,
  **New task**, **New job** and **New note** open the create form (or make the note);
  **Ask the assistant** opens the dock's Assistant tab with the cursor in the message
  box (`hooks/useStartChat`; on the phone, the Chat tab) — for the Queue, the Inbox
  and Pending, describing the work in words *is* the next step; **Sync now** syncs an
  external source that hasn't mirrored anything. Where the next step depends on the
  team's switched-on kinds, the first one on is offered (`StartWorkActions`).
- **Empty is not "no matches".** A list filtered or searched down to nothing says
  "Nothing matches the filters." and offers to clear them (`NoMatches`). Showing the
  empty state there would tell a user with fifty stories to create their first.
  `lib/empty-states.ts` `listView` makes the call — and shows neither until the list's
  first answer, so a loading page never flashes "nothing here". The Inbox's "Unread
  only" is a filter too: **Inbox zero** (all read, with *Show read items*) is a
  different screen from **nothing has finished yet**, told apart by one more count,
  asked only while the list is empty.
- **The Team tab explains the leader.** With nobody online it says what teammates are
  and that the leader — the assistant — starts them, offers **Start the assistant**
  while no leader is connected (the daemon opens its window; `mpt assistant` is a secondary
  "Or from a terminal" disclosure, and when the daemon can't start it the reason and
  fix show instead of the button) and **Spawn a teammate**. Spawn is offered only when a spawn
  would actually happen: the daemon can start one itself (its spawn capability, on
  `/health`) or a leader is connected; otherwise it's disabled and says why, with the
  daemon's own fix (`spawnState`). A failing readiness probe is said too — the
  teammate would start, but get no work until it passes. On the phone the spawn
  button is left out: spawning is setup (see "A Phone Is a Peek").
- **Lists that are never empty** get the same treatment where it matters: the persona
  library always has its built-ins, so it's "no *team* personas yet" above them.
- **One sentence, tested.** As with field hints, the copy is one module, and a test
  holds each to a short title and one sentence, checks every Learn more is a real
  heading, and that every entry is rendered by some screen. An empty state is not a
  live region: it appears when a poll finds a list empty, and a poll is news only when
  something changed (see "Polling Never Disturbs the Reader").

## First run: a checklist, not a tour

A new team's first hour decides whether it gets a second. A guided tour — modal
bubbles pointing at buttons in a fixed order — teaches the order of the tour, not the
product, and is gone the moment it's skipped. So a new team gets a **checklist**: a
handful of steps that are the real first things to do (start the leader, get a
teammate, create a task, watch it run, review it in the Inbox, ask the assistant,
capture a note), each ticked off by **doing it**, wherever and however it was done.

- **Derived, not stored.** Each step is a question asked of the state the daemon
  already keeps — is a leader online, does an authored WorkDef exist, has a WorkItem
  been claimed, is a finished one marked read, has the user written to the assistant,
  is there a note (`daemon/onboarding.ts`) — every time it's asked, like the
  Execution Count (see "Execution Count: Derived, not Counted"). Nothing ticks a step
  but the thing itself, so creating a task through the Pi tools, the CLI or the
  assistant counts as much as through the card, and the checklist can't drift from
  the team. A teammate unregisters when it leaves, so "a teammate has been here" is
  "one is online, or one has claimed a run".
- **Store only intent.** What the state can't say is what the user *wants*: that
  they dismissed the card, reopened it from Help, or got through it once. Those three
  times live in the settings table (`onboarding.dismissedAt`, `reopenedAt`,
  `completedAt`). `completedAt` latches on the first answer with every step done, so
  the card doesn't come back when the leader stops for the night.
- **Old teams are already onboarded.** A team with history — three finished runs —
  sees no card, unless it reopens it: a checklist that asks a team running work
  every day to "create your first task" is noise.
- **A sample task, not a sample team.** The card's one-click task is real work —
  "Summarize this project", in the leader's directory, with the built-in teammate
  persona — so the first run shows the whole loop (Queue, a teammate, the Inbox) on
  something the user cares about, and changes nothing. It's only a prefill until
  **Run** (`POST /api/onboarding/sample-task`): nothing is created for a user who
  just looks.
- **The next step, said, and the rest still there.** The card highlights the first
  undone step and says what it is in one sentence, but every undone step keeps its
  action — the order is a suggestion, and asking the assistant before a teammate is
  online is fine (on the phone only the next step's action shows, to keep it a
  peek). Each step has a **Learn more** into the guide, so the card stays
  short and the explanation lives in one place.
- **Ticks are news; polls aren't.** The card polls (every few seconds while it's up),
  and a step ticking off is spoken through the polite live region; an unchanged poll
  says nothing (see "Polling Never Disturbs the Reader"). State is text — "Done",
  "Next" — not only a check icon.
- **An ending, then gone.** When the last step ticks the card says "You're set",
  with a few guide pages to read next, rather than vanishing mid-glance; it's gone on
  the next load (`completedAt`). Dismiss says where it went ("reopen it from Help"),
  and Help's **Show the Welcome checklist** is how it comes back. On the phone it's
  the same card at the top of Team, minus Spawn (see "A Phone Is a Peek").
- **A tour, if you ask.** Some people want the map before the first step. So the card
  (until this browser has taken it), the Help panel and /help offer **Take the tour**:
  seven coach marks over the shell — the nav, the dock and its chat, Home's Queue and
  Inbox, Work, Thoughts, Config, Help — each a title and two sentences beside its
  area, outlined (`lib/tour.ts`, `components/tour/TourProvider`). It's what the
  checklist isn't: a map, not the work, so it never starts itself and never blocks
  the page. Each step is a **non-modal** popover — click or Tab out to try something
  and it waits; Esc or Skip ends it. Steps go where the shell's areas are
  (`data-tour="<step>"`), so an area switched off or folded away at this width is
  left out rather than pointed at. Completion is a browser's, not the team's
  (localStorage): it's about this person learning this screen. Built in-house on Base
  UI's Popover rather than a tour library: a few dozen lines do it, and keep it on
  the UI's own focus, announcer and motion rules. The phone has none — four labelled
  tabs need no map (see "A Phone Is a Peek").
- **The terminal points at it.** The first commands a new user runs — `mpt setup`,
  `mpt start --daemon`, `mpt assistant` — end with one line, "Open http://localhost:<port>/
  — the Welcome checklist walks you through your first task", when the daemon says
  the card is showing (`visible`, so the terminal and the UI agree). An onboarded team
  keeps the usual output, and an unreachable daemon adds nothing: a pointer, never a
  warning (`cli/onboarding-hint.ts`). `mpt doctor` doesn't print it — it checks
  prerequisites, it isn't a guide.

## A Phone Is a Peek

On a phone the app is a **separate shell at `/m`** (`ui/src/mobile/`), not the
desktop one made responsive. What you want from a phone is a glance and a quick
reply — is the team working, is anything at risk, what did the leader say, what
finished — so it has four bottom tabs: **Team** (teammates + the queue), **Chat**,
**Thoughts** (a list, and one note at a time), and **Inbox**.

*Why a second shell, not a responsive one:* the desktop is built around two columns
and pages that assume width (the board's swimlanes, the Thoughts canvas, task pages
with tabs). Squeezing them gave a floating chat panel over a page you couldn't use.
A peek needs a fraction of the surface, and rebuilding that fraction from the same
parts is cheaper than making every page work at 390px. The parts *are* the same:
`AssistantChat`, `TeammateRow`, `QueueList`, `TeammatePage`, `lib/thoughtList.ts`.
Anything the phone doesn't do (boards, workflows, config, team size) is one "Open
full" or 🖥 tap away in the desktop UI. The one page it borrows whole is the **Help**
(`/m/help`, the header's ?): reading the guide is a peek too, and it's the same
`HelpPage` with its table of contents folded into a menu — shown over the four tabs,
which stay mounted underneath.

**How you get there.** The split happens in `App.tsx` before either shell mounts, so
the phone never mounts the dock (a second chat stream). A phone — a narrow viewport
*and* a touch pointer, so neither a narrow desktop window nor an iPad — that lands on
the home page is redirected to `/m`. Only the home page: a deep link means "show me
that page". 🖥 remembers "desktop" on that device; opening `/m` forgets it.

**Built like the dock.** The shell owns the live data (chat stream, team, queue,
unread Inbox count) so every tab's badge stays live, and keeps all four tabs mounted
so a half-typed message survives a look at the team.

**Touch rules that also reach the desktop components:**

- In the chat composer, **Enter is a newline on a touch screen** and Send sends.
  A phone keyboard has no Shift+Enter, so Enter-to-send made multi-line messages
  impossible.
- Hover-revealed actions don't exist on touch, and an invisible button is still
  tappable. Chat bubble actions show faintly on touch (`pointer-coarse:`), and the
  phone's Team tab passes `TeammateRow` no actions and summarises spawn rows.
- A note's Edit mode is a **plain textarea**, not CodeMirror. Vim keys (the
  desktop default) are no use on a phone keyboard, and iOS selection, dictation,
  and autocorrect work with a native field.

**The Inbox opens in place.** On the desktop an Inbox row opens the task page,
where the outcome is the last comment of a long thread. The phone shows just the
run's closing comment (`[done]` / `[failed]`, else its teammate's last comment by
then — `lib/mobile.ts` `inboxOutcome`). Opening marks it read, and opened rows stay
on screen until you leave, even with "unread only" on, so the poll can't pull the
summary out from under you.

**Reaching it from a phone is not the daemon's job.** The daemon binds to localhost.
Remote access is a tunnel in front of it that does its own authentication (an
SSO-protected tunnel opened in a browser that can sign in to it), plus the API token
if you want a second lock. A native app was the other option and was rejected for now: it wouldn't
have the browser's SSO cookies, so it couldn't get through that kind of tunnel.

## Pages over Modals

The board is for glancing and light triage (drag a card to move it). Clicking a
card never opens an editor; the `details →` link opens the task page, and all
reading, editing, and creating lives on dedicated, deep-linkable pages. The only
modals are small, focused dialogs (team size, spawn, template picker, a thought's
editor, a fullscreen chat bubble, the big editor) and the file/diff viewer. Cards carry no state
badge (the column names the state) — only the WorkItem chip.

## Polling Never Disturbs the Reader

The web UI stays live by polling (`useApi`'s `pollInterval`, the shared
`/api/status` caches) and streaming (the assistant chat, teammate transcripts).
A refresh is a *background* concern: it must never take away what the user is
doing — above all a text selection, which the browser drops the moment the DOM
nodes under it are replaced. Users highlighted a comment or an answer, a poll
landed, and the highlight was gone before they could copy it. The causes, and
the rules that replace them:

- **No spinner over loaded content.** `useApi` used to set `loading` on every
  poll, so `if (loading) return <Loading/>` unmounted the page every few
  seconds. Now `loading` means only "this url/deps hasn't answered yet"
  (`lib/api-state.ts`), and placeholders are gated on `!data` as well.
- **Unchanged data is the same data.** Every poll used to hand React a new
  object. Answers are now structurally shared with the previous one
  (`lib/structural.ts`): an unchanged poll returns the identical reference and
  React skips the render; a changed one replaces only the rows that differ.
  A failed poll keeps the last good data (the error is shown beside it).
- **Stable component types.** `MarkdownView` built its `components` map inside
  render, so every element of every rendered document got a new component type
  on each re-render and was remounted — the biggest single selection killer, hit
  by any re-render of a parent (a poll, a chat reasoning chunk). The map is
  module-level now.
- **Keys are identities, not positions.** Newest-first lists (run threads,
  earlier triage rounds) keyed by index rewrote every row in place when one
  arrived. Rows key by id, or, for id-less append-only records, by author +
  time (`lib/list-keys.ts`). Index keys remain only where position *is*
  identity: fixed label lists, the lines of an unchanging diff, the lines of
  append-only streaming text.
- **Streams touch only what changed.** Stream frames replace just their own
  entry, reconciles are structurally shared, and the rows are memoized, so one
  frame re-renders one row; live plain text renders one span per line
  (`ui/append-only-lines.tsx`), so a chunk rewrites only the last line.

- **A poll is news only when something changed — for the ear too.** The
  screen-reader announcer (docs/ACCESSIBILITY.md "Live announcements") speaks
  about polled data only through a diff against the previous answer
  (`ui/src/lib/live-announce.ts`): the first answer is a baseline, an unchanged
  one is silent, and queue news is folded into one summary at most every 15s —
  never "once per poll". A chat reply is announced as "Assistant replied", not
  read out: the transcript is a `role="log"` with `aria-live="off"`, so the
  words are there when you go to them, and a long answer never talks over you.

*Why not pause updates while text is selected?* Deferring a poll while
`window.getSelection()` is non-empty was considered and not needed: with the
rules above an update only rewrites nodes whose content actually changed, so a
selection is lost only when the selected text itself changes — and then the new
text is what the user should see. Pausing would add hidden state (a frozen page
that looks live) for no gain.

## Focus Follows the Page, Not the URL

A single-page app changes pages without a page load, so the browser doesn't
announce the new page or put the keyboard anywhere sensible: focus stays on the
link you pressed, or — when that link belonged to the old page — falls to
`<body>`, and the next Tab starts again at the top of the dock. So on a route change
the shell moves focus to the new page's `<h1>` (`hooks/useRouteFocus`), as a real
load would, and the tab's title names the page.

But a URL change isn't always a new page, and moving focus then would be worse
than leaving it (docs/ACCESSIBILITY.md, `lib/route-focus.ts`):

- **Tabs are not pages.** Work's and Config's tabs are routes so they can be
  bookmarked, but walking them is one task: each tab keeps focus (and takes it back
  if the new page remounted the tab bar). A `?tab=` switch (Details | Thread) or a
  selected note changes only the query, so nothing moves.
- **The dock is not the center** (see "The Shell: a Dock and a Center"). While focus is
  in the dock — typing to the assistant, opening a teammate from the rail — a route
  change never pulls it out; you asked the center to change, not to be taken there.
- **A first load isn't a move.** Focus stays at the top, where the skip link is.
- **A `#section` is a place on the page.** A deep link into the Help
  (`/help/<topic>#<section>`) means "read from here", so the Help scrolls to that
  heading and focuses it — after the route focus has gone to the h1, so the more
  specific target wins, whether the link came from inside the page or a bookmark.

The same reasoning sets the confirm dialog's default: it opens on **Cancel**, so a
stray Enter never deletes anything, and closing it returns you to the button that
asked — or, if that button went with what it deleted, wherever the dialog library
falls back to — rather than to `<body>`.

## The Big Editor

Pi and Claude Code bind **Ctrl+G** to "edit this prompt in `$EDITOR`": a real
editor for anything longer than a line. A browser can't launch nvim, so the web UI
brings the editor to the text instead: any text box that wires
`ui/full-editor.tsx` opens full-screen in **CodeMirror 6** and hands the text back
when you close it. The chord is incidental — the **Edit** button is the primary way
in, Ctrl+G is there for muscle memory, and `/editor` works in the chat composers.

Where a text box already has an Edit mode — a **Thoughts note**, and the
markdown **description fields** on stories and WorkDefs — there is no full-screen
step: Edit *is* the CodeMirror editor, inline, with the same vim switch. A button
to open an editor from inside an editor would be ceremony. (A form owns saving
there, so `:w` does nothing and `:wq` returns to Preview; a hidden textarea keeps
the browser's native `required` validation working.)

- **A library, not a hand-rolled textarea.** Indenting or continuing a list by
  rewriting a textarea's value breaks native undo; CodeMirror keeps its own
  history, and brings markdown list continuation, search, and vim for free. It is
  **lazy-loaded**, so it costs nothing until someone opens it.
- **Vim on by default, and obviously switchable.** The people who asked for this
  live in vim, so vim keybindings (@replit/codemirror-vim) are on unless you turn
  them off — with a labelled **Vim: On/Off** switch in the header, not a setting
  buried in Config, remembered per browser (`mpt.editor.vim`) and shared live by
  every editor on the page. It opens in
  **insert mode** so typing just works for someone who has never seen vim, and the
  status bar always says what mode you're in and how to get out.
- **The host decides what `:w` means.** The editor only reports `write` (`:w`,
  ⌘S), `save` (`:wq`, `:x`), `quit` (`:q`, `:q!`), and `submit` (⌘↵). In the
  full-screen editor there's no file to keep open, so write and save both hand the
  text back and close, and quit discards. In a note, `:w` saves and keeps you
  writing, `:wq` finishes, and quit finishes too — a note has no discard path.
  With vim on, **Esc belongs to vim** and never closes the editor or the dialog
  around it; with it off, Esc closes and keeps the text.
- **The host keeps the text.** The editor holds a buffer only while open; the host
  (a composer's draft, a note's draft) stays the source of truth and saves the way
  it always does. A host's primary action (Send) is bound to ⌘↵ and runs only
  after the host has re-rendered with the edited text.

## Thoughts: Uniform Cards, and a List to Read Them

The Thoughts canvas is a board, so its notes are **all one size**. Variable-size
notes made the canvas a collage you had to read rather than scan, and made tidy
grids and group plates ragged. A card shows the start of a note and fades out; the
note opens in a large **view/edit dialog** (double-click, the hover ⤢, or Enter).
Per-note controls live in that dialog's header — they're things you do *to a note
you're looking at*. Every way of closing it saves.

**Group membership is drag-and-drop, and explicit.** Dropping a note on a plate adds
it; dropping a member on open canvas removes it. Only a drop changes membership —
moving a plate over loose notes doesn't absorb them. While a note is dragged its
plate stops wrapping it, or a member could never leave. Once the note is about half
over a plate (its center, or the pointer), the plate highlights and grows to show
where it'll land; the target test ignores that growth so the preview can't flicker.
Resizing starts from the plate as *drawn*, not its smaller stored minimum. The rules
are pure geometry (`ui/src/lib/thoughtGeometry.ts`) with their own tests.

**Two views of one board: canvas and list.** The canvas is for arranging —
seeing notes side by side, clustering them. It's poor for *reading and writing*
many notes in a row: every note is a double-click and a dialog away, and finding
one means panning. So there is also a **list view** in the shape of Apple Notes or
OneNote: folders on the left, the note on the right. Folders *are* the groups —
not a second hierarchy — so the two views never disagree about what's where. The
list is not a separate feature with its own data; the page owns the board and
either view is just a way of looking at it, with the selection carried across a
switch.

The differences between the two are deliberate:

- **The list autosaves; the dialog saves on close.** A dialog is opened, written,
  and closed, so its close paths are the natural save points. The list's pane is
  never closed — you click the next note — so waiting for a "close" would mean
  waiting forever. It saves a moment after typing stops, and on switching notes.
  Neither has a path that loses text.
- **The list orders by last edit, pinned first; folders alphabetically.** That's
  what a notes app does, and it's why `updatedAt` means "the text last changed":
  if dragging a note on the canvas counted as an edit, arranging the board would
  shuffle the list.
- **Filing a note in the list moves it on the canvas.** Membership is explicit
  (only a drop or a picker changes it), but a plate always wraps its members — so a
  note filed from the list while sitting across the canvas would stretch its
  plate over everything in between, and a note taken out while still under its
  plate would look like it never left. So filing from anywhere but a canvas drop
  also moves the note: into a free slot in its plate, or below everything.
  If it's already where it belongs, it stays put.

Thoughts is deliberately a lighter port of a standalone product: files are the
source of truth (`thoughts/<id>.md` + `groups.json`), a fixed six-color palette,
and none of the original's cosmetic surface.

## Usage: a Ledger of Every Run

Token usage is a **ledger**, one row per agent run, and rows are **never deleted** —
archiving a story doesn't un-spend its tokens. Each row snapshots the title of what
it was for, so it stays legible after its ref is gone.

**Every run is counted, labelled by kind** — `work` (a teammate's run on a
WorkItem), `pairing`, `chat` (the leader), `other`. **Cache tokens count**: with
prompt caching most input is cache reads/writes, and counting only uncached input
made a real run look like three tokens. The ledger and API keep all four parts,
but the dashboard's token figures **leave out cache reads by default** — they're
cheap and dwarf the rest on long sessions — with an "Include cached" toggle to add
them back (computed client-side from the separate fields; the tooltip always shows
all four). Cost is the harness's own cache-aware
figure (the daemon estimates only when none is sent), so the dashboard leads with
dollars. Days are the **user's** days: the browser sends its UTC offset.

**The ledger is files; SQLite is a cache.** Each run is one JSON line appended to
`usage/YYYY-MM.jsonl`, committed with the rest of the team dir; the table is rebuilt
from the files on boot. JSON Lines because the ledger is append-only: every run is a
one-line diff, merges rarely conflict, and it's `jq`-able.

## Watching and Pairing with a Teammate

A teammate's page (`/teammates/:id`) is its Pi session rendered like a terminal,
not chat bubbles — you're looking over its shoulder, not texting it.

Its header strip names what it's doing and with what: status, its model (a
chip you can re-pin — "Choosing a Model"), the work item, the persona, the
directory.

**Live, and only while watched.** The SSE subscription registers a viewer; the
extension polls the resulting "watched" bit (with a 30s grace so page hops don't
flap) and an unwatched teammate sends nothing. Entries are keyed upserts (Pi's
message updates are cumulative), so opening mid-reply still renders coherently. The
buffer is in-memory, per member, and survives viewer disconnects: a live view, not a
record — the WorkItem thread is the record.

**Backfilled from the session, when watching starts.** Pi already holds the whole
session (messages, tool calls and results, thinking) in its session manager, so
when a watching period starts the mirror reads the current branch — then, and
never while unwatched — and sends it as one backfill batch before resuming live.
Two rules keep the seam clean. *One mapping:* past messages go through the same
entry builders as live events, so a backfilled entry is indistinguishable from a
live one. *Same keys:* an assistant message is keyed by its timestamp (set when
its request starts, stable while it streams) and a tool call by its id, so the
live update that follows a backfilled entry merges into it rather than repeating
it; and because Pi fires an event before the message lands in the session, the
mirror remembers the last few entries it built while unwatched and adds those the
session doesn't hold yet. The backfill is the session so far, so it **replaces**
the buffer (stale fragments of earlier watching periods included). It's capped
(`MAX_BACKFILL_ENTRIES`, `MAX_BACKFILL_CHARS` in runtime/transcript.ts) — a capped
one opens with an "N earlier entries not shown" note — so a long session is still
one sane request. It's additive, not a protocol bump: the daemon advertises
`backfill: true` in the watch poll and the harness sends one only then, while an
older harness sends none and its view keeps the "watching from …" marker. Only the
current session is backfilled; an earlier one is the work item's thread (or, for
the assistant, the chat record).

The assistant's terminal view (the dock at Full page) is this very
view pointed at the leader — see "Assistant Chat Model" item 9 for the one
input difference (no Pair step: the leader has no work loop to pause).

**Pairing is the explicit step that talks to it.** Watching can never interrupt.
**Pair** pauses the teammate's loop (no new claims, no completion behind your back)
and opens a composer; permissions stay autonomous, since nobody is at its terminal.
The default send *queues* behind the current run; steering mid-run is a deliberate
second gesture. Releasing is a decision about the held work item — resume,
complete, or fail — because "stop talking" alone doesn't say whether the work is
done. A release waits out a run in flight; acting mid-run would read the reply to
your last message as the item's completion. The daemon holds only the intent,
drained exactly-once by the teammate's poll — the same intent/realization split as
directives. A release is accepted even for a pairing the daemon forgot across a
restart, so a paused teammate can always be released.

---

## Teammate Status: Shape, not Color

A teammate's status is shown by **which icon it has**, not by a colored dot:
**person** — pairing with you; **bot** — waiting for work; a slowly turning
**loader** — working; a **warning triangle** — stalled (working, but no progress
for too long; "Stalled Teammates"); **cloud-off** — lost contact (the leader keeps its crown
while reachable). A dot asked you to remember what green, blue, and red meant,
said nothing to anyone who can't tell them apart, and sat next to a person icon
that never changed. The shape *is* the meaning, and its tooltip says it in words.
The words are there without a mouse too: the icon is an image named by its status
(`statusText`: `statusLabel`, or the stall's "Stalled 13h — bash: …"), and the row's link and the rail's avatar are named by the whole row
in words (`teammateSummary`: name · status · model · work · persona · context ·
cost), so a keyboard or screen-reader user gets what hovering shows
(docs/ACCESSIBILITY.md).

In the Team tab the icon has a column of its own: a circle as tall as the row's
lines (the collapsed rail's avatar circle, a little larger), with the row's text
stacked to its right, so you scan the list for status down one edge instead of
hunting for a small glyph at the start of the first line. It stays gray — the
shape carries the meaning, and a bigger icon doesn't need a color to be found —
except the stalled triangle, which is amber as well, since it asks you to look.
Spawn rows (pending, failed) use the same column for their clock and warning.

Beside the name each row shows the **model** the teammate is running (its name;
provider/id on hover), and beside the directory the two numbers Pi's own footer
shows:
**context fill** (the percentage of the window — that's what decides "time for a
fresh session"; raw tokens in the tooltip, or instead when the window is unknown)
and the **session's cost** so far. They're reported by the harness after every
turn (`POST /api/agents/:id/session-stats`) and on a model switch, not on the
30-second heartbeat, because that's when they change. They're **live state, not a ledger**: held in
memory, cleared when the agent starts a fresh session (re-registers), and resent
after a daemon restart. Spend history stays the usage ledger's job. Unknown stays
unknown: just after a compaction Pi can't count the context yet, so it reads
`?`, never a reassuring 0%. The route is additive and optional, so it isn't a
protocol bump — a harness that never reports simply shows no numbers.

## Testing: Fast, End-to-End, and Never Real Config

- **`npm test`** is the inner loop and stays fast (seconds). It uses a
  `TEST_CONFIG` with autosave off, because a Store with autosave on reaches real
  git.
- **`npm run test:e2e`** drives the real CLI, real git, and real tmux in a
  sandbox — isolated `MPT_HOME`, `PI_CODING_AGENT_DIR`, team dir, and a private tmux
  server (`TMUX_TMPDIR`) — torn down even on failure. **No test touches real
  configuration**, enforced by construction rather than care.
- A test that skips must skip for the *expected* reason (tmux genuinely absent,
  not a permission error), and that is asserted.
- Suites are checked by mutation: green on first run is a reason for suspicion, so
  new tests are verified by deliberately breaking the code they guard.
- No LLM is in the loop, so these test mpt's mechanics — windows, settings files,
  directives, exit codes. Where a real agent is needed, it runs on a scripted
  stand-in: `tests/fixtures/fake-acp-agent.ts` for ACP, and for Pi a scripted
  provider (`tests/fixtures/pi-scripted-provider.ts`) loaded into a real `pi` with
  the real extension, so the whole leader/teammate path runs without a model call.
  The demo team's end-to-end flow (the tracker plugin, personas, the leader and a
  teammate finishing its story) runs this way too, in `tests/e2e/` on a copy of the
  demo fixtures (`tests/fixtures/demo/`), so it has a pass/fail verdict in seconds.
  The poll-state flow (`poll-flow`) is the one slow exception, about two minutes:
  its readiness hold needs a check to fall due for real (`pollEvery`'s 1m minimum
  on the daemon's 30s tick), and a test-only clock would leave that path untested.
  Whether a teammate does good work is exercised by hand with `mpt-demo-team`.
