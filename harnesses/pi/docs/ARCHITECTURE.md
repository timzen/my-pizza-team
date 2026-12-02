# Architecture

This document explains how pi-pizza-team is structured internally, for developers who want to modify or extend the codebase.

## Overview

pi-pizza-team is a **thin Pi extension** that connects to the my-pizza-team daemon. It does NOT own any state — all data operations go through the daemon's HTTP API.

The extension operates in one of three roles:

```
┌─────────────────────────────────────────────────────────────┐
│  Extension loads (src/index.ts)                              │
│                                                              │
│  Which --ppt-* flag is set?                                 │
│  ├── --ppt-lead → setupLeader()                             │
│  │         • Register with daemon as "leader" agent          │
│  │         • No tmux: slash commands are daemon calls        │
│  │         • Register LLM tools + slash commands             │
│  │         • Show status widget                              │
│  │         • ALSO the chat agent (ChatMirror):               │
│  │             pull inbox → sendUserMessage (steer mid-run)  │
│  │             mirror prose → bubbles, reasoning → thoughts  │
│  │             inject daemon-vended persona as system prompt │
│  │                                                          │
│  ├── --ppt-assistant → retired (notice only)                │
│  │                                                          │
│  ├── --ppt-teammate (or --ppt-worker) → setupTeammateRole() │
│  │         • Register with daemon as "teammate" agent        │
│  │         • Poll for work → claim → execute → done       │
│  │         • Register permission bypass                      │
│  │         • Listen for agent_end to capture results         │
│  │                                                          │
│  └── (none) → Extension is inactive                         │
└─────────────────────────────────────────────────────────────┘
```

## Module Map

```
src/
├── index.ts              # Entry point: flag registration, role detection, setup
├── client.ts             # DaemonClient: unified HTTP client for all daemon API calls
├── leader.ts             # Leader role: registration, slash commands (daemon calls — never tmux), the chat
├── teammate.ts           # TeammateLoop: poll → claim → work → set-state (COMPLETE/FAILED) → fresh session loop
│                          #   (claims only between runs; completes only on the work prompt's own run)
├── chat.ts               # ChatMirror: mirrors the daemon chat ⇄ the leader's Pi session (no turns)
├── bubbles.ts            # splitIntoBubbles: assistant prose → chat bubbles (fence/list aware)
├── transcript.ts         # TranscriptMirror: an agent's live session → daemon, only while watched in the web UI
├── session-transcript.ts # attachTranscriptMirror (the one pi.on wiring) + deliverWebMessage — teammate AND leader
├── pairing.ts            # WebPairing: polls web-pairing intent (pair / messages / release) for a teammate
├── usage.ts              # summarizeRun: a run's tokens (incl. cache read/write), cost, model, last prose
├── session-stats.ts      # readSessionStats: model, context fill (ctx.getContextUsage), session cost (footer arithmetic)
├── tools.ts              # LLM-callable tools (shared across roles, all via daemon API)
├── features.ts           # Feature toggles: which leader tools each kind owns (FEATURE_TOOLS),
│                         #   applyFeatureTools (pi.setActiveTools), featurePromptNote
├── wait-tool.ts          # WAIT_TOOL / setWaitToolActive: wait_for_next_check active only for a poll claim
├── persona-prompt.ts     # The claim's persona as the `teammate_persona` system-prompt section
│                         #   (applyPersonaSection, personaSystemPromptText)
├── persona-scope.ts      # The persona's tools/skills enforced: MPT_PROTOCOL_TOOLS, PersonaToolScope,
│                         #   checkToolCall, filterSkills / checkSkillCommand, scopeProblems
├── persona-model.ts      # The persona's model applied: findModel, modelProblem, PersonaModelSwitch
│                         #   (pi.setModel once per key — applyTarget — restore afterwards)
├── model-choice.ts       # The effective model: availableModels + ModelListReporter, ModelPreferences.resolve
│                         #   (probe ?? failover substitute over pin ?? persona ?? team default ?? Pi's),
│                         #   SetModelRealizer (set-model)
├── model-error.ts        # classifyPiModelError: a failed run's error kind (throttle/5xx/auth/context/other)
├── stats-report.ts       # attachSessionStats: the Team tab's stats, reported by teammate and leader alike
├── activity-report.ts    # attachActivity: the heartbeat's activity report (runtime/activity.ts), for the
│                         #   daemon's stall check — teammate and leader alike
│                         #   (Interrupt: runtime/interrupt.ts InterruptRealizer, wired in index.ts)
├── command-timeout.ts    # CommandTimeoutDefault: a bash call with no timeout gets commandTimeoutMinutes
│                         #   (tool_call); a defaulted timeout's error says so (tool_result) — teammate only
├── persona-mcp.ts        # The persona's requires.mcp checked: knownMcpServers (Pi's mcp.json files,
│                         #   read-only, + getMcpServers), mcpRequirementProblem
├── permissions.ts        # Dynamic yoloMode toggling + ppt-autonomous authorizer chain link;
│                         # also keeps the leader/chat agent unblockable on remote-driven runs
├── readiness.ts          # Host readiness probe (leader-run): exit 0 = ready, non-zero = not ready
└── shared/                # GENERATED by the repo root's `npm run sync-shared` — do not edit
    ├── types.ts          # Constants from shared/types.ts: team dirs, DEFAULT_DAEMON_URL, harness templates
    └── agent-protocol.ts # Verbatim copy of shared/agent-protocol.ts: PROTOCOL_VERSION, feature toggles,
                          #   the agent routes' reply types
```

## Data Flow

All state is owned by the **my-pizza-team daemon**. The extension is a pure client.

### Teammate (agent protocol)

```
┌─────────────────────────────────────────────────────────┐
│  TeammateLoop  (work model: teammates never move tasks) │
│                                                          │
│  1. GET  /api/agents/next-work?agentId=X                 │
│     └── a READY WorkItem (chosen by directory affinity)  │
│     └── skipped while a Pi run is in flight (run owner-  │
│         ship: see below)                                 │
│  2. POST /api/agents/claim/:workItemId  (→ IN_PROGRESS)  │
│  3. pi.sendUserMessage(claim.prompt)                     │
│     └── daemon-assembled prompt (state persona + task), │
│         delivered verbatim; agent cds to the story dir   │
│  4. agent_end event fires **for that prompt's own run**  │
│     └── handleAgentComplete(lastAssistantMessage)        │
│         ├── foreign run (prompt not started yet) → skip  │
│         ├── interrupted by the user → skip (item kept;   │
│         │   the nudge is its next run)                   │
│         ├── item failed via the `fail` tool → skip       │
│         ├── check waited (`wait_for_next_check`) → skip │
│         ├── session errored (stopReason "error") →       │
│         │   POST .../state FAILED + sessionError; the    │
│         │   daemon posts [retry]/[failed] and retries    │
│         └── else POST .../work-items/:id/state COMPLETE  │
│             └── daemon advances the task mechanically    │
│  5. Back to step 1                                       │
└─────────────────────────────────────────────────────────┘
```

**Run ownership.** The work prompt is delivered as a `followUp`, which Pi only
hands over once the agent stops — so an `agent_end` may belong to a *different*
run (a slash command like `/ppt-fresh-session`, a lead steer, the previous
item's wrap-up). Completing on such a run marked a just-claimed WorkItem
COMPLETE before the teammate had read the prompt, and the item appeared in the
daemon's Inbox as unread completed work while the teammate was visibly still
working on it. Two guards, both in `TeammateLoop`:

- `agentRunning` (set by `handleAgentStart`, cleared by `handleAgentEnd`, both
  wired unconditionally in `index.ts`) — the loop never claims mid-run.
- `awaitingWorkRun` (set just before the prompt is delivered, cleared by the
  next `agent_start`) — `handleAgentComplete` returns early while it is set, so
  a foreign `agent_end` doesn't complete the item (and its usage is reported as
  `other`, not billed to the item — `ownsCurrentRun`). The item stays
  IN_PROGRESS and is completed by its own run's `agent_end`.

**Errored sessions are not completions.** When the model call fails (a Bedrock
503, missing credentials) Pi ends the run with an empty, zero-token assistant
message whose `stopReason` is `"error"`. `summarizeRun` reports that as
`sessionError` (final message only; an abort or an empty-but-successful reply
doesn't count), and `handleAgentComplete` then calls
`client.failWorkItemForSessionError` instead of posting `[done]` + COMPLETE. The
daemon retries with backoff and owns the comments (my-pizza-team docs/DESIGN.md
"Errored Sessions Retry"); the loop just releases the item and takes a fresh
session.

**Usage reporting (every run).** Each `agent_end` — teammate and leader — sums
the run with `summarizeRun` (`src/usage.ts`: input, output, **cache read/write**,
Pi's cost) and posts it to `POST /api/agents/:id/usage` with a kind: a
teammate's own work run → `work` (+ `workItemId`); a run while paused/pairing →
`pairing` (+ the held item); a foreign run → `other`; the leader → `chat`. The
kind is decided before completion/release changes loop state.

**Session stats (teammates and the leader, every turn).** On `turn_end`, `agent_end`,
`session_compact`, and `model_select` (with the event's new model) — and once at setup, as the fresh session's baseline — the
agent (src/stats-report.ts `attachSessionStats`) posts `readSessionStats(ctx)` (`src/runtime/session-stats.ts`) to
`POST /api/agents/:id/session-stats`: `ctx.getContextUsage()` (tokens, window,
percent; null when Pi doesn't know yet), `ctx.model` (id, name, provider), and the session's cumulative cost,
summed over every entry exactly as Pi's footer does. Unchanged numbers aren't
re-sent; after a daemon restart (`reregister`) the last report is sent again.
Display-only: failures are swallowed.

**Activity (teammates and the leader, every heartbeat).** src/activity-report.ts
`attachActivity` feeds an `ActivityTracker` (`src/runtime/activity.ts`) Pi's
`agent_start`, `turn_end`, `tool_execution_start`, `tool_execution_end` and
`agent_end`. Each heartbeat carries its `report()`: `activity` (`idle`, `model`, or
`tool` with the tool's name, start time and a one-line, redacted preview of its
input — bash's command, a file tool's path, never contents) and `lastProgressAt`
(a turn or tool call completed, or a run started or ended). The daemon flags a
teammate that holds a claimed item with no progress past `stallMinutes` as stalled
(my-pizza-team docs/DESIGN.md "Stalled Teammates"). A tool that never returns is
exactly what this sees: its heartbeat keeps flowing, its progress doesn't.

**Interrupt (teammates).** The teammate registers with the `interrupt` capability, so
the web UI's Interrupt (`POST /api/agents/:id/interrupt`) reaches it as an
`interrupt` self-directive. `TeammateLoop.pollSessionDirectives` hands it to
`onInterruptDirective`, which index.ts wires to `InterruptRealizer`
(`src/runtime/interrupt.ts`): with a work item held, autonomous, and a run in flight,
it reads the activity (the stuck tool's preview), calls `loop.markInterrupted(item)`
so the aborted run's agent_end is *not* a completion (handleAgentComplete skips it
once; the item stays claimed), and aborts with `ctx.abort()` — Pi's own Escape path:
the bash tool kills its command's whole process group. On `agent_settled` (before the
set-model realizer) it sends the nudge with `loop.sendWorkFollowUp` — a `followUp`
marked as the item's own next run, so the item completes when that run ends — and
reports the directive done. Otherwise it is failed with the reason (no item, paired,
no run in flight). tests/interrupt.test.mjs runs it against Pi's real bash tool on a
hung subprocess.

**Reload the extension (teammates).** The teammate registers with the
`reload-extension` capability, so the Team tab's skew banner can bring a teammate left
behind by `mpt upgrade` onto the extension on disk. A new session can't: Pi's loader
caches an extension's module across `ctx.newSession()` and clears it only on a reload.
`TeammateLoop.pollSessionDirectives` takes a `reload-extension` only while idle,
autonomous and holding no item (Pi refuses to reload mid-run, and the reloaded
instance's loop knows nothing of an item or a pairing) — until then it stays pending —
acks it, and calls `onReloadDirective`, which queues `/ppt-reload-extension`:
`ctx.reload()`, keeping the session, with the shutdown skipping deregistration as for a
fresh session. The new code's `session_start` re-registers the same member with its new
`harnessVersion`. tests/reload-extension.test.mjs; end to end on a real Pi,
my-pizza-team tests/e2e/pi-reload-extension.test.ts.

**Default command timeout (teammates).** Pi's bash tool takes an optional `timeout`
(seconds) and has no default, so `CommandTimeoutDefault` (src/command-timeout.ts,
attached in index.ts) fills it in `tool_call` for a bash call that sets none — nested
calls from codemode too — with `loop.commandTimeoutMinutes`: the claim's
`commandTimeoutMinutes` for the item in hand (`TeammateLoop.heldCommandTimeout`), else
the team's from the registration reply (`teamCommandTimeoutMinutes`), else 60; 0 = off.
An explicit `timeout` is never changed. When a defaulted call times out, `tool_result`
appends a note to Pi's "Command timed out after N seconds": it was MPT's default, and
to re-run with an explicit, larger `timeout` if the command needs more
(my-pizza-team docs/DESIGN.md "Stalled Teammates"). tests/command-timeout.test.mjs
checks it against Pi's real bash tool.

**Triage answers (`propose_work`).** A teammate holding a triage item — a note's, or
an external source's item in triage mode (my-pizza-team docs/DESIGN.md "External
sources") — posts its analysis with `propose_work` (src/tools.ts → `client.proposeWork` →
`POST /api/agents/work-items/:id/proposals`): prose, an `outcome`
(`proposals`/`nothing`/`question`), and structured proposals. The daemon validates and
returns a message the agent can act on, so a malformed proposal is a retry rather than
a broken thread. The tool creates nothing — accepting is the author's decision.

**The persona, in the system prompt.** The teammate registers with
`capabilities: ["persona-system-prompt"]`, so the daemon leaves the `## Your Role`
block out of the work prompt and sends the claim's `persona` instead
(my-pizza-team docs/DESIGN.md "The persona in the system prompt"). The loop holds
it for exactly the claimed item (`TeammateLoop.persona` / `personaId`): set on
claim, replaced by the next claim, dropped whenever the item ends (complete, fail,
wait, a session error's retry) and on stop. A `before_agent_start` hook in
index.ts writes it into every run's `systemPromptOptions.sections` as
`teammate_persona`, or deletes that section when nothing is held, so a reused
session never carries an earlier item's persona and Pi patches only that section
(src/persona-prompt.ts; a Pi without sections gets it appended to the system
prompt). A persona the daemon kept inline (`inline: true`) is not added again.

**The persona's tools and skills.** The same persona's `tools` and `skills`
(my-pizza-team docs/DESIGN.md "Persona settings") scope the run
(src/persona-scope.ts). The loop reports each persona change
(`onPersonaChange`: at claim, and null when the item ends), and every
`before_agent_start` re-applies it (`applyPersonaScope`): `PersonaToolScope`
sets the active tools to those the persona permits (allow, default all, minus
deny) — remembering what it took away and putting it back once no policy is
held — mirrors that into the run's `selectedTools`, and trims
`systemPromptOptions.skills` to the persona's. A `tool_call` hook blocks
anything else (`checkToolCall`; nested calls carry `parentToolCallId`) and an
`input` hook refuses `/skill:<name>` for other skills (`checkSkillCommand`).
`MPT_PROTOCOL_TOOLS` — every tool tools.ts registers — are never removed or
blocked, and never added either (features.ts and wait-tool.ts own their
presence). `scopeProblems` lists what can't be applied; the teammate posts it
once per item on the thread (`reportScopeOnce`), the leader — scoped by the
assistant persona (`ChatMirror.personaScope`) — notifies once per persona.

**The persona's model.** A persona's `model` alias arrives resolved: the claim's
`persona.modelId` (the daemon maps the alias for this harness via the team's
`modelAliases.pi`; null when unmapped or switched off — the daemon comments on
the thread then). `PersonaModelSwitch` (src/persona-model.ts) looks it up
(`findModel`: `<provider>/<model>`, or a bare id exactly one provider has) and
calls `pi.setModel` in `onPersonaChange` at claim — which `TeammateLoop` awaits
before sending the work prompt — once per work item, so a `/model` while pairing
stands; `before_agent_start` re-checks it (a no-op for the same item, a restore
with none held). When the item ends (`onPersonaChange(null)`) the model from
before the switch is put back. An id Pi doesn't know, or a `setModel` refusal (no
credentials), keeps the current model and is posted once on the thread. The
leader does the same for its assistant persona (`GET /api/assistant/persona`
`modelId`, once per persona + id, a UI warning for problems and the daemon's
`modelProblem`). The persona's model is one input of the effective model (next
paragraph): `applyTarget` is what both roles call. Usage needs nothing extra: `summarizeRun` takes the model from the
run's assistant messages, and `setModel` fires `model_select`, which re-reports the
session stats (the Team tab's model).

**The effective model and `set-model`** (my-pizza-team docs/DESIGN.md "Choosing a
Model"; src/model-choice.ts). Both roles register with the `set-model` capability
and their `availableModels` (`ctx.modelRegistry.getAvailable()` — models with
credentials — each with `ref` `provider/id`); `ModelListReporter` re-sends the
list (`POST /api/agents/:id/models`) on `agent_settled` and `model_select` when it
changed. `ModelPreferences.resolve` is the one place the model is decided:
the user's pin ?? the persona's model (held item / assistant persona) ?? the team
default ?? Pi's default (null: the switch restores) — with the failover
substitute in its place when that model (Pi's default: `PersonaModelSwitch.baseModel`)
is one of the substitute's `replaces`, and a claim's `failoverProbe` above
everything for that item (`TeammateLoop.failoverProbe`; my-pizza-team
docs/DESIGN.md "Model Failover"). Both roles declare `model-failover` for that. The pin comes from
the registration reply's `modelPin`, so every fresh session starts on it (applied
at setup, before any claim); its key is the same across items, so a pinned
teammate doesn't switch back and forth between them. `set-model` directives come
through the self-directive poll (`TeammateLoop.onModelDirective`,
`ChatMirror.onModelDirective` — they don't roll the session) into
`SetModelRealizer`: busy from `agent_start` to `agent_settled`, it holds a
directive that arrives mid-run until the run settles, then checks the model
(`modelProblem`: known and available), sets the source's preference (`user` → pin,
`default`, `failover`), re-applies the effective model and marks the directive
done — or failed with the reason, the preference put back. `session_shutdown`
stops it; what waited stays pending for the next instance.

**Error kinds.** A run whose final assistant message failed (`summarizeRun` →
`sessionError`, with the message's stopReason and `provider/model`) is sent to
the daemon with `errorKind` from `classifyPiModelError` (src/model-error.ts): Pi's
providers format errors stably — Bedrock's exception classes as "Throttling
error:" / "Service unavailable:" / "Internal server error:", other HTTP errors as
"<provider> API error (<status>)" — so those are read first, then the shared
`classifyModelError`. The daemon's failover trips on it.

**The persona's required MCP servers.** `requires.mcp` is only checked: in
`onPersonaChange` at claim, `mcpRequirementProblem` (src/persona-mcp.ts) compares
the list with the servers this Pi has — `<agent dir>/mcp.json`
(`PI_CODING_AGENT_DIR`, else `~/.pi/agent`), `<cwd>/.pi/mcp.json` when
`ctx.isProjectTrusted()` (a project entry without `command`/`url`/`type` only
overrides `enabled`), and extension registrations (`pi.getMcpServers()`, where this
Pi has it) — the way Pi's built-in MCP support reads them, never writing. A missing
or disabled server is posted once per item on the thread; the work goes on. Nothing
is started or installed. cli/pi-config.ts reads the same files for `mpt doctor`.

**Poll states (`wait_for_next_check`).** A claim says `completion: "poll"` when the
task's workflow state polls (my-pizza-team docs/DESIGN.md "Polling States"): each
run is one check that ends done, fail, or **wait**. The loop reports every claim's
completion (`onClaimCompletion`), and setup keeps `wait_for_next_check` in Pi's
active tool set only for `poll` (`setWaitToolActive`, src/wait-tool.ts; it starts
withdrawn). The tool sends `client.waitWorkItem` → `POST .../state`
`{ state: "WAITED", reason }`; once the daemon accepts it, it posts `[wait] <reason>`
(plus `details`) and marks the item ended, so the run's `agent_end` doesn't
complete it. A refused wait leaves the item the agent's to finish.

Rework needs no special path: a human moves the task back into a teammate state,
which enqueues a fresh READY WorkItem, and the next poll discovers it like new
work — with the human's comments in the prompt. "Giving up" is the agent
composing a comment + `FAILED` (the `fail` tool); the task is left stuck for a
human. See the daemon's docs/DESIGN.md "The WorkItem".

### Leader (the daemon does the tmux work)

```
┌─────────────────────────────────────────────────────────┐
│  Leader                                                  │
│                                                          │
│  1. POST /api/agents/register (name=leader), reporting   │
│     its --ppt-terminal* flags as opaque metadata         │
│  2. Heartbeat every 30s; re-register when the daemon     │
│     forgot us (registerWithDaemon is retryable)          │
│  3. User tools → POST /api/stories, /api/stories/:id/tasks │
│  4. /ppt-* commands → daemon calls (below)               │
└─────────────────────────────────────────────────────────┘
```

**The leader never runs tmux.** The daemon is the only thing that touches the
terminal multiplexer (my-pizza-team docs/DESIGN.md "The Daemon Is the
Supervisor"); `tests/structure.test.mjs` fails if a tmux command appears anywhere
in `src/`. There is no leader-directive poll either: the daemon realizes `spawn`
and `dismiss` itself, and a reset goes to the agent it's for. The slash commands:

| Command | Daemon call |
|---------|-------------|
| `/ppt-spawn [name] [cwd]` | Validates the cwd (`validateSpawnCwd`), then `POST /api/leader/directives` `spawn` with `{ cwd, name? }`; `awaitSpawn` polls `GET /api/spawn-requests` (up to 15s) and reports the name, the failure's reason, or that it's still pending |
| `/ppt-dismiss <name>` | Looks the name up in `GET /api/agents`, then `DELETE /api/agents/:id?dismiss=true` (the UI's dismiss). An unknown name is an error — there is no direct window close |
| `/ppt-hop <name>` | `POST /api/agents/:id/focus`: the daemon selects the agent's window |
| `/ppt-status` | `GET /api/status` plus the teammates from `GET /api/agents` |

**Registration is retryable, not one-shot.** The leader may start while the
daemon is down — or the daemon may restart and forget the registration — so
`registerWithDaemon()` is retried from the heartbeat loop until it succeeds, and
re-runs whenever a heartbeat reports `dismissed`/`reregister`.

### Transcript mirror (teammates and the leader; the web UI's watch view)

Each teammate runs a `TranscriptMirror` (`src/transcript.ts`) so the web UI can
show its session live at `/teammates/:id` (my-pizza-team docs/DESIGN.md "Watching and Pairing with a Teammate").
The leader runs one too, for the assistant's terminal view (the web dock at
Full page). Both are wired by the same `attachTranscriptMirror`
(`src/session-transcript.ts`) and take web messages through the same
`deliverWebMessage` — the teammate from its pairing poll, the leader from its
chat inbox (`ChatMirror.onDeliver`) — so the two views are identical by
construction (tests/session-transcript.test.mjs).
It's **watch-only** — nothing flows into Pi — and **streams only while watched**:

```
every 2s   GET /api/agents/:id/transcript/watch → { watched, backfill }
watch start → current session so far → POST …/transcript { entries, backfill: { omitted } }
while watched, Pi events → coalesced entries → POST /api/agents/:id/transcript (every ~150ms)
   session_start (mirror start)  → { kind: "session" }             (fresh session per work item)
   input                         → { kind: "user", origin: tui|extension }
   agent_start / agent_end       → { kind: "run", state }
   message_start/update/end      → { kind: "message", key: msg:<instance>:<n>, text, thinking }
   tool_execution_start / _end   → { kind: "tool", key: tool:<callId>, name, args | state, result }
```

Keyed entries are upserts on the daemon. `message_update` is cumulative per
message, so a viewer who arrives mid-reply gets the whole message on the next
update; a burst of token updates (and a tool's start+end) collapse into one
pending entry per key before each flush. An unwatched teammate sends nothing.
When watching starts (and the daemon's watch poll says `backfill: true`), the
mirror first sends the current session so far as one backfill batch — built
with the same entry builders, capped at 200 entries / 400k chars with the
omitted count — which replaces the daemon's buffer; live entries follow. Tool
output/args are clipped to previews (the session file has the full thing). The
POST response carries `watched`, so the mirror stops as soon as the last
viewer's grace window ends. Its `pi.on` registrations are separate from the
work loop's.

### Web pairing (teammates)

`WebPairing` (`src/pairing.ts`) lets the web UI talk to a teammate
(my-pizza-team docs/DESIGN.md "Watching and Pairing with a Teammate"). It polls `GET /api/agents/:id/pairing`
(1s while the watch view is open, else 5s), which **drains** the daemon's intent:

```
paired: true (new)  → loop.pause()            no claims; agent_end won't COMPLETE; permissions stay autonomous
messages[]          → transcript.expectWebInput(text)  (so the view tags it [you])
                      pi.sendUserMessage(text, running ? { deliverAs: queue→followUp | steer→steer } : undefined)
release             → loop.releasePairing(action, lastAssistantText)
```

`TeammateLoop.releasePairing`: mid-run it only records the action
(`pendingRelease`) and the `agent_end` handler applies it once the run ends —
otherwise the reply to your message would be read as the item's completion.
Then: `complete` → `handleAgentComplete(lastText)` (summary = last reply, COMPLETE,
fresh session); `fail` → comment + FAILED + fresh session; `resume` → autonomous
again, and a follow-up nudge starts a run whose `agent_end` completes the item
normally (`awaitingWorkRun` guards against a foreign run in between). No held
item → just resume polling.

### Chat mirror (the leader)

The chat is answered by the **leader** — no dedicated assistant process exists (see
DESIGN.md §5). It does not work a queue: **the Pi session is the conversation and
the daemon mirrors it** (see my-pizza-team/docs/DESIGN.md "Assistant Chat Model"). Two directions
run concurrently:

```
┌──────────────────────────── inbound (daemon → Pi) ─────────────────────────┐
│  0. the daemon designates ONE leader as the chat agent; the inbox poll      │
│     answers `chat: true|false` and a non-designated leader stays silent     │
│  1. GET  /api/assistant/inbox?agentId=  (queued messages, oldest first)     │
│  2. pi.sendUserMessage(text, { deliverAs: "steer" } while a run is live)    │
│     └── quoted replies are prefixed as `> …` so the agent sees the quote    │
│  3. POST /api/assistant/inbox/ack    { ids, state: "delivered" }            │
│  4. on agent_start: ack { state: "read" }  (promotes everything delivered)  │
└─────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────────── outbound (Pi → daemon) ────────────────────────┐
│  input (source: "interactive")  → POST /api/assistant/messages origin:tui  │
│  agent_start                    → POST /api/assistant/thoughts clear+on    │
│  message_update (thinking part) → POST /api/assistant/thoughts { chunk }   │
│  message_end (assistant text)   → splitIntoBubbles → POST .../bubbles × N  │
│  agent_settled                  → POST /api/assistant/thoughts thinking:off│
│  session_start                  → POST /api/assistant/session { path }     │
└─────────────────────────────────────────────────────────────────────────────┘
```

**No `send_message` tool.** The agent replies in ordinary prose; `src/bubbles.ts`
splits it on blank lines (never inside a code fence or a list; runt paragraphs
merge into a neighbour, except questions). Because `message_end` fires for
intermediate messages too, prose emitted *before* tool calls mirrors immediately —
long answers arrive progressively instead of all at once.

**Terminal parity.** Mirroring the `input` event (`source: "interactive"`, slash
commands excluded) means a message typed in this agent's tmux pane shows up in the
web chat as a `tui`-origin user message. It is already in the agent's context, so
it lands `read` and is never replayed through the inbox.

**Thoughts are ephemeral.** Reasoning is streamed as deltas (Pi sends cumulative
snapshots, so only the new tail is posted, coalesced on a ~250ms timer) into a
capped in-memory buffer in the daemon. It backs the "peek behind the `…`"
affordance and is never persisted.

**Persona injection.** The loop caches the daemon's effective system prompt
(`GET /api/assistant/persona` — chat framing + the selected persona, or the
default) and a `before_agent_start` hook appends it. It is refreshed at the start
of every run, so a persona swap takes effect immediately.

**Session control.** `new-session` and `resume-session` are the only directives an
agent realizes *itself*: they need Pi's in-process session APIs, which tmux
keystrokes can't express. The loop polls `GET /api/agents/:id/directives` and, for
each, queues a slash command — `/ppt-chat-new-session` or
`/ppt-chat-resume <file>` — with `expandPromptTemplates: true` (pi's
`sendUserMessage()` defaults it to `false`, which delivers the slash command to
the LLM as plain text so it never runs) — because `newSession()`/`switchSession()` exist
only on **command** contexts (the same constraint behind the teammate's
`/ppt-fresh-session`). Each command reports the replacement session's path from
inside `withSession` (per pi's "session replacement footguns": captured `pi`/`ctx`
objects are stale after replacement). That reported path is what makes a chat
resumable later.

## Daemon API (consumed by this extension)

The extension communicates with the my-pizza-team daemon (default: `http://localhost:7437`).

### Agent Protocol Routes (new)
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/agents/register` | POST | Register agent (name, working `directory`, metadata) |
| `/api/agents/heartbeat` | POST | Agent keepalive (restores this agent's MORIBUND items); carries the activity report |
| `/api/agents/next-work?agentId=X` | GET | Poll for a `READY` WorkItem (directory affinity) |
| `/api/agents/claim/:workItemId` | POST | Lease the WorkItem (→ IN_PROGRESS) + get the daemon prompt |
| `/api/agents/work-items/:workItemId/state` | POST | Set COMPLETE (advance task) or FAILED (leave stuck) |
| `/api/agents/:id/usage` | POST | Report one run's usage (tokens incl. cache, Pi's cost, model, kind, optional `workItemId`) — every run, teammate and leader |
| `/api/agents/work-items/:workItemId/attachments` | POST | Upload an attachment (resolved to the ref) |

### Story/Task Management (leader tools)
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/stories` | POST | Create story |
| `/api/stories/:id` | PUT | Update story |
| `/api/stories/:storyId/tasks` | POST | Add task to story (`pending`) |
| `/api/workflows` | GET | List workflows for the `list_workflows` tool (name, counts, isDefault) |
| `/api/personas?kind=teammate` | GET | List the persona library for the `list_personas` tool |
| `/api/work-defs`, `/api/work-defs/:id` | POST / PUT | Create / edit a Solitary or Scheduled WorkDef (`persona`, `pending`, …) |
| `/api/assistant/messages` | POST | Send a message to the assistant |

The leader and assistant tool sets both expose planning tools. `list_workflows`
and `list_personas` are read-only helpers so a planner can pick a valid workflow
for `create_story`, and a persona id for the optional `persona` of `create_task`,
`create_schedule`, and `edit_task` (a standalone task's or scheduled job's persona
— how the work is done — can be changed even once it's active). Board tasks get
their persona from their workflow state, so `create_story` / `add_task` take none.
There is no context library any more (my-pizza-team docs/DESIGN.md "Personas: One
Library, Selected by Reference"): project knowledge belongs in the project's
AGENTS.md. Agents never create or edit personas — those are authored in the UI.

The assistant also bridges the **Thoughts** board into work: `list_thought_groups`,
`list_thoughts` (optionally by `groupId`), and `get_thought` read the user's
sticky-note workspace, while `create_task` (Solitary WorkDef) and
`create_schedule` (Scheduled WorkDef on a cron) turn what it finds into work
that flows to the Inbox. Every work-creating tool (`add_task`, `create_task`,
`create_schedule`) takes an optional `pending`, so the assistant can write work up
for review; `get_task` / `edit_task` revise a pending task and `activate_task`
releases it when the user asks (my-pizza-team docs/DESIGN.md "Pending: Write,
Review, Activate"). A scheduled job's cron can be paused and resumed with
`set_schedule_pending` (reversible Schedule pending; resumes at the next
occurrence, no catch-up). It can also **write** to the board — `create_thought`
(capture a follow-up/summary), `edit_thought` (annotate/append), `archive_thought`
(clear a note it acted on), and `group_thoughts` (organize) — closing the
thoughts → tasks → inbox → new-thoughts loop. This replaced the old
`read_scratchpad` tool.

**Feature toggles** (my-pizza-team `config.features`, reported on `/api/status` as
`features`; DESIGN.md §9). `registerLeaderTools` registers every tool; leader.ts
then calls `applyFeatureTools(pi, features)` (src/features.ts) at session start,
in `before_agent_start`, and on the widget's 10s status poll (headless too). It
keeps the gated tools in `pi.getActiveTools()` only for kinds that are on:

| Feature | Tools |
|---|---|
| `stories` | `create_story`, `edit_story`, `add_task`, `list_workflows` |
| `tasks` | `create_task` |
| `schedules` | `create_schedule`, `set_schedule_pending` |
| any of the three | `get_task`, `edit_task`, `activate_task`, `list_personas` |

Other tools are never touched, and `setActiveTools` is only called on a change.
`before_agent_start` appends `featurePromptNote(features)` (empty when all on) to
the system prompt after the persona. Until the first status read succeeds — and
against a daemon that predates the toggles — everything stays on
(`featuresFromStatus`). The daemon's 403 `{ feature }` becomes a `DaemonError` with
`.feature` and the `featureDisabledMessage` wording, which is what a tool error
shows. The teammate's `propose_work` checks `/api/status` and refuses proposals of a
switched-off kind (pass-through if the status read fails); `team_status` and
`/ppt-status` omit a switched-off kind's story counts.

### Chat (mirror)
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/assistant/inbox?agentId=` | GET | Queued user messages (with resolved quotes) to hand to Pi; `chat: false` means "not the chat agent — stay silent" |
| `/api/assistant/inbox/ack` | POST | Advance receipts: `delivered` on hand-off, `read` on `agent_start` |
| `/api/assistant/bubbles` | POST | Mirror one bubble of the agent's own prose |
| `/api/assistant/thoughts` | POST | Ephemeral reasoning peek: `{chunk}` / `{clear}` / `{thinking}` |
| `/api/assistant/session` | POST | Report the Pi session file backing the chat (enables resume) |
| `/api/assistant/messages` | POST | Mirror terminal-typed input as a user message (`origin: "tui"`) |
| `/api/assistant/persona` | GET | Effective system prompt (daemon-vended: chat framing + selected persona or default) |
| `/api/agents/:id/directives` | GET | Self-directives to realize in-process (`new-session`, `resume-session`, `set-model`, `interrupt`); the leader's chat and every teammate poll it |
| `/api/agents/:id/directives/:id` | PUT | Mark a self-directive done/failed (`error`: why it failed) |
| `/api/agents/:id/models` | POST | The available models changed (also sent at registration) |
| `/api/agents/:id/session-stats` | POST | The leader's session stats too (model, context, cost) |
| `/api/thoughts` | GET | Read the user's Thoughts board + groups for the list_thoughts / get_thought tools |
| `/api/work-defs` | POST | Create a Solitary or Scheduled WorkDef for the create_task / create_schedule tools (`pending: true` to save it pending) |
| `/api/work-defs/:id` | GET / PUT | Read a WorkDef (get_task) / edit a pending WorkDef's definition (edit_task; 409 once active) |
| `/api/work-defs/:id/activate` | POST | Activate a pending WorkDef (activate_task) |
| `/api/schedules/:id/pending`, `/api/schedules/:id/activate` | POST | Make a Schedule pending / active (set_schedule_pending) |

### Transcript (teammate watch view)
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/agents/:id/transcript/watch` | GET | `{ watched }` — mirror only while true |
| `/api/agents/:id/transcript` | POST | A batch of transcript entries (`{ entries }`); response carries `watched` |
| `/api/agents/:id/pairing` | GET | Web-pairing intent, drained: `{ paired, release, messages }` |

### Spawn / Config
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/hosts/:hostId/leader/directives` | GET | Poll the leader's directive queue |
| `/api/hosts/:hostId/leader/directives/:id` | PUT | Mark a directive done |
| `/api/config` | GET | Get daemon config |
| `/api/hosts/:hostId` | GET | Host-specific config |
| `/health` | GET | Health check |
| `/api/status` | GET | Dashboard summary |

## CLI Flags

| Flag | Type | Default | Purpose |
|------|------|---------|---------|
| `--ppt-lead` | boolean | false | Run as team leader |
| `--ppt-teammate` | boolean | false | Run as teammate (`src/teammate-flag.ts`) |
| `--ppt-worker` | boolean | false | **Deprecated** alias of `--ppt-teammate` (one-time warning) |
| `--ppt-assistant` | boolean | false | **Retired** — the leader is the chat agent; kept so old spawn commands don't crash on an unknown flag |
| `--ppt-daemon` | string | `http://localhost:7437` | Daemon URL |
| `--ppt-name` | string | (auto) | Agent name |

### Teammate work selection: directory affinity

Teammates are generalists — no capability/skill or work-mode configuration.
`setupTeammate()` registers the teammate's working directory (its pi cwd) via
`DaemonClient.register({ name, directory })`. The daemon biases work by
directory (my-dir → un-homed → other-dir-if-nobody-homed-there); the teammate
never reasons about matching. A teammate on work whose directory it can't reach
just fails that item.

Spawn requests carry a `cwd` (the teammate's working directory) and, from
`/ppt-spawn <name>`, a name. There is no story binding or skills argument. The
spawn cwd is where the teammate homes (and thus what it's biased toward).

### Agent control intents (realized by the agent itself)

A teammate reset comes to the teammate itself as a `new-session`
(`TeammateLoop.pollSessionDirectives` polls `GET /api/agents/:id/directives`,
acks, then queues `/ppt-reset-session`, which calls `ctx.newSession()`). That keeps
`/new`'s semantics — immediate even mid-run, and it deregisters on the way out, so
a held item goes MORIBUND. The leader's own `new-session`/`resume-session` come the
same way, through its chat mirror. Nothing types keystrokes into a window: the
leader used to realize a `reset-session` by sending `/new` to an older teammate's
window, and the daemon now refuses those older (protocol < 6) agents at
registration instead.

The `--ppt-terminal`, `--ppt-terminal-session`, `--ppt-terminal-window` (and optional
`--ppt-terminal-handle`) flags the daemon passes at spawn are reported as opaque
`metadata` on registration (`src/terminal.ts` → `terminalMetadata`: `terminal`,
`terminalSession`, `terminalWindow`, `terminalHandle`); only the daemon reads them (to
close the window on dismiss, or focus it for `/ppt-hop`, in the backend it was started
under). The older `--ppt-tmux-session`/`--ppt-tmux-window` are still registered and
fill in when the neutral ones are absent.

## Permission System Integration

Uses `@gotgenes/pi-permission-system`'s `yoloMode` flag, read fresh on every tool call, plus a registered **authorizer chain link**.

File: `<cwd>/.pi/extensions/pi-permission-system/config.json`

- **Shared by every agent in the directory, so it's leased.** The permission system has no per-process config, and pool teammates spawn in the leader's directory. Each agent holds a `DirectoryPermissions` lease recorded in a sidecar, `<cwd>/.pi/extensions/pi-permission-system/ppt-leases.json` (`{ original, leases: { "<pid>:<nonce>": { pid, role, yolo } } }`, guarded by a `mkdir` lock). On every change the holder prunes dead pids and writes the **composed** config (`composeConfig`):
  - yolo = any live lease needs it (an unattended agent must never be stuck on a prompt); a teammate lease present → the full `teammateConfig(yolo)` map; leader-only → `mergeYoloMode(original, yolo)` (the user's rules + `yoloMode` + the chain link);
  - no live leases → restore `original` (the file as the first lease found it; deleted if none) and remove the sidecar.
  Holders re-assert every 10s (self-heals a config deleted underneath them, e.g. a demo reset) and release on `session_shutdown`. Behavior: `tests/permission-leases.test.mjs`.
- **Spawn-time config** (`prepareSpawnConfig`: `teammateConfig(true)`, only if the directory has no config or leases, recorded as ppt-authored — `original: null` — so it's removed rather than preserved when the last agent leaves) is no longer written by the leader, since the daemon does the spawning; a spawned teammate's own lease composes the config when it starts.
- **Teammates** (`registerPermissionBypass` → lease, role `teammate`): autonomous → `yolo: true`; interactive input → `setYolo(false)` + pause loop; `/ppt-worker-resume` → `setYolo(true)` + resume loop.
- **The leader (chat agent)** uses `registerChatAgentPermissions` (lease, role `leader`): a web-driven run has nobody at the terminal, so an `ask` hangs the chat with no visible cause (the UI just shows `…`). Its lease needs yolo while the current run was triggered by non-`interactive` input (the mirror's `sendUserMessage`, or RPC), and not when the user types in its pane — the same autonomous/pairing distinction, keyed on *who drove the run*. In a leader-only directory that only merges into the user's config and restores it on the way out; in a directory shared with teammates, their leases win, so the leader can no longer delete or un-yolo their config.
- **Authorizer chain link** (`ppt-autonomous`, registered by `registerAutonomousAuthorizer`): yoloMode alone cannot approve the permission system's fail-closed asks — as of v24 its bash **wrapper floor** clamps any `allow` (yolo included) back to `ask` for indirection wrappers (`timeout`, `nohup`, `sudo`, `env`, `xargs`, ...). The link answers those asks: `allow` while autonomous, `defer` (normal prompting) while pairing. It resolves *this session's* service (`findPermissionsService`) from the permission system's session-keyed `globalThis` map (`Symbol.for("@gotgenes/pi-permission-system:session-services")`, the only slot since 29.0.0), falling back to the pre-29 process-root slot — no hard dependency, and it degrades gracefully when absent. It registers immediately if the service is up and otherwise on this session's `permissions:ready` (another session's — an in-process subagent's — is ignored), is disposed at session shutdown so each fresh session registers its own, and writes a `ppt.autonomous_auto_allow` audit entry per auto-allowed ask. The chain owner caps its authority: an allow on the `path`/`external_directory` surfaces downgrades to defer.

## tmux (the daemon's, not the extension's)

- The daemon creates each teammate window with its harness template (Pi's:
  `pi -a --ppt-teammate --ppt-daemon=<url> --ppt-name=<name> --ppt-terminal=tmux --ppt-terminal-session=… --ppt-terminal-window=…`)
- Identity is daemon-owned: the window, `--ppt-name`, registered name, and MPT UI label all use the directive's `params.name`. Every spawn is a teammate — there is no assistant to spawn (the leader is the chat agent).
- `-a` (`--approve`) trusts the teammate's project cwd non-interactively, so a spawn into a folder outside a trusted parent (`~/.pi/agent/trust.json`) doesn't block on pi's "Trust project folder?" prompt
- The extension runs no tmux at all (`tests/structure.test.mjs`)

## Key Design Decisions

1. **Extension is a thin client** — no SQLite, no HTTP server, no state ownership
2. **Daemon owns all state** — stories, tasks, workflows, personas, assistant conversation
3. **Agent protocol for teammates** — `/api/agents/*` routes: claim (lease) → set-state (COMPLETE/FAILED); teammates never move tasks (the daemon reacts to a terminal WorkItem — advance + admit; see the daemon's docs/DESIGN.md "The WorkItem")
4. **Workflow-agnostic teammate** — never hardcodes state names; the state persona in the claim prompt tells it what role it plays
5. **Task execution uses sendUserMessage** — keeps teammate interactive for pairing
6. **Daemon owns the prompt** — the teammate sends `claim.prompt` verbatim and never augments it; all prompt content/wording lives in the daemon so every harness stays consistent (session-specific framing, if ever needed, would be the harness's only addition)
7. **`fail` over sentinel parsing** — giving up is the agent composing two primitives (a comment + set the WorkItem `FAILED`), never a magic string in the agent's output
8. **Permission toggle is file-based** — leverages permission system's runtime config reload
9. **The daemon is the only terminal owner** — the daemon realizes `spawn`/`dismiss` and focuses windows; the leader asks over HTTP and never runs tmux. `new-session`/`resume-session` are polled by the *target agent* from `/api/agents/:id/directives` and realized with Pi's session APIs — tmux keystrokes can't express "switch to this exact session file"
10. **Task-level comments** — lead ↔ teammate via comments on the WorkDef (`/api/agents/comments/:workItemId` for agents, `/api/work-defs/:id/comment[s]` for the UI), not a chat stream
11. **The assistant just talks; the harness mirrors it** — there is no `send_message` tool. The agent's own prose is mirrored into chat bubbles by splitting on blank lines (`src/bubbles.ts`), its reasoning feeds an ephemeral peek buffer, and messages typed in its terminal are mirrored back into the chat. Bubble boundaries are the *harness's* call because only the harness sees the raw message stream — but the framing that produces good boundaries (blank lines between points) is the daemon's `ASSISTANT_CHAT_FRAMING`. Routing replies through tool calls (v1) made prose stilted and turned the tmux transcript into a wall of tool calls.
12. **Fresh session per work item** — after each COMPLETE/FAILED the teammate queues `/ppt-fresh-session` (a command, because session control only exists on command contexts) which calls `ctx.newSession()`; the queueing call **must** pass `expandPromptTemplates: true` to `pi.sendUserMessage()` (it defaults to `false`, in which case the slash command is handed to the LLM as plain text and the reset is silently skipped); the reload re-runs `session_start`, re-registering the same member with a clean context. The shutdown for a self-reset skips deregistration so the member never flickers offline in the UI (the daemon's heartbeat timeout still covers a reset that dies mid-way). Self-managed by the teammate. A manual reset from the UI is a `new-session` self-directive the teammate polls and realizes with `/ppt-reset-session` (which, like Pi's `/new`, does *not* skip deregistration).

## Extending

### Adding a new tool
1. Add to `src/tools.ts` inside `registerTools()`
2. Use the `client` parameter for all daemon API calls
3. Add the response type: an agent-protocol route's to the repo root's `shared/agent-protocol.ts` (then `npm run sync-shared`), any other route's fields to the repo root's `runtime/client.ts` (then `npm run sync-shared`; `src/runtime/` is a generated copy)

### Adding a new slash command (leader)
1. Add to `src/leader.ts` inside `setupLeader()`
2. Use `client` for data access

### Modifying the work loop
1. Edit `src/teammate.ts` (`TeammateLoop` class)
2. All daemon communication goes through `this.client`
