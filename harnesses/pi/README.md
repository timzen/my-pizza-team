# pi-pizza-team 🍕

Because the industry has "two pizza teams" and "one pizza teams", but we're a **π pizza team** (3.14 pizzas, the perfect size).

A [Pi](https://pi.mariozechner.at/) extension for multi-agent task orchestration. Connects to the [my-pizza-team daemon](https://github.com/timzen/my-pizza-team) for state management; the daemon runs each teammate in its own terminal window (tmux, or herdr).

## What It Does

- **Team Lead Pi** — connects to the daemon and asks it to spawn, dismiss, and focus teammates (it never runs tmux itself — the daemon does)
- **Teammate Pis** — poll the daemon for tasks, execute autonomously, report back
- **Leader Pi** — also chats with you live (web UI *or* its own terminal — same conversation)

In this extension's code and flags the chat agent is the **leader** (`--ppt-lead`,
the member name `leader`, the tmux window `leader`); everything a user reads — the
web UI, `mpt --help`, the notifications this extension shows — calls it the
**assistant**.
- **You (the Mentor)** — review work via the daemon's web UI, or hop into any teammate's window to pair

## Install

```bash
pi install /path/to/pi-pizza-team
# or from git:
pi install git:github.com/timzen/pi-pizza-team
```

## Prerequisites

The [my-pizza-team daemon](https://github.com/timzen/my-pizza-team) must be running:

```bash
# Start the daemon (default: http://localhost:7437)
npm i -g my-pizza-team && mpt start
```

## Quick Start

```bash
# Usually you don't run the leader yourself: the web UI's "Start the assistant"
# (POST /api/assistant/start) or `mpt assistant` (alias `mpt lead`) opens it in
# the tmux window `leader` with the harness's `leader` template, by default
#   pi -a --ppt-lead --ppt-daemon={url} --ppt-terminal={terminal} --ppt-terminal-session={terminalSession} --ppt-terminal-window={terminalWindow}
# (-a trusts the project folder without asking, since nobody may be attached).

# Leader mode by hand (auto-detects if .my-pizza-team/ exists in cwd):
pi

# Or explicit leader mode with custom daemon URL:
pi --ppt-lead --ppt-daemon=http://localhost:7438

# A teammate (usually started by the daemon — the Team tab, or the leader's /ppt-spawn):
pi --ppt-teammate --ppt-daemon=http://localhost:7437 --ppt-name=swift-ripley

# The leader IS the chat agent — nothing extra to run.
```

## Role Detection

The extension detects which role to activate:

1. `--ppt-teammate` flag (or the deprecated `--ppt-worker`) → **Teammate** (autonomous agent)
2. *(retired)* `--ppt-assistant` — the leader is the chat agent now; the flag only prints a notice
3. `--ppt-lead` flag OR `.my-pizza-team/config.json` in cwd → **Leader**
4. Otherwise → **Inactive** (only `/ppt-help` available)

## CLI Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--ppt-lead` | boolean | false | Activate leader role |
| `--ppt-teammate` | boolean | false | Run as teammate |
| `--ppt-worker` | boolean | false | **Deprecated** alias of `--ppt-teammate` (logs a one-time warning); kept so customized spawn templates keep working |
| `--ppt-assistant` | boolean | false | **Retired** — the leader answers the chat; kept so old spawn commands don't crash |
| `--ppt-daemon` | string | `http://localhost:7437` | Daemon URL |
| `--ppt-name` | string | (auto-generated) | Agent name |
| `--ppt-terminal` | string | (set by the daemon) | Terminal backend the agent's window is in (`tmux`, `herdr`; reported as opaque metadata; only the daemon reads it) |
| `--ppt-terminal-session` | string | (set by the daemon) | Session/container the window is in (opaque metadata) |
| `--ppt-terminal-window` | string | (set by the daemon) | Window the agent runs in (opaque metadata) |
| `--ppt-terminal-handle` | string | (none) | The terminal's own ID for the window, when the daemon has one (opaque metadata; a hint only) |
| `--ppt-tmux-session` / `--ppt-tmux-window` | string | (none) | Older names of `--ppt-terminal-session` / `--ppt-terminal-window`, still accepted (the neutral ones win) |
| `--ppt-readiness-probe` | string | (none) | **Leader only.** Host readiness probe command (highest-priority override); exit 0 = ready, non-zero = not ready (stdout's first line is the reason). Also settable via the `PPT_READINESS_PROBE` env var or — the recommended way — via the daemon's **Config page** (`readinessProbe` in config.json, with optional per-host override at `hosts[hostId].readinessProbe`). A not-ready host makes the daemon **hold** scheduled work destined for it instead of failing it (e.g. while `mwinit` credentials are expired), firing it once on recovery. No probe = always ready. |

### Work selection: directory affinity

Teammates are **generalists** — there is no capability/skill or work-mode
configuration. A teammate registers its working directory (its pi cwd), and the
daemon biases work by directory: a teammate preferentially picks up WorkItems
whose story/WorkDef names its directory, falls back to un-homed work, and only
takes another directory's work when no online teammate is homed there (see the
daemon's `docs/DESIGN.md "The WorkItem"`). If a teammate ends up on
work whose directory it can't reach, it just fails that item.

```bash
# A generalist teammate homed at the current repo
pi --ppt-teammate
```

**Daemon URL resolution (priority order):**
1. `--ppt-daemon` flag
2. `.my-pizza-team/config.json` → `port` or `daemonUrl` field
3. Default: `http://localhost:7437`

## Commands

### Leader

| Command | Description |
|---------|-------------|
| `/ppt-help` | Shows setup instructions (install mpt, run `mpt start`) |
| `/ppt-spawn [name] [cwd]` | Ask the daemon to spawn a teammate (in its own tmux window); reports the name, or why the spawn failed |
| `/ppt-dismiss <name>` | Stop a registered teammate (via the daemon, like the UI's dismiss; its window closes once it exits) |
| `/ppt-hop <name>` | Jump to a teammate's window — tmux window or herdr tab (the daemon selects it, in the terminal the teammate was started in) |
| `/ppt-status` | Quick status summary from the daemon, with its teammates |
| `/ppt-browse` | Show recently used directories for spawning |

### Teammate

| Command | Description |
|---------|-------------|
| `/ppt-worker-resume` | Resume autonomous work after pairing |
| `/ppt-worker-status` | Show current teammate status |
| `/ppt-reset-session` | Start a fresh session now (queued by **Reset** in the web UI's Team tab) |
| `/ppt-reload-extension` | Reload this extension from disk, keeping the session (queued by the skew banner's **Restart** in the Team tab, once the teammate is idle) |

### Chat (leader)

| Command | Description |
|---------|-------------|
| `/ppt-chat-new-session` | Start a fresh chat session (queued by the chat's **New chat** / persona swap) |
| `/ppt-chat-resume <file>` | Switch to an earlier chat's Pi session (queued by **Resume**) |

Both are normally driven by the web UI rather than typed: Pi's session APIs exist
only on command contexts, so the daemon's `new-session`/`resume-session` directives
are realized by queueing these.

## LLM Tools

Tools are registered per-role (all proxy to the daemon API):

### Leader Tools
- **`create_story`** — Create a new story (id, title, description, directory?, pending?, workflow?, dependsOn?)
- **`edit_story`** — Edit an existing story's fields (incl. `pending`: true holds it, false activates it)
- **`add_task`** — Add a task to a story (optionally as `pending`)
- **`team_status`** — Get current team status summary

> **Feature toggles.** A team can switch Stories, Tasks, and Schedules off
> (my-pizza-team `config.features`). The leader then takes that kind's tools out
> of the model's tool list — Stories: `create_story` / `edit_story` / `add_task` /
> `list_workflows`; Tasks: `create_task`; Schedules:
> `create_schedule` / `set_schedule_pending`; all three off also hides `get_task` / `edit_task` /
> `activate_task` / `list_personas` — and tells the model what's off. It re-checks at session start,
> before every run, and every 10s, so a Config change needs no restart. A call the
> daemon refuses reads "Stories are disabled — enable them in Config
> (features.stories)"; `propose_work` refuses proposals of a kind that's off.

### Teammate Tools
- **`upload_attachment`** — Upload a file to the current work item (a `filePath` is read as bytes and sent base64, so binary files arrive intact)
- **`fail`** — Give up on the current work item: posts a comment and marks the WorkItem `FAILED`, leaving the task stuck for a human to re-enqueue/move/edit
- **`propose_work`** — Answer a triage item (a note's, or an external item in triage mode): a written analysis plus an `outcome` (`proposals` | `nothing` | `question`) and any proposed `task` / `story-task` / `story` / `schedule`. Creates nothing — the author accepts, edits, or rejects each one (my-pizza-team docs/DESIGN.md "Auto Triage")

### Leader Tools (the agent you chat with)

> The leader has **no tool for replying**. It answers in ordinary prose and the
> extension mirrors it into chat bubbles (splitting on blank lines), so the same
> reply reads naturally in the tmux pane *and* in the web chat. See
> [Chat mirror](#chat-mirror). There is also no `queue_request`: the leader *is*
> the chat, so it would be messaging itself.

- **`create_story`** — Create stories from prompts
- **`edit_story`** — Edit stories
- **`add_task`** — Add tasks to stories
- **`create_task`** — Create a standalone one-off task (Solitary WorkDef); enqueued, lands in the Inbox when done
- **`create_schedule`** — Create a recurring scheduled job (Scheduled WorkDef on a cron)
- **`set_schedule_pending`** — Pause (`pending: true`) or resume (`pending: false`) a scheduled job's cron; reversible, and resuming picks up at the next occurrence with no catch-up runs (my-pizza-team docs/DESIGN.md "Pending schedules: reversible, no catch-up"). Takes the job's id or its Schedule id
- `add_task` / `create_task` / `create_schedule` take an optional **`pending: true`**: the work is saved for the user to review and nothing runs until it's activated (a pending board task holds its place in the story). See my-pizza-team docs/DESIGN.md "Pending: Write, Review, Activate".
- **`get_task`** — Read any task/WorkDef by id, including whether it's pending
- **`edit_task`** — Revise a pending task's definition (refused once active — revise active work with a comment + re-run)
- **`activate_task`** — Activate a pending task (only when the user asks; activating locks the definition and lets it run)
- **`queue_request`** — Delegate sub-requests
- **`list_thought_groups`** / **`list_thoughts`** / **`get_thought`** — Read the user's Thoughts board (markdown sticky notes), optionally by group, so the assistant can turn captured ideas into work; read-only
- **`create_thought`** / **`edit_thought`** / **`archive_thought`** / **`group_thoughts`** — Write to the board: capture a follow-up/summary note, annotate or append to a note, archive a note it has acted on, or organize notes into a group (closes the thoughts → tasks → inbox → new-thoughts loop)

- **`list_personas`** — List the team's persona library (team, built-in, package) to pick a `persona`
- `create_task` / `create_schedule` / `edit_task` take an optional **`persona`** id: how the teammate should do that work (every run of a schedule uses it). Board tasks get their persona from the workflow state, so `create_story` / `add_task` take none.

> Personas are **authored in the web UI** (Config → Personas) and the assistant's own
> persona system prompt is vended by the daemon — agents don't create or edit personas
> through tools. There is no context library (my-pizza-team docs/DESIGN.md "Personas").

## Watching a Teammate

Click a teammate in the web UI's sidebar and its session streams live into the
center of the page, rendered like the terminal (prompts, prose, tool calls with
output previews). Each teammate's `TranscriptMirror` forwards its Pi events to the
daemon **only while someone is watching** — an unwatched teammate sends nothing —
and each watching period opens with a backfill of the current session so far
(capped; a note says when earlier entries were left out), then continues live. It's
watch-only until you click **Pair**: that pauses the teammate's autonomous
loop (like typing in its window, but permissions stay autonomous — nobody is at
its terminal) and opens a message box. Messages queue behind the current run
unless you **steer**; **Resume / Complete / Fail** hand it back, applied after
any run in flight. The assistant's terminal view (the web dock at Full
page) is this same view of the leader — wired by the same
`attachTranscriptMirror` (`src/session-transcript.ts`), with an always-open
composer whose messages reach the leader through its chat inbox. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#transcript-mirror-teammates-the-web-uis-watch-view).

## Chat Mirror

The **leader** is the agent you chat with — there is no separate assistant process
(it already runs per host, and nobody types in its session). The Pi session is the
conversation; the daemon chat is a mirror of it, kept in sync both ways:

| Direction | What happens |
|-----------|--------------|
| daemon → Pi | Queued user messages are pulled from `/api/assistant/inbox` and handed to Pi with `sendUserMessage(…, { deliverAs: "steer" })` while a run is live, so you can interrupt mid-answer. Receipts advance `queued` → `delivered` → `read`. |
| Pi → daemon | The agent's own prose is split on blank lines into chat bubbles (`src/bubbles.ts` — never inside a code fence or list). Reasoning deltas feed an ephemeral "peek behind the `…`" buffer. |
| terminal → chat | Anything you type in the assistant's tmux pane (the `input` event, slash commands excluded) is mirrored into the web chat, so both surfaces show one conversation. |
| sessions | `new-session` / `resume-session` are realized in-process with `ctx.newSession()` / `ctx.switchSession()`, and the resulting Pi session path is reported so a chat can be snapshotted and resumed later. |
| designation | Leaders are per host, so the daemon designates one chat agent; the inbox poll answers `chat: true/false` and a non-designated leader stays silent. |

There is deliberately no polling of "turns", no composer lock, no `send_message`
tool, and nothing to spawn. See
[docs/DESIGN.md "Assistant Chat Model"](../../docs/DESIGN.md#assistant-chat-model-a-mirror-of-the-pi-session).


## Spawning

The **daemon** spawns every teammate: it opens a tmux window and types the
harness's `teammate` start command from the team config (`harnesses`, with built-in
defaults), passing `--ppt-terminal`/`--ppt-terminal-session`/`--ppt-terminal-window` so the
agent can report where it lives (`src/terminal.ts`). The extension holds no templates and runs no tmux — `/ppt-spawn`
just creates the daemon's `spawn` directive. See the daemon's
[docs/DESIGN.md "The Daemon Is the Supervisor"](../../docs/DESIGN.md).

Every spawn is a **teammate**: the chat is answered by the leader itself, so there is no assistant to spawn (and no `pi-assistant` template). Identity stays daemon-owned — the daemon generates the name (unless `/ppt-spawn` was given one), which keeps the tmux window, the registered agent name, and the MPT web UI label consistent.

## Workflow

Teammates work the daemon's **WorkItem queue** — the unit of agent execution.
Teammates never move tasks; the daemon reacts to a terminal WorkItem state (see the
daemon's `docs/DESIGN.md "The WorkItem"`):

1. **Poll** — `next-work` returns a `READY` WorkItem (chosen by directory affinity)
2. **Claim** — leases it (→ `IN_PROGRESS`); gets the daemon-assembled prompt
3. **Execute** — works it (cd-ing to the ref's directory)
4. **Set state** — `COMPLETE` (the daemon advances the task) or, if blocked, a
   comment + `FAILED` via the `fail` tool (the task is left stuck for a human)

The teammate never hardcodes state names — the prompt tells it what to do. A
WorkItem only moves toward a terminal state; a reaped one becomes `MORIBUND` and
is restored if the teammate reconnects.

## Architecture

This extension is a **thin daemon client** (v0.2.0). It owns no state:

```
src/
├── index.ts          Entry point: flag registration, role detection, wiring
├── leader.ts         Leader: registration, slash commands (daemon calls), the chat
├── teammate.ts       TeammateLoop: autonomous work loop (fresh session per work item)
├── chat.ts           ChatMirror: mirrors the daemon chat ⇄ the leader's Pi session
├── session-transcript.ts  attachTranscriptMirror / deliverWebMessage: the one wiring, shared by teammate and leader
├── tools.ts          LLM tool registration (role-specific)
├── permissions.ts    Dynamic yoloMode toggling
├── runtime/          GENERATED by the repo root's `npm run sync-shared`: copies of the root runtime/
│   ├── client.ts         DaemonClient: unified HTTP client for daemon API
│   ├── bubbles.ts        splitIntoBubbles: assistant prose → chat bubbles
│   ├── transcript.ts     TranscriptMirror: agent session → web UI watch view (only while watched)
│   ├── pairing.ts        WebPairing: pair / message / release a teammate from the web UI
│   ├── usage.ts          summarizeRun: every run's tokens (incl. cache) + cost for the usage ledger
│   └── session-stats.ts  model, context fill, session cost for the Team tab, after every turn
└── shared/           GENERATED by the repo root's `npm run sync-shared`
    ├── types.ts      Shared constants (team dirs, daemon URL, harness templates)
    └── agent-protocol.ts  PROTOCOL_VERSION, feature toggles, agent reply types
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for detailed data flow and API routes.

## Permission System Integration

Works with [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system):

**Teammates:**

- **Autonomous mode** — `yoloMode: true`, no permission prompts; a registered `ppt-autonomous` authorizer chain link also auto-approves fail-closed asks that yolo can't (e.g. the bash indirection-wrapper floor on `timeout`/`nohup`/`sudo` commands)
- **Pairing mode** — `yoloMode: false`, normal permission rules apply (the link defers to you)

The toggle is automatic: when you type in a teammate's window, it switches to pairing mode. Run `/ppt-worker-resume` to return to autonomous.

**Agents sharing a directory:** the permission system has one config file per
directory, and pool teammates spawn in the leader's directory. Each agent
therefore *leases* the directory, and the config is composed from what the live
agents need: it's yolo while **any** agent there is autonomous (an unattended
teammate is never left stuck on a prompt), and the last agent to leave restores
the file as it was found. The trade-off: pairing with a teammate in a directory
other autonomous agents share keeps yolo on — spawn it into its own directory if
you want the normal prompts while pairing.

**The leader (chat agent):** a message sent from the web UI has nobody at the
terminal, so a permission prompt doesn't just slow things down — it hangs the chat
with no visible cause (the UI shows `…` forever). The leader therefore turns on
`yoloMode` while the current run was driven remotely, and reverts to your normal
rules when *you* type in its pane. Since nobody normally types at the leader, that
is "yolo whenever it matters" — but the web UI can never silently disarm prompts on
a session you're sitting in.

Unlike a spawned teammate, the leader runs in your real project, so on its own it
does **not** author a permission map there: it only flips `yoloMode`, ensures the
chain link is named, and the file is restored exactly as found once the last agent
leaves (otherwise a plain `pi` in that directory later would silently be in yolo
mode). When teammates share its directory, their needs win — the leader can't
delete or un-yolo their config.

## Upgrading from v0.1.0

v0.2.0 is a full rewrite. The extension no longer includes:
- HTTP server (moved to daemon)
- SQLite store (moved to daemon)
- Web UI (moved to daemon)
- BM25 search (moved to daemon)
- Git sync (moved to daemon)

**Migration:** Install and start the [my-pizza-team daemon](https://github.com/timzen/my-pizza-team), then update your Pi extension.

## License

MIT
