# Architecture

What is where, and how the pieces talk. The rationale behind these choices is in
[DESIGN.md](DESIGN.md); this document is the map.

## Overview

my-pizza-team is one repository producing one npm package, `my-pizza-team`, whose command is `mpt`:

- **daemon/** — HTTP API server: [Hono](https://hono.dev/) served by `@hono/node-server`, a SQLite runtime index over plain files, tmux supervision, and timers (heartbeat reaper, scheduler, autosave, readiness probe, spawn realization).
- **cli/** — the `mpt` command: start/stop the daemon, `setup`, `doctor`, `lead`, `upgrade`, service install.
- **ui/** — the web UI (React + Vite + shadcn/ui), built into `ui/dist/` and served by the daemon.
- **shared/** — types, protocol contracts, and constants shared by the daemon, CLI, the web UI (imported directly), and (via generation) the Pi extension.
- **harnesses/pi/** — the Pi extension: a Node/npm package with its own `tsconfig.json`, `package.json`, and tests. Its source ships in the `my-pizza-team` package and is written out by `mpt setup`.
- **agent/** — `mpt agent`, the supervisor that runs an experimental non-Pi teammate (Kiro, Claude Code) over the Agent Client Protocol.
- **desktop/** — optional tray/menu-bar apps (macOS SwiftUI, Windows PowerShell).
- **scripts/** — build, packaging, release, and code generation.
- **tests/** — the fast suite (`npm test`), `tests/e2e/` (`npm run test:e2e`) and the UI's accessibility scan `tests/a11y/` (`npm run test:a11y`), all on `node:test`.

```
            ┌──────────── mpt (one package) ────────────┐
 browser ──▶│ Hono routes ─▶ Store ─▶ SQLite (state.db) │
            │                  │    └▶ team dir files    │──▶ git (autosave)
            │ timers: reaper · pool · scheduler · probe  │
            │ spawner ─▶ tmux windows ───────────────────┼──▶ pi (leader, teammates)
            └────────────────────────────────────────────┘        │
                    ▲  HTTP: register · poll · claim · state ·    │
                    └──── chat mirror · transcript · usage ───────┘
```

## Data model and storage

The **team directory** (`.my-pizza-team/`) is the record; SQLite (`state.db`) is a
runtime index rebuilt from it. Everything under the team dir except runtime files is
committed by autosave.

| Path | Contents | Source of truth |
|---|---|---|
| `config.json` | Team config (`TeamConfig`), including the `features` toggles (absent ⇒ all on; see "Feature toggles") and the persona selections `triage.persona`, `assistant.persona`, `sourcePersonas`, the team default model `defaultModel` (harness → model id), and the persona model aliases `modelAliases` (harness → alias → model id) / `personaModels` (shared/model-aliases.ts), and the failover policy `failover` (shared/failover.ts) | file |
| `workflows/<name>/workflow.json` | `{ states: [{name, type, persona?}] }` — a teammate state's `persona` is a persona id | file |
| `workflows/.deleted/<name>-<timestamp>/` | A deleted workflow's folder, moved here as a backup (`DELETE /api/workflows/:name`); never loaded — `.deleted/` has no `workflow.json` of its own | file |
| `personas/<id>.md` | A team persona: frontmatter (`title`, `description`, `tags`, optional `kinds`, `duplicatedFrom`, and the optional harness settings `tools`, `skills`, `model`, `requires` — DESIGN.md "Persona settings") + the markdown body injected into prompts (see "Personas") | file |
| `stories/<id>.json` | Story: title, description, workflow, directory, `pending: true` while pending, dependsOn, `tasks: [{id, status}]`. An **archived** story stays here with `archivedAt` (ISO, the archived flag) and an inline `synopsis`; `loadFromDisk` skips it, so only active stories are indexed, and the story routes treat it as not found (create refuses its id) | file (indexed in SQLite while active) |
| `tasks/<id>/workdef.md` | A WorkDef: frontmatter (title, `parent`, directory, `persona` (Solitary/Scheduled), `status: archived`, `pending: true` while pending) + `## Goal` / `## Acceptance Criteria` / `## Additional Context` | file (board ones cached in the `tasks` table) |
| `tasks/<id>/comments.jsonl`, `attachments/` | The WorkDef's thread and files (append-only comments) | file |
| `schedules/<id>.json` | Cron parent: cron, lastEnqueuedAt, `heldForReadiness?`, `pending?` (reversible), `resumedAt?` (last reactivation) | file |
| `sources/<sourceId>.json` | A Work Source's own key/value state (e.g. `revision:<defId>` stamps from `enqueueRevision`); written only by a source that uses `ctx.kv` — the built-ins don't. An external source's mirrors keep `mirror:<defId>` (revision mirrored), `vanished:<defId>` (archived by sync), and `mode:<defId>` (`"triage"` while the item is in triage mode) here | file |
| `tasks/<sourceId>~<externalId>/workdef.md` | A **mirrored** WorkDef (`parentKind: external`, `parentSource`, `url`): an external source's item, written only by its sync (`sources/mirror.ts`); MPT's edit/delete/create routes refuse it. Its thread and attachments are ordinary | file |
| `templates/<id>/template.md` | Task Template (WorkDef format, never enqueued) | file |
| `context.migrated/` | Only on a team 0.34–0.36 migrated: the former context library, archived by that persona migration (with a README); nothing reads it | file |
| `thoughts/<id>.md`, `groups.json` | Thoughts notes and groups | file |
| `assistant/sessions/<id>.md` | Chat session transcripts | file (messages live in SQLite) |
| `usage/YYYY-MM.jsonl` | Token-usage ledger, one line per run | file (cached in `token_usage`) |
| `state.db` (+ `-wal`, `-shm`) | SQLite: index, WorkItems, members, directives, chat | runtime |
| `daemon.pid` | The running daemon's PID | runtime |
| `daemon.log`, `daemon.log.1` | A background daemon's output (`mpt start --daemon`): this run, and the one before | runtime |
| `.gitignore` | Written by mpt to exclude the runtime files | file |

**Runtime-only state** (SQLite or memory, never committed): the WorkItem queue,
members and assignments (cleared on boot), leader directives, chat messages and
receipts, transcripts (memory), pairing intent (memory), readiness (memory), spawn
capability (memory). Stories, WorkDefs, comments and usage are written to their
files as they change; autosave only commits them (every
`autosave.flushIntervalMinutes`, when `autoCommit` is on). Teams from 0.36.x may
still have a `tasks/<id>/task.json` per board task — a mirror the daemon no longer
writes or reads.

**Pre-0.36.0 layouts are refused** (`daemon/layout-check.ts`; DESIGN.md
"Upgrading from before 0.36.0"). Before the Store opens anything,
`startDaemonInProcess` (and `mpt start`, before it forks the background child)
runs `findPreCutoffLayout(teamDir)` and exits 1 with `PRE_CUTOFF_UPGRADE_MESSAGE`
plus each finding; `createApp` throws `PreCutoffLayoutError` for the same, and
`mpt doctor` fails a "Team layout" check. It looks, read-only, for exactly what the
removed migrations rewrote: a lone `.pi-pizza-team` (no `.my-pizza-team`); a
top-level `backlog/<id>.json` or `archived/<id>.json` *file* (not one whose id is
also in `stories/` — a conflict 0.36.x left — and nested `backlog/<id>/…` /
`archived/<id>/…` leftovers don't count); a story with a `paused` key; a
`workdef.md`/`template.md` with `draft: true` frontmatter; `context/` with no
`context.migrated*` beside it, `triage.md` while no `triage.persona` is set, or a
`workflows/<wf>/<teammate state>.md` for a state with no `persona`;
a version-0 `state.db` older than 0.36.0's shape (`preCutoffSchemaFindings`); and,
with no `usage/` dir, `token_usage` rows or a `task.json` carrying `tokenUsage`.

**SQLite schema and migrations** (`daemon/store/schema.ts`). `state.db`'s
schema version is its `PRAGMA user_version`. On open, `migrateSchema` creates a
new (table-less) database directly in the final shape (`FINAL_SCHEMA`) and stamps
it `SCHEMA_VERSION`; an existing one runs every migration numbered above its
version, in order, each in its own transaction that also bumps `user_version`
(a crash leaves the previous version, and the migration re-runs next boot); a
database already at `SCHEMA_VERSION` is not touched; one from a newer daemon is
left as is with a warning. Migration 1 takes 0.36.0's database (the last release
before versioning, so it reads as version 0) to today's exact schema: it drops
`tasks.dirty` and the `comments` / `comments_loaded` tables. Migration 2 adds
`tasks.poll` (a poll state's `TaskPollRecord` as JSON, cached from the story file;
`preCutoffSchemaFindings` doesn't count it missing from a 0.36.0 database). Migration 3 adds
`work_items.error_kind` (an errored attempt's `ModelErrorKind`, DESIGN.md "Model Failover";
likewise not counted missing from a 0.36.0 database). A version-0 database
in any older shape — a missing table or column, a column or table 0.36.0 had
already dropped, `token_usage`'s old FK — is refused with the "upgrade through
0.36.x first" error (`preCutoffSchemaFindings`), never migrated or rebuilt:
`work_items` (the Inbox history) lives only there. Row fixes that can't be one-time —
`cleanRetiredData`, which cancels pending `spawn` directives for the retired
assistant role (one can still be POSTed) — run on every boot after it.

**The rule for a schema change — add a migration:**

1. Change `FINAL_SCHEMA` to the new shape (new columns at the end of their table,
   so a migrated database ends up identical to a fresh one).
2. Append a function to `MIGRATIONS` that takes a database at the previous
   version to exactly that shape. `SCHEMA_VERSION` is `MIGRATIONS.length`, so it
   bumps itself. Don't open a transaction in it (the runner does).
3. Never edit or reorder a migration that has shipped; fix forward with a new one.
4. Extend `tests/schema-migrate.test.ts`: a database at the previous version
   migrates to the fresh schema (its `schemaOf` comparison) and keeps its data.

**WorkItem lifecycle:**

```
READY ──claim──▶ IN_PROGRESS ──▶ COMPLETE | FAILED | WAITED   (terminal; WAITED: poll states only)
  │                  │  ▲
  └─cancel─▶ CANCELED  reaper/boot ▼ │ heartbeat
                     MORIBUND ──force-fail──▶ FAILED (+ optional fresh READY)
```

A board task's position changes cancel its active WorkItem; landing in an agent
state enqueues a new one. A **pending** WorkDef never gets a WorkItem:
`enqueueFor` refuses it, the scheduler skips it, and admission stops at a pending
`todo` task (holding the story's slot) — `activateWorkDef` clears the flag and
then enqueues (Solitary), re-runs admission or enqueues in place (Board), or
leaves it to the next cron firing (Scheduled). See DESIGN.md "Pending: Write,
Review, Activate". When every task in a story reaches `done` the story is
marked done; moving one back out reopens it.

A **pending story** (`Story.pending`, reversible via `setStoryPending`) is a gate
on top of that: `runAdmission` admits nothing for it and the Story source's
`isEligible` never offers its READY items, so a task already IN_PROGRESS finishes (and
advances — a fresh READY item in the next teammate state just waits) while nothing
new starts. Its dependents wait because it isn't `done` (`isStoryReady`).
Activating re-runs admission; its waiting READY items become eligible again.

## Module Map

### daemon/

- `start.ts` — `startDaemonInProcess`: **the one startup routine**, used by `mpt start` (foreground and the `--daemon` child, and so the service), and `main.ts`. First refuses a pre-0.36.0 team (`refusePreCutoffLayout`: the message and exit 1, before anything is created), then creates the app, validates bind safety, probes the terminal backend once (`getTerminalBackend` → `probeTerminalCapability` → `Store.setTmuxCapability`, its `describe` → `setTmuxStatus`, and its `identity`, the tmux socket → `setTmuxSocket`) *before* serving, so no request sees an unprobed answer, then serves, writes the PID file, registers signal handlers, runs `realizePending` every 2s with that capability (spawns/dismisses fail with the reason when tmux is unreachable; the config's harness half is re-checked live by `Store.getSpawnCapability`, so a Config-page fix needs no restart) and starts the readiness loop. Logs "Terminal: <backend> <version> — …" (`formatTerminalStatus` of `Store.getTerminalStatus`, the configured backend at startup), then "Spawning: daemon-driven (<backend> server …)" or "Spawning: unavailable — <reason>" with the fix. Also `resolveTeamDir` (TEAM_DIR as the dir or its parent; else `./.my-pizza-team`), shared with the CLI.
- `main.ts` — Entry point for `npm run dev`/`start`: a thin call into `start.ts`, so the dev daemon is the real daemon.
- `layout-check.ts` — `findPreCutoffLayout(teamDir)` (read-only: every sign the team was last run before 0.36.0 — see "Team directory"), `formatPreCutoffMessage`, and `assertCurrentLayout` / `PreCutoffLayoutError` (createApp's guard). Used by `start.ts`, `app.ts` and `mpt doctor`.
- `app.ts` — `createApp(teamDir, { pluginRunner?, pluginInstallTimeoutMs? })` (async): throws `PreCutoffLayoutError` on a pre-0.36.0 team, then loads `config.json` over `DEFAULT_CONFIG` (`loadTeamConfig`), constructs the Store, registers dev sources, installs configured-but-missing npm/git plugin packages (`plugins/install.ts` `installMissingPackages`) and loads plugin packages (`plugins/loader.ts`), loads from disk, starts timers, builds the app. Without a team dir, a health-only app.
- `server.ts` — `buildApp()`: auth middleware (when a token is configured), static UI serving, the feature gates (`registerFeatureGates`, ahead of every route), `app.onError` (see "Request parsing and error replies" under API Routes), and registration of every route module with a shared `RouteContext` (store, config, teamDir, pause flag).
- `features.ts` — Feature toggles (see "Feature toggles"), driven by the Work Source registry (each source's `toggle`): `registerFeatureGates` (one `requireFeature` middleware per toggleable source's `routes`, plus the WorkDef and proposal resolvers; 403 `feature '<name>' is disabled`), `featureNames` / `enabledFeatures` (the resolved toggles `/api/status` and `/api/config` report), `featureForWorkDef` / `featureForProposalKind` / `isWorkDefVisible`, and the turn-off guard — `activeFeatureItems` (the source's `toggle.activeItems`, default its non-archived WorkDefs; `featureUsage` for all of them) and `resolveFeaturesUpdate` (validates a `PUT /api/config` `features` value; 409 while items remain).
- `auth.ts` — Optional API-token auth: Bearer, Basic (for the browser), and a query-param fallback. `validateBindSafety` refuses a non-localhost bind without a token. `MPT_API_TOKEN` overrides `config.apiToken`.
- `static.ts` — Serves the UI with SPA fallback to `index.html`: `UI_DIST` if set, else the package's own `ui/dist/` (`shared/paths.ts`), else `<cwd>/ui/dist`.
- `lifecycle.ts` — PID file, SIGTERM/SIGINT handling, flush-and-close on exit, and `redirectOutputToLog` (a background daemon's console → `daemon.log`, the previous run's kept as `daemon.log.1`, uncaught errors included).
- `store.ts` — The Store: a thin facade over the domain classes in `store/` (see "The split" below). What it owns itself: opening `state.db` (`node:sqlite` `DatabaseSync`) and bringing its schema up to date (`store/schema.ts`); constructing the domain classes and wiring them to each other and to the built-in Work Sources (the Story source's `StorySourceDeps` reach the board, the Thought source's the notes and triage); the boot-time reset (`resetConnectionsForBoot`: the queue's IN_PROGRESS → MORIBUND sweep, then assignments and members cleared); the **Work Source registry** (`registerWorkSource`, `unregisterWorkSource`, `getWorkSourceFor`, `listWorkSources`, `tickWorkSources`, `makeSourceContext` — `ctx.enqueue` is the single `enqueueFor`, and an external source switched off is disconnected; hooks called from `loadFromDisk` (`reconcile`, via the board), `enqueueFor`, `isWorkItemEligible`, `claimWorkItem`, `setWorkItemState` / cancel / force-fail / a board move's withdrawal (`onItemTerminal`, in `store/queue.ts`), `addCommentForRef` (`onComment`, in `store/threads.ts`; a returned `{ externalId }` is recorded as `wroteback:<defId>:<id>` in the source's kv, and a comment marked `external` never fires it), `activateWorkDef`, `runWorkDef`); plugin load status (`setPluginStatuses`/`getPluginStatuses`, `replaceSourceConfigWarnings`); external sources (`syncWorkSource` → `SyncRunner` → `ingestExternalDefs`: mirror, merge the item's `comments` into the mirror's thread (`ingestExternalComments` — appended directly, never through `onComment`; deferred while a write-back for that def is in flight), enqueue once per revision behind readiness, hold a triage-mode item without a triage persona (recorded with the persona domain), archive what vanished; `archiveExternalMirrors` for a disconnect; `reinitWorkSource`; `listExternalSources`, `syncFailures`, `getSyncStatus`, `getMirrorState` (revision, vanished, mode, personaOverride)); the WorkDef/Schedule/Template CRUD that crosses domains (`createWorkDef` — enqueues unless pending —, `activateWorkDef` via `onActivate`, `buildPromptFor` — a triage-mode mirror's prompt from `sources/external-triage.ts`, else the source's —, `runWorkDef` — Triage now for a triage-mode mirror, the source's `run`, else `runSolitary` —, `updateWorkDefDetails` — refreshing the board's task cache —, `deleteWorkDef`, `deleteSchedule` — orphaning its children); team readiness (`setTeamReadiness`, `canScheduleNow`) and `runScheduler` (a synchronous call into the Schedule source); spawn capability; settings (`getSetting`/`setSetting`), notices (`getNotices`/`dismissNotice`), favorite and recent directories; and config persistence (`saveConfig` → `shared/team-config.ts` `saveTeamConfig`, the daemon's single writer). Timers (`startTimers`): flush + autocommit, a 30s tick (reap → refresh chat snapshot → reconcile pool), one Work Source tick timer per ticking source (`tickEveryMs`; the Schedule source fires there), and one sync timer per external source (`syncEveryMs`, default 60s, plus a first run 1s after start). Every other public method is a one-line delegation to a domain class.

  **The split (no behavior change).** The Store is a thin facade over domain classes in `store/`, one per domain: `members.ts`, `queue.ts` (WorkItems), `threads.ts` (a ref's thread, attachments, usage), `board.ts` (stories, board tasks, ordering, archive, workflows), `triage.ts` (triage subjects, analyses, badges, accept/reject proposals, the triage persona), `personas.ts` (the library and every persona resolution), `thoughts.ts` (`ThoughtStore`: notes and groups), and `assistant-chat.ts` (the chat). Each class takes a `StoreDomainContext` (`store/domain.ts`: the db, teamDir, and the live config object) plus its own narrow dependency interface for what it needs from another domain — the `StorySourceDeps` pattern of `sources/story.ts` — never the whole Store; the Store builds those dependencies as closures over the other domains, so a cycle between two domains (personas ⇄ triage, for instance) is just two closures. Domain classes are private fields of the Store: the Store keeps every public method as a one-line delegation, so routes and tests are unchanged, and it still owns the db, the timers, the Work Source registry/sync wiring, and config persistence. Types a caller needs (`Task`, `TaskWithMeta`, `ProposalResult`, `AcceptProposalOptions`, `TriageProposalOverrides`, `TriageThread`, `WorkDefExecutionStats`, the member constants) are re-exported by store.ts.

  **Routes call the facade (decided).** Routes and tests call `store.*`, never `store.board.*`: the facade is the one seam the route modules and the 40-odd test files that build a `Store` share, it keeps the domain classes private (so a route can't bypass the orchestration a cross-domain method does — `createWorkDef`'s enqueue, `activateWorkDef`'s source hook, `updateWorkDefDetails`'s task-cache refresh), and a domain's internal shape can change without touching a route. The cost is boilerplate: about half of store.ts is one-line delegations, which is why it is ~1.7k lines rather than the few hundred its own logic needs. If that cost starts to bite, the next step is to expose the domains read-only (`readonly board: BoardStore`) and move a route module to `store.board.*` only for methods that are pure single-domain one-liners, deleting those delegations — while cross-domain methods stay on the facade.
  - `store/domain.ts` — `StoreDomainContext`, what every domain class is built from.
  - `store/members.ts` — `MemberStore`: members (register, heartbeat — restoring a reaped agent's MORIBUND items, and keeping its activity report when it sends one — list, remove), in-memory session stats and activity reports (`getMemberActivity`; cleared on (re)register and removal), dismissals (tombstones, and the `noteDismissed*` / `dismissedAgentExited` signals the spawner waits on), the reaper (`reapOfflineAgents`), the leader (`getLeader`/`isLeader`), leader directives (`LeaderDirective`; a `spawn` gets a generated name), agent self-directives (`getMemberDirectives`, `resetMemberSession` — a teammate reset, always a `new-session` for the agent itself — and `requestExtensionReload` — the skew banner's Restart, a `reload-extension` only for a harness that declared it; `getMemberDirectives` hands it only to one), model switching (DESIGN.md "Choosing a Model": each agent's reported `AvailableModel`s in memory, its pin in the `settings` table under `model-pin:<id>` — kept across removal/re-registration, cleared on dismiss — `requestModelChange` (refused for a harness without `set-model`; supersedes a pending one), `completeMemberDirective` (a done user set-model sets the pin), `getLastModelChange`), Interrupt (DESIGN.md "Stalled Teammates": `requestInterrupt` — refused for a harness without `interrupt`; a pending one is returned, not doubled — and `getLastInterrupt`; `getMemberDirectives` hands `interrupt` only to an agent that declared it), and the teammate pool (`getTeammatePool`, `setMinTeammates`, `reconcileTeammatePool`), plus `getReservedWindows` (window labels a pending spawn, a spawn within its registration grace, or a pending dismiss owns — kept off the unmanaged-window list). Also home of `LEADER_MEMBER_NAME`, `isPoolTeammate`, `SELF_HANDLED_ACTIONS`, `DISMISS_EXIT_GRACE_MS`, `SPAWN_REGISTER_GRACE_MS` (how long a realized spawn still counts as inbound to the pool until its teammate registers; re-exported by store.ts). Deps (`MemberStoreDeps`): the queue's bare `setWorkItemStateRow`, forgetting a member's transcript/pairing state, `saveConfig`, and `now` (the Store's `clock`, which stamps the session stats' `at`).
  - `store/queue.ts` — `QueueStore`: the `work_items` rows — reads (`getWorkItem(s)`, `countWorkItems`, `getActiveWorkItem`, `getLatestWorkItemState`), the claim-time persona snapshot (`recordWorkItemPersona`), `enqueueFor` (the single creator; refuses pending WorkDefs), `getNextWorkItem` (directory affinity, source eligibility, retry backoff + readiness, exclusive directory leases — `getDirectoryBlocker`), `claimWorkItem` (`BEGIN IMMEDIATE` lease re-check, `onItemClaimed`), `setWorkItemState` / `setWorkItemStateRow` (the bare transition), `waitWorkItem` (→ WAITED, read; `Store.waitWorkItem` checks the task's state polls and records the check), `failWorkItemForSessionError`, cancel / force-fail / re-enqueue / read, `failLatestWaitedItem` (a poll timeout's `onTimeout: "fail"`: the last WAITED check → FAILED, unread), `notifyItemTerminal` (`onItemTerminal`), the boot-time IN_PROGRESS → MORIBUND sweep, and `getExecutionStats` / `getExecutionStatsFor` (`WorkDefExecutionStats`, re-exported by store.ts). Deps (`QueueStoreDeps`): the owning source (`sourceFor`), a new item's title/directory override (`resolveItem` — the triage-mode mirror's or the source's hook), `isTeamReady`, `getMembers`, `releaseAssignment`, and `addComment` (the `[retry]`/`[failed]` lines). The errored-session path records the attempt's `errorKind` (`error_kind`; the harness's, else `classifyModelError` of the text) and names it in both comments (`errorKindLabel`); `releaseRetriesFor(kinds, now)` moves the `retryAt` of retries held after a failure of those kinds to now — the failover's "retry now" (DESIGN.md "Model Failover"); `retryCause(id)` is a retry's WorkDef and the error kind of the attempt it follows (the failover's "retried on" comment).
  - `store/threads.ts` — `ThreadStore`: a ref's `comments.jsonl` (`getCommentsForRef` — decision lines filtered out —, `getThreadEntries`, `appendThreadEntry` — no hook —, `addCommentForRef` → `notifyComment`, the `onComment` write-back: fire-and-forget, the external id recorded as `wroteback:<defId>:<id>`, in-flight write-backs tracked for `writeBackInFlight`, which defers a mirror's comment merge for up to 2 min), attachments (`attachments/<epoch-ms>-<name>`; save/list/resolve — kept inside the dir —/delete), and the ref's token usage (`addTokenUsage`, `getTokenUsage`, `getTokenUsageSummary`). Deps (`ThreadStoreDeps`): the owning source (`sourceFor`).
  - `store/board.ts` — `BoardStore`: workflows (`workflows/<name>/workflow.json`, else the built-in default; `getWorkflows`, `reloadWorkflows`, `saveWorkflow`, `getWorkflowUsage` (the stories naming a workflow, open vs done), `deleteWorkflow` (guarded — `WorkflowDeleteError` 404/409 for an unknown name, the default, the last workflow, or one an open story uses — then the folder moves to `workflows/.deleted/<name>-<timestamp>/` and workflows reload), `getWorkflowForStory`/`getWorkflowForTask`), `loadFromDisk` (`migrateLegacyStoryFiles` first, then the `stories`/`tasks` cache rebuilt from `stories/<id>.json` and the board WorkDefs — each story's `tasks` reconciled against what's on disk, orphans appended as `todo`, archived stories kept out of the cache — then every source's `reconcile`), story CRUD (`createStory` — refuses an archived story's id —, `updateStoryDetails`, `setStoryPending`, `updateStoryStatus`, `isStoryReady`, `isStoryIdTaken`, `uniqueStoryId`), board tasks (`addTask`, `getTask`, `getTasksForStory` in the story-owned order, `reorderTasks`, `deleteTask`, `writeTaskPosition` — the bare position write the Story source's `setPosition` calls —, `writeTaskPoll` (the task's `TaskPollRecord`, on the story's task entry and in `tasks.poll`, like the position), `refreshTaskCache`), the entry points into the board policy (`moveTask`, `updateTaskStatus`, `runAdmission`, and the private `admitDependents` — all delegating to the Story source), assignments (`recordAssignment`, `releaseTask`, `getAssignment`, `getAssignmentForMember`), and archive/delete (`archiveStory` in place with `archivedAt` + an inline synopsis, `isStoryArchivable`, `isStoryArchived`, `getArchivedStories`, `getArchivedStoryContext`, `deleteStory` — refused while a task is assigned). Also home of `Task` / `TaskWithMeta` (re-exported by store.ts). Deps (`BoardStoreDeps`): the Story source's policy (`BoardPolicy`: `runAdmission`, `admitDependents`, `setPosition`, `moveTask`), the queue's `abandonActiveWorkItem`, and `reconcileSources`.
  - `store/triage.ts` — `TriageStore`: the entry points into the Thought source's sweep (`runTriageSweep`, `triageNow`, `triageStatusFor`, `ensureTriageWorkDef`), what a triage subject is (`triageSubjectOf`; `isTriageModeMirror` — the mirror's recorded mode, read from its source's kv on disk), analyses (`addTriageAnalysis`, `addTriageAnalysisForWorkDef` — validated by `daemon/triage.ts`), the folded thread (`getTriageThread`), the notes' badges (`getTriageBadges`), `acceptProposal` (creates the task / story-task / story / schedule it describes, never starts it; the Edit path's `existingWorkDefId` / `overrides`) and `rejectProposal`, `triageDecisionSummary`, and the team's triage persona (`resolveTriagePersona`, `getTriageInstructions`). Also home of `ProposalResult`, `AcceptProposalOptions`, `TriageProposalOverrides`, `TriageThread` (re-exported by store.ts). Deps (`TriageStoreDeps`): the Thought source (`notes`), the thread's `getThreadEntries`/`appendThreadEntry`, the board's `getStory`/`addTask`/`createStory`/`uniqueStoryId`, the Store's `createWorkDef`, and the persona domain's `resolvePersona`.
  - `store/personas.ts` — `PersonaStore`: the library (`listPersonas`, `getPersona` — team, built-in, or package by id —, `createPersona`/`updatePersona`/`deletePersona`/`duplicatePersona`, `packagePersonas` + `registerPackagePersonas`, `getPersonaUsage`), `resolvePersona` (logs a missing reference once per id per run, then the consumer's fallback), and each consumer's resolution: workflow states (`getStatePersona`, `resolveStatePersona`, `setStatePersona`), a run of any WorkDef at claim (`resolveWorkPersona`), mirrors (`resolveMirrorPersona`, `mirrorHasTriagePersona`, `getMirrorPersonaOverride`/`setMirrorPersona` — the kv `persona:<defId>`), Work Sources (`sourcePersonaProblem` — the triage-mode requirement, which `SyncRunner` checks —, `sourcePersonaStatus` with the items the last sync held (`setPersonaHeld`), `setSourcePersona`, the startup `seedSourceTriagePersonas` and `checkDeclaredSourcePersonas` — which returns the plugin statuses with its warnings added), and the assistant (`getAssistantPersonaId`/`setAssistantPersonaId`, `resolveAssistantPersona`). Deps (`PersonaStoreDeps`): the board's workflows/`saveWorkflow`/`getTask`/`getStory`, the triage domain's `resolveTriagePersona`/`isTriageModeMirror`, the source registry (`getSourceEntry`, `listSourceEntries`, `forceSync`), the plugin statuses, `saveConfig`, and `commitToGit`.
  - `store/schema.ts` — The `state.db` schema and its numbered migrations (`migrateSchema`, `SCHEMA_VERSION`, and the every-boot `cleanRetiredData`), run by the Store constructor against `PRAGMA user_version`; see "SQLite schema and migrations" below.
  - `store/workdefs.ts` — WorkDef markdown IO (`serializeWorkDef`/`parseWorkDef`, including the `pending` flag) and per-def comments.
  - `store/schedules.ts` — Schedule JSON files.
  - `store/templates.ts` — Template IO (reuses the WorkDef serializer; files only, no index).
  - `store/thoughts.ts` — Thought notes and `groups.json`: the file IO (`listThoughts`, `writeThought`, `listThoughtGroups`, …), and `ThoughtStore`, the Store's domain class on top of it — id minting, free-position placement for a coordinate-less note, partial updates (only a content change bumps `updatedAt`), batch moves, groups, and archive/restore/delete cascading to the note's triage WorkDef (a queued run is canceled). A group is a spatial rectangle; membership lives on each note's `groupId`. Deps (`ThoughtStoreDeps`): the queue's `getActiveWorkItem` and bare `setWorkItemStateRow`.
  - `store/assistant-chat.ts` — `AssistantChat`, the chat: sessions, messages, receipts, the agent inbox (each item's `mode`: `queue`/`steer` from the terminal-mode composer, `send_mode` column; null from the chat composer), the ephemeral reasoning buffer, and SSE fan-out. At most one session is `active`. The Store's delegations are one line each, tagging messages with the assistant's persona (`getAssistantPersonaId`) and turning a new/resumed session into a leader directive (`new-session`/`resume-session`).
  - `store/assistant-snapshots.ts` — Session markdown transcripts (reasoning excluded).
  - `store/transcripts.ts` — Live agent transcripts (teammates, and the leader for the assistant's terminal view — keyed by agent id, no role branch): in-memory per-member ring buffers (500 entries) of keyed upserts, viewer tracking with a 30s grace, `watch` markers, and `backfill` (the agent's session so far replaces the buffer, with a `backfill` marker when capped; viewers get a fresh `hello`).
  - `store/pairing.ts` — Web pairing intent: paired flag, message outbox, pending release; drained exactly-once by the agent's poll.
  - `store/usage.ts` — The usage ledger: append to `usage/YYYY-MM.jsonl`, rebuild the `token_usage` cache on boot (`syncUsageLedger`), `dailyUsage` / `runsOnDay` rollups in the client's timezone.
  - `store/source-kv.ts` — `fileSourceKv`: a Work Source's string key/value store in `sources/<sourceId>.json` (sorted keys, read through on every get).
  - `store/git-sync.ts` — Autosave: `git add/commit -- <teamDir>` (pathspec-limited, so the user's own staged work is never included), push if a remote exists, and `ensureTeamGitignore`. All failures non-fatal.
- `plugins/spec.ts` — Plugin package specs from `TeamConfig.packages` (DESIGN.md "Plugin packages"): `parsePackageSpec` (`npm:` / `git:` / `https://` / `ssh://` with `@ref` / local path → an npm, git, or local spec with its dedupe `identity`; never throws) and `parsePackageEntries` (strings and `{ source, config }`; invalid entries and duplicate identities reported in `errors` / `rejected`, the rest kept). Pure.
- `plugins/loader.ts` — `loadPlugins` (startup, from `createApp`: after the built-ins and dev sources, before `loadFromDisk`/`startTimers`): per package, resolve its dir (`packageInstallDir` — local in place, npm `<teamDir>/packages/npm/node_modules/<name>`, git `<teamDir>/packages/git/<host>/<path>`; the layout `mpt plugins` installs into), read the package.json `"mpt": { "sources": [...], "personas": [...] }` manifest (`readPluginManifest` → `{ name?, sources, personas }`; either list may be absent, not both; other `mpt` keys ignored), register its personas first (`readPackagePersonaFiles` — files or a `*` in the last segment, real paths inside the package, base name = id; read, never imported — then `host.registerPackagePersonas` as `<package.json name>/<id>`; status `personas`, problems into `error`/`warnings`; a persona-only package stops here), `import()` each entry (10s timeout; must stay inside the package) and take its default export — a `WorkSource` or a factory `(options, { teamDir })` — then `registerWorkSource` it with the entry's `config` as `ctx.options()`. The per-entry steps are exported (`resolvePackageDir`, `readPluginManifest`, `readPackagePersonaFiles`, `resolveSourceEntry`, `importSourceEntry` — which registers the host resolve hook — `isPluginFactory`, `instantiateSource`, `withTimeout`) so `mpt plugins doctor` runs exactly the daemon's path. Every failure is logged (`[plugins]`) and recorded in that package's `PluginLoadStatus` (shared/protocol.ts); the daemon and other plugins carry on. Statuses are kept on the Store (`get/setPluginStatuses`). A package whose install-on-start failed (`installErrors`) is recorded as `install failed: …` without a load attempt.
- `plugins/install.ts` — Fetch/prepare npm and git packages into the install layout; one code path for `mpt plugins add|update`, the daemon's install-on-start, and `mpt plugins doctor` on an uninstalled spec (into a temp team dir). `installNpm` (`npm install --prefix … --omit=peer`), `cloneGit`, `prepareGit` — a persona-only package (no `mpt.sources`) → no npm at all; every `mpt.sources` entry tracked in the checkout (`git ls-files`, so a stale ignored `dist/` after an update's reset doesn't count) and no runtime `dependencies` → no npm; tracked entries plus runtime deps → `npm install --omit=peer --omit=dev`; otherwise `npm install --omit=peer` (dev deps too) + `npm run build`, then each entry must exist ("built, but … is still missing"). A failed npm step throws `PluginInstallError` with the command, exit code (or timeout), the tail of npm's stderr and, for git packages, the contract (plain npm against the user's registry, or prebuilt entries; docs/PLUGINS.md "Distributing a plugin"). `installMissingPackages(config, deps)`: each configured npm/git identity whose install dir is missing, once, isolated (failure logged, partial install removed, returned identity → message); local paths never touched; config.json never written. Per-command limit `MPT_PLUGIN_INSTALL_TIMEOUT_MS` (default 10 min; `pluginInstallTimeoutMs`). `runPluginCommand` is the real runner (spawnSync; stdout streamed or captured, stderr captured and echoed; a timeout is exit 124). `validatePackage(dir)` → `ValidatedPackage { sources, personas, warnings }`: the manifest, each entry inside the package and present, and each persona file usable, under a package.json `name`, with a valid id and no lint error (a scratch `PackagePersonas`) — else `PluginInstallError`. Build-system agnostic by design: no Brazil/other detection.
- `plugins/host-resolve.ts` — `registerHostResolution` (once per process, from `loadPlugins` before the first plugin import): a `module.registerHooks` resolve hook that answers the specifier `my-pizza-team/plugin` with this host's `plugin/index` module (`.ts` in a checkout, `.js` in `dist/`, following its own extension), whether or not the importing plugin has its own copy — pi-style host resolution, so plugins peer-depend on `my-pizza-team` (DESIGN.md "Plugin packages", "Host types"). Every other specifier goes to Node.
- `sources/` — Work Sources: WorkDef kinds as plugins (DESIGN.md "Work Sources: WorkDef Kinds as Plugins", which has the per-kind audit of what is migrated).
  - `sources/types.ts` — `WorkSource` (incl. `label`, `mode` — `WorkSourceMode`, "work" | "triage", also on `ExternalDef` —, `defaultPersona` / `triagePersona` — persona ids, also `ExternalDef.persona` —, `sync` / `syncEveryMs` / `syncTimeoutMs`, `onComment` → `CommentWriteBack`), `SourceContext` (incl. `options()` — the source's own settings, `kv`, `enqueueRevision`, `upsertDef`), `SyncOutcome` (incl. `needsPersona`, `skipped: "misconfigured"`), `ItemTerminalOutcome`, `SourceToggle` / `ActiveSourceItems` (the feature toggle a source may declare), `SourceKv`, `RevisionCursor`, `RunResult`, `ExternalDef` (incl. `comments?: ExternalComment[]`), `ExternalComment`, `CommentWriteBack`, `WORK_SOURCE_API_VERSION`. Imports nothing from the Store.
  - `sources/registry.ts` — `SourceRegistry` (register — with `RegisterSourceOptions.options`, frozen into `ctx.options()`; refusing duplicate ids, unsupported apiVersions, and an external source whose id isn't `SOURCE_ID_PATTERN` — `unregister` (test seam), get, `forWorkDef`, `external` (the sources with a `sync`), `tick`/`tickAll` and `reconcileAll`, which isolate a throwing source, and `tickSchedule`, each ticking source's timer interval; `reinit`, which swaps a source's options in place — its ctx reads them from a per-source cell, so even a ctx captured in the first `init` sees the change — and awaits `init` again, bounded, recording a failure as the entry's `initError`) and `sourceIdForWorkDef` (`parent.kind` — `parent.source` for an `external` parent — else `"task"`).
  - `sources/revision.ts` — `enqueueRevision`, the core "enqueue once per revision" dedupe behind `ctx.enqueueRevision` (in-flight refuses; unchanged refuses unless `force`; stamp at enqueue), and `kvRevisionCursor` (default cursor: the source's kv, key `revision:<defId>`).
  - `sources/toggle.ts` — `plural`, `activeWorkDefs` (a source's non-archived WorkDefs; the default `activeItems`), and `isSourceSwitchedOff` (the live check the sync runner, ticks, and source context use).
  - `sources/task.ts` — The built-in Solitary source (toggle `tasks`, also gating `/api/templates*`; active items = Solitary WorkDefs + Templates): eligible while it exists, `onActivate` (enqueue unless `enqueue: false`/archived), `run` = `runSolitary` (refuse pending → 409 / in-flight → 400, else enqueue), also the default `run` for kinds without one.
  - `sources/story.ts` — The built-in Story (board) source, `StorySource` (toggle `stories`, gating `/api/stories*`, `/api/tasks/*`, `/api/archived`; active items = stories): the board's queue policy — `runAdmission` (CONWIP, WIP = 1 per story), `admitDependents`, `setPosition` (cancel on leave, enqueue on teammate-state entry, a fresh poll record on poll-state entry and none elsewhere, story open/done sync), `moveTask`, `advance`, the poll-state reads/writes `pollSettingsFor` and `recordWait` (DESIGN.md "Polling States"), `stallMinutesFor` / `commandTimeoutMinutesFor` (the task's state's `stallMinutes` / `commandTimeoutMinutes`, DESIGN.md "Stalled Teammates"), the poll schedule `runPollChecks` (due checks after `pollEvery`, the `heldForReadiness` hold via `ctx.readiness.canEnqueueNow`, `pollTimeout`/`onTimeout` with a `[timeout]` comment), `checkNow` and `pollStatusFor` (the board's `poll` view) — and the hooks: `tick` (the poll schedule), `reconcile` (admission + an active item for every teammate-state task, on load — except a poll-state task whose latest item WAITED), `isEligible` (story active + ready, task in a teammate state), `resolveItem` (story directory fallback), `onItemClaimed` (assignment row), `onItemTerminal` (advance on COMPLETE, returns `{ newStatus, completed }`), `buildPrompt` (persona + story framing, plus the poll framing in a poll state), `onActivate`. Story persistence comes in as `StorySourceDeps`.
  - `sources/schedule.ts` — The built-in Schedule source (toggle `schedules`, gating `/api/schedules*`; active items = Scheduled WorkDefs): `runSchedules` (cron firing, readiness hold/catch-up, pending skip) as its `tick`.
  - `sources/mirror.ts` — Mirrored WorkDefs for external sources: `mirroredWorkDefId` (`<sourceId>~<encoded externalId>`, injective and file-system safe), `upsertMirror` (write/refresh on a moved revision, restore a vanished one, leave a person-archived one archived), `invalidExternalDef`, and the kv keys `mirrorRevisionKey` / `vanishedKey` / `mirrorModeKey` (with `effectiveMode` — the item's mode, else the source's — and `mirrorMode`, recorded on every sync).
  - `sources/external-triage.ts` — Triage mode for external sources (DESIGN.md "External sources" — "Triage mode"): `isTriageModeMirror` and `ExternalTriage` — a triage-mode mirror's WorkItem title ("Triage: <title>") and directory (the mirror's, else the leader's), its claim prompt (`buildExternalTriagePrompt`, with the item's resolved triage persona as instructions), and Run = Triage now (force the mirrored revision).
  - `sources/persona.ts` — Work Source personas (DESIGN.md "Work Source personas"), pure: `mirrorPersonaKey` (kv `persona:<defId>`), `sourcePersonaPick` / `mirrorPersonaPick` (the chain → `{ ref, via }`), `triagePersonaProblem` (the triage-mode requirement's message), `heldTriageItemsMessage`. The Store uses these in place of the source's `resolveItem` / `buildPrompt` / `run` for those mirrors only.
  - `sources/sync.ts` — `SyncRunner`: one sync of an external source — `syncTimeoutMs` (default 30s), no overlap, exponential backoff after failures (30s doubling, capped at 30 min), never rejects; a good result goes to `Store.ingestExternalDefs`. Keeps each source's `SyncStatus` (the last sync that ran — when, ok/error, counts — and any backoff in force) for `GET /api/sources`; `reset` forgets failures/backoff after a settings Save.
  - `sources/config-schema.ts` — A source's settings (DESIGN.md "Plugin settings: configSchema and preview"): `sourceConfigBlock` / `withSourceConfigBlock` (its block of the package entry `config`: all of it, or `config[<id>]` with `configScope: "source"`), `checkConfigSchema` (is the schema inside the supported JSON Schema subset), `validateSourceConfig` (field-level `{ path, message }` errors: types, enum, required, min/max, pattern, `format: "env-var"` names, string arrays, one nested object level, `additionalProperties: false`), and `sourceConfigWarnings` (the loader's load-time check: logged and recorded in `PluginLoadStatus.warnings`, never refused). Pure; in-house, no JSON Schema dependency.
  - `sources/preview.ts` — `previewSource(entry, draftBlock)`: validates the draft against `configSchema` (refuses with `fieldErrors`), then calls the source's `preview` — or `sync` when it has none — on `previewContext`: `options()` = the package config with the draft block in place, reads passed through, `upsertDef`/`enqueue`/`enqueueRevision` no-ops (logged, returned as warnings), kv writes into a discarded overlay. Bounded by `syncTimeoutMs`; invalid or repeated items dropped with a warning; never rejects. Runs whether or not the source is switched on.
  - `sources/settings.ts` — The Config page's view of a settings block (`viewSettings`: secret-looking strings — token/secret/password/apiKey/credential keys, or a non-name in an `env-var` field — replaced by `REDACTED_SETTING` and listed; env-var references listed by name with whether the daemon's environment has them), `restoreRedacted` (a draft's placeholders put back to the stored values, so a Save round trip keeps a secret it never showed), and `setPackageEntryConfig` (replace one `packages[]` entry's `config` by identity, first declaration wins, keeping every other entry and key; a bare spec string becomes `{ source, config }`). Pure.
  - `sources/comments.ts` — A mirror's thread from its source (DESIGN.md "A mirrored thread"): `invalidExternalComment`, `toThreadComment` (→ a `Comment` with `external: { source, id, channel, author }`), `mergeExternalComments` (what's new: not in the thread by `external.id`, not written back by MPT — kv `wroteBackKey` —, not repeated; oldest first). Pure; the Store appends.
  - `sources/fixture.ts` — `FixtureSource`, the in-repo markdown-folder external source (one `*.md` per item, SHA-256 content revision, `mode: triage` frontmatter or the `mode` option for triage mode, `<stem>.comments.jsonl` as the item's `comments`, write-back recorded in `writeBacks` and `<dir>/.writeback.jsonl` — and `onComment` also posts to the item's comments file and returns the new id). Registered only by tests or `config.dev.fixtureSource` (`daemon/app.ts registerDevSources`).
  - `sources/thought.ts` — The built-in Thought (auto-triage) source, `ThoughtSource`: the sweep as its `tick` (every `triage.intervalMinutes`; no timer when triage is off), `triageNow`, `statusFor`, `ensureWorkDef`, and the hooks — `resolveItem` (note title, leader directory), `isEligible` (note active), `buildPrompt` (`buildTriagePrompt`), `run` (= Triage now). Store reads come in as `ThoughtSourceDeps`.
- `workflow-aliases.ts` — DEPRECATED(worker→teammate): `normalizeWorkflowStateTypes` maps a state's `type: "agent"` to `teammate` (one-time deprecation warning; the map is `shared/types.ts` `LEGACY_WORKFLOW_STATE_TYPE_ALIASES` / `canonicalWorkflowStateType`). Used where a workflow comes in: `BoardStore.loadWorkflows`, `personas/usage-disk.ts`, `PUT /api/config`; files are never rewritten on load.
- `workflow-engine.ts` — Position logic: `activeStateNames`, `isTeammateState`, `firstActiveState`, `nextState`, `boardColumns`, `isValidPosition`, `validateWorkflow` (incl. a teammate state's `completion` / `pollEvery` / `pollTimeout` / `onTimeout`), `stallMinutes` and `commandTimeoutMinutes` (numbers ≥ 0), `ignoredStateFields` (a manual state's poll fields, `stallMinutes` and `commandTimeoutMinutes`, warned about on load), `stateStallMinutes` / `stateCommandTimeoutMinutes` (a teammate state's own stall threshold / default command timeout, or null; DESIGN.md "Stalled Teammates"), and the poll-state reads `pollSettings` (defaults applied, durations in ms) / `isPollState` (DESIGN.md "Polling States").
- `personas/` — The persona library (DESIGN.md "Personas: One Library, Selected by Reference"):
  - `personas/builtins.ts` — The read-only `builtin:assistant` / `builtin:triage` / `builtin:teammate` (`DEFAULT_ASSISTANT_PERSONA`, `DEFAULT_TRIAGE_INSTRUCTIONS`, `DEFAULT_TEAMMATE_PERSONA`; the first two re-exported from `routes/assistant.ts` / `prompt.ts`), plus `LONG_COMMAND_GUIDANCE` (the one line on running long commands with a timeout that `prompt.ts` puts in every teammate work prompt's completion section; DESIGN.md "Stalled Teammates").
  - `personas/aliases.ts` — DEPRECATED(worker→teammate): `normalizePersonaKind` (`worker` → `teammate`) and `normalizePersonaId` (`builtin:worker` → `builtin:teammate`), each logging a one-time deprecation warning; the maps are `shared/types.ts` `LEGACY_PERSONA_KIND_ALIASES` / `LEGACY_PERSONA_ID_ALIASES`. Used by `normalizeKinds`, `getBuiltinPersona` and `personaUsage`.
  - `personas/library.ts` — Team persona files (`personas/<id>.md`): list/read/write/delete, `parsePersonaFile` (settings typed by `settings.ts`), `serializePersona`, `rawPersonaSettings` (what the linter checks), `freeTeamPersonaId` (`-2`… on collision), `normalizeKinds`.
  - `personas/packages.ts` — `PackagePersonas`: the registry of package personas (`<package.json name>/<id>`, read-only; lint warnings/errors reported, a lint error marks `lintError` but still loads; a second package with the same name is refused). Fed by the plugin loader (`Store.registerPackagePersonas`, the loader's `PluginHost` seam); `validatePackage` and `mpt plugins doctor` run the same checks on a scratch registry.
  - `personas/usage-disk.ts` — The "Used by" inputs read from a team dir without a Store (`readPersonaUsageInput`: workflows, WorkDefs, `listMirrorPersonaOverrides`), for `mpt plugins remove`'s in-use warning; the Store uses `listMirrorPersonaOverrides` too.
  - `personas/resolve.ts` — `resolvePersona` (an id → body and settings; a missing id → the consumer's built-in with `fallbackFrom`), `personaSettingsOf` (just the settings a persona sets — the claim's `persona` carries them), `personaRefOf` (the WorkItem snapshot), `personaUsage` (the "Used by" scan). Pure.
  - `personas/lint.ts` — `validatePersonaMarkdown` (formerly `workflow-lint.ts`): unbalanced fences are errors; shallow headings and `---` are warnings. `validatePersonaSettings`: the frontmatter settings' findings (from `settings.ts`).
  - `personas/settings.ts` — `readPersonaSettings`: raw `tools` / `skills` / `model` / `requires` (frontmatter or a save body) → typed `PersonaSettings` plus errors (wrong shapes, non-`*` tool patterns — left out) and warnings (deny cancelling allow, empty allow/skills, unknown sub-keys, a `model` outside given aliases); `matchesToolPattern`. Used by `parsePersonaFile`, the persona routes, `PackagePersonas` (and so `mpt plugins doctor`). Pure.
- `prompt.ts` — `buildTaskPrompt` (see DESIGN.md "The Daemon Owns the Prompt") and `normalizeInstructionMarkdown` (fence-aware heading demotion). The role block is `renderRoleBlock` / `renderTriageRoleBlock` (and `stateFraming`); `buildWorkDefPrompt`'s `inlinePersona: false` leaves it out for a harness that puts it in its system prompt. A poll state's prompt (`poll` input) quotes the teammate comments since the task entered the state ("Earlier Checks") and ends with the check contract (`POLL_CHECK_CONTRACT`) — done, `wait_for_next_check`, or fail — instead of "Completing This Work".
- `triage.ts` — Auto-triage rules (pure, like cron.ts): `triageSkipReason`/`isTriageDue` (the turn rule), `triageWorkDefId`, `triageWorkItemTitle`, `mirrorTriageWorkItemTitle`, `noteFirstLine`, and the proposal layer — `validateAnalysis`/`validateProposal`, `foldProposals`, `latestAnalysis`, `pendingProposals`, `triageBadge`, `decisionSummary`.
- `onboarding.ts` — The Welcome checklist's progress (DESIGN.md "First run: a checklist, not a tour"): `collectOnboardingFacts` (members, an authored WorkDef — `Store.hasWorkDef`, first match, triage containers and mirrors excluded —, WorkItem COUNTs, the first user chat message, the oldest note), `deriveOnboardingSteps` / `deriveOnboarding` (pure: steps in `ONBOARDING_STEP_IDS` order, `complete`, `visible`, `hasHistory` — `ONBOARDING_HISTORY_RUNS` = 3 finished runs), `readOnboardingMarks` (the settings keys `onboarding.dismissedAt` / `reopenedAt` / `completedAt`), and `sampleTaskFor` ("Summarize this project", the leader's directory, `builtin:worker`).
- `cron.ts` — Vendored 5-field cron parser (`parseCron`, `cronMatches`, `isCronDue`, `isValidCron`).
- `token-cost.ts` — Fallback cost estimator, used only when a harness reports no `costUsd`.
- `terminal/` — The terminal the daemon runs agents in, behind one interface, so the second backend (herdr, [herdr.md](herdr.md)) is another implementation rather than a branch in each caller:
  - `terminal/backend.ts` — `TerminalBackend`: availability (`available`, `unavailableReason`, `unavailable` → a user-facing reason + fix), `identity` (which server — tmux's socket — for `/health` and `mpt doctor`), `describe` (a `TerminalStatus`: `kind`, `displayName`, `available` + `reason`/`fix`, `version`, `serverRunning`, `identity`, `session` — herdr's session, null for tmux; never starts a server), `ensureContainer`, `listWindows`, `findWindow`, `windowRef`, `openWindow` (`{ session, window, cwd, command, env }` → `{ created, ref }`, idempotent by label), `sendLine`, `sendControl`, `closeWindow`, `windowActivity` (what runs in the window's foreground: `{ running, command }` — tmux `#{pane_current_command}` against known shells, herdr `pane process-info`'s foreground group vs. shell pid; null when unknown), `focusWindow` (the daemon's `/ppt-hop`), and for the CLI `insideClient`, `focusClient`, `attach`, `attachCommand` (what a user types to see the window: `tmux attach -t <s>:<w>`, `herdr` / `herdr session attach <name>`) and `switchHint` (how to get there from inside: `tmux switch-client -t …`, or herdr's "switch to the tab"). Windows are addressed by label: a `WindowRef` is `(session, window)` plus an optional backend ID as a hint only, since herdr's IDs are server-assigned and can change.
  - `terminal/index.ts` — the one place a backend is chosen: `getTerminalBackend(config, opts)` for **new** windows (the team's `terminal` config, `resolveTerminal`; unset = tmux), and `createTerminalBackend(kind, opts)` for a window recorded under a kind (dismiss/focus use the agent's `terminal` metadata, not the config). `opts` (`TerminalBackendOptions`) are `tmuxExec`, `herdrExec`, `herdrLaunch` (fakes for tests) and `herdrSession`; `terminalOptions(config, opts)` fills `herdrSession` from `TeamConfig.herdrSession`. Every caller (spawner, leader start, the focus route via `focusMember`, `cmdLead`, doctor, `start.ts` — the last two take tmux explicitly, for its probe and socket) gets its backend here. `formatTerminalStatus(status, fallback)` is the one-line description (`herdr 0.9.5 — session "default", server running (socket …)`) the startup log and `mpt doctor` print.
  - `terminal/herdr.ts` — `createHerdrBackend({ session, exec, launch })`: herdr ([herdr.md](herdr.md)) as a `TerminalBackend`. `HerdrExec` is argv-only (`herdr --session <s> …`, `--session` on every call, default `default`), with `HERDR_*` other than `HERDR_CONFIG_PATH` stripped from its environment (`herdrEnv`); JSON answers are parsed with field checks, and herdr's `{"error":{"code","message"}}` stderr becomes a `HerdrError`. Availability (`unavailableReason`: `not-installed`, `not-permitted`, `unsupported-version` — older than `MIN_HERDR_VERSION` 0.9.5 from `status --json` `.client.version`, else `--version`, or a running server with `.server.compatible` false —, `misconfigured` — an invalid session name); `identity` is `status --json` `.server.socket` (else `defaultHerdrSocketPath`). The team container is a workspace labelled `tmuxSession`, each window a tab labelled with its name, run in the tab's root pane; every operation resolves the labels again (`workspace list` → `tab list --workspace` → `pane list --workspace`) and takes ids only from responses. `openWindow` starts the session's server when `status server --json` says it isn't running (`herdrLaunch`: `herdr --session <s> server`, detached, unref'd; polled up to `HERDR_SERVER_TIMEOUT_MS` = 10s; never stopped by mpt), then creates the workspace (`--label --cwd --env… --no-focus`, renaming its first tab) or a tab (`tab create --workspace --label --cwd --env… --no-focus`), then `pane run <pane> <line>`, the line being `herdrLaunchLine`: `export HERDR_ENV=0; <command>`, so herdr's agent integrations never report an mpt pane's session and herdr's native restore never relaunches it without mpt's flags ([herdr.md](herdr.md) "Restart"); an existing tab is left alone (`created: false`) unless `pane process-info` shows only its shell (a server restart restores tabs, not processes, and not `--env`), when the command (`export HERDR_ENV=0; cd <cwd> && …`) is run into it again. `sendLine` = `pane run`, `sendControl` = `pane send-keys ctrl+c`, `closeWindow` = `tab close`, `focusWindow`/`focusClient` = `tab focus`, `attach` = `tab focus` then `herdr --session <s>` on our tty, `attachCommand` = `herdr` for the default session else `herdr session attach <s>`, `describe` = the probe plus `status --json`'s version, `.server.running` and `.server.socket`, `insideClient` = `HERDR_ENV` with `HERDR_SOCKET_PATH` equal to `identity()`. Reads (`listWindows`, `findWindow`, close, focus) never start a server.
  - `terminal/template.ts` — Backend-neutral: `shellQuote`, `renderTemplate` (placeholders `{name}`, `{url}`, `{cwd}`, `{mpt}` — how to run this mpt —, and the window's location `{terminal}`, `{terminalSession}`, `{terminalWindow}`, `{terminalHandle}` — the backend's own window ID when known before the command runs, else empty; `{session}`/`{window}` are the older names, still filled), `unresolvedPlaceholders`.
  - `terminal/tmux.ts` — `createTmuxBackend(exec)`, the tmux `TerminalBackend` (a thin adapter over the functions below), and tmux control via argv arrays (no shell): session/window create (`spawnWindow`/`ensureSession` take an `env`, passed as `envArgs` → `-e KEY=VALUE` to `new-window`, or `new-session` for a fresh session's reused first window), list, kill, `send-keys`, `select-window`, `switchClient` / `focusClient` (move the *calling* client — `mpt lead` inside tmux; the daemon has no client), `tmuxUnavailableReason`, and `tmuxSocketPath` / `defaultTmuxSocketPath` (which tmux server plain `tmux` reaches here, for `/health` and `mpt doctor`); `tmuxStatus` is its `describe` (`tmux -V`'s version, whether `display-message` reaches a server, the socket).
- `unmanaged-windows.ts` — The Team tab's "Unmanaged windows": `unmanagedWindowLabels` (pure: the container's labels minus online members' windows in that backend and container — `memberTerminal` —, `LEADER_WINDOW`, and `MemberStore.getReservedWindows`), `scanUnmanagedWindows` (reads `listWindows` of `config.tmuxSession` and asks `windowActivity` for each unmanaged one; never throws) and `UnmanagedWindowTracker` (the scan cached for `UNMANAGED_SCAN_TTL_MS` = 10s; `close(window)` rescans and closes only a label still listed — 404 otherwise, 409 when the backend couldn't). The Store's tracker scans only once `Store.setWindowBackend` is called (daemon/start.ts, with the configured backend) and while `getTerminalCapability` allows; never closes anything on its own (docs/DESIGN.md "Unmanaged Windows Are Shown, Never Reaped").
- `leader-start.ts` — Starting the leader (the assistant) in its terminal window (tmux or herdr), shared by `POST /api/assistant/start` (the UI's Start) and `mpt lead`: `startLeader` renders the default harness's `leader` template (built-ins overridden per harness, `resolveTemplates`) for the fixed `LEADER_WINDOW` in the project directory (the team dir's parent), refuses an unknown placeholder, and opens the window with the agent env file's variables (tmux `-e`, herdr `--env`; a bad file is `envWarning`, not an error) in one idempotent `openWindow` (no separate `listWindows` check, so herdr's restored-but-empty tab is re-run rather than reported running). It never throws; the result is `started` (with the env file applied), `already-running` (the window exists with its agent — `openWindow` said `created: false` —, or `leaderOnline` — a connected leader — so never a second one), both with `terminal` (the kind) and `attach` (`attachCommand`), or `error` with a `code` (`terminal-unavailable` — the configured terminal isn't one mpt knows — \| `tmux-unavailable` (named for history: the configured terminal can't be driven) \| `no-template` \| `unresolved-placeholders` \| `tmux-failed`), `reason` and `fix`. `assistantStartability(config, tmux)` is the same checks without starting (`{ ok: true }` or `{ ok: false, reason, fix }`), reported as `assistantStartable` on `/health` and `/api/teammate-pool`. Start only — no stop or restart.
- `self.ts` — `mptInvocation()`: the argv that runs this mpt again — the configured Node (`shared/runtime-config.ts`; `process.execPath` when none is saved) plus `cliEntryScript()` (`cli/main.ts` from source, `dist/main.js` from the npm package) — for `mpt start --daemon`'s child and the `{mpt}` placeholder.
- `spawner.ts` — `probeTerminalCapability(backend)` (once at startup; `probeTmuxCapability(exec)` is it for tmux), `terminalChoiceCapability` (is the configured `terminal` one mpt knows; re-checked on every use), `cachedTerminalCapability` (a non-tmux backend's probe, cached 5s per kind + herdr session — `Store.getTerminalCapability` for herdr), `cachedTerminalStatus` (the same for its `describe` — `Store.getTerminalStatus` for herdr; tmux's is taken at startup, `Store.setTmuxStatus`) and `harnessCapability` (the config halves, re-checked on every use by `Store.getSpawnCapability`; `probeSpawnCapability(config, exec, opts)` is all three, probing the configured backend), `capabilityError` (a capability as one "reason — fix: …" line) and `realizePending`: turns pending `spawn`/`dismiss` directives into tmux windows using the harness templates (built-ins overridden per harness by config); an unrealizable directive — including an experimental harness on a team that hasn't opted in, and every spawn/dismiss while `deps.tmux` says tmux is unreachable — is marked `failed` with its reason. The daemon is their only realizer (no leader fallback). Other actions are left alone (nothing types a harness's commands into a window). `memberTerminal` reads where a member's window is from its registration metadata (shared/agent-protocol.ts `TERMINAL_METADATA_KEYS`): `terminalSession`/`terminalWindow`, else the pre-herdr `tmuxSession`/`tmuxWindow`, else its name in `config.tmuxSession`; and the backend — its `terminal`, else tmux when it reported only the pre-herdr keys, else the configured one. `focusMember` selects that window in that backend (`createTerminalBackend`) for `POST /api/agents/:id/focus`; `agentsOnOtherTerminal` lists online members whose backend isn't the configured one (on `/health` and `GET /api/config`). Spawns open in the configured terminal and are failed with `terminalChoiceCapability`'s reason, or the backend's own (`probeTerminalCapability`, once per pass for a non-tmux backend), when it can't be used; a dismiss closes its window in the backend it was started under (`dismissTerminal`: `params.terminal`, else a pre-herdr `params.tmuxSession` = tmux, else the agent's metadata), so switching `terminal` never strands a window. A `dismiss` is realized over several 2s passes (`realizeDismiss`), staying `pending` between them: wait until its agent has exited (`dismissReady` — deregistered, told `dismissed` ≥3s ago, already offline, or past `params.deadline`, `DISMISS_WAIT_MS` = 25s after the dismiss), then send C-c, then — on a later pass at least `DISMISS_KILL_DELAY_MS` on, never the same one — kill the window. The leader's window (`LEADER_WINDOW`) is never killed (the directive fails instead), and a window already gone (or tmux no longer answering) is simply `done`. `dismissParams` builds a UI dismiss's params from the member's window (`memberTerminal`): `{ memberId, name, terminal, terminalSession, deadline }`; `realizeDismiss` still reads a pre-herdr directive's `tmuxSession`.
- `readiness.ts` — `runProbe` (timeout-bounded `sh -c`, which also survives a hung child on Linux) and `startReadinessLoop` (every 30s; nothing configured → never reports → ready).
- `routes/types.ts` — `RouteContext`.
- `routes/http.ts` — What every route shares for requests and replies: `readBody` (the JSON body; empty → `{}`, malformed → a thrown 400) and `fail` (the `{ success: false, error, ...extra }` reply). See "Request parsing and error replies" under API Routes.
- `routes/shared.ts` — Health, status, pause/resume, config (GET/PUT; PUT also saves workflows and takes `features` through `resolveFeaturesUpdate`), the teammate pool, readiness, and workflows.
- `routes/stories.ts` — Story CRUD (`pending` on create/PUT; `requestsStoryPending` also reads the deprecated `paused` field), `POST /:id/pending` and `/:id/activate`, archive.
- `routes/tasks.ts` — Story-parent task operations: create-in-story, reorder, move, delete.
- `routes/work-defs.ts` — WorkDef CRUD (every view carries `executionCount`/`lastRunAt`; the list fetches all stats in one query) (PUT of the definition only while pending — 409 once active; a cron-only PUT is always allowed), activate (plus the deprecated `/publish` alias; `requestsPending` also reads the deprecated `draft` request field), enqueue (409 while pending), archive/restore, and the ref-scoped surface for **every** WorkDef: comments, attachments, token usage. An upload body is `{ name, content, encoding? }`, decoded by `routes/uploads.ts` (shared with the agents' route): `encoding: "base64"` is stored byte-for-byte (an empty base64 file is allowed), anything else — including no `encoding`, which older clients send — is text stored as UTF-8; the reply's `size` is the stored byte length. A mirrored (External) def's PUT/DELETE and a `type: "External"` create are 409 (pull only); its view carries `mirror`.
- `routes/triage.ts` — Proposals on any triage subject by its WorkDef id (`GET /api/work-defs/:id/triage`, accept, reject — what a triage-mode mirror uses), plus the accept/reject body and response handling (`readAcceptOptions`, `readRejectFrom`, `proposalResponse`) the note routes in `routes/thoughts.ts` share.
- `routes/sources.ts` — The one Work Source resource. Every source's settings, live (DESIGN.md "Plugin settings: configSchema and preview"): `GET /api/sources` (`sourceView` for each, plus `plugins`: each package's load status), `POST /api/sources/:id/preview` (validate, then `previewSource`; one in flight per source plus a 1s cooldown → 429), `PUT /api/sources/:id/config` (validate, re-read config.json's `packages`, write the block into the package entry's `config` via `setPackageEntryConfig` + `Store.saveConfig`, then `Store.reinitWorkSource` for every source of that package and refresh its load warnings), `PUT /api/sources/:id/persona` (`Store.setSourcePersona` → config.json `sourcePersonas`; no re-init). Admin surface: the API token applies; not feature-gated. External sources: `GET /api/sources/:id/defs` (mirrored defs with revision, latest WorkItem state, run count, mode), `POST /api/sources/:id/sync` (403 while its toggle is off), `POST /api/sources/:id/disconnect` (switch off + archive mirrors; `disconnectSource`); plus `mirrorView` (a WorkDef view's `mirror`), `externalSourceViews` (`/api/status` `externalSources`), and `mirroredReadOnlyError` (the 409 work-defs.ts returns for a mirrored def). `mirror.mode` / a row's `mode` is `"triage"` for a triage-mode item, and such a row also carries `triageBadge` (the latest analysis's badge). **Deprecated alias:** `/api/work-sources` (the old shape, `{ sources: ExternalSourceView[], plugins }`) and `/api/work-sources/:id/defs|sync|disconnect` run the same handlers (and are gated the same way), for one release (TODO.md).
- `routes/work.ts` — WorkItem queue reads (list/one) and recovery actions (cancel, force-fail, read, re-enqueue).
- `routes/schedules.ts` — Schedule CRUD (children are WorkDefs).
- `routes/templates.ts` — Template CRUD.
- `routes/directories.ts` — Directory-picker suggestions (`GET /api/directories`: favorites + recent) and favorite edits; the Store normalizes and persists (`favoriteDirectories` in config.json).
- `routes/models.ts` — Model switching (DESIGN.md "Choosing a Model"): `POST /api/agents/:id/models` (the harness's available models), `GET`/`POST /api/agents/:id/model` (state; pin or clear — a `set-model` self-directive, 409 `unsupported` for a harness that can't), `POST /api/agents/model` (every live teammate), `POST /api/agents/model/default` (the team default to every live unpinned agent — Config → Models' "Apply to all teammates now"; `ApplyDefaultModelResponse`), `GET /api/failover` and `POST /api/failover/end` (the failover's state and "End failover now"). `agent-models.ts` (daemon root) reads the shapes: `parseAvailableModels`, `parseModelRef`, `setModelParams`, `readSetModelParams`; ids stay opaque. `default-model.ts` (daemon root) sends the team default (`TeamConfig.defaultModel`, per harness): `offerDefaultModelOnRegister` (called by the register route: an unpinned agent whose harness can switch models, with no set-model pending, gets a `set-model` source `default`), `offerDefaultModelAfterUnpin` (the directive-report route: a user's `model: null` reported done sends the default, which a pinned agent never got) and `applyDefaultModel` (the apply-now route; pinned agents and pending user picks are skipped, a harness with no default gets `null`). `failover.ts` (daemon root) is the team-wide model failover (DESIGN.md "Model Failover"): `ModelFailover`, one per Store (`store.failover`, on the injectable `store.clock`), its state persisted in `settings` (`failover.state`) — `recordFailure` (the state route, after the retry is scheduled: counts `on`-kind failures on the chain's current entry, trips/escalates — sending each live agent the substitute, `set-model` source `failover` with `replaces` (an older set-model harness only when its pin/default/session model failed; superseding only earlier failover asks) — and releases held retries; or settles the probe), `recordSuccess` (a probe's COMPLETE/WAITED/plain FAILED ends it), `claimModel` (the claim route: substitutes a failed persona model, or makes this claim the probe; a retry of a trip-kind failure whose model is a failed entry is reported as `retried`, once per thread and chain entry), `onRegister`, `end`, `view`. It reports what it did through `deps.onEvent` (`FailoverEvent`: `tripped` — `escalated` past the first —, `exhausted`, `retried`, `ended` with the probe that ended it, if any), once per event and never per agent; the Store passes each to `failover-notes.ts` (daemon root): `FailoverNotes` (one Inbox note per episode — named by when it first tripped — a line per event, unread again on each; `settings` `failover.notes`, the latest 20; `list`, `markRead`, `unreadCount`), and `failoverComment` (the `[failover] retried on <to> after <kind> on <from>` comment, and the probe's revert comment, posted by "daemon"). `GET /api/failover/notes[?read=false]` and `POST /api/failover/notes/:id/read[?read=false]` serve the notes.
- `routes/stalls.ts` — Stalled teammates, the user's side (DESIGN.md "Stalled Teammates"): `POST /api/agents/:id/interrupt` (`{ reason? }` → an `interrupt` self-directive, `Store.requestInterrupt`; 409 `unsupported` — `INTERRUPT_UNSUPPORTED`, pointing to Pair — for a harness that didn't declare `interrupt`), `GET /api/stalls/notes[?read=false]` and `POST /api/stalls/notes/:id/read[?read=false]` (the Inbox's stall notes). `stall-notes.ts` (daemon root) is the notes: `StallNotes` (`sync(observations, now)` → the notes it opened; one per episode, named by `stallNoteId(memberId, since)`; ended when no longer seen, read state kept; reopened quietly when seen again; `settings` `stall.notes`, the latest 50; `list`, `markRead`, `unreadCount`) and `stallComment` (``[stalled] no progress for 30m: bash `…` ``); `Store.checkStalls(now)` feeds it every 30 s with the reaper and posts the comments.
- `routes/agents.ts` — The agent protocol: register (version handshake, and the experimental-harness gate — `experimentalGate`), heartbeat (`reregister`/`dismissed` signals; an optional `activity` + `lastProgressAt`, cleaned by shared/stall.ts `readActivityReport`, for the stall check), session stats (model, context fill, session cost, held in memory by the store and echoed on `GET /api/agents`), next-work, claim, the single state-setter, work-item comments/attachments (resolved to the ref), agent list/delete, focus (`POST /api/agents/:id/focus` → `focusMember`), self-directives, leader directives, spawn requests. `DELETE /api/agents/:id?dismiss=true` tombstones the member *and* queues a `dismiss` directive (`dismissParams`) so its tmux window — left at a shell prompt when the harness exits, since spawn typed the command into a shell — is closed once it has gone; a dismissed agent's later heartbeat (`noteDismissedHeartbeat`) and deregister (`noteDismissedDeregistered`, answered 200) are the "it has gone" signals. A plain DELETE queues nothing. `GET /api/leader/directives` never returns `spawn` or `dismiss` (`DAEMON_REALIZED_ACTIONS`): the daemon realizes or fails them.
- `routes/assistant.ts` — The chat: conversation reads/writes, SSE stream, the agent mirror surface (inbox/ack, bubbles, thoughts, session report), sessions (list/new/resume/snapshot), persona.
- `routes/transcripts.ts` — Teammate transcript SSE (subscribing registers a viewer), the agent's watch poll and batched POST, and a snapshot.
- `routes/pairing.ts` — Pair / message / release (UI), pairing state, and the draining agent poll. Pi teammates only (ACP teammates don't poll it yet).
- `routes/usage.ts` — Usage reports from any run, and the dashboard's daily/day rollups.
- `routes/personas.ts` — The persona library (`/api/personas*`: lint on save, read-only built-in/package personas, delete protection, duplicate), `PUT /api/workflows/:name/states/:state`, and `contextFieldRefusal` (a request still carrying `context`/`contextRefs` → 400).
- `routes/thoughts.ts` — Thin CRUD shell over its store module.
- `routes/onboarding.ts` — `GET /api/onboarding` (latches `completedAt` the first time every step is done), dismiss / reopen, and `POST /api/onboarding/sample-task` (a Solitary task through `Store.createWorkDef`, enqueued; 403 while `tasks` is off).

### cli/

- `main.ts` — Command dispatch and most commands (`agent` and `setup --harness` route to `agent.ts`): `start` (foreground, or `--daemon` re-launches itself detached — `node cli/main.ts` via `mptInvocation()` — with `start --foreground-internal`, which logs to `daemon.log` via `redirectOutputToLog`; the parent waits for the PID file, or reports that the child exited and where its log is), `stop`, `status`, `rotate-token`, `install`/`uninstall` (service), `upgrade`, `doctor`, `setup`, `assistant` (alias `lead`, the original name), `plugins` (`plugins.ts`), and the hidden `write-extension-internal`. `start` (and the `--foreground-internal` child, before it creates the team dir) first refuses a pre-0.36.0 team (`refusePreCutoffLayout`, daemon/start.ts). `cmdLead` starts the leader with daemon/leader-start.ts `startLeader` (the same start as the UI's `POST /api/assistant/start`: the harness's `leader` template, the fixed `leader` window in the project directory), words its errors for the terminal, then hands over the terminal as `lead-attach.ts` `attachPlan(terminal, env)` says: inside the backend's own client (`insideClient` — tmux `$TMUX`; a pane of the team's herdr server) `focusClient` (tmux `select-window` then `switch-client -t <session>:leader`, so a client in another session moves too; herdr `tab focus`); herdr inside tmux or inside another herdr server's pane, print `attachCommand` (after `focusWindow`, so the attach lands on the leader) rather than nest; otherwise `attach`. `--no-attach` does none of these and prints `noAttachHints` (the backend's `attachCommand` and `switchHint`). A new leader window gets the agent env file's variables (`loadAgentEnv`, read then, passed as `-e`/`--env` like a teammate's; a bad file is a printed warning, not an error). An existing window is attached rather than duplicated. `install` reads the env file too and hands it to `service.ts`, along with the service wrapper it settles first (`--wrap <path>` / `--no-wrap` / `MPT_SERVICE_WRAPPER` / saved — `chooseServiceWrapper`, which fails before the Node prompt on an unusable path) and saves to runtime.json (`saveServiceWrapper`). `upgrade` is in `upgrade.ts`. A global `--node <path>` is stripped from argv first (`extractNodeFlag`) and becomes the highest-priority Node override (also exported as `MPT_NODE` for children). `setup` and `install` call `ensureNodeForCommand` (`node-choice.ts`) before writing anything that outlives the shell.
- `setup.ts` — `planSetup()` (pure: decides what to change, including conflict resolution between managed, dev-checkout, and legacy registrations), settings mutation (atomic, preserving unowned fields), `initTeamConfig` (a new team's `config.json` from `newTeamConfig()`; never overwrites), and the `SetupManifest` that `--uninstall` replays.
- `lead-attach.ts` — `attachPlan` (attach / focus the current client / print the attach command, per backend and environment) and `noAttachHints`, for `cmdLead`; pure, tested in tests/lead-attach.test.ts.
- `doctor.ts` — Gathers facts and `evaluate()`s them (pure) into a checklist: Pi (vs `TESTED_PI_VERSION`), the terminal (`terminalChecks`: tmux — with the team's terminal's version, server and socket when it is tmux, ✗ when missing unless the team uses herdr; herdr when the team uses it — `describe()` from this shell: version, session, server running, or ✗ with herdr's reason and fix; herdr server ⚠ when `/health` `terminalStatus.identity` differs from this shell's socket), Pi settings, extension registration and version, permission system, team dir, team layout (`teamLayoutCheck`: a pre-0.36.0 layout from `findPreCutoffLayout` is ✗ with `PRE_CUTOFF_UPGRADE_MESSAGE` as the fix), project trust, daemon, assistant (the leader; the check is named "Assistant"), spawning (daemon-driven — naming the backend it reaches —, or ✗ with the daemon's fix), tmux server (⚠ when the daemon's `/health` `tmuxSocket` differs from this shell's), terminal (⚠ while `/health` `agentsOnOtherTerminal` lists online agents started under a terminal other than the configured one — a switch applies to new windows only), service, plugins (`pluginChecks`: each package that failed to load, from the daemon's `GET /api/sources` `plugins`), agent env (`agentEnvCheck`: `agentEnvFile` unset, or its path and key count, or ⚠ with why it can't be used — never a value), team models (`teamModelFacts` over config.json's `defaultModel` / `modelAliases` and, when the daemon answers, its live agents' reported `models` per harness; `teamModelChecks`: ok lines for the default model and the aliases, ⚠ per configured model no live agent of its harness lists), persona models (`personaModelFacts` over the daemon's `GET /api/personas` and config.json, `personaModelChecks`: ⚠ per `model` alias in use with no mapping for the default harness, naming the personas; nothing when no persona names a model), persona MCP servers (`gatherPersonaMcp`: the daemon's personas with `requires.mcp` that `GET /api/personas/:id/usage` says are in use, against Pi's user-level mcp.json and the `.pi/mcp.json` of the team's project and favorite directories; `personaMcpFacts` → `personaMcpChecks`: ⚠ per persona with a server missing, disabled, or only in an untrusted project, with the `pi mcp add` fix; one ok line otherwise; skipped unless the default harness is Pi), GitHub token, and the Node checks (`nodeChecks`: the saved Node, whether the service runs it and this copy's entry, and an old compiled-binary service — one that launches a program with no entry script). Only failures set the exit code.
- `checks.ts` — The check model shared by `doctor.ts` and `plugins-doctor.ts`: `CheckStatus` (ok/warn/fail), `countChecks` (the tally), `checksExitCode` (1 only when something failed — warnings never do), and `checkLines` (one `<glyph> <text>` line plus a `→ <hint>` line for a problem; an ok check's hint dropped or shown as `(optional: …)`). Each command keeps its own check shape (`Check` name/detail/fix; `DoctorCheck` message/hint, the `--json` output) and glyph set (`EMOJI_GLYPHS` ✅/⚠️/❌, `PLAIN_GLYPHS` ✓/⚠/✗).
- `pi-config.ts` — Reads Pi's `settings.json`/`trust.json` (under `PI_CODING_AGENT_DIR`, default `~/.pi/agent`); resolves local package entries to absolute paths before comparing; classifies registrations as `managed` / `dev` / `legacy` / `missing`. `readMcpServersFile` reads an mcp.json's `mcpServers` (name, enabled, override-only), keyed by `mcpServerKey` (Pi's `-`/`_` equivalence), for doctor's `requires.mcp` check — read-only.
- `extension.ts` — Locates the bundled extension (`MPT_PI_EXTENSION` override → the package's own `harnesses/pi/` via `shared/paths.ts` → `<cwd>/harnesses/pi`) and writes it to `~/.my-pizza-team/pi-extension/` (`MPT_HOME` overrides `~`), staged and swapped so an interrupted write can't leave a half-populated directory. Only `package.json` and `src/` are embedded.
- `agent.ts` — `mpt agent --harness <h>` (builds the supervisor: client, launch command, the `mpt agent fail` command the agent is told about, and the environment that lets it reach the daemon), `mpt agent fail "<why>"` (fails the IN_PROGRESS item belonging to `MPT_AGENT_ID`), and `mpt setup --harness <h>` (checks prerequisites; installs the pinned Claude adapter with npm).
- `upgrade.ts` — `mpt upgrade [--check]`: reads the latest version from the npm registry (`<npm config get registry>/my-pizza-team/latest`), installs it with the **configured Node's own npm** (`resolveNpm`: `<dirname(node)>/npm`, else `<node> …/lib/node_modules/npm/bin/npm-cli.js`, run with that Node first on PATH) as `npm install -g my-pizza-team@<v>`, prints the exact sudo/prefix rerun on EACCES/EPERM, then `refreshManagedExtension` (the new copy's `write-extension-internal`) and `restartServiceAfterUpgrade` (refuses to restart a service that runs a different entry; notes a different Node). Running from source it points at `git pull`. All side effects go through `UpgradeDeps`, so tests stub the fetch and child processes. No GitHub API, tokens or checksums — npm verifies integrity.
- `plugins.ts` — `mpt plugins add|list|remove|update`: manages `TeamConfig.packages` (DESIGN.md "Plugin packages"), sharing the spec parser (`daemon/plugins/spec.ts`) and install layout (`packageInstallDir`, `readPluginManifest`) with the loader. npm → `npm install --prefix <teamDir>/packages/npm --omit=peer <name>[@v]` (the prefix gets a private package.json); git → `git clone` into `packages/git/<host>/<path>`, `checkout <ref>`, then `prepareGit` (`daemon/plugins/install.ts`: prebuilt skip, runtime-deps only, or `npm install` + `npm run build`); local → validated, never copied or deleted. `add` validates the manifest (each entry exists; each persona lints, `validatePackage`) and prints the source entries and persona ids before appending to config.json (raw, not merged with defaults; temp file + rename), refuses a duplicate identity, and cleans up a failed install. Relative local paths on the command line resolve from the cwd and are written absolute. `remove`/`update` match an entry by its spec, its identity, or any spec with the same identity. `update` skips local and pinned entries (npm with a version; git with a tag/commit ref — a branch is detected via `refs/remotes/origin/<ref>` after `git fetch`), bumps unpinned npm to `@latest`, resets unpinned git to `origin/<ref>`/`origin/HEAD` and rebuilds, and installs anything configured but missing. `list` shows what each installed package provides (`provides: N source entries, M personas`, from disk) and its load status from `GET /api/sources` `plugins` when the daemon is up (with the persona count). `remove` first lists the team's references to the package's personas (`personaUsage` over `readPersonaUsageInput`) and what each falls back to, then removes it anyway. `update` re-validates and prints the counts. Mutations end with the restart hint (the service's, else `mpt stop && mpt start --daemon`). Side effects via `PluginsDeps`.
- `plugins-doctor.ts` — `mpt plugins doctor [<path|spec|identity>] [--config '<json>'|team] [--source <id>] [--hooks] [--json]`: checks every configured package, or one (configured or not). An unconfigured npm/git spec that isn't installed is first installed into a scratch team dir (temp, removed afterwards; progress on stderr under `--json`) via `installPackage`; a failed install is a ✗. The install check (always; no network beyond that install, no init/sync, a factory isn't called) runs the loader's exported steps one by one — spec, install dir, manifest, entry inside the package, the real `import()` with the host resolve hook, the default export's form — and the package's personas: every configured package's (config order, then an unconfigured target's) are read and registered in a scratch `PackagePersonas` first, so the target gets a ✓ per persona, ⚠ per lint warning / empty glob, ✗ per lint error, unusable file, bad id, missing package.json `name`, or a `name` another package claimed (report `personas`), and package ids resolve in the source persona checks. For an object export, the registry's checks (apiVersion, the external id pattern, no duplicate ids across packages or with the built-ins). Import errors get a hint (a native-module ABI mismatch names this Node's `NODE_MODULE_VERSION`; a missing dependency; TypeScript in node_modules). With `--config` (one package only, else a usage error; `team` = its config.json `config`) it calls the factory with the frozen options and a temp `teamDir`, then runs `init` and `sync` twice (bounded by `syncTimeoutMs`) against a throwaway `SourceContext` (temp dir, in-memory kv, recording no-op `enqueue`/`enqueueRevision`/`upsertDef`, no WorkDefs) — the real team dir is never written — and validates the items (`invalidExternalDef`, duplicate externalIds, a mirror id over the 255-byte name limit, revision stability); `--hooks` calls `onComment`/`onItemTerminal` (a fake COMPLETE item) on the first item. Prints ✓/⚠/✗ per check grouped by package and source (or the `DoctorReport` as JSON); exit 0 only with no ✗. `main.ts` exits once stdout flushes, so a plugin's open handles can't hang it.
- `node-choice.ts` — `ensureNodeConfigured({ interactive, assumeYes })`: settles which Node runs mpt — a valid saved/overridden one is used (an override is saved); otherwise suggest `process.execPath` (or a stable spelling of it on PATH / a well-known location), ask (or, with no terminal or `--yes`, take it), validate, save. A saved Node that stopped working is re-asked, or fails clearly with no terminal.
- `service.ts` — launchd plist / systemd user unit generation (both run `[<configured node>, <abs entry: cli/main.ts or dist/main.js>, "start"]`, prefixed with the service wrapper when one is set (`mpt install --wrap`: `[<wrapper>, <node>, <entry>, "start"]`; with none the files are unchanged), with TEAM_DIR, PORT and the installing shell's PATH; with `agentEnvFile` set, the unit gets `EnvironmentFile=-<abs path>` and the plist the file's variables, copied at install time), detection of an installed service and the wrapper (if any) + Node + entry script it launches (the wrapped form is recognised by the entry script sitting third), and `restart()`.
- `onboarding-hint.ts` — The pointer `mpt setup` (both endings), `mpt start --daemon` (once started) and `mpt lead` (before attaching, only when the daemon answered `/health`) print last: `fetchOnboarding` (`GET /api/onboarding` with the API token, 1.5 s timeout; any failure → null) and `onboardingHintLine` (pure: `visible` → "Open http://localhost:<port>/ — the Welcome checklist walks you through your first task"; otherwise null, so the usual output stands). `mpt doctor` doesn't use it.
- `features.ts` — The CLI's side of the feature toggles: `statusSummaryLines` (what `mpt status` prints — a switched-off kind's counts left out, plus a `Turned off: …` line, a `Failover: …` line while one is active — `shared/failover.ts` `failoverLine` — and a line per stalled teammate, `shared/stall.ts` `stallLine`) and `daemonErrorMessage` (a 403 `{ feature }` → `featureDisabledMessage`, the wording shared with the Pi tools, from `shared/agent-protocol.ts`). The CLI has no work-item commands, so nothing else is gated.

### agent/

The experimental ACP supervisor (DESIGN.md "Harness Tiers, and Why Not MCP"). Part of the
`mpt` package; imports the harness-agnostic root `runtime/` (`client.ts`,
`transcript.ts`) directly — the same modules the Pi extension uses (as a generated copy).

- `acp.ts` — `AcpConnection`: JSON-RPC 2.0 over a child's stdio, one object per line. `initialize` (no fs/terminal; accepts `notice` updates so agents don't write notices into replies), `newSession`, `setMode`, `prompt`, `cancel`; notifications to handlers; agent → client requests answered by one handler, unknown ones with "method not supported"; `permissionOutcome` (never an "always" option).
- `harnesses.ts` — `ACP_HARNESSES`: how to launch each — Kiro `kiro-cli acp`; Claude the pinned `@agentclientprotocol/claude-agent-acp` under `~/.my-pizza-team/acp/claude/` run with node, `CLAUDE_CODE_EXECUTABLE` pointing at the user's own `claude` — and the session mode to set (Claude: `default`).
- `supervisor.ts` — `AgentSupervisor`: register (retrying while unreachable; a 409 refusal is final), heartbeat (dismissed → stop; reregister), and the loop: poll → claim → `session/new` (+ mode) → the daemon's prompt plus `failInstructions` → on `end_turn` a `[done]` comment with the reply after the last tool call and COMPLETE, unless the item was already failed (`getWorkItemState`); other stop reasons, errors, and the agent exiting fail the item with the reason. A web-UI reset (`new-session`, polled from `GET /api/agents/:id/directives`) is acked; idle it needs nothing more, and mid-item it cancels the turn and fails the item as reset (any other self-directive is failed). Permission requests → allow once. `session/update` → the transcript mirror (message segments split at tool calls, tools, thinking) and the tmux window; `usage_update` cost in USD + the prompt result's tokens → `/api/agents/:id/usage` (no report when the agent gives neither). On stop it fails any item in hand before deregistering.

### plugin/

- `index.ts` — The public plugin surface, the package's `./plugin` subpath export (`my-pizza-team/plugin`): re-exports the `WorkSource` / `SourceContext` types and those in their signatures (`ExternalDef`, `ExternalComment`, `CommentWriteBack`, `WorkSourceMode`, `SourceKv`, `RunResult`, `ItemTerminalOutcome`, `SourceToggle`, `RevisionCursor`, `EnqueueRevisionOptions`, `ActiveSourceItems`, `PluginFactory`, `PluginFactoryContext`, `WorkDef`, `WorkItem`, `Comment`, `CommentExternal`, `TeamConfig`) and the runtime constants `WORK_SOURCE_API_VERSION` and `SOURCE_ID_PATTERN`. Nothing store-internal; what's here is API (docs/PLUGINS.md "Writing a Work Source plugin").

### shared/

- `types.ts` — Domain types (`TeamConfig`, `WorkflowConfig` (a state's `WorkflowStateType`: `teammate` | `manual`; `WORKFLOW_STATE_TYPES`, and the deprecated `agent` via `LEGACY_WORKFLOW_STATE_TYPE_ALIASES` / `canonicalWorkflowStateType`), `Story`, `WorkDef`, `WorkItem`, `Schedule`, `Template`, `Member`, `TeamReadiness`, `Thought`, …), `DEFAULT_CONFIG`, `DEFAULT_HARNESS_TEMPLATES`, team-dir constants, the terminal choice (`TERMINAL_KINDS`, `TerminalKind`, `DEFAULT_TERMINAL`, `isTerminalKind`, `resolveTerminal` — unknown ⇒ the default, reported by the spawner's capability check), `resolveMinTeammates`, the feature toggles (`FeaturesConfig`, `FEATURE_NAMES` — re-exported from `agent-protocol.ts` —, `resolveFeatures` — absent ⇒ on, `NEW_TEAM_FEATURES`, `newTeamConfig`), `slugify`, `generateTeammateName`. Free of `node:` imports and Node globals, because the web UI imports it (see "ui/src/" below).
- `duration.ts` — `parseDuration` ("15m", "7d", "1h 30m" → ms; units `s m h d w`; a bare number, zero or unknown unit → null); pure, for a poll state's `pollEvery` / `pollTimeout`.
- `stall.ts` — The stall rule (DESIGN.md "Stalled Teammates"), pure, with an explicit `now`: `stallOf` (live `working` + a claimed item + not idle by report + no progress for more than the threshold; progress = the harness's `lastProgressAt`, else the session stats' `at` — neither: never flagged — floored at the claim), `resolveStallMinutes` (the state's, else the team's `stallMinutes`, else `DEFAULT_STALL_MINUTES` = 30; 0 = off), `readActivityReport` (a heartbeat's report, cleaned, or null), and the wording — `formatStallDuration` (from agent-protocol.ts), `activityText`, `stallLine` (`mpt status`'s line). `Store.getMemberStall` feeds it; the UI words it with `ui/src/lib/stall.ts`.
- `poll-config.ts` — `pollConfigError(state)`: the one rule for a teammate state's completion fields (`{ field, message }` or null). `validateWorkflow` (daemon/workflow-engine.ts) refuses a save with its message, and the UI's workflow editor (`ui/src/lib/workflow-poll.ts`) runs it as you edit, so the two never disagree.
- `directory.ts` — `normalizeDirectory` (`~` expansion, trailing-slash strip, symlink resolution via `realPathSync` with string fallback), kept out of `types.ts` because it reads the file system.
- `team-config.ts` — The one read/write path for a team's `config.json`, used by the daemon and the CLI: `readTeamConfigFile` (the file as written, no defaults; `undefined` when absent), `loadTeamConfig` / `applyTeamConfigDefaults` (merged over `DEFAULT_CONFIG`, nested `autosave` and `teammates` too; the retired `assistant.chatMode` is dropped, so an old config loads cleanly and its next save leaves it out), and `saveTeamConfig` (atomic, `writeFileAtomic`, via `serializeTeamConfig`: every key is written back, including ones this version doesn't know, except the derived ones — `workflows`, which live in `workflows/`, and an unset `minTeammates` — and optional blocks whose empty value means absent, so config.json stays minimal).
- `atomic-write.ts` — `writeFileAtomic(file, data)`: write a temp file in the target's directory, then rename it over the target, so a crash mid-write leaves the old file or the new one, never a truncated one. Every file mpt rewrites goes through it (config.json, story/WorkDef/template/schedule/thought/persona files, `workflow.json`, source kv, assistant snapshots, the migrations' rewrites, `.gitignore`, Pi's settings/trust, the setup manifest, `runtime.json`, the service unit/plist); append-only `*.jsonl` logs (comments, usage) stay appends and new uploads (attachments) are written directly.
- `protocol.ts` — Request/response contracts for the HTTP API (routes check their replies against them with `satisfies`), the live transcript and pairing shapes, `MIN_PROTOCOL_VERSION` (6: the first version whose agents reset themselves, raised when the Pi leader stopped touching tmux); re-exports everything agent-facing from `agent-protocol.ts` (extending `StatusResponse` with the fields only the UI reads). Pure (type imports from `types.ts` and `agent-protocol.ts`, plus the `PROTOCOL_VERSION` re-export); the web UI imports it directly.
- `agent-protocol.ts` — The agent-facing half of the protocol, the one definition both sides use: `PROTOCOL_VERSION`, the feature toggles (`FeatureName`, `FEATURE_NAMES`, `Features`, `ALL_FEATURES_ON`, `featureDisabledMessage`, `featuresFromStatus`), the window-location metadata keys (`TERMINAL_METADATA_KEYS`: `terminal`, `terminalSession`, `terminalWindow`, `terminalHandle`, and the legacy `tmuxSession`/`tmuxWindow` the daemon falls back to) with `terminalMetadata` (flag values → metadata, neutral first; used by `mpt agent` and the Pi extension), the heartbeat's activity report (`AgentActivity`, `AgentActivityReport`, `ACTIVITY_PREVIEW_MAX`, `cleanActivityPreview` — one line, secrets redacted, cut to 120 characters — and `formatStallDuration`, re-exported by stall.ts), Interrupt (`INTERRUPT_CAPABILITY`, `INTERRUPT_ACTION`, `InterruptParams`), the default command timeout (`DEFAULT_COMMAND_TIMEOUT_MINUTES` = 60, `isCommandTimeoutMinutes`, `resolveCommandTimeoutMinutes` — state, else team, else default; 0 = off), and the agent routes' replies (`AgentRegisterResponse`, `AgentNextWorkResponse`, `AgentClaimResponse`, `AgentSetWorkItemStateResponse`, `PairingPoll`, `AssistantInboxResponse`, `LeaderDirective*`, and the harness's view of `StatusResponse`). **No imports**, so `npm run sync-shared` can copy it verbatim into `harnesses/pi/src/shared/agent-protocol.ts`; the generator refuses a source with imports, and `npm run check`, `tests/version.test.ts` and the extension's `tests/shared-sync.test.mjs` fail on a stale copy.
- `model-aliases.ts` — Persona model aliases (DESIGN.md "Persona settings"), pure: `resolvePersonaModel(config, alias, harness)` → `{ modelId, problem }` (mapped; unknown for that harness — no model and the `modelAliases.<h>.<alias>` to add; `personaModels: false` — no model, no problem), `modelAliasNames` (every alias any harness maps — what persona lint checks `model` against), `personaModelsEnabled`, `validateModelAliases` (the `PUT /api/config` check); the team default model beside them: `teamDefaultModel(config, harness)` and `validateDefaultModel`. `modelAliases` and `defaultModel` are top-level, keyed by harness, rather than under `harnesses` (whose entries replace the start templates wholesale). Used by the claim route, the assistant persona route, the persona routes and `PackagePersonas` (lint), and `mpt doctor`.
- `failover.ts` — The failover policy's pure rules (DESIGN.md "Model Failover"): `validateFailover` (the `PUT /api/config` check: known keys only, `on` without `auth`/`context`, whole numbers ≥ 1, a chain without repeats and of at least two entries when on) and `resolveChainEntry(config, entry, harness)` (an alias through `modelAliases.<harness>`, else the entry), and `failoverLine(view, formatTime)` — "Failover: <from> → <to> since <time> (<kind>)", the Team tab banner's, the phone's and `mpt status`'s one line. The defaults are `resolveFailover` in `types.ts`; the error kinds (`ModelErrorKind`, `classifyModelError` — the provider-neutral text rule — and the `model-failover` capability) are in `agent-protocol.ts`.
- `frontmatter.ts` — The small YAML-like frontmatter parser/serializer used by markdown files (for a persona's nested settings, a small YAML subset: flow collections and one level of block style, read raw).
- `paths.ts` — Where mpt's own files are, from source and from the installed npm package alike: `packageRoot()` (walk up to the package.json named `my-pizza-team`), `isRunningFromSource()` (false iff this module lives under `<root>/dist/`, the compiled package), `cliEntryScript()`, `uiDistDir()`, `piExtensionDir()`.
- `main-module.ts` — `isMainModule()`, Node's stand-in for `import.meta.main`.
- `util.ts` — Tiny dependency-free helpers, defined once for the daemon, CLI, `mpt agent` and scripts: `isPlainObject(v)` (a non-null, non-array object — the shape parsed JSON objects and plugin config are narrowed to) and `errorMessage(e)` (a caught value's message: `Error.message`, else `String(e)`). The UI imports them (`ui/src/lib/source-settings.ts`); `ui/src/lib/structural.ts` keeps its own, stricter `isPlainObject` (it also rejects class instances). The Pi extension can't import `shared/` and keeps its own copies (TODO.md "Code health").
- `env-file.ts` — The agent env file (`agentEnvFile`; DESIGN.md "The Agent Environment Is a File"): `parseEnvFile` (systemd `EnvironmentFile=` syntax — `KEY=value`, `#`/`;` comments, blanks, one pair of surrounding quotes stripped, first `=` splits, no expansion; invalid lines reported with 1-based line numbers, never their text), `resolveEnvFilePath` (`~` expanded, relative to the team dir), `loadAgentEnv` (read + parse now; never throws — a missing, unreadable or invalid file is `problem` with no `vars`, all-or-nothing) and `agentEnvWarning`. Used by the spawner (each spawn), `mpt lead`, `mpt install` and `mpt doctor`.
- `runtime-config.ts` — The saved Node setting, `~/.config/mpt/runtime.json` (`$XDG_CONFIG_HOME/mpt/` on Linux if set): `{ node, chosenAt, serviceWrapper? }`, written atomically, unknown keys kept. `configuredNode()` applies `--node` > `MPT_NODE` > file. The service wrapper (`serviceWrapper`): `extractWrapFlags` (install's `--wrap`/`--no-wrap`), `chooseServiceWrapper` (`--no-wrap` > `--wrap` > `MPT_SERVICE_WRAPPER` > file, validated by `checkServiceWrapper`: an absolute executable file), `saveServiceWrapper`. `checkNode()` validates (exists, executable, `<node> -p process.versions.node` meets package.json `engines`), never resolving symlinks — `/opt/homebrew/bin/node` must survive `brew upgrade`. `pinnedNodeManager`/`pinnedNodeWarning` flag version-pinned paths (nvm, fnm, volta, asdf, mise, Homebrew Cellar) and `stableNodeAlternative`/`suggestedNode` find a stable one. Used by the CLI and by `daemon/self.ts`.

### ui/src/

**Wire types come from `shared/`.** The UI imports the daemon's own types — `import type
{ WorkDefView } from "@shared/protocol"` — through the `@shared/*` alias to `../shared`
(`ui/tsconfig.app.json`, `ui/vite.config.ts`; the root `tsconfig.json` maps it too,
so the tests that import `ui/src/lib/` type-check). Type-only imports are erased, so no
daemon code reaches the bundle. The few pure runtime values it shares (`FEATURE_NAMES`,
`PERSONA_KINDS`, `THOUGHT_COLORS`, `slugifyPersonaId`, `REDACTED_SETTING`,
`isPlainObject`) are imported by relative path (`../../../shared/types.ts`) instead,
since the tests run those `lib/` modules under Node, which can't resolve the alias; only
`shared/types.ts`, `shared/protocol.ts`, `shared/agent-protocol.ts` (which the first two
import) and `shared/util.ts` may be imported, and they stay free of `node:` imports. When the UI needs a shape the daemon sends but
`shared/protocol.ts` lacks, add it there (and `satisfies` it in the route).

**Accessibility.** The UI targets WCAG 2.2 AA; [ACCESSIBILITY.md](ACCESSIBILITY.md) has the
rules for new UI code and the current status. `ui/eslint.config.js` adds
`eslint-plugin-jsx-a11y`'s recommended rules, all errors (a justified exception is a
`eslint-disable-next-line … -- <reason>` on its line; `ui/package.json` `overrides` lets it use the UI's ESLint
10, past its declared peer range) plus a `no-restricted-syntax` rule that rejects
`<Button size="icon…">` in favor of `IconButton`, and `npm run test:a11y` scans the routes with axe
(see tests/ below). The page-structure pieces both shells share:
- `components/SkipLink.tsx` — "Skip to content", each shell's first element; moves focus to the page's h1 (`hooks/useRouteFocus.ts` `focusPageHeading`). Each shell's one `<main>` is `id="main-content"` (`lib/route-focus.ts` `MAIN_CONTENT_ID`), `tabIndex=-1`.
- `hooks/useDocumentTitle.ts` + `lib/page-title.ts` (tested in `tests/page-structure-ui.test.ts`) — the tab's title, `<Page> · <team> · Pizza Team`: each shell sets it from `pageTitleForPath(pathname)` (top-level pages, the Work and Config tabs, a workflow's or persona's id, the phone's tabs); a detail page — task, story, WorkDef, teammate, a Work Source's tab, the new-WorkDef form — gets null there and sets its own from the loaded item. The team is `/api/status` `teamName`, fetched once per load.
- `hooks/useRouteFocus.ts` + `lib/route-focus.ts` — after a route change, focus moves to the new page's h1 (or `<main>` until it renders, then the h1), unless it's the first render, the same path (a `?tab=`, a selected note), a navigation marked `keepFocusState()` (RouteTabs' links, which re-focus their active tab if the page remounted them), or focus is inside a `data-keep-focus` region (the SideDock).
- `components/ui/confirm-dialog.tsx` — `useConfirm()` → `[dialog, confirm]`: a Base UI AlertDialog that replaces `window.confirm()` everywhere (focus starts on Cancel, returns to the asker; render the element where it's used, so it nests inside another dialog). `hooks/useUnsavedChangesGuard.ts` uses it too and returns its element.
- `lib/motion.ts` — `prefersReducedMotion` / `scrollBehavior` for script-driven scrolling; index.css stills CSS animations and transitions under `prefers-reduced-motion`, and draws the one focus ring (`:focus-visible`, a 2px `--ring` outline, unlayered so `outline-none` can't hide it).
- `components/Announcer.tsx` + `hooks/useAnnounce.ts` — the app-wide screen-reader announcer, mounted once in `main.tsx` (both shells): a polite (`role=status`) and an assertive (`role=alert`) visually hidden live region. `useAnnounce()` → `announce(message, politeness)` (clears the region, then writes the text, so a repeat is spoken again); `useReportActivity()` folds queue / Inbox news into one summary, spoken after a 1.5s settle and at most every 15s. Both are no-ops outside the provider. `components/ui/form-error.tsx` `FormError` is every form's error line: red text plus an assertive announcement when it appears or changes; its `id` is the field's `aria-describedby` (with `aria-invalid`). Save / activate / archive / delete handlers `announce` their result.
- `hooks/useLiveAnnouncements.ts` + `lib/live-announce.ts` (tested in `tests/live-announce-ui.test.ts`) — what changed, announced: `useAnnounceReplies` (new assistant bubbles → "Assistant replied"; needs `useAssistantStream`'s `loaded`), `useAnnounceQueue` (started / at risk, and items that left the queue looked up once by `GET /api/work-items/:id` → finished / failed / canceled), `useAnnounceUnread` (the Inbox's unread count rising), `useAnnounceOffline` (online → offline; needs `useTeamData`'s `loaded`). Each keeps the last answer's snapshot in a ref and diffs against it — the first answer is a baseline, an unchanged poll says nothing. The SideDock (chat, queue, team) and NavBar (unread) call them on the desktop, MobileShell on the phone. The chat transcript (`AssistantChat`) is `role="log"` `aria-live="off"`.
- `lib/contrast.ts` — parses the palette (`oklch()` / hex) and computes WCAG contrast; `tests/contrast-ui.test.ts` holds index.css's text, destructive and ring colors to 4.5:1 / 3:1 in light and dark.

**Shell.** `App.tsx` is the router and the two-region shell (`h-dvh`, so each region
scrolls itself): the `SideDock` (a column on the left or right, or a row across the
bottom) and the center (NavBar + scrollable `<main>`), with aligned `h-14` headers.
The dock is always first in the DOM; CSS `order` places it, so tab order and
landmarks don't move with it. The center is a Tailwind `@container`, so the
nav adapts to the space the dock leaves. `ShellFrame` draws it; with the dock in Full
page it becomes a column (NavBar on top, the dock below, `<main>` `hidden` but
mounted) without changing the element tree. `/assistant` redirects to `/` and opens the
dock's Assistant tab. Before either shell mounts, `App.tsx` routes `/m` and below to
the **phone shell** (`mobile/`, below), and sends a phone (`lib/mobile.ts`
`PHONE_QUERY`) landing on `/` there unless it chose the desktop view
(`shouldRedirectToMobile`, `mpt.mobile.view` in `localStorage`).

**Feature toggles** (see "Feature toggles"). `hooks/useFeatures.ts` holds the resolved
toggles from `/api/status` in one module-level cache (`useSyncExternalStore`; refetched
on `notifyFeaturesChanged()` after a Config save, and every 30s while subscribed);
`null` until loaded, and gated things stay hidden until then. `lib/features.ts` is the
pure, tested half (tests/features-ui.test.ts): the names and defaults (from `shared/types.ts`),
`featureForPath`, `featureForProposalKind`, and `filterByFeatures` (used by
`lib/start-work.ts` and Config's tabs — Workflows carries `feature: "stories"`).
(The assistant's chat or terminal view isn't in it: the dock's size picks that,
`lib/assistant-mode.ts` `assistantView`.)
`lib/work-items.ts` gates the Work sub-tabs the same way (Board/Tasks/Schedule
by their kind; Pending/Archived while any kind is on; an external source's tab while
its `externalSources[].feature` is on — `isExternalSourceOn`) and hides the NavBar's Work
Items item when all three are off. Plugin sources' flags pass through `resolveFeatures`
(`Features` is the built-ins plus any string key); `ExternalSourcePage` shows
`FeatureOffNotice sourceLabel=…` for a switched-off source.
Config's Workflows tab is gated inside `ConfigPage` (it isn't its own route element),
which renders `FeatureOffNotice` there while Stories are off.
`components/FeatureGate.tsx`: `App.tsx` wraps every page of a gated kind in
`FeatureRoute` (or `WorkDefFormRoute` for `/work-defs/new?type=`), which renders
`FeatureOffNotice` ("turned off — enable it in Config") instead of the page;
`/work-defs/:id` isn't wrapped (its kind is known only once loaded), so
`WorkDefDetailPage` shows the notice on the daemon's 403. The triage page disables
Accept/Edit for a proposal of a disabled kind. The phone view has no work-kind entry
points, so it's unaffected.

- `components/NavBar.tsx` — Center-column nav: **Thoughts · Work**, then pause/resume, Usage, Help (a button: opens the dock's Help panel on the page's section, Shift-click → `/help/:topic#anchor`; a plain link to `/help` on the Help itself), Config (lit for every `/config/*` route, Workflows and Personas included), and the theme toggle. The Pizza Team (home) link's icon carries two count badges — `queuedCount` (READY, neutral) and `unreadInboxCount` (unread COMPLETE/FAILED, accent) from one shared `/api/status` poll (10s, also feeding the pause toggle), hidden at zero, capped at 99+ (`lib/inbox.ts` `badgeLabel`); the Inbox fires `lib/inbox.ts` `INBOX_CHANGED_EVENT` after read/unread so they refetch at once. The lit tab comes from `lib/nav-section.ts` `navSectionForPath` (first-segment match): Work for `/work/*` and story/task pages; on `/work-defs/:id` the bar fetches the WorkDef's type (`hooks/useWorkDefType`) to pick the section (Solitary/Scheduled/Board/External → Work, Triage → Thoughts), and `/work-defs/new` uses `?type=`. The same module gives the WorkDef pages' Back fallback (`workDefHomePath` — the type's Work sub-tab) and `BackButton`'s in-app-history test (`canGoBackInApp`, from the router's `history.state.idx`).
- `components/RouteTabs.tsx` — Route-driven segmented tabs, used by RootPage (Queue/Inbox), `WorkItemsTabs.tsx` (Board/Tasks/Schedule/Pending/Archived), and ConfigPage (General/Teammates/Sources/Workflows/Personas/Triage/Theme, from `lib/config-tabs.ts`).
- `components/TabbedPageLayout.tsx` — The shared frame for the Work and Configuration surfaces: title + tab bar pinned upper-left with fixed `p-6` padding, the tab's body below (left-aligned; it may cap its own width, e.g. `max-w-3xl`, while the Board stays full width). Each tab used to set its own centered container, so the header jumped between tabs. Work tabs use it through `WorkItemsLayout` (in `WorkItemsTabs.tsx`, titled "Work"); ConfigPage wraps every tab, including the embedded Workflows/workflow detail/Personas pages. The same file exports `DetailPageLayout` (and `DetailPageMessage` for not-found states) for detail pages with a richer header row above a `DetailTabBar` — WorkDefDetailPage and TaskDetailPage: the header's width is a page-level constant (`max-w-6xl` for a triage-mode mirror, else `max-w-3xl`) and only the tab body sets a per-tab width (Triage two-column `max-w-6xl`, Details/Thread `max-w-3xl`), so the title and tabs don't shift between tabs. Guarded by `tests/tabbed-layout.test.ts`.
- `components/dock/SideDock.tsx` — The dock: header row (`NewWorkMenu` `+` → `lib/start-work.ts` destinations; `queue/QueueSummary.tsx` counts + hover preview; collapse), tab row (Assistant with presence dot + unread badge; Team with online count + amber dot; Help; the active tab's actions — Help's is a close ✕), the Assistant and Team bodies kept mounted (Help's `components/help/HelpPanel` mounts only while shown), drag-resize (300–560px, on the inner edge), collapsed icon rail, floating panel below `lg`; the header's **Dock position** menu (desktop: Left / Right / Bottom, a radio menu) and **Full page** / **Restore the dock** toggle (desktop). Full page is the expanded column's element with other classes (no width, no resize handle): `App.tsx` `ShellFrame` turns the shell into a column (the center, just the NavBar, drawn first with `order-first`; DOM order unchanged), sets `hidden` on `<main>` (mounted, so page state survives), and its skip link first restores the dock (`flushSync`) so the heading can take focus. Esc doesn't leave it (at Full page the assistant is its Pi terminal, where Esc aborts the agent — docs/DESIGN.md); `SideDockProvider` leaves it on any pathname change, during render, so `<main>` is visible before `useRouteFocus` runs. On the Right the column/rail take `order-last border-l` (still first in the DOM) and the rail's tooltips open left. At the Bottom `ShellFrame` stacks the shell (`flex-col`, the center `order-first min-h-0 flex-1`) and the dock is `order-last border-t`: expanded, a full-width panel with a height resized by its top edge (`useDockHeight`; 200px to 70% of the window, `mpt.sideDock.height`, CSS `max-height` caps a stored height in a shorter window) and `AssistantPane readable` (the chat's rows `max-w-3xl`, centered); collapsed, an `h-14` bar with the rail's items in a row (`overflow-x-auto`), tooltips opening up. Full page at the Bottom is the same Full page. Owns `useAssistantStream`, `useTeamData`, and `useQueue` so badges stay live. `SideDockProvider.tsx` + `hooks/useSideDock.ts` hold `position` (`left`/`right`/`bottom`; `mpt.sideDock.position`), `mode` (`collapsed`/`expanded`/`full`; `mpt.sideDock.mode`, seeded from the old `mpt.assistantDock.open` flag; `open`/`setOpen`/`toggle` are views of it) and the tab (`mpt.sideDock.tab`; may be `help`) in `localStorage` — with the side column's width (`mpt.assistantDock.width`, its pre-positions key, shared by Left and Right) and the bottom panel's height (`mpt.sideDock.height`), the dock's five per-browser keys, never team config; the pure rules — stored values, width and height clamping (`clampDockHeight`, `dockHeightFromPointer`, `isHorizontalDock`), the resize drag per side, which edge faces the center, Full page's transitions (`toggleFullPage`, `dockFillsCenter`, `dockModeAfterNavigate`) — are `lib/dock-layout.ts` (tested in `tests/dock-layout-ui.test.ts`), and the Help: `pageHelp` (`lib/help.ts` `helpForPath` for the route, with `hooks/useWorkDefType` for a WorkDef), `help` (a section picked by a link in the panel, for the page it was picked on, else `pageHelp`), `openHelp(target?)` (remembers the tab, mode and focused element, then asks the panel to take focus — `takeHelpFocus` / `helpFocusRequest`), `closeHelp()` (restores all three), `toggleHelp()`, and the document-level `?` shortcut. `focusChat()` opens the Assistant tab and focuses its message box (an empty screen's **Ask the assistant**, via `hooks/useStartChat` — which on the phone switches to the Chat tab instead; the chat body is found by `AssistantPane`'s `data-chat-pane` mark).
- `components/assistant/*` — `StartAssistant` (the shared **Start the assistant** button, wherever the UI would otherwise send the user to run `mpt assistant`: the Welcome checklist's first step, `TeamEmpty`, `TeamSizeDialog`'s no-leader warning, `AssistantPane`'s no-leader notice. `POST /api/assistant/start`; busy and then "Starting…" — disabled but focusable — until the host's presence data flips and it stops rendering it; a refusal's reason + fix inline via `FormError`; `/health`'s `assistantStartable` false → the reason and fix instead of the button; an "Or from a terminal" disclosure with `LEADER_COMMAND` + copy; removed with focus inside, it moves focus to the nearest heading still on screen. Rules pure in `lib/start-assistant.ts` — `startAvailability`, `startOutcome` — tested in tests/start-assistant-ui.test.ts), `AssistantPane` (the dock's and phone's Assistant body: `AssistantChat` docked, or at Full page (SideDock passes `fullPage` = `dockFillsCenter`; the phone never does) `AssistantTerminal` — `useTranscriptStream` + `AgentTerminal` pointed at the leader, composer always open; choice in `lib/assistant-mode.ts` `assistantView(fullPage, viewingId)`, history sessions always as chat; tests/assistant-mode-ui.test.ts; the two composers share one unsent draft — `lib/assistant-draft.ts` `assistantDraft` (a module-level store, `placeCursorAtEnd` on mount), read via `hooks/useAssistantDraft.ts`, passed to `PairComposer` as `draft` through `AgentTerminal`, which keys the composer by agent + source (`pairComposerKey`; `composerSource` picks draft-or-local), tests/assistant-draft-ui.test.ts; with the stream up but no `chatAgent`, a no-leader notice on top of either view — messages queue — with `StartAssistant`), `AssistantChat` (presentational, so collapsing can't drop the SSE connection), `MessageBubble`, `BubbleDialog`, `ThinkingBubble` → `ThoughtsPanel`, `Composer` (never locks; quoted replies), `QuotedMessage`, `SessionMenu` (each session's persona, linked; "deleted" once gone), `PersonaChips` (Default = `builtin:assistant`, the `assistant`-hinted personas plus the active one as chips, **Other…** for the rest, an edit/view link; shown once there's a choice — a hinted persona or a non-default selection — and switched with `PUT /api/assistant/persona`). `hooks/useAssistantStream.ts` owns the SSE subscription plus a 15s reconcile poll; `hooks/useMediaQuery.ts` picks docked vs floating. On a touch screen (`(pointer: coarse)`) the composer's Enter is a newline and bubble actions show without hover.
- `components/team/TeamPanel.tsx`, `TeamParts.tsx`, `UnmanagedWindows.tsx`, `FailoverBanner.tsx` — The Team tab: the model-failover banner while one is active (`GET /api/failover`; `lib/models.ts` `failoverBanner` → one line, linked to `/config/models`, with the longer `failoverSummary` as its tooltip; **End now** → `POST /api/failover/end`; `compact` is the phone's one-line notice; DESIGN.md "Model Failover"), nothing on the rows; teammate rows (never the leader) linking to `/teammates/:id`, pending and failed spawns, the version-skew banner (`SkewNotice`; `lib/team.ts` `harnessSkew` tells the direction by semver and gives each agent a `SkewFix`, `skewBanner` the title, the **Restart** — a `reload-extension` for only the agents behind the daemon that can reload, with a pending state, the result from `restartResultText` and a refetch — and the guidance: restart the daemon when an agent is ahead of it, restart by hand an agent that can't reload; the phone shows `mobileSkewText`; DESIGN.md "One Protocol, One Version"), unmanaged windows (only when the pool's `unmanagedWindows` is non-empty: label, what's running, a confirmed **Close** → `POST /api/unmanaged-windows/close`), offline members. Status is `StatusIcon`'s shape (person pairing · bot waiting · spinning loader working · amber ⚠ stalled · cloud-off lost contact; named by `lib/team.ts` `statusText` — "Stalled 13h — bash: node --test …" while `/api/agents` `stalled` is set, from `lib/stall.ts`; no row controls for it), `ModelName` the model, `SessionStats` context fill and session cost, and a `PersonaChip` the in-flight persona (`/api/agents` `persona`); both are reused by the rail avatars and the teammate page header. `lib/team.ts` holds types, `roleOf`, `viewPath`, `harnessSkew` / `skewBanner`, and the wording rules (`statusLabel`, `statusText`, `formatContext`, `formatTokens`, `formatCost`, `modelTitle`). With nobody online (and no spawn pending) both the tab and the phone's Team show `TeamEmpty.tsx`: what teammates and the leader are, **Spawn a teammate** (opens the dock's Spawn dialog; disabled with the reason when `lib/empty-states.ts` `spawnState` — from `/health`'s `spawning` / `notReady` — says the daemon can't realize it; not on the phone), and, while no leader is connected, **Start the assistant** (`components/assistant/StartAssistant`), placed first.
- `components/personas/*` — the persona UI (docs/DESIGN.md "Personas"): `PersonaPicker` (a `<select>` over the library, the `kind`-hinted personas first — `pickerGroups` — with an edit/view link and a flagged "missing" option for an id that no longer resolves; used by workflow states, Triage, the Assistant, the Solitary/Scheduled create form and Details tab, Sources, and a mirror's override), `PersonaChip` (the in-flight snapshot — `WorkItem.persona` — linked to `/config/personas/:id`, or "(deleted)" and unlinked; Team rows, Queue rows, the teammate page header, `RunHistory`), `PersonaEditor` (a team persona's form: title, id, description, tags, `kinds`, the harness settings — tools allow/deny, skills, model, requires.mcp, comma-separated — and body; shows the daemon's lint errors/warnings — formerly the per-state editor), `WorkDefPersona` (the Details tab's Persona row: a Solitary/Scheduled def's `persona` via `PUT /api/work-defs/:id`, a mirror's override via `PUT /api/work-defs/:id/persona`, read-only notes for Board and Triage). `hooks/usePersonas.ts` is one shared, module-cached `GET /api/personas` (`notifyPersonasChanged` after edits). The pure rules — routes (`personaPath`, `personaIdFromConfigPath`), origin labels, list filter/tags, picker grouping, `missingSelection`, "Used by" labels/links, delete protection, the chip (`personaChip`), `effectiveSourcePersonas`, the settings' rows and save fields (`personaSettingsRows`, `settingsDraftOf`, `settingsRequestOf` — only changed fields, blank → null) — are `lib/personas.ts`, tested in `tests/personas-ui.test.ts`.
- `components/RunThread.tsx` — The Thread tab shared by `TaskDetailPage` and `WorkDefDetailPage`: comments newest first (`commentToneClass` tint), **Attach** stages files in the composer (unsent chips, removable) and **Post** uploads them (`POST /api/work-defs/:id/attachments`; the body — every file's bytes base64-encoded, whatever its MIME type, since a `file.text()` read replaced invalid UTF-8 with U+FFFD and corrupted .docx/.pdf/.zip uploads — is `lib/attachment-upload.ts`, tested in `tests/attachment-upload.test.ts`) and then posts the comment (`POST …/comment`) with them as its `attachments` — the thread shows only files a comment names, so uploading on pick left files no comment showed. A failed upload or post shows under the composer (`FormError`), keeps the draft, and deletes the files already uploaded for it; attachment badges open the `FileViewer`. `tests/e2e/thread-attachments.test.ts` drives it in Chromium on a pending task. The page fetches the comments (its tab bar shows the count) and keeps the component mounted on every tab (`visible`), so a draft survives a tab switch; `external` turns on the mirrored-thread rules (`newestFirst`, source · channel badges).
- `components/RunHistory.tsx` — A WorkDef's last 10 runs (`GET /api/work-items?workDefId=`): state, time, attempt, teammate, and each run's `PersonaChip`. On the WorkDef and board-task Details tabs.
- `components/TeamSizeDialog.tsx` — Declared team size over `/api/teammate-pool` (online/starting counts, default indicator, **Use default**, no-leader and can't-spawn warnings).
- `components/SpawnDialog.tsx` — Spawn one teammate in a chosen directory (a `spawn` directive with `cwd`).

**Pages.**

- `pages/RootPage.tsx` — Home: the Welcome checklist (`components/onboarding/WelcomeCard`, below) above the tabs, then the tabs: **Queue** (`/queue`, `QueuePage.tsx`: At risk → Waiting → Working, with stall banner — the list is `QueueList`, fed by its host, so the phone view reuses it (`desktopLinks={false}` drops the create-form link from its empty state); `hooks/useQueue.ts`, `lib/queue.ts`) and **Inbox** (`/`, `InboxPage.tsx`: the model-failover notes first — `components/inbox/FailoverNotes.tsx`, one per episode from `GET /api/failover/notes`, Mark read/unread, shared with `mobile/MobileInbox` —, and the stalled-teammate notes — `components/inbox/StallNotes.tsx`, one per stall episode from `GET /api/stalls/notes`, linking the teammate (`teammatePath`, the phone's own on `/m`) and the work item, Mark read/unread —, then paginated terminal WorkItems, unread by default, each deep-linked to its WorkDef's Thread tab — board tasks via `/task/:storyId/:id`, standalone via `/work-defs/:id`; `lib/work-item-link.ts`; `InboxEmpty` is its two empty states, Inbox zero and nothing-finished-yet, shared with `mobile/MobileInbox`).
- **Work** (`/work/*`, `lib/work-items.ts`, tested in `tests/work-items-ui.test.ts`) — one surface with route-driven sub-tabs (`components/WorkItemsTabs.tsx`): **Board** `/work/board`, **Tasks** `/work/tasks`, **Schedule** `/work/schedule`, **Pending** `/work/pending`, **Archived** `/work/archived`; `/work` lands on the first enabled tab (`defaultWorkItemsPath`). Each registered external Work Source adds a read-only tab, `/work/source/:sourceId` (`workItemsTabLinks`, between Schedule and Pending; none when `/api/status` `externalSources` is empty — `hooks/useFeatures.ts useExternalSources`), rendered by `pages/ExternalSourcePage.tsx`: its mirrored defs (title, Open in <source>, revision, latest WorkItem state, run count; **Show archived**, **Sync now**), helpers in `lib/external-sources.ts` (tested in `tests/external-sources-ui.test.ts`). A mirror's Thread sorts by each comment's time (`newestFirst`) and badges comments pulled from the source with source · channel (`externalCommentLabel`; tested in `tests/external-comments.test.ts`). A mirrored def opens on the ordinary `WorkDefDetailPage` with `WorkDefDefinition readOnlyNote` (no Edit/Delete), an Open in <source> link, and Back to its source's tab. Board, Tasks, and Schedule list **active** work only; pending and archived work of every kind lives on the last two tabs.
- `pages/BoardPage.tsx` — Work → Board. Story swimlanes (`board/StorySwimlane.tsx`) of task cards (`board/TaskCard.tsx`: title, assignee, cost, WorkItem chip — or, for a poll-state task between checks, `board/PollStatusBadge.tsx` from `lib/poll-status.ts` `pollChip`: "Waiting · next check 14:45" with "check N", "Held · team not ready" with the probe's reason, "Needs attention: polling timed out"; tested in tests/poll-status-ui.test.ts —, `details →`; the story page's task rows show the same badge). Drag-to-move posts `/api/tasks/:id/move`; the drag MIME type (`board/task-drag.ts`) carries the story id so lanes only accept their own tasks. The board body (`StoryBoard`) lists active stories only; each lane has ⌛ **Make pending** via `POST /api/stories/:id/pending` (activate it again from the Pending tab), plus a `pending` badge. Todo/done bucket columns can be hidden per story (`localStorage`). Lanes collapse to their header row via a chevron, with **Expand all / Collapse all** in the toolbar; that state is lifted into the page (`hooks/useStoryCollapse.ts`) so bulk changes reach every lane, and persisted per story by `lib/storyCollapse.ts` (tested in `tests/story-collapse.test.ts`).
- `pages/LifecyclePage.tsx` (`state="pending"|"archived"`) — Work → Pending / Archived, each **one mixed list** of stories, Solitary tasks, and scheduled jobs; rows, kind chips, search, and newest-first order come from the pure `lib/lifecycle-list.ts` (tested in `tests/lifecycle-list.test.ts`). Composed client-side from the existing endpoints — Pending: `/api/stories` (pending), `/api/work-defs` (pending Solitary; Scheduled jobs whose definition or Schedule is pending, `isActiveScheduledJob`), `/api/schedules`; Archived: `/api/archived`, `/api/work-defs?status=archived` — rather than a new aggregate route, since the lists are small. A switched-off kind isn't fetched (`useApi(null)`) and its chip is hidden. Pending rows: **Activate** (`/api/stories/:id/activate`; a WorkDef's `/activate` while its definition is pending, else `/api/schedules/:id/activate`) and **Archive**. Archived rows: **Restore** / **Delete** for WorkDefs; stories have no unarchive route, so their row expands to the synopsis. Board tasks aren't separate rows (a pending one holds its place in its story's swimlane). Timestamps: `archivedAt` for stories, otherwise a WorkDef's `lastRunAt` or its Schedule's `lastEnqueuedAt` — the API has no "became pending" time.
- `pages/WorkflowsPage.tsx`, `pages/WorkflowDetailPage.tsx` — Config's **Workflows** tab (`/config/workflows`, `/config/workflows/:name`): list/create workflows and edit states (saved through `PUT /api/config`), delete one (`DELETE /api/workflows/:name`: disabled for the default/last workflow, a confirm counting the done stories that fall back — `lib/workflows.ts` —, the 409 reason shown), set the default, and pick each teammate state's persona (**State Personas**: a `PersonaPicker` per teammate state, saved at once with `PUT /api/workflows/:name/states/:state`). Edit States gives each teammate state a completion control — Single run vs Poll until complete, with interval, time limit and on-timeout for Poll (`lib/workflow-poll.ts`, validated with shared/poll-config.ts before Save; tested in tests/workflow-poll-ui.test.ts) — and poll states carry a "poll" badge in the pipeline and the list (`WorkflowSummary.pollStates`).
- `pages/NewStoryPage.tsx`, `pages/StoryDetailPage.tsx`, `pages/NewTaskPage.tsx` — Story creation (workflow, directory, inline tasks; **Save tasks as pending**), story editing (title, description, directory, task order, archive, delete; a header **Make pending** / **Activate** toggle that applies at once), and task creation in a story (**Save as pending**). The pending buttons are a second submit button; the handler reads `SubmitEvent.submitter`.
- `components/WorkDefDefinition.tsx` — The Details tab's definition section shared by both WorkDef pages: read-only when active (with the "comment + re-run" hint), and while pending a banner with **Edit** (the form, `PUT /api/work-defs/:id`) and **Activate** (`POST …/activate`). Below it, always, `personas/WorkDefPersona` — a persona isn't part of the locked definition, so it stays changeable once active. Also `PendingBadge`, used on headers, list rows, and board cards (`board/TaskCard.tsx`).
- `pages/TaskDetailPage.tsx` — A board task (a WorkDef with a story parent): **Details** / **Thread** tabs (`ui/detail-tabs.tsx`, `?tab=`), the definition via `WorkDefDefinition`, plus breadcrumb, workflow status + move, delete (`DELETE /api/tasks/:id`), and in a poll state its poll panel: the status (waiting / held / a check running / needs attention with **Mark done**, a move to the next state) and **Check now** (`POST /api/tasks/:id/check-now`; disabled with the reason while a check is in flight, `checkNowBlockedReason`; the 409's reason shown beside it, `checkNowRefusal`).
- `pages/TasksPage.tsx`, `pages/SchedulePage.tsx` — Work → Tasks / Schedule: **active** Solitary and Scheduled WorkDefs (filtered by derived type; Tasks drops pending ones via `lib/pending.ts` `filterByPending`, tested in `tests/pending-ui.test.ts`), with Run / Run now, per-row cost, and Archive (to the Archived tab). Tasks has a per-row run count, the **Never run** filter, and a run-count sort (`lib/run-count.ts`, tested in `tests/run-count.test.ts`). Schedule joins `/api/schedules` for cron and shows the run count and last run (falling back to the Schedule's `lastEnqueuedAt`); a job whose definition *or* Schedule is pending is on the Pending tab instead; each row's **Make pending** pauses its Schedule (`WorkDefDetailPage` has a Make pending / Activate toggle in its header). `WorkDefDetailPage` and `TaskDetailPage` show the count as a header badge.
- `pages/NewWorkDefPage.tsx` — Shared create form (`/work-defs/new?type=Solitary|Scheduled`; any other type, incl. the retired `Template`, is Solitary): cron presets and auto-created Schedule for Scheduled, "enqueue now" for Solitary. Acceptance criteria use `ui/acceptance-criteria-editor.tsx` (RFC 2119 scoring).
- `pages/WorkDefDetailPage.tsx` — Standalone WorkDef page with Details (`WorkDefDefinition`, plus a separately saved cron for Scheduled) / Thread tabs and Run now (disabled while pending). A triage-mode mirror adds a leading, default **Triage** tab (`?tab=triage`; `components/triage/MirrorTriagePanel.tsx`) and its Run is **Triage now** (disabled while a run is in flight or it's archived — `lib/triage.ts mirrorTriageNowBlocked`).
- `pages/NewWorkDefPage.tsx` also offers **Save as pending**.
- `pages/PersonasPage.tsx` — Config's **Personas** tab (`/config/personas`, one persona at `/config/personas/:id` — `App.tsx` routes `/config/personas/*`, since a package id contains `/`): the library list (search, tag chips, origin badge, kind hints, **New persona** inline → its page), and a persona's page (body, its harness settings, **Used by** from `GET /api/personas/:id` `usedBy`, each linked to where it's set; a team persona's **Edit** / **Duplicate** / **Delete** — off while in use, and a 409's `usedBy` is shown; **Duplicate to edit** for built-in and package personas). Replaces the context library's `ContextPage`.
- `pages/TriagePage.tsx` — A note's triage page (`/thoughts/:id/triage`): where a note becomes work — the note, the latest analysis, Accept / Edit / Reject per proposal, earlier rounds, Triage now. See "Thoughts" above.
- `components/triage/TriageAnalysis.tsx` — The analysis half of every triage view (`LatestAnalysis`: latest analysis, pending proposals with Accept / Edit / Reject, decisions; `EarlierAnalyses`), shared by `TriagePage` and `MirrorTriagePanel`; its decision state is `hooks/useProposalDecisions.ts` (the caller supplies the accept/reject URL).
- `components/triage/MirrorTriagePanel.tsx` — A triage-mode external item's Triage tab: the item read-only with Open in <source>, beside `LatestAnalysis`, then `EarlierAnalyses`; decisions go to `/api/work-defs/:id/triage/proposals/:pid/…`.
- `pages/ThoughtsPage.tsx` — Thoughts: owns the notes, groups, and every mutation, and switches between two views (**Canvas | List**, `mpt.thoughts.view` in `localStorage`), carrying the selection across. Both sit under one shared toolbar row the page renders — **+ Note** first, then the view's own tools (canvas: Group, Tidy, Select, Map; list: Folder), and at the right zoom (canvas only), Archived, and the switch — so the fixed controls never move when you change view. The **canvas** is this page: pan/zoom (`lib/wheelGesture.ts`), drag/multi-select/marquee, keyboard shortcuts, minimap + group chips, uniform cards, group plates, drag-and-drop membership, Tidy, archived drawer; geometry in `lib/thoughtGeometry.ts`, layout math (Tidy, the new-group wrap, marquee hits, button zoom, plate-opacity cycle, the minimap's frame) in `lib/thoughtLayout.ts` (tested in `tests/thought-layout.test.ts`), colors in `lib/thoughtColors.ts`, checklist toggling in `lib/taskMarkers.ts`. The page keeps the data, mutations, selection, `?note=` and shortcuts; the camera (pan/zoom, viewport size, wheel) is `hooks/useCanvasView.ts`, the pointer gestures (pan, marquee, note drag + drop-to-group, plate move/resize, each persisted on pointer-up) `hooks/useCanvasGestures.ts`, and the pieces it renders are `thoughts/ThoughtsToolbar.tsx` (the shared row; `thoughts/ViewSwitch.tsx` is its Canvas | List switch), `thoughts/GroupPlate.tsx`, `thoughts/CanvasNote.tsx`, `thoughts/Minimap.tsx` (minimap + group chips), and `thoughts/ArchivedDrawer.tsx`. The **list** is `thoughts/ThoughtsList.tsx`: folders (groups, alphabetical, collapsible — `mpt.thoughts.collapsedFolders`) then ungrouped notes, search, ↑/↓, drag a row onto a folder to file it, and the selected note in a pane. Its rules (titles/snippets, ordering, search, keyboard order, and where a note lands on the canvas when the list files it — `placeForGroupChange`, `slotInPlate`, `slotBelowAll`) are pure in `lib/thoughtList.ts`. Both views edit through `thoughts/NoteEditor.tsx`: framed by `thoughts/NoteDialog.tsx` on the canvas (saves on close) and inline in the list (autosaves). `thoughts/CopyId.tsx` is the copy-id chip.
- `pages/UsagePage.tsx` — Tiles, a 53-week contribution grid, the split by kind, and a collapsed glossary. Token figures exclude cache reads unless "Include cached" is on (localStorage `mpt.usage.includeCached`); pure helpers (`tokensOf`, `metricOf`, `peakDay`, grid math, the grid's keyboard cursor `moveGridCursor`) in `lib/usage.ts`. The grid is one ARIA `grid` tab stop (`aria-activedescendant`; arrows move, Enter lists the day's runs), so its 10px cells aren't separate 24px targets.
- `pages/TeammatePage.tsx` — A teammate's live transcript with Pair and Resume / Complete / Fail. Its header's model chip is `components/team/ModelChip.tsx` (DESIGN.md "Choosing a Model"): the effective model with a 📌 for a pin and a failover mark (only while the session runs the substitute, `failoverActive(change, currentRef)`), the tooltip saying why; a Base UI menu of the agent's reported models (a radio group, the pin checked), **Clear pin** and **Apply … to all teammates** (`POST /api/agents/model`, after a confirm); read-only for a harness without `set-model` and on the phone (`isMobilePath`). `hooks/useAgentModel.ts` (shared with the Assistant card) polls `GET /api/agents/:id/model` — 1 s while its own ask is pending — posts the pick, announces the done switch and keeps a failure's reason for a `FormError`; the wording is pure in `lib/models.ts` (`modelChipView`, `changeOutcome`, `applyToAllModel`, `currentRef`; tests/model-picker-ui.test.ts, and in a browser tests/e2e/model-picker-ui.test.ts). Not on the Team tab's rows. The body is `transcript/AgentTerminal.tsx` (`transcript/TranscriptView.tsx` + `transcript/PairComposer.tsx`, fed by `hooks/useTranscriptStream.ts`, `lib/transcript-types.ts`), shared with the assistant's terminal view (the dock at Full page) so the two views can't drift; the composer shows only while paired. While the teammate is stalled, `components/team/StallCallout.tsx` sits under the header (DESIGN.md "Stalled Teammates"): `lib/stall.ts` `stallCallout` (how long, the tool and its preview, since when, last progress) on `hooks/useNow.ts`'s clock, **Interrupt** after a confirm (`POST /api/agents/:id/interrupt`; `interruptState` from `AgentView.interruptSupported` / `lastInterrupt`: unsupported → the Pair pointer, sent, failed with the reason), and a pointer to Pair; `readOnly` on the phone. Tested in tests/stall-ui.test.ts.
- `pages/ConfigPage.tsx` — Route-driven tabs; the page owns the tab bar, the draft and the Save bar, and each tab's cards are in `components/config/` (`GeneralTab.tsx` with `WorkItemFeatures.tsx`, `AssistantSettings.tsx`, `FavoriteDirectories.tsx`; `TeammatesTab.tsx`; `ModelsTab.tsx`; `TriageSettings.tsx`; `ThemeTab.tsx`), with the draft's shape, its PUT body (`configBody`), name-noun normalization, the harness picker's options and the Terminal picker's (`TERMINAL_OPTIONS`, `terminalSwitchWarning` — the "applies to new windows only" warning from the draft vs the saved `terminal` and `agentsOnOtherTerminal`) pure in `lib/config-draft.ts` (tested in tests/config-draft.test.ts). Tabs: `lib/config-tabs.ts`, pure and tested in tests/config-tabs.test.ts: `CONFIG_TABS`, `configTabFromPath`, `visibleConfigTabs` — Workflows hidden while Stories are off — `tabSavesConfig`, and `workflowPath`. The config.json draft lives above the tabs, so General/Teammates/Models/Triage edits save together with the one **Save Configuration** button (shown only on those tabs); the save sends the daemon's current `workflows` rather than the draft's, since the Workflows tab saves them separately. **General** (the **Assistant** card's **Persona** picker, applied at once via `PUT /api/assistant/persona` after a confirm, since it starts a new chat, and beside it its **Model** picker — the live leader's reported models via `hooks/useAgentModel.ts`, applied at once as a pin, "Default" clearing it, disabled without a live leader or with a harness that can't switch; the **Work items** feature toggles — a toggle that's on and in use is disabled with `featureUsage`'s "archive or delete … first", the list is built from `featureSources` (`lib/features.ts` `featureToggleRows`) minus external sources (a link to the Sources tab instead), a 409 is shown inline, and `features` is only sent when a toggle changed so an unrelated save doesn't write the block; port, terminal (tmux/herdr select, unset = tmux, with the new-windows-only warning), session name (`tmuxSession`), max/min teammates, default workflow, readiness probe, favorite directories — saved immediately via `/api/directories/favorites`, autosave), **Teammates** (name nouns; the `exclusiveDirectories` "One teammate per directory" checkbox; experimental harnesses + default harness — off resets the default to Pi), **Models** (`/config/models`, `ModelsTab.tsx`: **Default Model** — a `defaultModel` field per harness (`defaultModelHarnesses`: Pi, then configured or live ones) with a datalist of the live agents' models (`lib/models.ts` `modelChoicesByHarness` over `GET /api/agents`) and free text, edited through `setDefaultModel`; **Apply to all teammates now** (`POST /api/agents/model/default`), disabled until the draft's defaults equal the saved ones (`sameDefaultModels`), and offered in a status callout after a save that changed them (ConfigPage's `offerApplyDefault`); **Model Aliases** — the `personaModels` switch and the `modelAliases` rows, harness/alias/model id, edited through `modelAliasRows` / `setModelAlias` / `isValidModelAlias` in `lib/config-draft.ts`, no aliases left = `null` = cleared; **Failover** — the `failover` policy: on/off, the chain (primary first, reorderable, with the live agents' models and the aliases as suggestions), the error kinds, `after`/`windowMinutes`/`revertAfterMinutes`, checked before Save by `failoverForm` / `failoverProblem` / `moveChainEntry` in `lib/config-draft.ts`, and the live state (`GET /api/failover`, `lib/models.ts` `failoverSummary`) with **End failover now**), **Sources** (`/config/sources[/:sourceId]`, `components/sources/SourcesTab.tsx`; pure helpers in `lib/source-settings.ts`, tested in tests/source-settings-ui.test.ts — every plugin/external source from `GET /api/sources` (polled) with its on/off switch, applied at once via `PUT /api/config` naming just that feature (`toggleConfigBody`, from the daemon's current config so other tabs' drafts aren't saved), switching off one with active mirrors opening `components/sources/DisconnectSourceDialog.tsx` (→ `POST /api/sources/:id/disconnect`); status pill (`sourceStatus`), mirror count, packages that failed to load (the same response's `plugins`), an empty state; the selected source's form generated from its `configSchema` (`formFields`; an emptied input unsets the key; a JSON editor when there's no usable schema), env-var fields by name with set/not set (`envVarState`), inline server `fieldErrors` (`fieldErrorsByPath`), **Preview** with the unsaved draft (`POST /api/sources/:id/preview`) and its own **Save** (`PUT /api/sources/:id/config`, showing the re-init result); `hooks/useUnsavedChangesGuard.ts` (with `lib/unsaved-changes.ts`) asks before a link click or reload leaves unsaved settings — a capture-phase click listener, since `<BrowserRouter>` has no blocker; ExternalSourcePage's **Configure** and the "turned off" notice link to `/config/sources/:id`; the selected source's **Personas** section — work and triage `PersonaPicker`s over `PUT /api/sources/:id/persona`, applied at once without a re-init, "Source default (…)" naming the declared one, and `personaError` shown in red, with the list pill reading **Needs a triage persona** when `initError` is the persona problem), **Workflows** and **Personas** (the pages above, embedded; own saves), **Triage** (auto-triage `triage` settings, including the `triage.persona` picker, all with the page's Save), **Theme** (palette; client-side via `lib/theme.ts` and `ThemeToggle.tsx`).
- `pages/HelpPage.tsx` — The user guide, one topic per route: the pages of `docs/guide/*.md`, copied into `src/content/guide/` by the UI's `prebuild` script and bundled with `import.meta.glob` (`?raw`, in `components/help/guideContent.ts`, shared with the dock's Help panel). Getting Started is `/help`, a topic `/help/:topic`, a section `/help/:topic#<anchor>` (the phone view renders the same page at `/m/help[/:topic]`, `root` = `MOBILE_HELP_ROOT`). A sidebar — search, then `<nav aria-label="Guide">` with every topic and the current topic's h2/h3, `aria-current="page"` on the topic and `"location"` on the section — folds into a **Contents** disclosure below the page's own `@3xl` container width (always on the phone; Esc closes it). Search is `lib/guide.ts` over an index built on the first query: ↓ into the results, ↑/↓ through them, Esc clears; "N results for “q”" goes to the polite announcer once typing pauses. A `#anchor` scrolls to and focuses its heading in an animation frame, after the shell's route focus has put focus on the h1 (`hooks/useRouteFocus` `focusTarget`). The URL is canonicalized with `<Navigate replace>`: `/help/getting-started` → `/help`, a file name (`/help/01-tasks-and-runs.md`) → its topic, and an old one-page link `/help#moribund` → the topic that has that heading (`topicForAnchor`); an unknown topic shows "Topic not found". Previous / Next topic links close each page. Headings render at their own level (the page's `#` is its h1) through `components/help/GuideMarkdown` (`MarkdownView` with `headingIds` and a `components` override that routes in-app links through the router). The page sets its own title (`<topic> · Help · …`; `pageTitleForPath` returns null for Help paths).
- `lib/help.ts` (tested in `tests/help-ui.test.ts`) — The Help's URLs: `helpPath(topic, anchor?, root?)` — how the rest of the UI links into the guide — `HELP_TOPICS` / `HelpTopic` (checked against `docs/guide/`), `topicOfFile`, `helpTopicParam`, `resolveTopic` (case- and file-name-forgiving), `anchorOfHash`, `isHelpPath` (the NavBar's Help highlight, the phone shell's Help view). Per-page help: `helpForPath(pathname, { workDefType })` → `{ topic, anchor?, page }`, the section each screen's ? opens (Inbox, Queue, Thoughts, every Work tab, a story / board task / source tab / WorkDef — a Triage WorkDef's is auto triage — the triage page, each Config tab and a workflow's detail, Usage, a teammate, the phone view's tabs; null on the Help and unknown paths; the test checks every section it names is a real heading), `parseHelpHref` (a `/help…` link's topic and anchor — the panel keeps those in itself), and the `?` shortcut's `isHelpShortcut` / `isTypingTarget` (not in text fields, editors, or dialogs).
- `lib/empty-states.ts` (tested in `tests/empty-states-ui.test.ts`) — The lists' empty states (docs/DESIGN.md "An Empty Screen Teaches"): `EMPTY_STATES` (per list — Inbox, Inbox zero, Queue, Board, Tasks, Schedule, Pending, Archived, Thoughts canvas and list, an external source, Team, Usage, Personas, a story's tasks — a short title, one sentence, and a `learnMore: { topic, anchor }`; the test checks each is one sentence, every anchor is a real heading, and every key is rendered as `kind="<key>"`), `emptyStateCopy(key, { label })` (fills a source's name), `NO_MATCHES_TEXT`, `listView({ loaded, total, shown })` → `loading` / `empty` / `no-matches` / `list`, `spawnState(health)` (can the daemon realize a spawn, why not, and a failing readiness probe), `LEADER_COMMAND`. `components/ui/empty-state.tsx` renders them: `EmptyState` (icon, title, sentence, optional `detail`, the actions as children, **Learn more** — the dock's Help panel, or `/help…` / `/m/help…` outside the desktop shell), `NoMatches` ("Nothing matches the filters." + a clear button), `AskAssistantButton`, and `StartWorkActions` (the first switched-on `lib/start-work.ts` kind, then the chat; chat only on the phone). `hooks/useEverFinished.ts` is the Inbox's extra count (any finished work at all?) that tells Inbox zero from nothing-yet.
- `lib/onboarding.ts` (tested in `tests/onboarding-ui.test.ts`) — The Welcome checklist's UI half (docs/DESIGN.md "First run: a checklist, not a tour"; the steps themselves are `GET /api/onboarding`): `WELCOME_STEPS` (per `ONBOARDING_STEP_IDS` step: a short title, one sentence, a `learnMore: { topic, anchor }`; the test checks each is one sentence and every anchor a real heading), `WELCOME_NEXT_READING` (the "You're set" links), `welcomeProgress` (done / total / the next undone step, in the daemon's order), `welcomeMode(res, { sawChecklist, closed })` → `hidden` / `checklist` / `done` ("You're set" when the card was watched to the end or reopened finished), `welcomeNews(prev, next)` (the steps that ticked since the last answer, for the polite announcer; the first answer is a baseline), and `ONBOARDING_CHANGED_EVENT`. `hooks/useOnboarding.ts` polls it (5s while the card shows, 60s otherwise), announces the news, refetches on the event, and has `dismiss` and `reopenWelcome` (`POST /api/onboarding/dismiss` / `reopen`). `components/onboarding/WelcomeCard.tsx` renders it on Home and the phone's Team tab (`phone`): a `<section>` named by its h2, Dismiss, a `progressbar`, and an `<ol>` of steps — state as text (sr-only prefix plus a visible Done / Next), `aria-current="step"` on the next, each with `LearnMore` (exported by `ui/empty-state.tsx`) and, while undone (on the phone, only the next step), its action: **Start the assistant** (`StartAssistant`), Spawn (its own `SpawnDialog`, gated by `spawnState`; not on the phone), **Use a sample task** (an editable inline form → `POST /api/onboarding/sample-task`) / **Write your own**, the Queue (on the phone, focus to its heading, `MOBILE_QUEUE_HEADING_ID`), the Inbox, `AskAssistantButton`, Thoughts. `components/onboarding/ShowWelcomeButton.tsx` is Help's **Show the Welcome checklist** (the dock's Help panel footer, the Help page's sidebar): reopen, then go Home (`/m` on the phone).
- `lib/tour.ts` (tested in `tests/tour-ui.test.ts`) — The optional guided tour (docs/DESIGN.md "First run: a checklist, not a tour"): `TOUR_STEPS` (seven stops in `TOUR_STEP_IDS` order — nav, dock, home, work, thoughts, config, help — each a short title and two sentences), `visibleTourSteps(steps, isShown, { phone })` (the stops whose area is on screen; none on the phone), `tourTargetSelector` (`[data-tour="<id>"]`), `tourPositionLabel` / `tourStepAnnouncement`, `readTourDone` / `markTourDone` (localStorage `mpt.tour.doneAt`), `addDescribedBy` / `removeDescribedBy`. The stops are marked where they render: NavBar (the home link + section links wrapper, Work, Thoughts, Config, Help), SideDock (column, rail, or the floating button below `lg`), RootPage (the Queue/Inbox tabs). `hooks/useTour.ts` is the context (`active`, `doneAt`, `startTour`; null outside a provider). `components/tour/TourProvider.tsx` is mounted in `DesktopShell` (not the phone shell): `startTour` goes Home, then a per-frame check finds the stops on screen (waiting for them to settle, setting state only on change) and draws a pointer-transparent, `aria-hidden` spotlight plus a non-modal Base UI Popover anchored to the area (focus to its Next; Tab out of it goes into the area; Esc — `escape-key` only — ends it; outside presses and focus-out don't), announces each step, and adds the step's text to the area's `aria-describedby`; ending stores `doneAt` and hands focus back. `components/tour/TakeTourButton.tsx` is **Take the tour** (the Welcome card with `onlyIfNew`, the Help panel footer, the Help page's sidebar; renders nothing without the provider).
- `lib/field-help.ts` (tested in `tests/field-help-ui.test.ts`) — The forms' field hints: `FIELD_HELP` (one short sentence per field key — workflow, persona, directory, pending, story task order, cron, acceptance criteria, team size, and the Config / persona-editor / Spawn fields — each with an optional `learnMore: { topic, anchor }` into the guide; the test checks each is one line under 130 characters, every anchor is a real heading, and every key is rendered somewhere), `fieldHelp(key)`, `describedBy(...ids)` (an `aria-describedby` from the ids that apply — an error's, a hint's), and the cron in words: `describeCron` ("Every weekday at 9:00", "Every 15 minutes on weekdays", "On the 1st of every month at 9:00"; null for an invalid cron or a shape it doesn't phrase) and `cronPreview` (that, or what to check). `components/ui/field-hint.tsx` `FieldHint` renders one: the text in a `<span id>` for the field's `aria-describedby`, then **Learn more** — a button that `openHelp`s the dock on the hint's section, a link to `/help/…` outside the desktop shell, none inside a modal (`learnMore={false}`). `components/ui/cron-preview.tsx` `CronPreview` is the schedule forms' reading (New Scheduled Job, a job's Details); the Schedule list's badge uses `describeCron` too. `DirectoryInput` and `PersonaPicker` take a `hintId`, `AcceptanceCriteriaEditor` renders its own hint, and `SegmentedTabs` takes `labelledBy` / `describedBy` (a labelled group of `aria-pressed` buttons — the New Story workflow choice).
- `components/help/` — `guideContent.ts` (the bundled pages via `import.meta.glob` — `topicsFor(root)`, `getSearchIndex()` — and `GuideLinkContext`), `GuideMarkdown.tsx` (the one guide renderer: `variant="page"` headings at their own level with anchors; `"panel"` the section's heading as h2, no ids; links through the router, and inside the panel a plain click on a guide link opens it there), `HelpPanel.tsx` (the dock's Help tab: `lib/guide.ts` `guideSection` of the dock's `help` target, "Open full guide" → `/help/:topic#anchor`, focus to its h2 when opened, Esc closes; a footer with **Show the Welcome checklist** and **Take the tour**), `PageHelpButton.tsx` (a page header's ?, labelled "Help for <page>", `aria-expanded`).
- `lib/guide.ts` (tested in `tests/guide-ui.test.ts`) — Assembles the topics: `guidePages` (reading order: numbered pages, then the glossary), `guideTopics` (topic, title, headings, links retargeted under a root), `pageHeadings` / `HeadingSlugger` / `headingSlug` (GitHub's anchors, `-1` for a repeat — `MarkdownView`'s `headingIds` rehype plugin stamps the same ids), `rewriteGuideLinks` / `guideLinkTarget` (`glossary.md#moribund` → `/help/glossary#moribund`, `../PLUGINS.md` → its GitHub URL), `adjacentTopics`, `topicForAnchor`, `guideSection` (one heading and what's under it, to the next heading at its level — the dock's Help panel; the whole topic for no or an unknown anchor), and search — `buildSearchIndex` (one entry per heading's section, as plain text), `searchGuide` (every word must match; heading hits rank first), `snippet`, `searchAnnouncement`. No search library. The test also checks that every relative link in the guide and docs/PLUGINS.md reaches a real file and heading, and every in-app link a real topic and heading; tests/build-embeds.test.ts checks the prebuild copies the pages. The root `GUIDE.md` is just an index of the pages for GitHub readers.

**Phone view** (`/m`, docs/DESIGN.md "A Phone Is a Peek"). Its own shell, built from
the desktop's parts; no daemon routes of its own.

- `mobile/MobileShell.tsx` — Header (pause state, Help, theme, 🖥 desktop view), a queue summary strip, the active tab, and bottom tabs **Team · Chat · Thoughts · Inbox** with live badges (at-risk / attention dot, unread chat via `lib/unread.ts`, unread Inbox count). Owns `useAssistantStream`, `useTeamData`, `useQueue`, `/api/status`, and the unread Inbox count; keeps all four tabs mounted. Tab from path: `lib/mobile.ts` `mobileTabOf`. The header's ? goes to the phone view's section (`helpForPath` under `MOBILE_HELP_ROOT`); `/m/help[/:topic]` (`lib/help.ts` `isHelpPath`) shows `pages/HelpPage` with the phone root over the (still mounted, hidden) tabs, with no bottom tab current. Safe-area padding (`env(safe-area-inset-*)`, with `viewport-fit=cover` in `index.html`).
- `mobile/MobileTeam.tsx` — The failover notice (`FailoverBanner compact`) while one is active, the Welcome checklist (`WelcomeCard phone`) while the team is new, then Teammates (`TeammateRow` with `href` to `/m/teammates/:id` and no actions; spawn summaries) and the queue (`pages/QueuePage.tsx` `QueueList`). A stalled teammate's row shows the desktop's amber ⚠, read-only. `/m/teammates/:id` renders `TeammatePage` under a back link (its model chip and stall callout read-only; there's no side dock, so its `PageHelpButton` renders nothing).
- `mobile/MobileChat.tsx` — Presence + `SessionMenu` over `AssistantPane` (its `active` prop re-scrolls when the tab is shown).
- `mobile/MobileThoughts.tsx` — The list (`buildThoughtTree`: collapsible folders, search, `TriageBadge`) and `/m/thoughts/:id`: Preview (tappable checklists) / Edit (a textarea, autosaving 600ms after typing and on leave), color, pin, archive, delete. New notes: `POST /api/thoughts` with `nextRotatedColor`, placed by the daemon.
- `mobile/MobileInbox.tsx` — Latest 30 finished items; a row opens in place, marks read, and shows the run's closing comment from `GET /api/work-defs/:id/comments` (`inboxOutcome`, `outcomeBody`), with Open full. Opened rows are retained across polls (`mergeInboxRows`). The failover and stall notes (`components/inbox/FailoverNotes`, `StallNotes`) come first.
- `lib/mobile.ts` — The pure rules: `isMobilePath`, `shouldRedirectToMobile`, the view preference, `mobileTabOf`, `inboxOutcome`, `outcomeBody`, `mergeInboxRows`. `lib/unread.ts` — `countUnread`, shared with the dock.

**Shared UI.** `viewer/FileViewer.tsx` (attachment lightbox) and `viewer/DiffViewer.tsx`
(line-comment review); `components/ui/*` (shadcn primitives plus markdown, title,
directory, and back-button fields; `ui/tooltip.tsx` — the one hint component, on Base
UI's Tooltip: hover *and* focus, Esc, `aria-describedby` via a hidden copy portalled to
`<body>`, one `TooltipProvider` in `main.tsx` — and `ui/icon-button.tsx`'s
`IconButton` / `IconLink`, whose required `label` is both the accessible name and the
tooltip; `title=` is kept only for truncated text — `ui/directory-input.tsx` is the one directory
picker: favorites then recent from `GET /api/directories`, a star per row, ordering in
`lib/directories.ts`, and a window event that keeps every mounted picker in sync); the **big editor** — `ui/full-editor.tsx`
(`useFullEditor` hook + full-screen overlay: preview, submit plumbing; and the
shared pieces `CodeEditorSurface`, `useVimPref` — one vim setting synced live across
editors — `VimSwitch`, `VimStatus`) lazy-loading `ui/code-editor.tsx` (CodeMirror 6
+ `@replit/codemirror-vim`, line numbers; `:w`/`:wq`/`:x`/`:q` routed per editor
view to the host's `EditorCommands`), with its pure rules (vim default, `/editor`
parsing) in `lib/editorPrefs.ts`. Full-screen in `Composer` and `PairComposer`; **inline** as the Edit mode of
`ui/markdown-field.tsx` (grows with its content, `minLines`) and `NoteEditor`, where
`NoteDialog` cancels Esc from inside a vim editor (`[data-vim="on"]`)
(docs/DESIGN.md "The Big Editor"); `hooks/useApi.ts` (fetch + optional polling,
a background refresh: a thin React wrapper over the pure `lib/api-state.ts` —
`apiReducer`, `fetchInto`, `isLoading` — where `loading` is true only until the
current url/deps first answers, never on a poll or a manual `refetch()`; an
answer is structurally shared with the last one (`lib/structural.ts`
`shareStructure`, `jsonEqual`), so an unchanged poll keeps the same state and
`data` reference and re-renders nothing; a failed poll keeps the last good `data`
beside `error`; out-of-order and other-key answers are dropped — tested in
tests/api-state.test.ts); `lib/list-keys.ts` (`uniqueKeys`, `keyLookup`,
`threadEntryKey` — stable keys for id-less polled rows: comments, triage rounds
and decisions, usage runs); `ui/markdown-view.tsx` (module-level `components`
map and plugins, so a re-render never remounts the rendered document — its
`components` override prop must be module-level too; task checkboxes numbered by
a rehype plugin, the toggle passed by context);
`ui/append-only-lines.tsx` (streaming text — live reasoning, tool output — one
span per line, so a chunk rewrites only the last line); and the streams —
`useAssistantStream`'s reconcile, `useTranscriptStream`'s replay/upserts, and
`usePersonas` — structurally share too, with memoized `MessageBubble` and
transcript rows (docs/DESIGN.md "Polling Never Disturbs the Reader");
`lib/assistant-types.ts` (the assistant wire types, re-exported from `shared/protocol.ts`).

### runtime/

Harness-agnostic daemon-protocol code, shared by `agent/`, `cli/` and the Pi extension
(DESIGN.md "Harness Tiers, and Why Not MCP"). No external imports, no relative value
imports except the import-free `../shared/agent-protocol.ts` (by its `.ts` name, so Node
resolves it — the root original here, the generated copy in the extension), and no
mention of Pi (tests/runtime-purity.test.ts). `cli/agent.ts` and `agent/supervisor.ts`
import it from here; `npm run sync-shared` copies each module verbatim under a banner to
`harnesses/pi/src/runtime/` so the extension stays self-contained for `mpt setup`
(`npm run check` and tests/version.test.ts fail on drift, including a copied module
with no root source).

- `client.ts` — DaemonClient: every HTTP call; a 403 `{ feature }` → `DaemonError.feature` + `featureDisabledMessage`
- `transcript.ts` — TranscriptMirror: streams the session while watched, opening each watching period with a capped backfill of the session so far (from a history source the harness sets; the same entry builders as live events)
- `bubbles.ts` — Splits prose into chat bubbles (fence/list aware)
- `pairing.ts` — WebPairing: pause/message/release from the browser
- `usage.ts` — Summarises a run's token usage
- `session-stats.ts` — Model, context fill, session cost (Pi's footer numbers), reported after every turn
- `interrupt.ts` — `InterruptRealizer` (an `interrupt` directive: `offer` reads the activity, marks the run interrupted and aborts it — or fails the directive with the reason: no item, paired, no run; `runSettled` sends the nudge and reports done; each directive realized once, an unreported outcome re-reported on the next offer) and `interruptNudge` (the follow-up: "Your last command (`…`) was interrupted by the user after 13h with no progress. It likely hung. …"); a harness wires abort / send / its run lifecycle (Pi: harnesses/pi/src/index.ts)
- `activity.ts` — `ActivityTracker` (idle / model / tool since when, and `lastProgressAt`, fed the run and tool lifecycle; injectable clock) and `toolPreview` (one identifying input field — command, path, pattern; never contents — through `cleanActivityPreview`): the heartbeat's activity report, for the stall check

### harnesses/pi/

A **pure HTTP client** of the daemon with no server-side code; it owns no state.
Roles are chosen by flag: `--ppt-lead` (leader) or `--ppt-teammate` (teammate; `src/teammate-flag.ts`, the deprecated `--ppt-worker` still accepted with a one-time warning), with
`--ppt-name`, `--ppt-daemon`, and the window's location `--ppt-terminal`, `--ppt-terminal-session`,
`--ppt-terminal-window`, `--ppt-terminal-handle` (`src/terminal.ts`; the older `--ppt-tmux-session`/`--ppt-tmux-window`
still accepted), relayed as metadata via `terminalMetadata` and never interpreted.

```
src/
├── index.ts        — Role detection, flag registration, teammate commands, wiring
├── terminal.ts     — The --ppt-terminal* (and older --ppt-tmux-*) flags and the opaque window metadata they become
├── teammate-flag.ts — The --ppt-teammate flag and its deprecated alias --ppt-worker (one-time warning)
├── leader.ts       — Leader: registration, /ppt-* commands (daemon calls only — it never runs tmux), the chat mirror, the transcript mirror
├── teammate.ts     — TeammateLoop: poll → claim → run the prompt → comment → set state; pairing and fresh sessions
├── chat.ts         — ChatMirror: daemon inbox → Pi (via `onDeliver`: steer, or the message's queue/steer mode), Pi prose → bubbles, terminal input → chat
├── session-transcript.ts — The ONE wiring of a TranscriptMirror to Pi events (`attachTranscriptMirror`) and of a web
│                     message into Pi (`deliverWebMessage`: tagged `web`, queue → followUp / steer mid-run), used by
│                     both the teammate (index.ts) and the leader (leader.ts); also gives the mirror the session's
│                     current branch (`ctx.sessionManager.getBranch()`) for its backfill — tests/session-transcript.test.mjs
├── tools.ts        — LLM tools (role-specific): fail, stories/tasks/schedules (each with an optional `pending`), get/edit/activate a pending task, thoughts, workflows, context, team status, attachments
├── features.ts     — Feature toggles: the leader tools each kind owns, `applyFeatureTools` (keeps a switched-off kind's tools out of `pi.setActiveTools`), `featurePromptNote`
├── wait-tool.ts    — `WAIT_TOOL` / `setWaitToolActive`: `wait_for_next_check` is in the active tool set only while the claim said `completion: "poll"`
├── persona-prompt.ts — The claim's persona as a system-prompt section (`PERSONA_SECTION`, `applyPersonaSection`, `personaSystemPromptText`); the teammate declares `persona-system-prompt` at registration, `TeammateLoop.persona` holds it for the claimed item only, and index.ts's `before_agent_start` sets or removes the section every run (DESIGN.md "The persona in the system prompt")
├── persona-mcp.ts — The persona's `requires.mcp` checked (DESIGN.md "Persona settings"): `knownMcpServers` (Pi's user-level mcp.json, a trusted project's `.pi/mcp.json`, `pi.getMcpServers()` registrations — read-only), `mcpRequirementProblem` (the one thread comment naming missing/disabled servers); wired in index.ts `onPersonaChange` at claim, once per item; never starts a server
├── model-choice.ts — The agent's effective model (DESIGN.md "Choosing a Model"): `availableModels` (`getAvailable()`, ref `provider/id`) + `ModelListReporter` (re-sent on change), `ModelPreferences.resolve` (THE resolution: the claim's `failoverProbe` ?? the failover substitute over (pin ?? persona model ?? team default ?? Pi's default) when that is one of its `replaces`; the pin seeded from the registration's `modelPin`), `SetModelRealizer` (set-model between runs: waits for `agent_settled`, checks, applies, marks done/failed); wired in index.ts (`TeammateLoop.onModelDirective`) and leader.ts (`ChatMirror.onModelDirective`)
├── model-error.ts — `classifyPiModelError`: a failed run's error kind from Pi's formatted provider error (Bedrock's "Throttling error:" / "Service unavailable:" prefixes and SDK exception names, "<provider> API error (<status>)", the stopReason), else the shared `classifyModelError`; sent with the session error and the call's model (DESIGN.md "Model Failover")
├── stats-report.ts — `attachSessionStats`: session stats (model, context, cost) reported on turn/agent end, compaction and `model_select`, by the teammate and the leader alike
├── activity-report.ts — `attachActivity`: an `ActivityTracker` (runtime/activity.ts) fed agent_start/turn_end/tool_execution_start/tool_execution_end/agent_end; its `report()` rides every heartbeat, the teammate's (`TeammateLoop.activityReport`) and the leader's
├── persona-model.ts — The persona's `model` applied (DESIGN.md "Persona settings"): `findModel` (`<provider>/<model>`, or a bare id one provider has), `modelProblem` (known and available — a set-model's check), `PersonaModelSwitch.applyTarget(target)` (the effective model from model-choice.ts, serialized, idempotent per key) and `apply(key, persona)` (`pi.setModel` to the claim's `modelId` once per key — work item / assistant persona — restoring first on a new key) and `restore` (the model before it, at the item's end); a model Pi doesn't know or can't use keeps the current one and is returned as a problem; wired in index.ts (awaited in `TeammateLoop.onPersonaChange` at claim, re-checked in before_agent_start, reported once per item on the thread) and leader.ts (once per persona + model id, a UI warning)
├── persona-scope.ts — The persona's `tools` / `skills` enforced (DESIGN.md "Persona settings"): `MPT_PROTOCOL_TOOLS` (never removed), `PersonaToolScope.applyTools` (active set = allow minus deny, restored when no policy is held), `checkToolCall` (the `tool_call` block, nested codemode calls too), `filterSkills` / `checkSkillCommand` (the skill listing, `/skill:`), `scopeProblems` + `reportScopeOnce` (one thread comment per item for what can't be applied); wired in index.ts (the claim's persona, `TeammateLoop.onPersonaChange`) and leader.ts (the assistant persona, `ChatMirror.personaScope`)
├── permissions.ts  — Autonomous permission handling via @gotgenes/pi-permission-system (optional; warns when absent)
├── runtime/        — GENERATED by `npm run sync-shared`: verbatim copies of the root runtime/ (above); do not edit
└── shared/         — GENERATED by `npm run sync-shared`; do not edit
    ├── types.ts      — constants rendered from shared/types.ts
    └── agent-protocol.ts — a verbatim copy of shared/agent-protocol.ts (PROTOCOL_VERSION, feature toggles, agent reply types)
```

The extension's own detail is in `harnesses/pi/README.md` and `harnesses/pi/docs/`.

### desktop/, scripts/, CI

- `desktop/macos/` — SwiftUI menu-bar app (`Sources/App.swift`, `Sources/DaemonManager.swift`): launches the npm-installed mpt (it bundles none): the saved Node from `~/.config/mpt/runtime.json` (or `MPT_NODE`) running the package entry found from `<dirname(node)>/mpt` → realpath, else from that Node's `npm root -g`; failing that, `mpt` on the login shell's PATH (`$SHELL -lc`, whose PATH it also passes to the daemon). With nothing found the menu says to `npm i -g my-pizza-team` and `mpt setup`. It polls `/health` (including `tmuxSession` and `leaderPresent`), start/stop/restart, open UI in a chosen browser, team-dir picker, reveal in Finder, open in a chosen terminal, and **Launch Leader** via an editable command template (`{session}`/`{dir}`/`{port}`/`{url}`). `Package.swift`; `scripts/package-macos-menubar.sh` builds it universal (arm64 + x86_64) into `desktop/macos/dist/My Pizza Team.app` (not the root `dist/`, which `npm run build` wipes) and injects the bundle's version from `package.json`. No entitlements: the app embeds no JS runtime.
- `desktop/windows/` — `tray.ps1` system-tray app and `My Pizza Team.bat` launcher (see its README). It runs `mpt` from PATH (`mpt.cmd`, npm's shim); it is no longer a release asset.
- `scripts/package-macos-menubar.sh`, `generate-icns.swift`, `publish.sh` (bump version, sync generated copies, tag — the tag triggers the release workflow, which publishes to npm), `sync-version.ts`, `sync-shared.ts`, `ci-annotate.py` (failed tests → GitHub annotations).
- Root `package.json` / `package-lock.json` / `tsconfig.json` — mpt runs on Node.js (>=24) only. `package.json` owns the version and the npm scripts (`dev`, `start`, `mpt`, `check`, `test`, …); in a checkout Node runs the `.ts` sources directly by type stripping. `tsconfig.json` (`npm run typecheck`) checks the daemon/CLI/shared/scripts/tests with `erasableSyntaxOnly`, so the code stays runnable under Node's type stripping (no enums, namespaces, or constructor parameter properties), and as ESM with bundler-style resolution, since `harnesses/pi/` has no package.json `"type"` and `nodenext` would misread it as CommonJS. `harnesses/pi/package.json`'s and the lockfile's versions are `sync-version` copies of `package.json`'s.
- npm packaging — `npm run build` builds the UI (`ui:ci-build`) and compiles `main.ts`, `agent/`, `cli/`, `daemon/`, `runtime/`, `shared/` (and `plugin/`) to JS in `dist/` with `tsconfig.build.json`, then the `.d.ts` files for the `./plugin` export with `tsconfig.plugin-types.json` (declarations for `plugin/index.ts` and the modules its types come from only); Node won't strip types under `node_modules`, so the package must ship JS. `prepack` runs the build. The package's `bin` is `mpt` → `dist/main.js`; `exports` maps `./plugin` to `dist/plugin/index.js` (`types`: `index.d.ts`), and keeps `./package.json` and every other path (`./*`) reachable as before; `files` ships `dist/`, `ui/dist/` (`ui/.npmignore` stops npm applying `ui/.gitignore`, which excludes it), `harnesses/pi/package.json` + `src/` (what `cli/extension.ts` writes out), README and LICENSE. Runtime asset lookups go through `shared/paths.ts`, so the same code works from the checkout and from `<prefix>/lib/node_modules/my-pizza-team/`.
- `.github/workflows/ci.yml` runs every gate on Node 24 (`npm ci`): typecheck + fast tests + generated-files check, e2e (with real tmux), the extension's typecheck + tests, and the UI's `tsc -b` + lint (the axe scan, `npm run test:a11y`, isn't in CI yet: it needs a Playwright Chromium). `release.yml` runs on `v*` tags: checks the tag matches `package.json`, runs `npm run check` + `npm test`, installs the `npm pack` tarball into a scratch prefix and checks `mpt setup --dry-run` finds the bundled Pi extension, then `npm publish --provenance` via npm Trusted Publishing (OIDC, no token; skipped when the version is already on npm); a best-effort job builds, signs and notarizes the menu-bar DMG; the GitHub Release carries generated notes, the npm tarball and the DMG — no binaries or checksums.

### tests/

`npm test` runs `tests/*.test.ts` with `node --test`, one file at a time (daemon, CLI, and pure UI helpers such as
`thought-geometry`, `thought-list`, `mobile`, `acp` (against the fake agent), `usage-grid`, `wheel-gesture`, `harness-skew`) using
`tests/_config.ts`'s `TEST_CONFIG` (autosave off). Suites that need a team get it from
`tests/_team.ts`: `makeTeam(cfg?, opts?)` (a temp team directory with `stories/`, a Store on
a clone of `TEST_CONFIG` + `cfg`, the app, and `cleanup()`; `opts` sets the temp-dir prefix
and hooks that run before the Store opens / before the app is built, e.g. to register a
source; the Store's non-tmux terminal probe answers "usable" and its status probe null, so a
herdr team never probes the host's herdr), `withTeam(cfg, fn)` (the same, always cleaned up), and the `post`/`put`/`del`/`get`
and `jsonInit` JSON request helpers. `tests/_herdr.ts`'s `fakeHerdr()` is a stateful fake
`HerdrExec`/`HerdrLaunch` answering from `tests/fixtures/herdr/` (the recorded responses,
re-labelled), for the herdr backend's unit tests. Suites that reopen a team directory or need a
different layout (schema and pre-0.36.0 layout checks, plugin package roots) still build their own. `tests/e2e/` holds the slow suites
on the `_sandbox.ts` harness: CLI lifecycle, tmux lifecycle, git sync, readiness
probe, the herdr contract (`herdr-contract.test.ts` on its own isolated herdr server, `_herdr.ts`; checks each response against `tests/fixtures/herdr/` — [herdr.md](herdr.md)), the herdr backend (`herdr-backend.test.ts`: a daemon with `terminal: "herdr"` and `herdrSession` = the sandbox's session spawns, focuses and dismisses a teammate; the backend's idempotency and restart revival on a real server), the assistant under herdr (`herdr-assistant.test.ts`: `POST /api/assistant/start` twice, `/health` `terminalStatus` and `mpt doctor`; `mpt assistant --no-attach`, inside tmux, inside the team's herdr and another herdr's pane; a real herdr client attached from a private tmux window), entry points (every way of starting the daemon gets the same daemon), and `agent` (`mpt agent` end to end against `tests/fixtures/fake-acp-agent.ts`: the gate, completion, fresh sessions, permissions, usage, `mpt agent fail`, a crash), and `pi-scripted` (a real Pi with the real extension, on no model: the daemon starts the leader and a teammate from `harnesses.pi` templates built by `tests/e2e/_pi.ts`, which load `tests/fixtures/pi-scripted-provider.ts` — the `mpt-mock/scripted` model answers each turn from a JSON script keyed by role and matched on the latest prompt or tool result, reports fake usage and cost, and logs every request it gets; the leader answers a chat message, a teammate claims a board task, calls `upload_attachment`, and the task advances; usage lands on the ledger; the work prompt carries the state framing and persona; `tests/fixtures/pi-ai.d.ts` declares the slice of `@earendil-works/pi-ai` it uses, since the root doesn't depend on Pi; it runs harnesses/pi's dev-dependency Pi, so it skips when that isn't installed), and the demo-team suites ported from mpt-demo-team's `run-e2e.sh` (now a thin wrapper that runs `npm test && npm run test:e2e` here), on a sandboxed copy of `tests/fixtures/demo/` (the demo team, its pre-0.36.0 variant, the tracker file and both plugin packages; `tests/e2e/_demo.ts` lays it out and wraps the API): `legacy-layout` (the daemon refuses the old layout and writes nothing), `pending-workdefs` (the team loads; pending → activate → locked), `demo-tracker` (mirror, enqueue and write-back; the triage-mode issue; settings, preview, save, switch-off, disconnect and restore from Config → Sources), `personas` (library, packages, Used by, each tracker item's persona chain), `assistant-start` and `team-flow` (under tmux and, where installed, herdr: the Start button, idempotent, the scripted leader registers; a spawned scripted teammate shows its in-flight persona at a gate, then works the story's three tasks and DEMO-1/2 and triages DEMO-3), and `poll-flow` (the demo's `release-signoff` story on the `approval-poll` workflow, a poll state whose scripted `approval-watcher` waits until `approved.txt` exists: a check waits; readiness forced not-ready via `POST /api/readiness` refuses Check now and holds the due check; recovery runs exactly one check; the signal file plus Check now finishes the task — about two minutes, since a check must fall due for real; it also checks the `cr-review` example workflow loads with its poll state). `npm run test:all` runs `npm test` and `npm run test:e2e`. Guard tests worth knowing: `version.test.ts` (extension version in step),
`protocol-version.test.ts`, `schema-migrate.test.ts` (the SQLite migrations: a 0.36.0 database reaches the fresh schema, older shapes are refused untouched, the latest version is untouched), `layout-check.test.ts` (each pre-0.36.0 format is found, a current team and nested backlog/archived leftovers aren't; createApp and the daemon refuse), `http.test.ts` (malformed JSON → 400 on every route, a throw → JSON 500), `runtime-purity.test.ts`, `build-embeds.test.ts`,
`doctor-coherence.test.ts`, `user-visible-naming-ui.test.ts` (no UI prose says "leader": it parses ui/src with the TypeScript compiler and checks string literals, template chunks and JSX text, sparing whitespace-free ids and the internal names users may see — DESIGN.md "One Agent to Talk To"). Assertions come from `tests/_assert.ts` (the `@std/assert`
names the suites were written with, on `node:assert/strict`; `assertEquals` treats
`node:sqlite`'s null-prototype rows like plain objects), and `tests/_globals.d.ts` gives
tests `Response.json(): Promise<any>`. The extension's suites are in `harnesses/pi/tests/`
(`npm run test:ext`).

`tests/a11y/` is the UI's accessibility scan (`npm run test:a11y`, which builds the UI
first; [ACCESSIBILITY.md](ACCESSIBILITY.md)): `routes.test.ts` starts a sandboxed daemon
(`tests/e2e/_sandbox.ts`) on a copy of `tests/fixtures/a11y-team`, loads each main route
— desktop, and `/m` with iPhone emulation — in `playwright-core`'s Chromium and runs
`@axe-core/playwright` (WCAG 2.0–2.2 A/AA), then the desktop routes again in dark for
`color-contrast`. On each route it also runs axe's structure rules (`STRUCTURE_RULES`,
promoted to serious) and `structureFindings` (one h1, one main, a `<page> · <team> · Pizza
Team` title, the skip link as the first Tab), and after the routes a few keyboard walks
(`keyboardProblems`: the skip link, a NavBar link, a Work tab, a confirm dialog's focus)
and the announcer (`liveRegionProblems`, desktop and `/m`: one polite and one assertive
region, silent on load; the chat a quiet `role="log"`; a story's Make pending announced).
`_gate.ts` decides what fails: a serious or critical violation not in `allowlist.json`
(empty since task 3), or an allowlist entry that's been fixed
(unit-tested by `tests/a11y-gate.test.ts` in the fast suite). Both are root devDependencies.

`tests/e2e/phone-routes.test.ts` is the phone view's smoke test (in `npm run test:e2e`;
[ACCESSIBILITY.md](ACCESSIBILITY.md) "Smoke test"): on a sandboxed daemon with a seeded
teammate, runs and a note, it loads every `/m` route (iPhone 13) and every desktop page
`ui/src/mobile/` reuses (desktop size) in one Chromium, and fails on a `pageerror`, an
unexpected `console.error`, or a page with no text or h1. The route list is derived from
the sources (`MOBILE_TAB_PATHS`, `useMatch`/`<Route path>` under `ui/src/mobile/`, and
App.tsx's routes for the `@/pages/` it imports). It, `thread-attachments.test.ts` (a .docx attached and posted on a pending task's Thread lands in the thread byte-for-byte; a failed post shows its error and leaves no upload) and `model-picker-ui.test.ts` share
`tests/e2e/_ui.ts` (`hasChromium`, `ensureUiBuilt`: `npm run ui:build` when ui/dist is stale).

## Agent Lifecycle

```
1. POST /api/agents/register          → {protocolVersion, harness, harnessVersion, instanceId, capabilities, directory, metadata}
                                         (409 leader_already_connected for a second live leader)
2. GET  /api/agents/next-work?agentId → { workItem: {id, title} | null }   (null while paused)
3. POST /api/agents/claim/:id         → lease (→ IN_PROGRESS) + { workItem: {id}, prompt, completion: once|poll, persona, commandTimeoutMinutes }
                                         (409 if its directory is leased meanwhile)
4. (the agent works, in the ref's directory, and posts its own comment)
5. POST /api/agents/work-items/:id/state {state: COMPLETE|FAILED}  (or {state: WAITED, reason} in a poll state)
6. POST /api/agents/:id/usage         → one line in the ledger
   POST /api/agents/:id/session-stats → after every turn: context fill + session cost (Team tab)
   POST /api/agents/:id/models        → when the harness's available models change
   GET  /api/agents/:id/directives    → self-directives (new-session; set-model, realized between runs;
                                        interrupt, realized at once)
   POST /api/agents/heartbeat         → keep-alive; restores this agent's MORIBUND items;
                                        optional activity + lastProgressAt (the stall check)
```

Members and assignments are **connection state**: cleared on daemon boot
(`resetConnectionsForBoot`), with any `IN_PROGRESS` item moved to `MORIBUND` (its
`member_id` kept, so the same agent can still complete it). A heartbeat from an
agent the daemon no longer knows gets `reregister` (a restart forgot it); one that
was explicitly dismissed (`DELETE /api/agents/:id?dismiss=true`) gets `dismissed`
and shuts down. A plain `DELETE` is a clean self-deregister and leaves no
tombstone. This keeps restarts and upgrades from silently killing teammates.

**Stall detection** (DESIGN.md "Stalled Teammates"). Each heartbeat may carry the
harness's activity (`idle`/`model`/`tool`, the tool and a redacted preview of its
input) and `lastProgressAt`; the MemberStore keeps the last report in memory.
`Store.getMemberStall(id, now = clock())` computes the flag on read with
shared/stall.ts `stallOf`: a `working` member holding an `IN_PROGRESS` item, not
idle by its report, with no progress (its `lastProgressAt`, else its session
stats' `at`, floored at the claim's `lastStateChangeAt`; neither = never flagged) for more than the
threshold (the task's workflow state's `stallMinutes` via the Story source, else
the team's, default 30, 0 = off). The flag itself is never stored or acted on: `GET /api/agents`,
`/api/status` and `mpt status` report it, and it clears when progress resumes.
Every 30 seconds, after the reaper, `Store.checkStalls` hands the stalls it sees to
daemon/stall-notes.ts `StallNotes.sync`: one Inbox note per episode (`stall-<memberId>-<since>`,
in `settings` `stall.notes`), one `[stalled]` comment on its work item's thread (by
"daemon") when the note opens, the note marked ended when its stall is no longer seen
(reopened quietly if seen again). **Interrupt** (`POST /api/agents/:id/interrupt`) is an
`interrupt` self-directive: the agent's harness aborts the run in flight, keeps the item,
and after the run settles sends the nudge (runtime/interrupt.ts `InterruptRealizer`;
for Pi, `ctx.abort()`, wired in harnesses/pi/src/index.ts). **Prevention:** the claim
carries `commandTimeoutMinutes` (`Store.commandTimeoutMinutesFor`: the task's state's
value via the Story source's `commandTimeoutMinutesFor`, else the team's, else 60; 0 =
off) and the registration reply the team's; the Pi teammate fills it in as the
`timeout` of a bash call that sets none (harnesses/pi/src/command-timeout.ts). Every
work prompt's completion section carries `LONG_COMMAND_GUIDANCE` (personas/builtins.ts).

**Only one live leader.** Every Pi leader registers under the id `leader`, so a
second Pi that role detection made a leader (a pane a terminal's session restore
relaunched as a bare `pi` in the team directory) would otherwise share the row and
answer every chat message too. Registration carries an optional per-process
`instanceId` (`runtime/client.ts processInstanceId`, kept on `globalThis` so a session
roll keeps it), held in memory beside the member (`MemberStore.instanceIds`). A
leader registration is refused with 409 `{ code: "leader_already_connected" }`
(`LEADER_ALREADY_CONNECTED`, shared/agent-protocol.ts) while another leader is live —
not offline, and heartbeating within the reaper's `agentTimeoutSeconds` — under a
different member id, or the same id with a different instance id
(`MemberStore.leaderRegistrationConflict`). A missing instance id on either side
(an older harness) keeps the old accept. Once the live leader deregisters, is
reaped, or falls past the threshold, the next leader takes over. The refused Pi
sets up nothing — no tools, chat or transcript mirror, heartbeat, or deregister on
shutdown — shows one warning and keeps only `/ppt-help`; a leader refused on a later
re-register stops its chat, transcript, heartbeat and widget the same way. The
field is additive, so the protocol version is unchanged.
Removing a member (either `DELETE`) moves its `IN_PROGRESS` items to `MORIBUND`
first — the reaper's transition, since the reaper only walks members — and clears
their `member_id`; a human force-fails them from the Queue page. A Pi teammate
deregisters on shutdown even mid-item; `mpt agent` fails its item first.

**Dismissing closes the window.** Spawn types `cd … && <harness>` into the
window's shell, so a harness that exits leaves a shell prompt behind. A dismiss
(`?dismiss=true`, from the UI or the leader's `/ppt-dismiss`) therefore also queues
a `dismiss` directive naming the member's window. The daemon waits for the agent to
exit by itself (a Pi teammate exits ~0.5s after hearing `dismissed`; an `mpt agent`
supervisor deregisters first), then sends C-c and kills the window on a later pass —
normally a few seconds after the agent's next heartbeat, and within ~30s even if it
never answers. When the daemon can't reach tmux, the directive is failed with the
reason (the tombstone still makes the agent exit; only the window stays). A dismiss
is never handed to a leader. Any other exit — a crash, a
user quitting, a plain self-deregister — leaves its window open so the error stays
readable.

**Spawning.** The pool reconciler (or the Spawn dialog) creates a `spawn`
directive with a daemon-assigned name. `realizePending` opens a window in
`config.tmuxSession` running the harness's `teammate` template within ~2s, with the
agent env file's variables (`agentEnvFile`, re-read by `loadAgentEnv` on every spawn
and passed as `-e`; a bad file opens the window without it and the pass returns a
`warnings` line the daemon logs). The
daemon is the only realizer — `GET /api/leader/directives` never hands a `spawn` or
`dismiss` to a leader. A spawn it can't realize is failed with the capability's
reason and fix: on creation (`MemberStore.createLeaderDirective` checks
`getSpawnCapability(harness)` — tmux reachability, probed once at startup by
`probeTmuxCapability` before the server listens, then the live config's
`harnessCapability`), or on the next pass. The teammate registers with its terminal
location in `metadata` (`terminal`, `terminalSession`, `terminalWindow`), which a later `dismiss` uses — in the
backend it names, whatever `terminal` config says by then. A **reset** never touches its
window: `resetMemberSession` queues a `new-session` self-directive the teammate
realizes in-process (DESIGN.md "Leader Directives"). The leader's `/ppt-spawn`
is the same `spawn` directive (with its name, if given), and `/ppt-hop` is
`POST /api/agents/:id/focus` (`focusMember`: `select-window` on the member's
window) — the Pi harness never runs tmux (`harnesses/pi/tests/structure.test.mjs`
fails if it does).
`reconcileTeammatePool` only queues spawns while a leader is online — on purpose, even when the daemon could spawn (DESIGN.md "Team Size"); a one-off Spawn-dialog spawn isn't held.
Nor does it queue any while the daemon can't spawn (they would only fail, a batch
per tick): the pool's `spawnBlocked` carries the reason and fix instead, which the
Team tab flags like a missing leader.

**Which tmux server.** Every tmux call is plain `tmux` — the user's default server,
so `tmux attach -t mpt` finds the team (never `-L`/`-S`; `TMUX_TMPDIR` is honoured,
which is how the e2e sandbox gets a private server). Which socket that is depends on
the environment (`$TMUX`, `$TMUX_TMPDIR`, the uid), so the daemon resolves it once
at startup (`terminal/tmux.ts` `tmuxSocketPath`, the tmux backend's `identity`: `#{socket_path}`, tmux's own "no server
running on …" error, else the default path) and reports it on `/health`
`tmuxSocket`; `mpt doctor` warns when its own differs.

**herdr.** [herdr.md](herdr.md) maps [herdr](https://herdr.dev) onto the same model —
the team's workspace (labelled `tmuxSession`) and one tab per agent, found by label,
in the herdr session `herdrSession` names (default: herdr's default session) — and
`daemon/terminal/herdr.ts` implements it. Every terminal call goes through
`TerminalBackend` (`daemon/terminal/`), and a team picks one with `terminal`
(`"tmux"` default, `"herdr"`). `terminalChoiceCapability` only checks the value is
known; whether the daemon can drive the configured backend is
`Store.getTerminalCapability()`: tmux's startup probe, or for herdr a probe
(installed, ≥ 0.9.5, a compatible server) cached for `TERMINAL_PROBE_TTL_MS` = 5s
(`cachedTerminalCapability`), since `terminal` changes live. Spawning and the
assistant start both use it; `realizePending` probes a non-tmux backend once per
pass. The daemon starts the herdr server on the first window it opens and never
stops it. A switch applies to new windows only — agents keep the backend they were
started under (their `terminal` metadata). The assistant starts the same way under
either (`startLeader`, from the Start button or `mpt assistant`); `mpt assistant`
attaches with `herdr` (or `herdr session attach <name>`) after focusing the leader
tab, focuses it instead from inside a pane of the team's herdr server, and prints the
attach command rather than nest herdr inside tmux (`cli/lead-attach.ts`). `/health`
`terminalStatus` and `mpt doctor` report the backend's version, server and session,
and doctor compares herdr sockets as it does tmux's. `tests/e2e/herdr-contract.test.ts` guards
the herdr behaviour the design relies on, `tests/e2e/herdr-backend.test.ts` spawns,
focuses and dismisses a teammate through the daemon on an isolated herdr, and
`tests/e2e/herdr-assistant.test.ts` starts the assistant there (the Start button's
route, `mpt assistant` in and out of tmux/herdr, a real attached client, doctor).

An experimental harness (`params.harness` or `defaultHarness` = `kiro`/`claude`, with
`experimental.harnesses` on) spawns the same way, but its template runs `{mpt} agent
--harness …` — the daemon fills `{mpt}` with how it was itself run (`daemon/self.ts`).
The supervisor then registers with `harness` set, like any agent.

## Templates

Task Templates are files under `templates/<id>/template.md` served by
`/api/templates`; they share the WorkDef serializer and never touch the WorkItem
queue. Templates are being deprecated: the web UI no longer shows them (no
Templates tab, no "task from template"), while the API, CLI, and data are untouched.

## Thoughts

Notes are `thoughts/<id>.md` (frontmatter: color, status, x/y/w/h, zIndex, pinned,
groupId, timestamps; body: markdown). Groups are `groups.json`
(`[{id, title, x, y, w, h, groupColor, plateOpacity}]`). Files are read and written
directly — no SQLite index. Store methods mint ids, auto-place new notes, and
cascade group membership; `POST /api/thoughts/positions` batches one drag gesture.
`updatedAt` is the last *content* edit — geometry, color, pin, status, and group
changes leave it alone, since the list view sorts by it. When the UI changes a
note's group anywhere but a canvas drop (the list, a Group picker), it also sends a
new `x`/`y` so the note sits inside its plate, or clear of every plate
(`lib/thoughtList.ts`). The Pi extension exposes read/write tools so the leader can
use the board.

**Auto triage** (docs/DESIGN.md "Auto Triage: a Note Is a Parent"). `daemon/triage.ts`
holds the pure rules — `triageSkipReason` (archived / empty / in-flight / unchanged /
too-fresh), the `triage-<noteId>` id, and the WorkItem title. The mechanics are the
Thought Work Source (`daemon/sources/thought.ts`): the sweep (its `tick`, on its own
timer every `triage.intervalMinutes`, default 60), **Triage now** (overrides
quiet/unchanged, refuses in-flight), the lazy WorkDef, and the status; the Store's
`runTriageSweep`, `triageNow`, `ensureTriageWorkDef`, and `triageStatusFor` delegate to
it, and the Store's `getTriageInstructions` resolves the `triage.persona` selection (unset → the built-in). The note's
frontmatter carries `triagedVersion`, stamped when a run is *enqueued* — the source
enqueues through `ctx.enqueueRevision` with `updatedAt` as the revision and that
frontmatter field as the cursor. `buildTriagePrompt` (daemon/prompt.ts, with
`DEFAULT_TRIAGE_INSTRUCTIONS`) assembles instructions + the note + its group name +
open stories + earlier analysis; the source's `buildPrompt` calls it, replacing the
base prompt. Archive/restore/delete of a note cascades to its WorkDef; the generic
`PUT`/`DELETE` WorkDef routes refuse one, and `enqueue` (Run) is Triage now.

**Triage subjects.** A note is one of two triage subjects; the other is a
**triage-mode external item** (DESIGN.md "Auto Triage" "The subject is a note or a
triage-mode mirror", and "External sources" "Triage mode"). There the read-only
mirrored WorkDef is the subject — no container — and the sync loop is the
enqueuer: `ingestExternalDefs` runs `enqueueRevision` as for any mirror, and
`sources/external-triage.ts` supplies the title, directory, prompt
(`buildExternalTriagePrompt` → the same `renderTriagePrompt` body `buildTriagePrompt` uses, with the
mirror's content in place of the note's), and Triage now. Everything from
`propose_work` on is the WorkDef-keyed half of the proposal layer below. The
end-to-end path is covered by `tests/external-triage.test.ts` (with the fixture
source's `mode: triage` frontmatter), and the mpt-demo-team repo's demo-tracker
plugin seeds a triage-mode issue (`DEMO-3`); a copy of that plugin in
`tests/fixtures/demo/` is checked against a live daemon by `tests/e2e/demo-tracker.test.ts`
and worked by a scripted teammate in `tests/e2e/team-flow.test.ts`.

**Proposals.** An analysis is a `Comment` with `outcome` + `proposals`; a decision is
a `TriageDecision` line in the same `comments.jsonl`. `getThreadEntries` reads every
line, `getCommentsForRef` filters decisions out (so existing readers are unchanged),
and `appendThreadEntry` is the only writer. Pure helpers in `daemon/triage.ts`:
`validateAnalysis`/`validateProposal` (messages written to be actionable by the
agent), `foldProposals`, `latestAnalysis`, `pendingProposals`, `triageBadge`,
`decisionSummary` (fed to the next run's prompt). The Store adds
`addTriageAnalysis`, `getTriageThread`, `getTriageBadges`, `acceptProposal` (creates
`task`/`story-task`/`story`/`schedule`, stamps `origin` frontmatter, appends the
decision; `existingWorkDefId`/`overrides` serve the UI's "Edit" path),
`rejectProposal`, and `triageDecisionSummary`; accept/reject return a `ProposalResult` whose
failure carries a `code` so routes map it to 404/409 without reading the message.
All but `addTriageAnalysis` (whose note-keyed form wraps `addTriageAnalysisForWorkDef`)
are keyed by the triage subject's WorkDef id — `triageSubjectOf` says what that is (a
note's container, a triage-mode mirror, or null). The note routes
(`routes/thoughts.ts`, and the proposal gate in `features.ts`) check the note exists
(`Thought "<id>" not found`) and convert its id with `triageWorkDefId`, passing
`note <id>` as the subject's name for the "No proposal" error; a triage-mode external
item uses the same methods directly (its `origin` is `{ workDef, proposal }`,
frontmatter `originWorkDef`). The teammate posts through `propose_work`
(harnesses/pi/src/tools.ts → `POST /api/agents/work-items/:id/proposals`,
holder-only and triage-only — the item's WorkDef must be a triage subject).

**UI.** `pages/TriagePage.tsx` (`/thoughts/:id/triage`) is the whole surface: the note
read-only, the latest analysis, pending proposals with Accept / Edit (an override form
built from `editableFields`, reusing `AcceptanceCriteriaEditor` and `DirectoryInput`) /
Reject, earlier rounds, and **Triage now**. `thoughts/TriageBadge.tsx` is a note's only
triage footprint on the canvas card and list row, fed by one `/api/triage/badges` poll
in `ThoughtsPage`. Wording and the wire types (from `shared/`) live in `lib/triage.ts`
(`badgeTitle`, `outcomeLabel`, `kindLabel`, `editableFields`, `triageNowBlocked`,
`analysesWithDecisions`); `lib/work-item-link.ts` routes a `thought`-parented item to
the triage page (`hasThreadTab` is false for it, so the Inbox doesn't deep-link a
Thread tab it hasn't got). The analysis/proposal components are
`components/triage/TriageAnalysis.tsx` (with `hooks/useProposalDecisions.ts`), shared
with a triage-mode external item's **Triage** tab on its WorkDef page
(`components/triage/MirrorTriagePanel.tsx`, `GET /api/work-defs/:id/triage`); that
item's row on its source's Work tab wears the same `TriageBadge` (`to` +
`subject: "item"`, fed by the row's `triageBadge`), and `lib/work-item-link.ts` sends
its runs (`triage: true`) to `/work-defs/:id?tab=triage` (`mirrorTriagePath`). The
phone has no triage page for either subject: its Inbox shows the analysis and
**Open full** goes to the desktop view. `ThoughtsPage` accepts `?note=<id>` to select and centre one
note (adjusted during render — React's "adjusting state when a prop changes" — since
the notes load asynchronously). Config's Triage tab holds the sweep settings and the
note-triage persona picker (`triage.persona`), saved with the page.

## Feature toggles

`config.features` (`{ stories?, tasks?, schedules? }`) switches whole work-item kinds
off (DESIGN.md "Feature Toggles"). `resolveFeatures` applies the defaults: a missing
block or flag is **on**, so teams that predate the toggles are unchanged and nothing
is migrated. `DEFAULT_CONFIG` has no `features` (it is merged *under* every existing
config); `mpt setup` writes `newTeamConfig()` — `features: { tasks: true, stories:
false, schedules: false }` — when it creates a team dir. A team dir with no
`config.json` (e.g. one `mpt start` created) counts as existing: all on.

**Gating** is one module, `daemon/features.ts`, installed before the route modules. It
names no kind: every switchable feature is a registered Work Source's `toggle`
(`SourceToggle`: the `features.<name>` key, extra `routes`, optional `activeItems`), and
Thought declares none. The built-ins map to the historical keys:

| Feature | Gated routes |
|---|---|
| `stories` | `/api/stories*` (incl. `/:storyId/tasks*`), `/api/tasks/*`, `/api/archived`; `/api/work-defs/:id` (+ `archive`/`restore`/`activate`/`enqueue`) for a Board WorkDef; accepting a `story`/`story-task` proposal |
| `tasks` | `/api/templates*`; `POST /api/work-defs` (not Scheduled); `/api/work-defs/:id…` for a Solitary WorkDef; accepting a `task` proposal |
| `schedules` | `/api/schedules*`; `POST /api/work-defs` with `type: "Scheduled"`; `/api/work-defs/:id…` for a Scheduled WorkDef; accepting a `schedule` proposal |

A refused request gets **403** `{ success: false, error: "feature '<name>' is
disabled", feature }` — 403, not 404, so a client can tell "switched off" from "no
such item". `GET /api/work-defs` omits the disabled kinds' WorkDefs. **Never gated:**
`/api/work-items*` (Queue, Inbox, recovery), `/api/agents/*` (claim, comment,
complete — so work already queued finishes), the WorkDef thread surface
(`/api/work-defs/:id/comments|comment|attachments|token-usage`), triage WorkDefs,
Thoughts, Personas, and the timers (the scheduler, admission). The gates read the live
config per request, so a `PUT /api/config` applies without a restart.

**Turning a kind off** through `PUT /api/config` is refused with **409** while it has
active items (`activeFeatureItems`, i.e. the source's `toggle.activeItems`): stories in `stories/` (pending ones included); active
Solitary WorkDefs plus every Template; active Scheduled WorkDefs. Pending WorkDefs count;
archived WorkDefs and stories don't. The message names the count ("Can't turn off
stories: archive or delete 3 stories first"). An already-off kind staying off, and
turning a kind on, are never refused. An object is a partial update stored in full;
`null` removes the block (all on). The resolved toggles are on `GET /api/status` and
`GET /api/config` as `features`; `GET /api/config` also carries `featureUsage`
(`featureUsage(store)`: each kind's `activeFeatureItems`), which the Config page uses
to disable a toggle the guard would refuse, and `featureSources` (`featureSources(store)`:
each toggle's `{ feature, sourceId, label, external }`, in display order), from which
it builds the list.

**External sources** get a toggle by default (`sources/registry.ts`
`effectiveToggle`: `{ feature: <id>, routes: [/api/sources/<id>/defs,
/api/sources/<id>/sync] }` — plus the deprecated `/api/work-sources/...` aliases — when a `sync`-declaring source has no `toggle`;
`toggle: null` opts out). The effective toggle is stored on the `SourceEntry`
(`entry.toggle`) — features.ts reads only that — and the registry refuses a reserved
built-in name or one another source uses. While off, `SyncRunner` skips the source
(`skipped: "disabled"`, even when forced; a result landing after the switch is
dropped), the registry skips its `tick`, and its `SourceContext`'s `upsertDef` /
`enqueue` / `enqueueRevision` return null. A `PUT /api/config` that turns one on
fires a forced sync. The 409 for an external source names **`POST
/api/sources/:id/disconnect`** (`disconnectSource`): it sets the feature off in
the live config, then `Store.archiveExternalMirrors` archives each non-archived
mirror (marking `disconnected:<defId>` in its kv, which `upsertMirror` treats like
`vanished:` — restore on re-report), cancels READY items, leaves in-flight ones,
and saves config.json; 404 for a non-external source, 400 for `toggle: null`. The
web UI's side is under "ui/src/" (Feature toggles).

**Clients.** The Pi leader registers every tool but keeps a switched-off kind's
out of the model's active set (`harnesses/pi/src/features.ts`: Stories →
`create_story`/`edit_story`/`add_task`/`list_workflows`, Tasks →
`create_task`, Schedules → `create_schedule`/`set_schedule_pending`, all off → also `get_task`/`edit_task`/
`activate_task`/`list_personas`), re-reading `/api/status` at session start, before every run, and
on its 10s poll, and adds a system-prompt note naming what's off; `propose_work`
refuses proposals of a switched-off kind. `DaemonClient` turns the 403 into
`DaemonError.feature` + "Stories are disabled — enable them in Config
(features.stories)" (`featureDisabledMessage`), the same wording `mpt status` and
`cli/features.ts` use. Detail: harnesses/pi/docs/ARCHITECTURE.md.

## Scheduler readiness gating

The Schedule Work Source (`daemon/sources/schedule.ts`, ticked every 30s; `Store.runScheduler` runs it on demand) enqueues each due Schedule's active child WorkDefs, deduped
per minute via `lastEnqueuedAt`, through `ctx.enqueue` (the single `enqueueFor`). `ctx.readiness.canEnqueueNow()` (the Store's `canScheduleNow()`) allows it when no agent is online
or the team is ready (`TeamReadiness`, set by the daemon's probe or
`POST /api/readiness`; unreported = ready). Otherwise the Schedule is marked
`heldForReadiness` without advancing its cursor, and fires once on recovery.
Rationale: DESIGN.md "Readiness Gating".

A **poll state's next check** goes through the same gate (`StorySource.runPollChecks`
on the Story source's 30s tick, `daemon/sources/story.ts`): a due check while not
ready marks the task's `TaskPollRecord` `heldForReadiness` (+ `heldReason`, the
probe's reason) and queues nothing; on recovery exactly one check is queued and the
hold cleared, and `lastCheckAt` + `pollEvery` restarts from that check's end.
`pollTimeout` is never applied while held (the recovery check runs first). **Check
now** (`POST /api/tasks/:taskId/check-now`) is refused 409 with `readiness` while
not ready. Rationale: DESIGN.md "Polling States" and "Readiness Gating".

A **pending** Schedule is skipped before any of this: no firing, no hold, no
cursor advance; going pending clears `heldForReadiness`. The cron cursor is
`scheduleCursor(sched)` — the later of `lastEnqueuedAt` and `resumedAt` (stamped
on pending → active by `store/schedules.ts updateSchedule`) — so a reactivated
Schedule resumes at its next occurrence with no catch-up. A child WorkDef that is
itself pending is left out of an active Schedule's firing. Rationale: DESIGN.md
"Pending schedules: reversible, no catch-up".

The same readiness gates **automatic retries**: `getNextWorkItem` skips a READY item
with `attempt > 1` until its `retry_at` passes and the team is ready
(`isRetryDue`). `work_items` gained `attempt` (default 1), `retry_at`, and `error`
(migrated in place); `/api/work-items` returns them as `attempt`/`retryAt`/`error`.
Rationale: DESIGN.md "Errored Sessions Retry".

## Personas

Rationale and every decision: [DESIGN.md](DESIGN.md) "Personas: One Library,
Selected by Reference". Built so far: the library, resolution, the API, the
snapshot columns, every prompt path and the claim-time recording, the Pi tools,
the Work Source chain, the UI, and persona
packages (`mpt.personas` in the loader, install, `mpt plugins`, and the doctor; see
the `plugins/loader.ts`, `plugins/install.ts`, `plugins.ts`, `plugins-doctor.ts`
entries in the module map).

- **Storage:** `personas/<id>.md` (frontmatter `title`, `description`, `tags`,
  optional `kinds`, `duplicatedFrom`). References, never bodies: `workflow.json`
  state `persona`, config.json `triage.persona`, `assistant.persona`,
  `sourcePersonas.<sourceId>.{persona,triagePersona}`; `workdef.md` frontmatter
  `persona` (Solitary/Scheduled; a mirror's from `ExternalDef.persona`); a mirror's
  person override in `sources/<id>.json` `persona:<defId>`. The context library is
  gone, and so are story `context` and WorkDef / template `contextRefs` (0.34–0.36
  migrated them; a team still in that layout is refused — DESIGN.md "Upgrading
  from before 0.36.0").
- **Ids:** team `<slug>` (`TEAM_PERSONA_ID_PATTERN`), built-in
  `builtin:{assistant,triage,teammate}` (`builtin:worker` is a deprecated alias of `builtin:teammate`), package `<package.json name>/<id>`
  (`parsePersonaId`, split on the last `/`).
- **Modules:** `daemon/personas/` (see the module map) and `daemon/routes/personas.ts`.
- **Prompt paths:** `Store.resolveWorkPersona(def)` is each kind's chain in one
  place — board task → its state's `persona` (`resolveStatePersona`; none = the
  one-line state framing), note triage →
  `resolveTriagePersona` (`triage.persona`, else `builtin:triage`), Solitary /
  Scheduled → the WorkDef's `persona` (via `task` / `schedule`; none = no persona
  block), a mirror → `resolveMirrorPersona` (see "Work Source personas" below). A teammate
  reference that doesn't resolve → `builtin:teammate`. `POST /api/agents/claim`
  resolves it once, passes the `PersonaRef` to `claimWorkItem` (the snapshot) and
  the body to the base prompt (`buildWorkDefPrompt`'s `## Your Role` block); the
  Story source rebuilds board prompts through `getStatePersona` (delegating to
  `resolveStatePersona`) and the Thought prompt through `getTriageInstructions`;
  a triage-mode mirror's prompt gets the claim's resolved persona
  (`buildPromptFor(def, base, persona)` → `ExternalTriage.buildPrompt`). **Persona
  in the system prompt** (DESIGN.md "The persona in the system prompt"): a harness
  that registered with `capabilities: ["persona-system-prompt"]`
  (`MemberStore.hasCapability`, in memory per registration) gets a claim prompt
  without the role block — `claimPromptAndPersona` (routes/agents.ts) builds the
  base with `inlinePersona: false` and takes `Store.claimRoleFor`'s block
  (`renderRoleBlock` / `renderTriageRoleBlock`, the builders' own rendering) off
  the front of a rebuilt prompt — and the claim's `persona` (`ClaimPersona`: id,
  title, body, board `state` / `stateFraming`, the rendered `prompt`, `inline`,
  and the persona's `tools` / `skills` / `model` / `requires` when it sets them —
  DESIGN.md "Persona settings"; with `model`, also `modelId`: the alias resolved
  for the claiming member's registered harness by `resolvePersonaModel`, null when
  unmapped — then one `[persona model]` comment from `daemon` on the item's thread —
  or when `personaModels` is false);
  any other harness gets the prompt byte-identical, `inline: true`. The assistant's system prompt resolves
  `assistant.persona` (→ `builtin:assistant`). Missing references are logged once
  per id per run (`[personas] … names persona 'x', which doesn't exist — using
  builtin:teammate`). `PUT /api/config` checks each workflow state's `persona` when
  it changed (a string, a teammate state, resolves).
- **Work Source personas** (`daemon/sources/persona.ts`, pure; DESIGN.md "Work
  Source personas"): `mirrorPersonaPick` walks a mirror's chain — kv
  `persona:<defId>` (a person's override, `PUT /api/work-defs/:id/persona`, via
  `workdef`) → the mirror's frontmatter `persona` (`ExternalDef.persona`, via
  `workdef`) → `sourcePersonas.<id>.persona` / `.triagePersona` (via
  `source-setting`, `PUT /api/sources/:id/persona` → `Store.setSourcePersona`,
  never a re-init) → `WorkSource.defaultPersona` / `.triagePersona` (via
  `source-default`) → none (work; a stale id → `builtin:teammate`) or required
  (triage; a stale id → `builtin:triage`). **The triage requirement:**
  `Store.sourcePersonaProblem` (`triagePersonaProblem`) — a source with `mode:
  "triage"` whose source-level triage persona is missing or doesn't resolve — is
  `SyncRunner`'s `blockedReason` (skipped `"misconfigured"`, no backoff) and
  `GET /api/sources` `initError` / `personaError`; in `ingestExternalDefs` a
  triage-mode mirror with no resolving triage persona isn't enqueued
  (`SyncOutcome.needsPersona`, nothing stamped; `sourcePersonaStatus` reports the
  count), and `runWorkDef` refuses it (409). Computed on demand, so a save, a
  persona created/deleted, or a package's personas changing count at once.
  **Startup** (daemon/app.ts, after `loadPlugins`): `seedSourceTriagePersonas`
  (a package source with `mode: "triage"`, no declared
  `triagePersona`, and no `sourcePersonas` entry gets `triage.persona` or
  `builtin:triage`; an entry, even `{}`, is never refilled) and
  `checkDeclaredSourcePersonas` (an unknown declared id → a package-status
  warning). `mpt plugins doctor` (`personaChecks`): an unknown declared id ⚠, a
  triage-mode source without a triage persona ✗ (team, built-in, and package
  ids are all checked — package ids against the configured packages' personas).
- **Snapshot:** `work_items` `persona_id`, `persona_title`, `persona_origin`
  (`team` | `builtin` | `package:<name>`), `persona_via`, `persona_fallback_from`
  (added with `ALTER TABLE … ADD COLUMN`), written inside the claim transaction by
  `claimWorkItem(id, memberId, persona)` / `recordWorkItemPersona`, returned as
  `WorkItem.persona` by `/api/work-items` and, for each member's in-flight item, by
  `/api/agents` (`persona`, `workItemId`).
- **Packages:** package.json `"mpt": { "personas": ["personas/*.md"] }` (sources
  optional; a manifest with neither is an error); `PluginLoadStatus.personas` (full
  ids). The loader reads the files (`readPackagePersonaFiles`) and feeds the
  registry (`store.packagePersonas`, via `Store.registerPackagePersonas`) before
  the package's sources, once at startup; a persona-only git package never runs
  npm (`prepareGit`). `mpt plugins add|update` refuse a package whose personas
  don't lint (`validatePackage`), `list` counts them, `remove` warns about
  references that will fall back, and `doctor` checks each one. Tests:
  `tests/persona-packages.test.ts`.
- **UI** (see "ui/src/" for the modules): Config → **Personas** (`/config/personas[/:id]`,
  `pages/PersonasPage.tsx`) is the library; every reference is a
  `components/personas/PersonaPicker` (workflow states, Triage, the Assistant,
  Solitary/Scheduled create + Details, Sources, a mirror's override); every
  snapshot is a `PersonaChip` (Team rows, Queue rows, the teammate header,
  `RunHistory` over `GET /api/work-items?workDefId=`). The pure rules are
  `lib/personas.ts` (tests/personas-ui.test.ts).

## Models and failover

Rationale: [DESIGN.md](DESIGN.md) "Choosing a Model" and "Model Failover". Model ids
are opaque strings the harness reports and validates; nothing below knows a provider.

**Data flow.**

```
harness ──POST /api/agents/:id/models──▶ daemon (available models, per agent)
UI pick / default / failover ──▶ set-model directive ──GET …/directives──▶ harness
harness switches between runs ──▶ reports done/failed (a user's done = the pin)
harness ──session-stats (model_select)──▶ daemon (the model the session runs)
claim ──▶ persona model (alias → id via modelAliases) ─ failover claimModel ─▶ harness
errored run ──state FAILED + sessionError, errorKind, model──▶ retry + recordFailure
```

**Precedence** — the model a run uses, resolved by the harness for the claim:
pin ?? the persona's model (when `personaModels` is on) ?? the team default
(`defaultModel.<harness>`) ?? the harness's own default. While a failover is in
effect, whichever of those is a failed chain entry is replaced by the current one: in
the claim (`claimModel`, for a persona model) and by the failover `set-model`
(`replaces`, applied by a `model-failover` harness only over a failed model).

**The failover state machine** (daemon/failover.ts; one state for the team, in
`settings` `failover.state`):

```
            `after` on-kind failures on chain[i] within windowMinutes
 PRIMARY (i=0) ─────────────────────────────────────────▶ FAILED OVER (i=1)
     ▲                                                     │   │  same on chain[i]:
     │ probe COMPLETE/WAITED/agent FAILED                  │   └─▶ i+1 (escalate), or at
     │ · End now · policy off / chain shortened            │       the end EXHAUSTED (stay)
     │                                                     ▼
     └──────────── PROBING (the next capable claim ◀── revertAfterMinutes after a switch
                   runs on chain[0])  ── on-kind failure: re-arm the timer;
                                         auth / context / cancel: probe again
```

Every transition is lazy (a failure, a claim or a run's end; no timers) and emits a
`FailoverEvent`: the episode's single Inbox note gets a line for `tripped`,
`exhausted` and `ended`; a retry claimed onto the substitute gets one
`[failover] retried on …` comment per thread and chain entry; the probe that ends it
gets a revert comment. The Team tab, the phone and `mpt status` read `GET
/api/failover` (`failoverLine`).

## API Routes

When a token is configured, every path except `/health` requires it. A route of a
switched-off kind answers 403 (see "Feature toggles").

### Request parsing and error replies

Every route reads its JSON body with `readBody` and answers errors with `fail`
(`daemon/routes/http.ts`), so they all behave alike:

- An empty (or whitespace-only) body reads as `{}`, and the route's own field
  checks say what's missing.
- Malformed JSON is a **400** `{ "success": false, "error": "Invalid JSON body" }`
  on every route. `readBody` throws it as an `HTTPException`; `app.onError`
  (`daemon/server.ts`) returns its response. `readBody` parses `c.req.text()`,
  which Hono caches, so a feature gate that read the body first doesn't stop the
  route reading it again.
- An error reply is `{ "success": false, "error": "…", …extra }` with the route's
  status; extra fields (`fieldErrors`, `usedBy`, `protocolVersion`, …) are
  per route, as documented below.
- Anything else a handler throws is logged (`[api] METHOD path failed:`) and
  answered with a JSON **500** `{ "success": false, "error": "Internal server error" }`,
  not Hono's plain-text default.

### System

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | `status`, `uptime`, `agents` (online), `queueDepth`, `memory`, `lastCommitTime`, `tmuxSession`, `leaderPresent`, `notReady` (readiness when not ready, else null), `spawning` (spawn capability: `canSpawn`, else `reason`/`fix`), `assistantStartable` (can `POST /api/assistant/start` start the leader: `{ ok: true }`, else `{ ok: false, reason, fix }` — the configured terminal unusable, or no usable leader template), `tmuxSocket` (the tmux server socket the daemon talks to, or null), `terminal` (the backend new windows open in, default applied), `agentsOnOtherTerminal` (`[{ name, terminal }]`: online agents started under another backend — doctor warns), `terminalStatus` (that backend's `TerminalStatus` as the daemon sees it — `kind`, `displayName`, `available` + `reason`/`fix`, `version`, `serverRunning`, `identity` (socket), `session` (herdr's); tmux's from the startup probe, herdr's cached 5s; null when unknown) |
| GET | `/api/status` | `teamName` (the team repo's directory name, `teamNameOf` — the UI's tab titles), story/task/member counts, `paused`, `queuedCount` (READY WorkItems), `unreadInboxCount` (unread COMPLETE/FAILED, plus unread failover and stall notes), `defaultWorkflow`, `workflows`, `features` (resolved toggles), `externalSources` (`[{ id, label }]`, the registered external Work Sources), `notices` (`[{ id, message }]` — e.g. the persona migration's "context library was removed" line; `DELETE /api/notices/:id`), `failover` (`FailoverView`, as `GET /api/failover`), `stalled` (`[{ id, name, since, activity, stallMinutes, workItemId }]`, the teammates stalled now — `mpt status` prints a line each) |
| GET | `/api/sources` | Every registered Work Source (`SourcesResponse`): `id`, `label`, `kind` (`built-in` \| `plugin` \| `external`), `syncs`, `package` (`{ spec, identity }`, plugins), `mode` (external), `toggle` (`{ feature, enabled }` or null), `configSchema`, `configScope`, `options` (its settings block, secrets as `REDACTED_SETTING`), `redacted`, `envVars` (`[{ path, name, set }]` — names only), `configurable`, `previewable`, `initError` (an init failure, else the persona problem), `personaError` (the persona problem alone: a triage-mode source without a triage persona — it doesn't sync — or triage items waiting for one), `persona` / `triagePersona` (the team's `sourcePersonas` setting, or null), `defaultPersona` / `defaultTriagePersona` (the source's declarations, or null), `sync` (`{ running, failures, backoffUntil, last: { at, ok, error?, mirrored, enqueued, archived, held } \| null }`, external only), `activeMirrors`; and `plugins`: each plugin package's load status (`[{ identity, spec, state: "loaded" \| "error", error?, sources, personas?, warnings? }]`) |
| GET | `/api/sources/:id/defs` | An external source's mirrored defs (`?status=active` default, `archived`, `all`): `id`, `title`, `externalId`, `url`, `revision`, `status`, `latestState` (newest WorkItem, CANCELED included), `runCount`, `lastRunAt`, `mode` (`"triage"` for a triage-mode item), `triageBadge` (triage-mode items only). 404 for an unknown source |
| POST | `/api/sources/:id/sync` | Sync an external source now, ignoring a failure backoff; returns the `SyncOutcome` (`mirrored`, `enqueued`, `archived`, `held`). 409 if one is already running, 502 if it failed; 403 while its toggle is off |
| POST | `/api/sources/:id/disconnect` | Switch an external source off and archive its mirrors (`DisconnectSourceResponse`: `feature`, `archived`); 404 for a non-external source, 400 for `toggle: null` |
| GET \| POST | `/api/work-sources`, `/api/work-sources/:id/defs` \| `sync` \| `disconnect` | **Deprecated** aliases kept for one release (TODO.md): the list answers the old shape, `{ sources: [{ id, label, feature? }] (external only), plugins }`; the rest run the `/api/sources/:id/...` handlers |
| PUT | `/api/sources/:id/persona` | `{ persona?, triagePersona? }` (`SourcePersonaRequest`) — the team's persona for the source's work-mode / triage-mode items, into config.json `sourcePersonas.<id>` (absent keeps, null/"" clears; the entry is kept). 400 for an id that doesn't resolve or an empty body, 404 unknown source. Never re-inits the source; a changed triage persona on an enabled external source syncs it now. `{ success, source }` |
| POST | `/api/sources/:id/preview` | `{ options }` — the draft settings block. 400 with `fieldErrors` (`[{ path, message }]`) when it fails the schema; else `{ success, via: "preview" \| "sync", items, warnings?, note? }` — nothing mirrored, enqueued, or persisted. 429 (+ `Retry-After`) while one is running for that source or within 1s of the last; 502 when the hook throws or times out (`syncTimeoutMs`); 404 unknown source |
| PUT | `/api/sources/:id/config` | `{ options }` — validate (400 + `fieldErrors`), write it into config.json's `packages[]` entry `config` (per `configScope`; `REDACTED_SETTING` values keep the stored ones), then re-init every source of that package without a restart: new `ctx.options()`, `init` again, sync backoff reset, an immediate sync when it's on. `{ success, reinit: [{ id, ok, error? }], source, error? }` — a failed re-init is still `success` (saved) with `error` and the source's `initError` set. 409 for a source not from a plugin package |
| POST | `/api/control/pause` \| `/api/control/resume` | Pause/resume distribution (next-work returns null while paused) |
| GET | `/api/config` | Config + loaded `workflows` + `defaultNouns`; `features` is the resolved toggles; `featureUsage` is each kind's active items (`{ count, description }`, `activeFeatureItems`); `agentsOnOtherTerminal` as on `/health` |
| GET | `/api/directories` | `{ favorites, recent }` — favorites in the user's order; recent = online teammates' dirs, then recent WorkItem dirs, then story dirs (normalized, deduped, favorites excluded, max 20) |
| POST | `/api/directories/favorites` | `{ directory }` — append a favorite (normalized; no-op if present); 400 if empty |
| PUT | `/api/directories/favorites` | `{ directories }` — replace/reorder the list; 400 unless an array of non-empty strings |
| DELETE | `/api/directories/favorites?directory=` | Remove one (matched after normalization); 404 if not a favorite |
| PUT | `/api/config` | Update config (ignores `favoriteDirectories` — edited only via `/api/directories/favorites`, so a stale Config draft can't undo a star); requires `workflows` + a valid `defaultWorkflow`; validates and saves each workflow to `workflows/<name>/workflow.json` (the name `.deleted` is reserved for deleted workflows' backups — 400); `terminal` (`"tmux"` \| `"herdr"`, `null`/`""` = unset = tmux; 400 otherwise — herdr is saved, and the spawn/assistant-start capability checks then probe herdr; applies to new windows only; `herdrSession` is config.json-only and kept as is), `exclusiveDirectories` (boolean, `null` = default on; 400 otherwise), `experimental` and `defaultHarness` (a known harness; `""`/`"pi"` = unset; 400 for an unknown one or a non-Pi default without `experimental.harnesses`), `features` (partial object of booleans, `null` = all on; 400 for an unknown key or non-boolean, **409** when switching off a kind that still has active items — see "Feature toggles"), `assistant` is ignored (the persona has its own route; the retired `assistant.chatMode` an old UI may send is neither validated nor written), `triage.persona` (a persona id that resolves, `null`/`""` = the built-in; absent keeps the current one; 400 for an unknown id), `modelAliases` (`validateModelAliases`; `null` or empty clears; absent keeps; 400 for a bad alias or empty id), `defaultModel` (`validateDefaultModel`: harness → model id; `null`/empty clears, a blank id drops that harness; absent keeps; 400 for a non-object or non-string id) and `personaModels` (boolean; `true`/`null` = unset = on), applied live; reconciles the pool |
| GET | `/api/teammate-pool` | `{ minTeammates (effective), isDefault, maxTeammates, online, pending, leaderPresent, spawnBlocked, assistantStartable, unmanagedWindows }` (`assistantStartable` as on `/health`; `spawnBlocked`: `{ reason, fix }` while the daemon can't spawn — the reconciler queues nothing then — else null; `unmanagedWindows`: `[{ window, session, terminal, running, command }]` — windows in the team's container no online member, the leader or a starting spawn accounts for, `running`/`command` null when unknown; cached ~10s, daemon/unmanaged-windows.ts) |
| PUT | `/api/teammate-pool` | `{ minTeammates }` (non-negative integer, clamped to max; `null` = default) — persists and reconciles |
| POST | `/api/unmanaged-windows/close` | `{ window }` → `{ success, unmanagedWindows }`: closes that one window via `closeWindow`, only when a fresh scan lists it as unmanaged; 404 otherwise (a member's, the leader's, a starting spawn's, or no such window), 409 when the terminal couldn't close it, 400 without `window`. Never called automatically |
| GET | `/api/readiness` | `{ readiness }` (null if never reported) |
| POST | `/api/readiness` | Report `{ ready, reason? }` (the daemon's own probe also writes this) |
| GET | `/api/workflows` | Summaries (`WorkflowSummary`): name, stateCount, teammateCount (and `agentCount`, its deprecated duplicate), manualCount, isDefault, pollStates (the teammate states with `completion: "poll"`) |
| GET | `/api/workflows/:name` | Full `WorkflowConfig` |
| GET | `/api/workflows/:name/usage` | `{ openStories, doneStories }` — the stories naming it explicitly (`[{ id, title }]`; archived ones aren't listed); 404 unknown |
| DELETE | `/api/workflows/:name` | `{ success, backup }` — moves the folder to `workflows/.deleted/<name>-<timestamp>/` (`backup`, relative to the team dir) and reloads; 404 unknown; **409** for the team's `defaultWorkflow`, the only workflow left, or one an open (not done/archived) story uses (`openStories: [{ id, title }]` listed). Done stories fall back to the default (`getWorkflowForStory`) |
| PUT | `/api/workflows/:name/states/:state` | `{ persona: id \| null }` — select a teammate state's persona (400 manual state or unknown persona; 404 unknown workflow/state) |
| POST | `/api/thoughts/:id/triage` | **Triage now**: enqueue a run for this note, skipping the quiet period and the unchanged rule (409 when one is in flight) |
| GET | `/api/thoughts/:id/triage` | The triage page's payload: the note, thread entries, proposals folded with decisions, `pending`, `badge`, `latestOutcome`, `skipReason` |
| GET | `/api/triage/badges` | `{ noteId: badge }` for every note with one (the canvas/list badges) |
| POST | `/api/thoughts/:id/proposals/:pid/accept` | Create the proposed work + record the decision. Optional `workDefId` (record work the author created via the normal form) and `overrides` (its edits). 404 unknown, 409 already decided |
| POST | `/api/thoughts/:id/proposals/:pid/reject` | Record a rejection (no reason, not a turn) |
| GET | `/api/work-defs/:id/triage` | Any triage subject by WorkDef id (a triage-mode mirror, or a note's container): `subject` (`thought` \| `mirror`), `thoughtId`, `mirror`, thread `entries`, `proposals` folded with decisions, `pending`, `badge`, `latestOutcome`, `latestState` (newest WorkItem's state, null if never run — the page's in-flight hint). 404 unknown, 409 not a triage subject |
| POST | `/api/work-defs/:id/triage/proposals/:pid/accept` | As the note route: create the work (never start it), append the decision to the def's thread. 404 unknown, 409 already decided; feature-gated by the proposal's kind |
| POST | `/api/work-defs/:id/triage/proposals/:pid/reject` | Record a rejection |

### Stories and board tasks

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/stories` | List (with tasks) / create (optionally with tasks) |
| PUT/DELETE | `/api/stories/:id` | Update (incl. `pending`; deprecated alias `paused`; `workflow` — `""`/`null` clears to the default, an unknown name is 400, and a switch that would strand an in-flight task (not `todo`/`done`) in a state the new workflow lacks is 409 naming it; checked in `BoardStore.updateStoryDetails`, `StoryUpdateError`) / delete. `POST /api/stories` also takes `pending`; `GET /api/stories` views carry `pending` |
| POST | `/api/stories/:id/pending`, `/api/stories/:id/activate` | Make the story pending (nothing new admitted or handed out; an in-flight task finishes) / active again (re-runs admission). 404 unknown |
| POST | `/api/stories/:id/archive` | Archive in place (sets `archivedAt` + a synopsis in `stories/<id>.json`; the story leaves the board) |
| GET | `/api/archived` | List archived stories |
| POST | `/api/stories/:storyId/tasks` | Create a board task in a story (`pending:true` → a pending task that holds its place; deprecated alias `draft:true`). `GET /api/stories` task views carry `pending` |
| POST | `/api/stories/:storyId/tasks/reorder` | `{ order: [taskId, …] }` |
| POST | `/api/tasks/:taskId/move` | Judgment move to any position (buckets included) |
| POST | `/api/tasks/:taskId/check-now` | Poll states: queue one check now (DESIGN.md "Polling States") → `{ success, workItem: { id } }`. 404 unknown task; 409 not a poll state, pending task/story, a check already queued or running, or the team not ready (`readiness`: the probe's reason; nothing queued). `GET /api/stories` task views carry `poll` (`TaskPollView`: the record + `nextCheckAt`, `timeoutAt`, `onTimeout`) in a poll state |
| DELETE | `/api/tasks/:taskId` | Delete (drops it from the story; frees the CONWIP token) |

### WorkDefs, Schedules, Templates, WorkItems

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/work-defs` | List (`?status=active` default, `archived`, `all`; each view has `pending`, `executionCount` — WorkItems created for it, CANCELED excluded — and `lastRunAt`, ISO or null) / create (enqueues unless `enqueue:false`; `pending:true` saves it pending, never enqueued; deprecated alias `draft:true`; optional `persona` — an id that resolves, else 400; a non-empty `contextRefs` → 400, the context library is gone) |
| GET/PUT/DELETE | `/api/work-defs/:id` | Get / update / delete any WorkDef. PUT of a definition field is 409 unless it's pending; a cron-only PUT is always accepted, and so is `persona` (`null` clears; Solitary/Scheduled only — 400 on a board task, which takes the workflow state's). A mirrored (External) def: PUT and DELETE are 409 (pull only) |
| POST | `/api/work-defs/:id/activate` | End pending (409 if not pending; `/publish` is a deprecated alias for one release): locks it; Solitary is enqueued unless `{enqueue:false}`, Board runs admission (or enqueues in place), Scheduled waits for its cron. Returns `workItemId` (or null) |
| PUT | `/api/work-defs/:id/persona` | A mirror's persona override (`{ persona: id \| null }`, `MirrorPersonaRequest`), kept in its source's kv (`persona:<defId>`) so re-syncs never touch it; it wins over the item's suggestion and the source's settings. 400 unknown id, 404 unknown def, 409 not a mirror. Returns `{ success, workDef }` (`mirror.personaOverride`) |
| POST | `/api/work-defs/:id/enqueue` | Enqueue a READY WorkItem (409 while pending). On a triage-mode mirror (or a note's container) it's **Triage now**: force a run of the current revision (409 in flight / archived, or — a mirror — while no triage persona resolves for it) |
| POST | `/api/work-defs/:id/archive` \| `/restore` | Archive (also stops cron firing) / restore |
| GET | `/api/work-defs/:id/comments` | The thread |
| POST | `/api/work-defs/:id/comment` | Add a comment |
| GET/POST | `/api/work-defs/:id/attachments` | List / upload |
| GET/DELETE | `/api/work-defs/:id/attachments/:filename` | Serve raw / delete |
| POST | `/api/work-defs/:id/token-usage` | Record usage on the ref (prefers harness `costUsd`) |
| GET | `/api/schedules`, `/api/schedules/:id` | List / get (`id, title, cron, lastEnqueuedAt, pending`) |
| PUT/DELETE | `/api/schedules/:id` | Update (`title`, `cron` validated, `pending` boolean) / delete |
| POST | `/api/schedules/:id/pending`, `/api/schedules/:id/activate` | Make the Schedule pending / active (reversible; activating resumes at the next cron occurrence). Returns `{ success, schedule }` |
| GET/POST | `/api/templates` | List / create |
| GET/PUT/DELETE | `/api/templates/:id` | Get / update / delete |
| GET | `/api/work-items` | List, newest first (`?state=`, `?read=`, `?workDefId=` — one WorkDef's runs, for its detail page's run history — `?limit=&offset=`) — Queue, Inbox, dock. Each claimed item carries its `persona` snapshot. A READY item held back by a directory lease carries `blockedBy: { workItemId, title, directory, memberId, memberName }`; a run on a triage-mode external item carries `triage: true` |
| GET | `/api/work-items/:id` | One item (with its WorkDef's `parent`) |
| POST | `/api/work-items/:id/cancel` | Cancel a READY item |
| POST | `/api/work-items/:id/force-fail` | MORIBUND → FAILED (`{ reEnqueue? }`) |
| POST | `/api/work-items/:id/read` | Mark read (`?read=false` for unread) |
| POST | `/api/work-items/re-enqueue` | `{ ref }` — fresh READY item for a ref with none active |

### Agents

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/agents/register` | Register (`id`, `name`, `directory`, `metadata`, handshake fields, optional per-process `instanceId`, optional `capabilities` — `persona-system-prompt`: the harness puts the claim's persona in its system prompt; `set-model`: it realizes `set-model` directives; unknown values ignored — and optional `models`, the `AvailableModel`s it can use). The reply carries `modelPin` (the user's pin, or null) and `commandTimeoutMinutes` (the team's default command timeout, 0 = off); an unpinned agent that can switch models is also sent the team default (`defaultModel` for its harness) as a pending `set-model` with source `default`; 409 on an unservable `protocolVersion`, an experimental `harness` without `experimental.harnesses`, or a second live leader (`code: "leader_already_connected"`) |
| POST | `/api/agents/heartbeat` | Keep-alive; `{reregister:true}` or `{dismissed:true}` when unknown. Optional `activity` (`{ state: idle\|model\|tool, tool?, since, preview? }`) and `lastProgressAt` (epoch ms): what the harness is doing, kept in memory for the stall check (DESIGN.md "Stalled Teammates"); malformed = not sent, and a heartbeat without it keeps the last report |
| GET | `/api/agents/next-work?agentId=` | Next READY item by directory affinity, skipping items whose directory is leased |
| POST | `/api/agents/claim/:workItemId` | Lease + prompt (409 if not claimable, including "directory busy" when an overlapping item is in flight); records the resolved persona on the WorkItem; `completion` is `poll` when the task's state polls (the run may end WAITED), else `once`; `persona` (`ClaimPersona`, null with none): the role, rendered — left out of `prompt` (`inline: false`) only for a harness that declared `persona-system-prompt`. While a model failover is active, `persona.modelId` is substituted when it is a failed model, and a claim by a `model-failover` harness once the revert timer is up carries `failoverProbe: { modelId }` (the primary; DESIGN.md "Model Failover"); `commandTimeoutMinutes`: the default timeout for the run's shell commands that set none (the state's, else the team's, else 60; 0 = off; DESIGN.md "Stalled Teammates") |
| POST | `/api/agents/work-items/:workItemId/state` | COMPLETE (advances a board task) or FAILED; only the holder (403 otherwise); posts no comment. WAITED + `reason` (≤ 500 chars) ends a poll state's check with "not yet" (DESIGN.md "Polling States"): the item goes WAITED (read), the task stays and its poll record notes the check; returns `waited: true, checks`. 400 (item left in flight) for a task whose state completes once, or non-board work. FAILED + `sessionError` (the agent's model call failed) instead retries: the daemon posts `[retry]`/`[failed]` and returns `retry: { workItemId, attempt, maxAttempts, retryAt }` when it enqueued one; optional `errorKind` (`throttle`/`5xx`/`auth`/`context`/`other`; absent = the daemon classifies the text) and `model` (the failed call's model; absent = the session stats' model) feed the failover. COMPLETE, WAITED and a plain FAILED on a failover probe end the failover |
| GET/POST | `/api/agents/comments/:workItemId` | Read / post comments on the item's ref |
| POST | `/api/agents/work-items/:workItemId/attachments` | Upload to the ref |
| POST | `/api/agents/work-items/:workItemId/proposals` | `propose_work`: an analysis (`body`, `outcome`, `proposals`) on a triage item — a note's, or a triage-mode external item's (returns `workDefId`, plus `thoughtId` for a note). Holder-only (403), triage-only (400), validated (400 with a fixable message) |
| POST | `/api/agents/:id/session-stats` | After every turn and on a model switch: `contextTokens`, `contextWindow`, `contextPercent` (each nullable), `costUsd` (the session's running total), `model` (`{id, name, provider}` or null). In memory; cleared on (re)register. Optional — an agent that never sends it shows no numbers |
| POST | `/api/agents/:id/usage` | One run: tokens incl. cache, `costUsd`, `model`, `kind` (`work`\|`pairing`\|`chat`\|`other`), optional `workItemId` |
| GET | `/api/agents` | Members (with handshake fields, `session` — the last session stats, or null — `modelSwitching`, `models`, `modelPin`, and `activity`, `lastProgressAt` — the last heartbeat report, or null — `stalled`: `{ since, activity, stallMinutes, workItemId }` while stalled, else null — and `interruptSupported`, `lastInterrupt` — the latest `interrupt` ask, `{ id, status, error, createdAt, updatedAt }`, or null) + the daemon's `protocolVersion` and `daemonVersion` |
| POST | `/api/agents/:id/models` | `{ models: AvailableModel[] }`: the harness's available models changed (cleaned: entries without an id dropped, `name`/`ref` filled, duplicates once). In memory; replaced on (re)register |
| GET | `/api/agents/:id/model` | `{ supported, models, pin, current, lastChange }` — can its harness switch, what it can use, the user's pin, the session's model, the latest `set-model` (status, `error`) |
| POST | `/api/agents/:id/model` | `{ model: string \| null, reason? }`: a `set-model` (source `user`) for that agent — the assistant by the leader's id. Supersedes a pending one. 201 with the directive; 400 bad model; 404 unknown; 409 `unsupported: true` when its harness didn't declare `set-model`. The pin is set (or cleared) when the agent reports it done (DESIGN.md "Choosing a Model") |
| POST | `/api/agents/model` | `{ model, scope: "teammates", reason? }`: the same for every live pool teammate (not the leader); `{ directives: [{memberId, directiveId}], unsupported: [ids] }` |
| POST | `/api/agents/model/default` | The team default model (`defaultModel`, per harness) to every live agent without a pin (teammates and the assistant) as a `set-model` with source `default` — `null` where its harness has none, dropping an earlier default; an agent with a user pick pending counts as pinned. `{ directives: [{memberId, directiveId, model}], pinned: [ids], unsupported: [ids] }`. (At registration the daemon sends it to an unpinned agent on its own: daemon/default-model.ts.) |
| GET | `/api/failover` | The team-wide model failover (`FailoverView`, DESIGN.md "Model Failover"): `enabled`, `active`, `from` (the primary) → `to` (the entry in use), `replaces`, `since`, `trips` (`[{ at, from, to, kind, failures }]`), `nextProbeAt`, `probe`, `exhausted`, `recentFailures` |
| POST | `/api/failover/end` | "End failover now": back to the primary, every agent sent a substitute sent `model: null` (source `failover`). `{ success, failover }`; not an error when none is active |
| GET | `/api/failover/notes` | The Inbox's failover notes, newest first (`FailoverNotesResponse`: `[{ id, startedAt, updatedAt, lines: [{ at, text }], read, ended }]`), one per episode; `?read=false` only the unread |
| POST | `/api/failover/notes/:id/read` | Mark a note read (`?read=false`: unread); 404 unknown |
| POST | `/api/agents/:id/interrupt` | `{ reason? }`: **Interrupt** a stalled teammate (DESIGN.md "Stalled Teammates") — an `interrupt` self-directive its harness realizes at once: abort the run in flight (its tool's process tree too), keep the item, nudge the agent to find out why it hung. 201 with the directive (one still pending is returned, not doubled); 400 a non-string reason; 404 unknown; 409 `unsupported: true` when its harness didn't declare `interrupt` (the UI suggests Pair) |
| GET | `/api/stalls/notes` | The Inbox's stall notes, newest first (`StallNotesResponse`: `[{ id, memberId, memberName, workItemId, workItemTitle, workDefId, parent?, since, notedAt, activity, stallMinutes, read, ended, endedAt }]`), one per stall episode; `?read=false` only the unread |
| POST | `/api/stalls/notes/:id/read` | Mark a stall note read (`?read=false`: unread); 404 unknown |
| DELETE | `/api/agents/:id` | Unregister. `?dismiss=true` leaves a tombstone and queues a `dismiss` directive that closes its tmux window once it exits (never the leader's). A dismissed id deregistering on its way out gets 200 |
| GET | `/api/agents/:id/directives` | Self-handled directives (`new-session`, `resume-session`, and `set-model` / `interrupt` for an agent that declared it) — the leader's chat mirror and every teammate poll it |
| POST | `/api/agents/:id/directives` | `{ action: "new-session" }`: reset that agent's session (the Team tab's Reset) — a `new-session` for the agent itself (`resetMemberSession`). `{ action: "reload-extension" }`: reload its extension in place, keeping the session (the skew banner's Restart, for an agent behind the daemon; `requestExtensionReload` — a pending one is returned, not doubled); 409 `unsupported: true` for a harness that didn't declare `reload-extension`. 400 for any other action, 404 for an unknown agent |
| PUT | `/api/agents/:id/directives/:directiveId` | Mark one done/failed (`{ status, error? }`, the reason kept on the directive); a done user `set-model` sets the agent's pin |
| POST | `/api/agents/:id/focus` | Bring that agent's window to the front, in the backend it was started under (`memberTerminal`: its `terminal`/`terminalSession`/`terminalWindow` metadata, else `tmuxSession`/`tmuxWindow`, else its name in `config.tmuxSession`; tmux: `select-window`; herdr: `tab focus`) — the leader's `/ppt-hop`. 404 for an unknown agent, 409 with the reason when the window can't be selected |
| GET/POST | `/api/leader/directives` | Pending queue for the leader (self-handled actions, `spawn` and `dismiss` excluded — the daemon realizes those, so a current leader has nothing to poll and doesn't) / create (`spawn` gets a generated `params.name`; an experimental `params.harness` is refused with 400 unless opted in; a spawn the daemon can't realize is created `failed` with the reason and fix; `reset-session` — from an older UI — needs a known `memberId` and is translated like `POST /api/agents/:id/directives`) |
| PUT | `/api/leader/directives/:id` | Update status |
| GET | `/api/spawn-requests` | `{ requests (pending spawns), failed (failed spawns with reasons) }` |
| DELETE | `/api/spawn-requests/:id` | Mark a spawn directive `cancelled` (stops a pending one; clears a failed one from the list) |
| GET | `/api/agents/:id/transcript/stream` | SSE; subscribing is watching. `hello {entries}` then `entry` upserts; another `hello` when the agent backfills |
| GET | `/api/agents/:id/transcript/watch` | Agent: `{ watched, backfill: true }` (`backfill`: this daemon takes a backfill batch) |
| POST | `/api/agents/:id/transcript` | Agent: batched `{ entries }`; recorded only while watched. With `backfill: { omitted }`, the entries are the session so far and replace the buffer |
| GET | `/api/agents/:id/transcript` | Snapshot `{ entries, watched }` |
| POST | `/api/agents/:id/pair` | Start pairing (404 unknown, 400 leader) |
| POST | `/api/agents/:id/messages` | `{ text, mode: "queue"\|"steer" }` (409 unless paired). For the leader (the assistant's terminal view): no pairing — always accepted (even offline) and appended to the assistant inbox as a `web` message carrying `mode`; pair/release stay teammate-only |
| POST | `/api/agents/:id/release` | `{ action: "resume"\|"complete"\|"fail" }` |
| GET | `/api/agents/:id/pairing/state` | UI: `{ paired, since, pendingRelease }` |
| GET | `/api/agents/:id/pairing` | Agent: drains `{ paired, release, messages }` |

### Assistant chat

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/assistant/start` | Start the assistant (the leader) in `<tmuxSession>:leader`, in the project directory (daemon/leader-start.ts): 201 `{ success, status: "started", session, window, cwd, terminal, attach, envWarning, envPath, envKeys }` (`terminal`: the backend, `attach`: the command that shows the window); 200 `{ status: "already-running", … }` when its window exists with its agent or a leader is connected (never a second one); 409 `{ error, code, reason, fix }` when the daemon can't reach the configured terminal or the default harness has no usable `leader` template. Start only — no stop/restart |
| GET | `/api/assistant/messages` | `{ session, messages, thinking, chatAgent }`; `?sessionId=` for an earlier session |
| POST | `/api/assistant/messages` | Send (always succeeds); `replyTo`, `origin: "tui"` for mirrored terminal input |
| DELETE | `/api/assistant/messages/:id` | Delete one message |
| GET | `/api/assistant/stream` | SSE: `hello`, `message`, `message-deleted`, `delivery`, `thinking`, `session` |
| GET | `/api/assistant/inbox?agentId=` | Leader only: queued messages with resolved quotes |
| POST | `/api/assistant/inbox/ack` | `{ ids, state }`; empty `ids` + `read` promotes all delivered |
| POST | `/api/assistant/bubbles` | Mirror one bubble `{ content, failed? }` |
| GET/POST | `/api/assistant/thoughts` | Reasoning peek: read / `{chunk}` \| `{clear:true}` \| `{thinking}` |
| POST | `/api/assistant/session` | Report the backing Pi session file |
| GET | `/api/assistant/sessions` | List sessions, newest first |
| POST | `/api/assistant/sessions/new` | Snapshot + end the active session; emit `new-session` |
| POST | `/api/assistant/sessions/:id/resume` | Reopen; emit `resume-session` (`contextRestored:false` if no file) |
| GET | `/api/assistant/sessions/:id/snapshot` | The session's markdown |
| GET/PUT | `/api/assistant/persona` | `{ personaId, persona, entry }` (the `assistant.persona` selection, what it resolves to, the selected persona) + effective system prompt (`ASSISTANT_CHAT_FRAMING`, then the persona), and — when the persona names a `model` — `modelId` / `modelProblem` (the alias resolved for the leader's harness) / swap (ends + snapshots the session; `null` = default) |

### Personas, Thoughts, Usage

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/personas[?kind=teammate\|triage\|assistant]` | The whole library (team, built-in, package); `kind` lists hinted personas first (`kind=worker` is a deprecated alias of `teammate`) |
| POST | `/api/personas` | Create a team persona (`id` optional — from the title, `-2`… on collision; optional `tools`, `skills`, `model`, `requires`); linted (body and settings): errors → 400, `warnings` returned |
| GET | `/api/personas/:id` | `{ persona, usedBy }` (`:id` is `{.+}`: package ids contain `/`) |
| PUT | `/api/personas/:id` | Update a team persona (linted; absent fields kept, a settings field set to null removed); 409 for a read-only (built-in/package) one |
| DELETE | `/api/personas/:id` | Delete a team persona; 409 read-only, **409 + `usedBy`** while referenced |
| GET | `/api/personas/:id/usage` | `{ usedBy }` |
| POST | `/api/personas/:id/duplicate` | Copy any persona into the team library (`{ id?, title? }`; `duplicatedFrom` set) |
| DELETE | `/api/notices/:id` | Dismiss a `/api/status` notice (404 unknown) |

### Onboarding

The Welcome checklist (DESIGN.md "First run: a checklist, not a tour"; `daemon/onboarding.ts`,
`routes/onboarding.ts`). Steps are derived from team state on every request; only the
`onboarding.*` marks are stored, in the settings table.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/onboarding` | `OnboardingResponse`: `steps` (`[{ id, done, at? }]` in order — `leaderOnline` (a leader is online), `teammateOnline` (a pool teammate online, or any WorkItem ever claimed), `firstTaskCreated` (an authored WorkDef; a note's triage container and an external mirror don't count), `firstRunStarted` (a WorkItem claimed: IN_PROGRESS/MORIBUND/COMPLETE/FAILED), `firstRunReviewed` (a COMPLETE/FAILED item marked read), `assistantUsed` (any user chat message; `at` = the first), `thoughtCaptured` (any note, archived included; `at` = the oldest)), `complete`, `visible` (show the card: reopened, or not dismissed, not completed and no history), `hasHistory` (≥ 3 finished runs), `dismissedAt` / `reopenedAt` / `completedAt` (ISO or null), `sampleTask` (`{ title, goal, acceptanceCriteria, directory — the leader's, else null —, persona: "builtin:teammate" }`, null while `tasks` is off). The first response with every step done stores `completedAt` |
| POST | `/api/onboarding/dismiss` | Store `dismissedAt`, clear `reopenedAt`; returns the `OnboardingResponse` |
| POST | `/api/onboarding/reopen` | Store `reopenedAt`, clear `dismissedAt` (the card shows even for a complete team or one with history); returns the `OnboardingResponse` |
| POST | `/api/onboarding/sample-task` | The card's Run: `{ title?, goal?, acceptanceCriteria?, directory? }` (each defaults to `sampleTask`'s) → a Solitary WorkDef with `builtin:teammate`, enqueued; `201 { success, workDefId, workItemId }`. 400 when there's no `directory` and no leader online; 403 while `tasks` is off |
| GET/POST | `/api/thoughts` | List (`?status=`) with groups / create (auto-placed unless x/y given) |
| GET/PATCH/DELETE | `/api/thoughts/:id` | Get / partial update / hard delete |
| POST | `/api/thoughts/positions` | Batch geometry for one gesture |
| POST | `/api/thoughts/:id/archive` \| `/restore` | Toggle archived |
| POST | `/api/thought-groups` | Create `{ title, memberIds? }` |
| PATCH/DELETE | `/api/thought-groups/:id` | Rename / ungroup (notes stay) |
| GET | `/api/usage/daily?days=&tzOffset=` | Per-day usage by kind + totals + peak |
| GET | `/api/usage/day?date=&tzOffset=` | One day's runs, most expensive first |
