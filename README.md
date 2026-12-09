# my-pizza-team 🍕

> A **π pizza team** (3.14 pizzas, the perfect size) — a daemon for multi-agent team coordination.

Manages stories, tasks, workflows, and agent lifecycle, and runs a team of
autonomous coding agents against them — each in its own terminal window you can watch
(a tmux window by default, or a [herdr](https://herdr.dev) tab).
Agents run on [Pi](https://pi.mariozechner.at/) today; see
[Other harnesses](#other-harnesses) for what that means for anything else.

```
┌──────────────────────────────────────────────────────────────┐
│                     mpt (npm package)                        │
│   stories & board · work queue · workflows · chat · usage    │
│   spawns teammates in tmux · web UI · HTTP API · Pi extension│
└───────────────┬──────────────────────────────┬───────────────┘
                │                              │
                ▼                              ▼
         ┌─────────────┐              ┌───────────────────┐
         │Pi assistant │              │  Pi teammates     │
         │ (you chat   │              │ (autonomous, one  │
         │  with it)   │              │  tmux window each)│
         └─────────────┘              └───────────────────┘
```

- **You** create stories, tasks, and scheduled jobs in the web UI (or ask the assistant to)
- **Teammates** poll for work, claim it, do it, and report COMPLETE or FAILED
- **The daemon** admits work (one task in flight per story), advances completed
  work, keeps the team at its declared size, and tracks everything

💡 **Why another orchestrator?** [docs/WHY.md](docs/WHY.md) is the motivation, in one screen.

📖 **New here?** [QUICKSTART.md](QUICKSTART.md) gets a team running in about five
minutes: install `mpt` and Pi, then `mpt setup`, `mpt start --daemon`, and **Start the assistant** in the web UI (or `mpt assistant`).
The in-app **Help** (`/help`) is the user guide: short topic pages in
[docs/guide/](docs/guide/00-getting-started.md), indexed by [GUIDE.md](GUIDE.md), with
a table of contents, search, and a link for every section (`/help/<topic>#<section>`).
A new team's home page shows a **Welcome checklist** — start the assistant, get a teammate,
run a first task (a one-click sample), review it, ask the assistant, capture a note —
that ticks off from the team's real state; dismiss it, and reopen it from Help. It
(and Help) also offer an optional, skippable **tour** of the screen's areas. While
it's showing, `mpt setup`, `mpt start --daemon` and `mpt assistant` end by pointing you to it.
Every page's **?** (or the `?` key) opens the section about that page in the side dock,
beside the page, and the forms' non-obvious fields (workflow, persona, directory,
pending, cron…) each say what they do in one line, with a **Learn more** into it.
An empty list explains what goes there and offers the next step — **New story**,
**Ask the assistant**, **Spawn a teammate**, **Start the assistant** — and a list
filtered down to nothing says so, with a way to clear the filters.
Writing a plugin? See [docs/PLUGINS.md](docs/PLUGINS.md).

## Requirements

- **Node.js 24+** for mpt (Pi itself needs 22.19+), and [Pi](https://pi.mariozechner.at/).
- **A terminal multiplexer** for the daemon to run agents in — one of:
  - **tmux** (the default; any recent version), or
  - **[herdr](https://herdr.dev) 0.9.5 or later**, a terminal workspace manager for
    coding agents.

  Only the one the team uses needs to be installed, on the daemon's PATH.

**Choosing.** A team uses tmux unless it says otherwise: pick **herdr** in
**Config → General → Terminal** (or set `"terminal": "herdr"` in
`.my-pizza-team/config.json`). The switch applies to windows opened from then on;
agents already running stay, and are dismissed, where they were started. Optionally
set `herdrSession` to give the team its own herdr server. See
[Terminal](docs/guide/08-configuration.md#terminal) and
[docs/DESIGN.md](docs/DESIGN.md) "The Daemon Is the Supervisor" for why.

**Watching the agents.** `mpt assistant` takes you to the assistant's window in
either terminal, and `mpt assistant --no-attach` prints the command. By hand:

| | tmux | herdr |
|---|---|---|
| Team container | session `<tmuxSession>` | workspace `<tmuxSession>` in session `herdrSession` (default: herdr's default) |
| One agent | window, named `leader` or the teammate's name | tab, labelled the same |
| Attach | `tmux attach -t <tmuxSession>` | `herdr` (default session) or `herdr session attach <herdrSession>` |
| Detach | `Ctrl-b d` | `Ctrl-b q` |
| From inside it | `mpt assistant` switches your client | `mpt assistant` focuses the tab |

`mpt doctor` checks the team's terminal (installed, version, server, and that your
shell talks to the same server as the daemon).

---

## CLI Reference

```
mpt <command> [options]

Commands:
  setup [--dry-run]     Install the Pi extension, create the team dir, trust the folder
  setup --uninstall     Undo what setup did (leaves the team directory and its data)
  doctor                Read-only checklist of prerequisites, with a fix for each problem
  start [--daemon|-d]   Start the daemon (foreground, or background with -d)
  assistant [--no-attach]
                        Start the assistant (the agent you chat with) in the team's
                        terminal (tmux, or herdr) and attach to it; the web UI's
                        Start button does the same
  lead [--no-attach]    Alias for `assistant` (the original name)
  stop                  Stop the running daemon
  status                Check if the daemon is running + show a summary
  upgrade [--check]     Update mpt (npm) *and* its Pi extension, restart the service
                        (--check only reports)
  install [--wrap <path>|--no-wrap]
                        Install as a user service (launchd/systemd; starts on login);
                        --wrap runs it as <path> <node> <entry> start (saved;
                        --no-wrap clears it)
  uninstall             Remove the service
  rotate-token          Generate a new API token (saved to config.json)
  plugins <cmd>         Manage the team's plugin packages (see "Plugin packages" below):
                        add <spec> [--config '<json>'], list, remove <spec|identity>,
                        update [<spec|identity>]; restart the daemon afterwards
  setup --harness <h>   Prepare an experimental harness (kiro, claude)
  agent --harness <h>   Run an experimental teammate (the daemon starts these)
  --version, --help

Options:
  --node <path>         The Node that runs mpt (saved by setup/install/upgrade)
  --yes, -y             setup/install/upgrade: don't ask which Node, use the current one
```

`mpt setup` prints every change before making it and records what it did, so
`--uninstall` undoes exactly that. It won't replace a registered development
checkout of the extension (it steps aside and says so), and uninstall never revokes
Pi project trust. `mpt doctor` is read-only — also the dry run for setup — and exits
non-zero only for real breakage.

`mpt setup` is also the repair command: it always rewrites the managed extension
(`~/.my-pizza-team/pi-extension`), so if that directory was deleted or damaged,
running setup again restores it. `mpt doctor` fails the "Extension" check when the
registration is still in Pi's settings but the directory is gone.

`mpt doctor` also checks the MCP servers personas say they need (`requires.mcp`):
for each persona something uses (a workflow state, a WorkDef, a source, the
assistant) it warns when Pi's config lacks one — not in `~/.pi/agent/mcp.json`
(or `$PI_CODING_AGENT_DIR`), not in a trusted `.pi/mcp.json` of the team's project
or a favorite directory, or disabled — with the fix (`pi mcp add <name> …`). MPT
never starts or installs MCP servers; a Pi teammate also posts one comment on the
work item's thread when it picks up work whose persona's servers are missing, and
carries on.

### Plugin packages

A team can pull work from outside sources through **plugin packages** — npm
packages, git repositories, or local folders whose `package.json` declares
`"mpt": { "sources": ["./dist/index.js"] }` — and share personas the same way
(`"mpt": { "personas": ["personas/*.md"] }`, with or without sources; see docs/PLUGINS.md
"Distributing a persona package"). They are listed in the team's
`config.json` `packages` and managed with `mpt plugins`:

```
mpt plugins add npm:@acme/mpt-jira@1.2.0 --config '{"tokenEnv":"JIRA_TOKEN"}'
mpt plugins add git:github.com/acme/mpt-tracker@main   # @ref: branch, tag or commit
mpt plugins add ./my-plugin                            # local: loads in place, never copied
mpt plugins list                                       # kind, identity, ref, installed?, sources/personas, load status
mpt plugins update [<spec|identity>]                   # re-fetch unpinned npm/git packages
mpt plugins remove <spec|identity>                     # deletes the install (never a local path); warns if its personas are in use
mpt plugins doctor [<path|spec>] [--config '<json>']   # check it loads; with --config, a live init + sync
```

npm and git packages are installed under `<teamDir>/packages/` (npm with
`--omit=peer`, so the plugin uses this mpt's copy of `my-pizza-team`; a git clone
also gets `npm install` and `npm run build` unless it ships its entries prebuilt —
see docs/PLUGINS.md "Distributing a plugin"). The daemon installs any configured npm/git
package that's missing when it starts (each on its own, 10-minute limit per
command via `MPT_PLUGIN_INSTALL_TIMEOUT_MS`; a failure is reported, the rest load). `add` validates the manifest (and lints any personas) before touching config.json. A version (npm)
or a tag/commit (git) pins a package, and `update` skips it; a branch or no ref
follows upstream. Relative local paths resolve from the current directory. The
daemon loads plugins at startup, so restart it after any change
(`mpt stop && mpt start --daemon`, or restart the service); `mpt doctor` reports
a package that failed to load. To write one, see [docs/PLUGINS.md](docs/PLUGINS.md) "Writing a
Work Source plugin"; using one from the web UI is in
[docs/guide/07-sources.md](docs/guide/07-sources.md).

`mpt assistant` (alias `mpt lead`) opens the assistant in the project directory,
running the harness's `leader` command, in the team's terminal (tmux, or
[herdr](#configuration)). Internally the assistant is the *leader*,
so its window (a tmux window, or a herdr tab) is named `leader`, it registers as the member `leader`, and its
config key is `harnesses.<harness>.leader`; only what you read in the UI, CLI and
`mpt doctor` says "assistant". Running it again attaches to the existing assistant rather than
starting a second one. Run from inside tmux, it doesn't nest an attach: it switches
your client to `<session>:leader` (`tmux switch-client`), even from another session.
Under herdr it focuses the `leader` tab and attaches with `herdr` (or
`herdr session attach <herdrSession>`); from inside a herdr pane of the team's server
it just focuses the tab, and from inside tmux (or another herdr server) it prints the
attach command instead of nesting one terminal in another.
`--no-attach` does none of these and prints the attach command and how to get there from inside. A new assistant window gets the
team's [`agentEnvFile`](#configuration) variables, like every teammate window.
The daemon can start the same assistant itself (`POST /api/assistant/start`, also
idempotent), so it can be started without a terminal. The built-in Pi leader
command passes `-a` so it doesn't stop at Pi's "Trust project folder?" prompt with
nobody attached; if you override `harnesses.pi.leader`, keep `-a` in it.

`mpt status` respects the [feature toggles](#feature-toggles): a switched-off kind's
count is left out and a `Turned off: …` line names what's off. The CLI has no
commands that create or edit stories, tasks, or schedules (that's the web UI and
the assistant); a daemon refusal it does meet is shown as "Stories are disabled —
enable them in Config (features.stories)".
While a [model failover](docs/DESIGN.md#model-failover) is in effect it also prints
`Failover: <from> → <to> since <time> (<kind>) — Config → Models`.
It prints a line per [stalled](docs/DESIGN.md#stalled-teammates) teammate too:
``⚠️  bright-muad-dib stalled 13h: bash `node --test …` ``.

### Which Node runs mpt

mpt is an npm package (`npm i -g my-pizza-team`, Node >=24), so "mpt" is really
`<node> <package>/dist/main.js`. The service, teammate callbacks and `mpt upgrade`
all need a Node that is still there after this shell closes, so `mpt setup`,
`mpt install` and `mpt upgrade` ask once and save it to
`~/.config/mpt/runtime.json` (`$XDG_CONFIG_HOME/mpt/` on Linux if set):

```json
{ "node": "/opt/homebrew/bin/node", "chosenAt": "2025-06-01T12:00:00.000Z" }
```

- The suggestion is the Node you're running, spelled the stable way when there is
  one (e.g. `/opt/homebrew/bin/node` rather than its versioned Cellar path). Press
  Enter to accept or type another path; it must run and be >=24.
- The path is saved **as typed, never symlink-resolved**, so `/opt/homebrew/bin/node`
  keeps working across `brew upgrade`.
- Version-manager paths (`~/.nvm/versions/…`, fnm, volta, asdf, mise) work but get a
  warning: the service breaks when that version is removed.
- No terminal, or `--yes`: the current Node is used without asking (and printed).
- Overrides, strongest first: `--node <path>` (any command), `MPT_NODE`, the file.
  `mpt setup --node /usr/local/bin/node` changes the saved choice.
- If the saved Node disappears or is too old, the next setup/install/upgrade asks
  again (or fails with a clear message when there's no terminal). `mpt doctor`
  reports the saved Node, its version and where the setting came from, and warns
  if the service or the running mpt uses a different Node.
- The macOS menu bar app reads the same file and runs `<node> <package entry>`; if
  it finds no mpt it says to `npm i -g my-pizza-team` and run `mpt setup`.

### Service

`mpt install` writes a user service that starts the daemon on login:

- **macOS:** `~/Library/LaunchAgents/com.my-pizza-team.daemon.plist` (launchd).
- **Linux:** `~/.config/systemd/user/my-pizza-team.service` (systemd, with lingering).

It runs `<saved node> <abs path to the installed package's dist/main.js> start`
(`cli/main.ts` when installed from a checkout), with `TEAM_DIR`, `PORT` and your
shell's `PATH` captured, since launchd/systemd start services with a bare PATH.
When the team sets `agentEnvFile`, the systemd unit also gets
`EnvironmentFile=-<that file>` (re-read on every service start), so the daemon
process has those variables; on macOS the file's variables are copied into the plist
at install time (launchd can't read an env file — re-run `mpt install` after editing
it; note the plist then holds the values). Re-run `mpt install` after changing the
saved Node or moving the install — `mpt doctor` warns when the service's Node or entry
differs. `mpt uninstall` removes it.

To start something alongside the daemon in the same service, launch it through a
**wrapper**: `mpt install --wrap <path>` makes the service run
`<wrapper> <saved node> <entry> start` instead. The wrapper must be an executable
file (the path is made absolute, not symlink-resolved); it gets the daemon's command
line as its arguments and should end with `exec "$@"`, so the daemon stays the
service's main process (and its exit is what restarts the service):

```sh
#!/bin/sh
# e.g. ~/bin/mpt-wrapper: start a helper next to the daemon, then become the daemon
my-helper --background &
exec "$@"
```

The choice is saved as `serviceWrapper` in `~/.config/mpt/runtime.json` (next to the
saved Node), so re-running `mpt install` keeps it and `mpt upgrade`'s restart leaves
it alone; `mpt install --no-wrap` removes it. `MPT_SERVICE_WRAPPER` overrides the saved
one (`--wrap`/`--no-wrap` override both). A wrapper that's missing or not executable
stops `mpt install`. `mpt doctor` shows the service's wrapper, and warns when it is
missing or not executable, or differs from the configured one. Without a wrapper the
service files are exactly as above.

### Upgrading

```bash
mpt upgrade --check   # is a newer version published?
mpt upgrade           # install it, refresh the Pi extension, restart the service
```

`mpt upgrade` reads the latest version from the npm registry (your `npm config get
registry`), then runs `npm install -g my-pizza-team@<latest>` with **the saved
Node's own npm** (`<dir of node>/npm`), so the copy the service runs is the one that
moves. If the mpt you ran isn't that copy, it says so. On a permission error it
prints the exact command to rerun (with `sudo`, or fix npm's global prefix) and
exits non-zero. After installing, the new copy rewrites the managed Pi extension and
the installed service is restarted. **Restart running agents afterwards** — they
keep the old extension until their Pi restarts or reloads (a new session isn't
enough: Pi keeps the extension's code across one). The Team tab flags them, and its
**Restart** reloads the extension in place, keeping context, for teammates whose
extension supports it; for the rest it says how: `/reload` in the agent's Pi window, or
quit and start it again. When an agent is *newer* than the daemon, the daemon is the
stale side: the Team tab says to restart it (`mpt stop && mpt start --daemon`, or
restart the service) instead.

Running from source, `mpt upgrade` just points you at `git pull` (then `npm
install`, `mpt setup` to rewrite the managed extension, and restart the daemon).

### Upgrading from before 0.36.0

**0.36.0 is the oldest version a team can upgrade from.** Up to 0.36.x the daemon
migrated older team layouts on load (the story `paused` flag and `backlog/`,
`archived/<id>.json`, `draft: true` WorkDefs, the context library, `triage.md`
and workflow state files becoming personas, older `state.db` shapes, usage kept
only in the database). Those migrations are gone. A team that has started once on
0.36.x is fully migrated and upgrades normally; on an older one the daemon
**refuses to start**, listing what it found, and `mpt doctor` fails a "Team
layout" check with the same fix:

```text
This team was last run on a version older than 0.36.0. Install my-pizza-team 0.36.x
(`npm i -g my-pizza-team@0.36`), start it once to migrate, then upgrade again.
```

So: `npm i -g my-pizza-team@0.36`, `mpt start` once in the team's project (it
migrates and keeps running — `mpt stop` it), then `mpt upgrade`. A team directory
still named `.pi-pizza-team` (with no `.my-pizza-team` beside it) is reported too:
rename it to `.my-pizza-team`; and 0.36.x only rewrote a WorkDef's `draft: true`
when it was saved, so change any it reports to `pending: true` by hand. Leftover
nested folder-per-story directories (`backlog/<id>/…`, `archived/<id>/…`) aren't a
sign of an old team and are ignored.

The same goes for the old compiled binary (releases up to 0.27, built with Deno):
mpt is the npm package `my-pizza-team` now, and releases no longer carry the
bridge that let the binary's own `mpt upgrade` move across. Delete the binary
(`which -a mpt`, then `hash -r`), install Node.js >=24 and `npm i -g
my-pizza-team@0.36`, run `mpt setup` and `mpt install`, start the team once, then
upgrade. `mpt doctor` still warns about a service that launches a program with no
entry script ("Service entry … an old compiled-binary install").

---

## Configuration

The daemon reads `.my-pizza-team/config.json`, merged over built-in defaults, and
most of it is editable on the **Config** page. Minimal:

```json
{
  "port": 7437,
  "defaultWorkflow": "default"
}
```

### Full Reference

```jsonc
{
  // ─── Server ────────────────────────────────────────────────────
  "port": 7437,
  "apiToken": "your-secret-token",       // Required to bind anything but localhost

  // ─── Workflow ──────────────────────────────────────────────────
  "defaultWorkflow": "default",          // Workflows themselves live in workflows/

  // ─── Team ──────────────────────────────────────────────────────
  "tmuxSession": "my-pizza-team",        // The team's session (tmux) / workspace (herdr) name
  "terminal": "tmux",                    // tmux (default) or herdr (≥ 0.9.5; docs/herdr.md).
                                         // A switch applies to new windows only; running agents
                                         // are still dismissed/focused where they started.
  "herdrSession": "default",             // herdr only: the herdr session (server); unset = herdr's default.
  "maxTeammates": 4,
  "minTeammates": 2,                     // Declared team size (omit = half of maxTeammates; 0 = none)
  "agentTimeoutSeconds": 90,             // Silence before an agent is reaped
  "stallMinutes": 30,                    // No progress on a claimed item before a live teammate is
                                         // flagged stalled (0 = off; a workflow state's own
                                         // `stallMinutes` overrides it). A flag only: nothing is killed.
  "commandTimeoutMinutes": 60,           // Default timeout for a teammate's shell command that sets
                                         // none (Pi's bash; 0 = off; a workflow state's own value
                                         // overrides it). Never shortens an explicit timeout. Prevention
                                         // next to `stallMinutes`' detection.
  "teammates": {
    "nouns": ["ripley", "deckard", "neo"] // Name generation (adjective-noun)
  },

  // ─── Harnesses ─────────────────────────────────────────────────
  // Start commands the daemon types into a fresh terminal window. Omit for the
  // built-in Pi templates. Placeholders: {name} {url} {cwd} {mpt}, and the window's
  // location {terminal} {terminalSession} {terminalWindow} {terminalHandle}
  // ({session}/{window} are older names for {terminalSession}/{terminalWindow}).
  "defaultHarness": "pi",
  "harnesses": {
    "pi": {
      "teammate": "pi -a --ppt-teammate --ppt-daemon={url} --ppt-name={name} --ppt-terminal={terminal} --ppt-terminal-session={terminalSession} --ppt-terminal-window={terminalWindow}",
      "leader": "pi -a --ppt-lead --ppt-daemon={url} --ppt-terminal={terminal} --ppt-terminal-session={terminalSession} --ppt-terminal-window={terminalWindow}"
    }
  },

  // ─── Scheduling ────────────────────────────────────────────────
  // Optional: a shell command the daemon runs every 30s. Exit 0 = ready; otherwise
  // cron jobs are held (not failed) until it recovers, then fire once.
  "readinessProbe": "my-credentials-check",

  // Optional: variables every agent window gets (teammates and the leader), passed
  // with `tmux new-window -e` (herdr: `tab create --env`) and re-read at each spawn — no restart after an edit.
  // systemd EnvironmentFile syntax (KEY=value, # comments, optional quotes, no shell
  // expansion); ~ expanded, relative = the team dir. A bad file never blocks a spawn
  // (the window opens without it; `mpt doctor` says why). `mpt install` points the
  // service at it too.
  "agentEnvFile": "~/.config/mpt/env",

  // Optional: when a teammate's model call fails (e.g. a Bedrock 503 or expired
  // credentials), the work item is retried automatically — after each backoff, and
  // once the readiness probe passes. Out of retries → FAILED in the Inbox. Each
  // attempt records its error kind (throttle / 5xx / auth / context / other),
  // shown in the thread's [retry] comment.
  "retry": { "maxRetries": 3, "backoffMinutes": [1, 5, 15] },

  // ─── Auto triage ───────────────────────────────────────────────
  // A teammate reads each note you've changed and comments with an analysis.
  // On by default. intervalMinutes re-arms on daemon restart.
  "triage": { "enabled": true, "intervalMinutes": 60, "quietMinutes": 10 },

  // ─── Directory pickers ─────────────────────────────────────────
  // Offered first by every directory field in the UI (then recent dirs).
  // Stored normalized (~ expanded, symlinks resolved). Managed in Config →
  // General or by starring a directory in any picker (/api/directories/favorites).
  "favoriteDirectories": ["/path/to/project"],

  // ─── Assistant ─────────────────────────────────────────────────
  // The assistant's persona id (unset = builtin:assistant); set from Config →
  // General or the chat's persona chips. Its chat or terminal look isn't
  // configured: the dock's size picks it. A retired "chatMode" key here is
  // ignored and dropped on the next save.
  "assistant": { "persona": "builtin:assistant" },

  // ─── Models (Config → Models) ──────────────────────────────────
  // The team default model, per harness (Pi: <provider>/<model>, as /model shows
  // it). An agent (teammate or assistant) that registers with no model pin is
  // asked to switch to it (a set-model, source "default"); a pin or a persona's
  // model wins over it. Running agents get a changed default from Config →
  // Models → "Apply to all teammates now" (offered after the save). Unset = each
  // harness's own default model. `mpt doctor` warns when no live agent can use it.
  "defaultModel": { "pi": "<provider>/<model>" },
  // A persona names a model alias (frontmatter `model: strong`); this maps each
  // alias to a model id per harness. Resolved for the claiming teammate's harness
  // at every claim; an alias with no mapping sets no model and comments on the
  // run's thread. Both are top-level blocks (not under "harnesses", whose entries
  // replace the start templates). Also Config → Models → Model Aliases.
  // "personaModels": false ignores persona models.
  "modelAliases": { "pi": { "strong": "<provider>/<model>", "fast": "<provider>/<model>" } },
  "personaModels": true,
  // Team-wide model failover (off by default; Config → Models → Failover): when
  // `after` model calls on the chain's current model fail with an `on` kind within
  // `windowMinutes` (across all teammates), the whole team switches to the next
  // entry (a model id or an alias above); retries waiting on those errors run at
  // once. `revertAfterMinutes` later one work item is tried on the primary
  // (chain[0]): if it works the team switches back, if not the timer re-arms.
  // "auth" and "context" errors never switch models. Pick a chain that crosses
  // capacity pools / providers, or its entries are throttled together. While it's
  // active: a one-line banner on the Team tab ("Failover: <from> → <to> since
  // <time> (<kind>)", with "End now") and the phone's Team tab, a "[failover]
  // retried on …" comment on each thread retried on the fallback (and one on the
  // probe that reverts it), one Inbox note per episode, and a line in
  // `mpt status`. GET /api/failover has the state.
  "failover": {
    "enabled": false, "on": ["throttle", "5xx"], "after": 2, "windowMinutes": 10,
    "chain": ["strong", "<provider>/<other model>"], "revertAfterMinutes": 30
  },

  // ─── Work distribution ─────────────────────────────────────────
  // One teammate per directory (default true): overlapping work waits its turn.
  "exclusiveDirectories": true,

  // ─── Feature toggles ───────────────────────────────────────────
  // Which work-item kinds the team uses. Omitted = all on (existing teams);
  // `mpt setup` writes { tasks: true, stories: false, schedules: false } for a
  // new team. See "Feature toggles" below.
  "features": { "stories": true, "tasks": true, "schedules": true },

  // ─── Experimental ──────────────────────────────────────────────
  "experimental": { "harnesses": true }, // allow Kiro / Claude Code teammates (mpt agent); also Config → Teammates

  // ─── Autosave ──────────────────────────────────────────────────
  "autosave": {
    "flushIntervalMinutes": 30,          // Checkpoint commit cadence (minutes) when autoCommit is on
    "commitIntervalHours": 24,
    "commitMessage": "my-pizza-team: checkpoint {timestamp}",
    "autoCommit": true                   // Commit the team dir (only) into your git repo
  }
}
```

### Feature toggles

`features` switches whole work-item kinds on or off: **`stories`** (stories and their
board tasks, pending stories, archive), **`tasks`** (Solitary tasks *and* Task Templates — templates are hidden from the web UI), and
**`schedules`** (Scheduled tasks and their cron). Thoughts, Personas, the Queue and the
Inbox are always on, so every kind can be off at once.

- **Defaults.** No `features` key — every team that predates the toggles — means
  everything on; a missing flag means that one is on. `mpt setup` gives a brand-new
  team `{ "tasks": true, "stories": false, "schedules": false }`.
- **Off means refused.** The daemon answers that kind's API routes with **403**
  `{ "success": false, "error": "feature 'stories' is disabled", "feature": "stories" }`,
  hides its WorkDefs from `GET /api/work-defs`, and refuses to accept a triage
  proposal of that kind. Work already queued or in flight still runs, completes,
  and lands in the Inbox, and every WorkDef's thread (comments, attachments) stays
  readable.
- **Turning one off needs it empty.** `PUT /api/config` refuses (409) to switch a
  kind off while it has active items — e.g. "Can't turn off stories: archive or
  delete 3 stories first". Pending stories and pending WorkDefs count; archived items
  don't. Turning a kind on is always allowed.
- **External sources (plugins) are switchable too**, as `features.<source id>` (a
  plugin may name its own flag, or opt out with `toggle: null`). Off stops its sync —
  nothing new is mirrored or queued — and hides its Work tab. While it still has
  mirrors the 409 applies; `POST /api/sources/<id>/disconnect` switches it off
  *and* archives (never deletes) its mirrors, canceling their queued runs (the
  Config page's **Turn off and archive N items**). Switching it back on syncs at once
  and restores the mirrors it still reports.
- `GET /api/status` and `GET /api/config` report the resolved toggles as `features`;
  `GET /api/config` also reports each kind's active items as `featureUsage`, and
  each toggle's source and label as `featureSources`.
- **In the web UI** the toggles are **Config → General → Work items** (external
  sources: **Config → Sources**, which also edits and previews a plugin's settings). A kind that's
  off loses its Work sub-tab and its chip/rows on the mixed Pending and
  Archived lists (the Work nav item goes when all three are off) and quick-create entry, its pages show a "turned off" notice, and its triage proposals can only be rejected.
- **For the assistant** (internally the Pi leader) a kind that's off takes its tools out of
  the model's tool list — Stories: `create_story`, `edit_story`, `add_task`,
  `list_workflows`; Tasks: `create_task`; Schedules:
  `create_schedule`, `set_schedule_pending`; with all three off, `get_task` / `edit_task` / `activate_task` /
  `list_personas` too — and the system prompt says what's off. The assistant re-reads the toggles
  before every run and on its 10-second status poll, so a change applies without
  restarting Pi. A triage teammate's `propose_work` refuses proposals of a kind
  that's off. Anything that still reaches the daemon gets the same "… are disabled
  — enable them in Config (features.…)" message.
- **On the CLI** `mpt status` leaves out a switched-off kind's counts (see
  [CLI Reference](#cli-reference)).

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TEAM_DIR` | `./.my-pizza-team` | Team directory, or its parent |
| `PORT` | `7437` | Daemon HTTP port |
| `HOST` | `127.0.0.1` | Bind address (anything else requires an API token) |
| `MPT_API_TOKEN` | — | Overrides `config.apiToken` |
| `MPT_NODE` | — | The Node that runs mpt; overrides `~/.config/mpt/runtime.json` (`--node <path>` overrides both) |
| `MPT_SERVICE_WRAPPER` | — | `mpt install`: the [service wrapper](#service); overrides the saved `serviceWrapper` (`--wrap <path>` / `--no-wrap` override both) |
| `MPT_HOME` | `$HOME` | Where the managed extension lives (`$MPT_HOME/.my-pizza-team/pi-extension/`) |
| `MPT_PI_EXTENSION` | — | Use this extension source instead of the embedded one |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi's settings directory (setup/doctor read and write it) |
| `UI_DIST` | — | Serve the web UI from this directory |

These configure mpt itself. Variables your *agents* need (an MCP server's switch, an
account id) go in the team's `agentEnvFile`, not your shell rc or the tmux server's
environment: neither reaches a window the daemon opens weeks after they were set.
mpt reads the file itself, at each spawn — see DESIGN.md "The Agent Environment Is
a File".

### Team Directory Layout

```
.my-pizza-team/
├── config.json
├── .gitignore           # written by mpt: excludes the runtime files below
├── state.db             # SQLite runtime index (rebuilt from the files; not committed)
├── daemon.pid           # while the daemon runs
├── daemon.log           # a background daemon's output (daemon.log.1: the run before)
├── workflows/
│   ├── default/
│   │   └── workflow.json    # states; a teammate state may name a "persona" and poll ("completion": "poll")
│   └── .deleted/        # deleted workflows' folders, kept as backups (<name>-<timestamp>/)
├── personas/            # the team persona library (personas/<id>.md)
├── stories/             # one file per story: order + status of its tasks (archived: archivedAt + synopsis)
│   └── my-story.json    #   tasks: [{id, status}]
├── tasks/               # EVERY unit of work is a WorkDef
│   └── my-story-1/
│       ├── workdef.md   #   Goal / Acceptance Criteria / Additional Context + parent
│       ├── comments.jsonl
│       └── attachments/
├── schedules/           # cron parents (fire their child WorkDefs)
│   └── nightly.json
├── templates/           # reusable molds for Solitary tasks (never enqueued)
│   └── investigate-ticket/template.md
├── context.migrated/    # only on a team 0.34–0.36 migrated: its former context library (nothing reads it)
├── assistant/
│   └── sessions/        # one markdown transcript per chat session
├── thoughts/            # Thoughts board notes (thoughts/<id>.md)
├── groups.json          # Thought groups
└── usage/               # token-usage ledger, one JSON line per agent run
    └── 2026-09.jsonl
```

Everything but the runtime files is plain text meant to be committed. If the team
dir is inside a git repo, autosave commits **only that directory** (never your own
staged work) and pushes if there's a remote. Turn it off with
`autosave.autoCommit: false`.

---

## Workflows

A workflow is an **ordered pipeline of active states** between the implicit `todo`
and `done` buckets. There is no transition matrix: the daemon admits one task per
story into the pipeline (CONWIP), advances completed teammate work automatically, and
you can move any card anywhere. See
[docs/DESIGN.md](docs/DESIGN.md#the-work-model).

```json
{
  "states": [
    { "name": "in_progress", "type": "teammate" },
    { "name": "review", "type": "manual" }
  ]
}
```

| Type | Who works it | How it completes |
|------|--------------|------------------|
| `"teammate"` | Teammates (claim → work → COMPLETE) | The daemon advances it automatically |
| `"manual"` | You (or the assistant) | You move the card onward |

When a task lands in a teammate state the daemon enqueues a `READY` WorkItem for it;
a teammate claims it and, on COMPLETE, the task advances. On FAILED it stays put
until you move it (moving it back into a teammate state enqueues a fresh attempt).

**Polling states.** A teammate state can finish on an outside signal instead
(`"completion": "poll"`, with `pollEvery`, `pollTimeout`, `onTimeout`): each run is
one check that ends done, failed or **wait** (WorkItem `WAITED`, "not yet"), and the
daemon queues the next check after `pollEvery`, held while the readiness probe says
not ready (exactly one on recovery, like a Schedule; the timeout never runs out while
held). **Check now** (`POST /api/tasks/:id/check-now`) runs one at once. The example
is a CR state — create the CR, answer comments, finish when approved:

```json
{ "name": "cr", "type": "teammate", "persona": "cr", "completion": "poll", "pollEvery": "15m", "pollTimeout": "7d", "onTimeout": "manual" }
```

See [docs/DESIGN.md](docs/DESIGN.md#polling-states) and the guide's
[Polling steps](docs/guide/02-stories-and-workflows.md#polling-steps); the demo team
(mpt-demo-team) ships it as the `cr-review` workflow with a `cr` persona.

**Pending.** Any WorkDef can be created as pending (`pending: true`; **Save as
pending** in the UI; the assistant's `add_task` / `create_task` / `create_schedule`
take `pending` too). A pending WorkDef is editable and never gets a WorkItem — a
pending board task holds its place, so its story waits there.
`POST /api/work-defs/:id/activate` ends pending and locks the definition; from then
on revisions go through the thread plus a re-run. Existing WorkDefs are active. For
one release the API still accepts the old `draft` request field and `POST …/publish`
as deprecated aliases (a `draft: true` *file* is from before 0.36.0 — see
"Upgrading from before 0.36.0").
See [docs/DESIGN.md](docs/DESIGN.md#pending-write-review-activate).

**Pending stories.** A story is active or **pending**, and unlike a WorkDef it can go
back and forth (`pending: true` on create or `PUT /api/stories/:id`, or `POST
/api/stories/:id/pending` / `…/activate`; Work → **Pending**, the story
page's **Make pending** / **Activate**, and the assistant's `create_story` /
`edit_story` `pending`). A pending story hands out nothing new — a task already
running finishes, but no task is admitted and no READY item is offered — and stories
that `dependsOn` it wait. Activating resumes it where it was. Pending replaced the old
story `paused` flag and the `backlog/` directory, and archived stories stay in
`stories/` with `archivedAt` set (0.36.x migrated the old files; see "Upgrading
from before 0.36.0"). For one release the API still accepts `paused` as an alias
of `pending`.

**Pending schedules.** A Schedule (a Scheduled job's cron parent) can also go
active ⇄ pending (`PUT /api/schedules/:id { pending }`, `POST
/api/schedules/:id/pending` / `…/activate`; **Make pending** on Work →
Schedule, **Activate** on Work → Pending, both on the job's page; the assistant's `set_schedule_pending`). A pending
Schedule never fires and is never held for readiness; reactivating resumes at its
next cron occurrence and never back-fills the runs it skipped. A job fires only when
both its Schedule and its WorkDef are active — creating a job "as pending" makes the
WorkDef pending (one-way, editable). See
[docs/DESIGN.md](docs/DESIGN.md#pending-schedules-reversible-no-catch-up).

**Run counts.** Every WorkDef view from `/api/work-defs` carries `executionCount`
(WorkItems created for it, CANCELED ones excluded) and `lastRunAt`, derived from the
WorkItem table on each read. Work → Tasks shows the count per row, sorts by it, and
filters to **Never run** (count 0) — the work you haven't started. See
[docs/DESIGN.md](docs/DESIGN.md#execution-count-derived-not-counted).

**Personas.** How a teammate behaves is a **persona**: a markdown file in the team's
persona library (`personas/<id>.md`) whose body is role framing injected into the
prompt. Everything that needs one *references it by id* — a teammate state
(`"persona"` in `workflow.json`), note triage (`triage.persona` in config.json), the
assistant (`assistant.persona`), optionally a Solitary or Scheduled task
(`persona` on the WorkDef), and a Work Source's items (a plugin's
`defaultPersona` / `triagePersona`, the team's per-source choice in
`sourcePersonas`, or a per-item override — see docs/PLUGINS.md "Writing a Work Source
plugin"; a triage-mode source must have a triage persona or it doesn't sync):

```markdown
---
title: Implementer
description: Careful, minimal changes; builds and tests before finishing.
tags: [coding]
kinds: [teammate]
---
You are a careful implementer. Write the code the task describes,
add tests, and keep the change minimal. Summarize what you did when
you finish — the task advances automatically.
```

Besides your team's personas there are read-only built-ins (`builtin:teammate`,
`builtin:triage`, `builtin:assistant` — today's defaults) and personas shipped by
plugin packages (`<package.json name>/<id>`, installed with `mpt plugins add`); duplicate a read-only one to
customize it. A reference that no longer resolves never fails a run: it falls back
to the built-in and the daemon logs it. A persona may also set optional,
harness-neutral **settings** in its frontmatter — `tools` (`allow`/`deny`, `*`
patterns), `skills`, a `model` alias, and `requires.mcp` — which the daemon passes to
the teammate's harness with the persona (enforcement depends on the harness — the
Pi harness enforces `tools` and `skills` and applies `model`; see docs/guide/06-personas.md).
A `model` alias is mapped to a real model per harness by the team config's
`modelAliases` (Config → Models → Model Aliases); the claim carries both the
alias and the model id resolved for the claiming harness, and `mpt doctor` lists
aliases personas use that have no mapping (and in-use personas' `requires.mcp`
servers Pi's config lacks). Saving a persona lints it (an unclosed code fence or a
malformed setting is refused). See `/api/personas` and
[docs/DESIGN.md](docs/DESIGN.md#personas-one-library-selected-by-reference).

**Deprecated: `worker`.** The persona kind `worker` was renamed `teammate`. The old
spellings still work for now, as deprecated aliases that each log a one-time warning
naming the replacement:

| Deprecated | Use instead |
|---|---|
| `kinds: [worker]` (persona frontmatter) | `kinds: [teammate]` |
| `GET /api/personas?kind=worker` | `?kind=teammate` |
| `builtin:worker` | `builtin:teammate` |
| Pi's `--ppt-worker` (e.g. in a customized `harnesses.pi.teammate` template) | `--ppt-teammate` |
| A workflow state's `"type": "agent"` (`workflow.json`, or a workflow sent to `PUT /api/config`) | `"type": "teammate"` |
| `agentCount` in `GET /api/workflows` summaries | `teammateCount` |

Existing persona files, workflows, references and templates need no change today;
saving a persona or a workflow writes the new spelling. The aliases will be removed in a future version, so
switch to the new spellings when convenient.

**In the web UI**, **Config → Personas** (`/config/personas`) is the library: search
and tag filters, an origin badge (team / built-in / package), an editor showing the
lint warnings, a read-only view with **Duplicate to edit** for built-in and package
personas, and **Used by** (Delete is off while anything uses it). Wherever a persona
is chosen — a workflow's teammate states, Config → Triage, the assistant's chips (and
Config → General), a Solitary/Scheduled task's form and Details tab, a source's
Personas section on Config → Sources, an item's override — it's a picker with an
edit/view link. While a teammate works, a ✦ chip shows the persona it was given (Team
tab, Queue, the watch view's header, a task's **Runs**), linked to the persona or
marked "(deleted)" if it's gone since. See docs/guide/06-personas.md.

**From the pre-persona layout.** The **context library is gone** — project
knowledge belongs in the project's own AGENTS.md / README. 0.34–0.36 migrated the
old layout (`workflows/<wf>/<state>.md` files, `triage.md`, persona-tagged context
entries, attached context) on load; a team still in it is refused — see "Upgrading
from before 0.36.0". A triage-mode plugin source that declares no triage persona
gets the team's triage persona (else `builtin:triage`) as its per-source choice,
once, so it keeps syncing.

Manual states need no persona. Create workflows and edit their states under
**Config → Workflows** (`/config/workflows`); every story names its workflow at
creation. With no workflows on disk, a built-in `default` (`in_progress` →
`review`) is used.

A story's workflow can be changed later (the story page's **Workflow** picker,
`PUT /api/stories/:id` `workflow`, or the assistant's `edit_story`). An unknown name
is rejected; empty clears the override to the team default. A switch is **refused**
(409, naming the task and state) while a task is partway through a state the new
workflow lacks — tasks in `todo`/`done` or in a state both share never block.

A workflow can be deleted from its page (`DELETE /api/workflows/:name`). It's
refused for the team's `defaultWorkflow`, the last workflow left, and one an open
story still uses (those stories are listed). Its folder moves to
`workflows/.deleted/<name>-<timestamp>/` as a backup; done and archived stories that
named it fall back to the default workflow.

---

## Assistant Chat

The assistant is a live chat with one agent (internally, the *leader*). The chat
works whenever it's up — **Start the assistant** in the web UI, or `mpt assistant`. The web
UI and the assistant's tmux window (`leader`) are **two views of one conversation**: the daemon
mirrors that Pi session in both directions. See
[docs/DESIGN.md](docs/DESIGN.md#one-agent-to-talk-to).

It lives in the **side dock** on every page, as the **Assistant** tab beside
**Team**. The dock sits on the left, the right, or across the bottom (its
**Dock position** menu, remembered per browser), collapses to an icon rail with an
unread badge (a thin bar at the bottom), resizes by dragging its inner
edge (at the bottom: its height, by the top edge), or goes **Full page** — filling the center
below the nav bar, until you press Restore or go to another page (Esc doesn't: in Pi it stops the agent), an unsent message carrying over between the two; in a narrow desktop window it becomes a floating button. On a
phone, the chat is a tab of the [phone view](#phone-view).

- **Send whenever you like.** The composer never locks; a message sent while the
  assistant is working is steered into its current run.
- **A real editor for long prompts.** The Edit button, Ctrl+G, or `/editor` opens
  the message full-screen in CodeMirror, vim keys on by default (one click to turn
  off). Notes and story/task descriptions are written in it directly, inline.
- **Real receipts.** ⧗ queued → ✓ delivered → ✓✓ read.
- **Bubbles from prose.** Each paragraph becomes a bubble (code blocks and lists are
  never split); markdown is rendered; any bubble can be expanded or copied.
- **Reply to a bubble** — the quote travels with your message.
- **Peek at its thinking** — click the `…`. Ephemeral: never saved.
- **Chat docked, terminal at full page.** Docked, the assistant is the bubble chat;
  at **Full page** it's the terminal view of its session (tool calls included), the
  same view as watching a teammate. No setting: the size decides.
- **Terminal parity.** Type in the assistant's tmux window and it appears in the web
  chat (with a terminal glyph), and vice versa.
- **Personas.** Any persona can be the assistant (`assistant.persona`; unset is
  `builtin:assistant`). Swapping starts a new chat as that persona; nothing is deleted.
- **Sessions: nothing is lost.** New chat, a persona swap, or resuming another
  session snapshots the current transcript to `assistant/sessions/<id>.md`.
  **History** lists every session; **Resume** switches the assistant back to that Pi
  session, context included.

The assistant also has tools for the team's data — creating stories, tasks, and
schedules, and reading and writing the Thoughts board.

## Phone View

`/m` is a phone-sized UI for checking in: **Team** (teammates and the queue, with
its recovery buttons; tap a teammate to watch or pair), **Chat**, **Thoughts** (a
list; read, check off, and write notes), and **Inbox** (open a row to read the run's
summary in place). A phone that opens the home page is sent there automatically; 🖥
switches that device to the full UI. Boards, workflows, and config stay on the
desktop. See [docs/DESIGN.md](docs/DESIGN.md#a-phone-is-a-peek).

The daemon only listens on localhost, so reaching it from a phone needs a tunnel in
front of it that handles login: an SSO-protected tunnel service that forwards to
`localhost:7437`, limited to you. A tunnel makes a localhost daemon reachable from
elsewhere, so also set an API token (`mpt rotate-token`): the browser asks for it
once.

---

## Agent Protocol

Agents work the **WorkItem queue** in a poll → claim → work → set-state loop.
Teammates never move tasks: the daemon reacts to the terminal state (COMPLETE
advances a board task; FAILED leaves it for a human). See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#agent-lifecycle).

```
1. POST /api/agents/register              → register (name, directory, protocol version)
2. GET  /api/agents/next-work?agentId=    → { workItem: { id, title } | null }
3. POST /api/agents/claim/:workItemId     → lease (→ IN_PROGRESS) + the daemon's prompt
   (the agent does the work in the ref's directory and posts a comment)
4. POST /api/agents/work-items/:id/state  → { state: "COMPLETE" } or { state: "FAILED" }
5. POST /api/agents/heartbeat             → keep-alive (restores this agent's MORIBUND items);
                                             optional `activity` + `lastProgressAt`: what it's doing
   POST /api/agents/:id/session-stats     → optional, after each turn: context fill + session cost
   POST /api/agents/:id/models            → optional: the models the harness can use changed
   GET  /api/agents/:id/directives        → asks to realize itself (new-session, set-model)
```

**Registration** carries a name, a working `directory` (the only work-selection
signal), and the version handshake (`protocolVersion`, `harness`,
`harnessVersion`). A protocol version the daemon can't serve is refused with 409
and the fix named; build-version differences are only reported, and shown in the
Team tab. Only one leader may be live: a second Pi that would be the leader (say, a
pane a terminal's session restore relaunched as a bare `pi` in the team directory)
is refused with 409 `leader_already_connected` and stays inactive with one warning,
until the live leader exits or goes offline. An optional per-process `instanceId`
lets the live leader itself reconnect.

**The persona** a claim is worked in comes back in the claim as `persona` (id,
title, body, and the rendered **Your Role** block). A harness that registers with
`capabilities: ["persona-system-prompt"]` — the Pi teammate does — gets a work
prompt without that block and puts it in its system prompt instead; any other
harness gets the block at the top of the prompt, as before. See
[docs/DESIGN.md](docs/DESIGN.md#the-persona-in-the-system-prompt).

**Models.** A harness that registers with `capabilities: ["set-model"]` (the Pi
teammate and assistant do) and its available `models` (`{ ref, id, name, provider }`;
ids are opaque to MPT) can be switched from the web UI: `POST /api/agents/:id/model`
`{ model | null }` (the assistant by the leader's id; `POST /api/agents/model`
`{ model, scope: "teammates" }` for every live teammate) queues a `set-model`
directive the agent carries out between runs, then marks done or failed with the
reason. A user's choice is a **pin**: kept for the agent's life (new sessions, a
Reset, a daemon restart — returned as `modelPin` at registration), it wins over the
persona's model, and `model: null` clears it. Any other harness gets 409
`unsupported` ("not supported by this harness"). In the web UI a teammate's model
is the **model chip** in its page's header (`/teammates/:id`: 📌 for a pin, a
failover mark, a menu with its models, **Clear pin** and **Apply … to all
teammates**; read-only on the phone), and the assistant's is the **Model** picker
on Config → General → Assistant, beside its persona. The **team default model**
(`defaultModel`, per harness; Config → Models) is sent as a `set-model` with source
`default` to every agent that registers without a pin, and `POST
/api/agents/model/default` ("Apply to all teammates now") sends the saved default
to every live unpinned agent (null where its harness has none). `mpt doctor`
reports the default and the aliases, and warns when one names a model no live agent
of that harness reports. See
[docs/DESIGN.md](docs/DESIGN.md#choosing-a-model).

**Model failover.** A session error may carry `errorKind` (`throttle`, `5xx`,
`auth`, `context`, `other`) and the failed call's `model`; without them the daemon
reads the kind from the error text. With `failover` on, the daemon switches the
whole team down the chain when the current model keeps failing, sending a
`set-model` with source `failover` and `replaces` (the failed models). A harness
that registers with `capabilities: ["model-failover"]` (the Pi teammate and
assistant do) substitutes only where its model is a failed one, and runs a claim's
`failoverProbe` (the revert probe) on the primary; an older set-model harness is
sent the substitute only when its model failed. `GET /api/failover` reports the
state (also in `/api/status`), `POST /api/failover/end` ends it. What people see:
the Team tab's banner (and the phone's one-line notice), a `[failover] retried on
<to> after <kind> on <from>` comment once per thread retried on the fallback, a
comment on the probe that reverts it, **one Inbox note per episode** (a line per
trip, escalation, exhaustion and end — `GET /api/failover/notes`, `POST
/api/failover/notes/:id/read`; unread notes count in `unreadInboxCount`), and a
`Failover:` line in `mpt status`. See
[docs/DESIGN.md](docs/DESIGN.md#model-failover) and the guide's
[Models and failover](docs/guide/11-models.md).

**Stalled teammates.** A teammate can be alive and stuck: a test that never settles sleeps at 0% CPU
while the heartbeat stays fresh. So with every heartbeat the harness says what
it is doing — `activity: { state: "idle" | "model" | "tool", tool?, since,
preview? }` (a tool's input as one short, redacted line: bash's command, a
file tool's path, never contents) — and when it last made progress
(`lastProgressAt`: a model turn or tool call completed). A live teammate working
on a claimed item with no progress for more than `stallMinutes` (default 30;
0 = off; a workflow state may set its own, e.g. for a long build) is flagged
**stalled**: `stalled: { since, activity, stallMinutes, workItemId }` in `GET
/api/agents`, the list in `/api/status` `stalled`, and a line in `mpt status`.
A harness that reports no activity (an older one) is measured by its session
stats' age; one that reports neither is never flagged. Stalled is a flag, not a status: nothing is failed or killed, and it
clears by itself when progress resumes. In the web UI the teammate's Team tab row
shows an amber ⚠ in place of the working spinner (its tooltip: "Stalled 13h — bash:
node --test …"; no new buttons on the row), the phone's Team tab too, and its
teammate page shows a callout: for how long, on what, and since when. Each stall
episode also gets **one Inbox note** (linking the teammate and the work item; marked
over once progress resumes — `GET /api/stalls/notes`, `POST
/api/stalls/notes/:id/read`, counted in `unreadInboxCount`) and one ``[stalled] no
progress for 30m: bash `…` `` comment on the work item's thread. From the callout
you can **Interrupt** (`POST /api/agents/:id/interrupt`, an `interrupt` directive
the Pi harness realizes): the stuck run is aborted the way Pi's Escape aborts it —
the command's whole process tree is killed — the work item stays claimed, and the
agent is told its command was interrupted after so long with no progress and to
find out why, re-run it with a timeout, and carry on. A harness that can't
interrupt (an older one, `mpt agent`) is pointed to **Pair** instead. And to
prevent the hang in the first place, every teammate work prompt says to run tests
and builds with a timeout and never start a watch/serve mode the task didn't ask
for, and the Pi harness gives a bash call that sets no `timeout` the team's
`commandTimeoutMinutes` (default 60; 0 = off; a workflow state may set its own).
The claim and the registration reply carry the resolved minutes. A timeout the
agent chose is never changed, and a defaulted command that times out says it was
MPT's default and to re-run with an explicit, larger `timeout` if it needs more. See
[docs/DESIGN.md](docs/DESIGN.md#stalled-teammates).

Windows in the team's terminal that no registered teammate, the leader or a
starting spawn accounts for (such as panes a terminal's session restore relaunched)
are listed in the Team tab as **Unmanaged windows**, with whether an agent appears
to run in each and a **Close** button. MPT never closes them on its own.

**Matching is directory affinity** — there are no matching capabilities or skills
(a registration's `capabilities` say what the harness does, never what work it
gets); every teammate is a generalist. `getNextWorkItem()` offers, oldest first:

1. items whose directory is the agent's directory,
2. then items with no directory,
3. then another directory's items — only if *no online agent* is homed there.

**One teammate per directory.** While a WorkItem with a directory is in flight
(`IN_PROGRESS`, or `MORIBUND` after a lost connection), no other item whose
directory is the same, a parent, or a child is handed out. It waits in the queue
("waiting — directory busy" on the Queue page). Items with no directory are exempt.
Release a stuck `MORIBUND` lease by force-failing the item. Turn this off with
`"exclusiveDirectories": false` or in Config → Teammates.

**On claim** the agent gets `workItem: { id }` and a `prompt`: the complete,
daemon-assembled message (persona — the state's for board work, the task's or
schedule's own when it has one —, story, working-directory instruction, the
task's goal/criteria/additional context, your comments (from `lead` or `you`),
completion guidance). Harnesses deliver it verbatim. The daemon records the
persona it used on the WorkItem (`persona` on `/api/work-items` and `/api/agents`),
so later edits to the persona never rewrite what a run was given.

---

## Harness Guides

### Pi (native)

The Pi extension (`harnesses/pi/` in this repo) provides the assistant (leader) and teammate
integration. It ships **inside the `my-pizza-team` npm package** and `mpt setup` installs it to
`~/.my-pizza-team/pi-extension/`, so the daemon and the extension always match
versions — `mpt upgrade` moves both together.

The **assistant** (internally the leader) is the Pi you chat with; the web UI's **Start the assistant** or `mpt assistant` starts it. **Teammates** are
started by the daemon in their own windows (tmux, or herdr) and run an autonomous loop: poll →
claim → execute → set state → repeat. The daemon is the only thing that opens and
closes their windows: if it can't reach the team's terminal (possible when it runs as a login
service without your PATH), a spawn fails at once with the reason and a fix, shown
in the Team tab, and `mpt doctor` fails its "Spawning" check. `mpt doctor` reports
the team's terminal — its version and whether its server is running (for herdr, also
the session) — and warns when the daemon talks to a different tmux (or herdr) server
than your shell (its windows would open where `tmux attach -t mpt` or `herdr`
doesn't look).

A persona's `tools` and `skills` settings are enforced here, for teammates and the
assistant alike: only the tools the persona allows (minus those it denies) are offered
to the model, a call to any other — even one made from codemode — is refused with a
reason naming the persona, and only its skills are listed (`/skill:<name>` for another
is refused). MPT's own tools (`fail`, `upload_attachment`, …) always stay available,
and the full tool set comes back when the work item ends. What can't be applied — say,
a `tools.allow` pattern that matches no tool — is posted once on the work item's thread.

A persona's `model` is applied too: the teammate switches to the model its alias
maps to (`modelAliases.pi`) when it claims the item, and back when the item ends; the
assistant switches once per persona (a later `/model` stands). A model Pi doesn't
know, or has no credentials for, keeps the current one and is reported the same way.
The usage ledger and the Team tab show the model each run actually used. A model
pinned from the web UI wins over the persona's (the effective model is resolved in
one place, harnesses/pi/src/model-choice.ts), and both roles report the models
their Pi can use for the UI's picker.

Recommended: `@gotgenes/pi-permission-system`, which lets teammates work
autonomously. Without it they stop at the first permission prompt (the extension
warns when it's missing).

Working on the extension itself? Register your checkout, and `mpt setup` will step
aside rather than replace it:

```bash
pi install ./harnesses/pi
```

### Other harnesses

**Pi is the only fully supported harness.** Kiro and Claude Code can run as
**experimental teammates**, over the [Agent Client Protocol](https://agentclientprotocol.com):
`mpt agent` runs in the teammate's terminal window, starts the agent as a child speaking
ACP, and speaks the daemon's protocol for it. See
[docs/DESIGN.md](docs/DESIGN.md#harness-tiers-and-why-not-mcp).

```bash
mpt setup --harness kiro     # checks for kiro-cli (Kiro speaks ACP natively)
mpt setup --harness claude   # installs the pinned Claude Code ACP adapter
```

Then opt the team in — **Config → Teammates → Experimental Harnesses** in the web UI
(applies on save, no restart), or `"experimental": { "harnesses": true }` in
`config.json` and restart the daemon — and pick the harness in the Team tab's **Spawn**
dialog. The same section sets `defaultHarness`; a non-Pi default requires the opt-in,
so `PUT /api/config` refuses that combination. Without the flag the daemon refuses to
spawn or register them.

What they do: claim work, run it in a fresh session per item, complete it with the
agent's summary or give up through `mpt agent fail "<why>"`, answer permission
prompts (allow once), stream to the watch view, and record usage — tokens and USD
cost for Claude; Kiro reports only credits, which aren't recorded. Not yet: pairing
from the web UI, or leading. Any other agent can still speak the HTTP protocol
directly (below).

### Any CLI agent (HTTP protocol)

```bash
#!/bin/bash
DAEMON_URL="http://localhost:7437"
AGENT_NAME="codex-1"

# Register (name + working directory + protocol version)
curl -s -X POST "$DAEMON_URL/api/agents/register" \
  -H "Content-Type: application/json" \
  -d "{\"id\": \"$AGENT_NAME\", \"name\": \"$AGENT_NAME\", \"directory\": \"$(pwd)\", \"protocolVersion\": 5, \"harness\": \"shell\"}"

while true; do
  curl -s -X POST "$DAEMON_URL/api/agents/heartbeat" -H "Content-Type: application/json" \
    -d "{\"id\": \"$AGENT_NAME\", \"status\": \"idle\"}" > /dev/null

  WI=$(curl -s "$DAEMON_URL/api/agents/next-work?agentId=$AGENT_NAME" | jq -r '.workItem.id // empty')
  [ -z "$WI" ] && sleep 5 && continue

  # Claim: the daemon leases the WorkItem and returns the prompt
  PROMPT=$(curl -s -X POST "$DAEMON_URL/api/agents/claim/$WI" \
    -H "Content-Type: application/json" -d "{\"agentId\": \"$AGENT_NAME\"}" | jq -r '.prompt')

  # ... run your agent on "$PROMPT", then leave a summary comment
  curl -s -X POST "$DAEMON_URL/api/agents/comments/$WI" -H "Content-Type: application/json" \
    -d "{\"agentId\": \"$AGENT_NAME\", \"body\": \"Work completed\"}"

  # Complete (the daemon advances the task). Use "FAILED" to give up.
  curl -s -X POST "$DAEMON_URL/api/agents/work-items/$WI/state" \
    -H "Content-Type: application/json" \
    -d "{\"agentId\": \"$AGENT_NAME\", \"state\": \"COMPLETE\"}"
done
```

The current protocol version is `PROTOCOL_VERSION` in `shared/agent-protocol.ts` (re-exported by `shared/protocol.ts`).

---

## API Overview

| Group | Key Endpoints | Purpose |
|-------|-----------|---------|
| Health | `GET /health` | Uptime, agents, queue depth, assistant (leader) presence and startability, readiness, spawn capability (unauthenticated) |
| Status / control | `GET /api/status`, `POST /api/control/pause\|resume` | Summary; pause/resume work distribution |
| Config | `GET/PUT /api/config`, `GET/PUT /api/teammate-pool`, `POST /api/unmanaged-windows/close` | Config and workflows; the declared team size, and the team terminal's unmanaged windows (listed, closed only on request) |
| Readiness | `GET/POST /api/readiness` | Team readiness (the daemon probes; a harness may report) |
| Stories | `/api/stories/*` (incl. `POST /:id/pending\|activate`), `/api/archived` | CRUD (incl. a guarded workflow switch), pending ⇄ active, archive |
| Board tasks | `/api/stories/:id/tasks[/reorder]`, `/api/tasks/:id/move`, `DELETE /api/tasks/:id` | Story-parent operations |
| WorkDefs | `/api/work-defs/*` | Every unit of work: CRUD (edits only while pending), activate, enqueue, archive, comments, attachments, usage; each view carries its run count (`executionCount`, `lastRunAt`) |
| Schedules | `/api/schedules/*` | Cron parents (get/update/delete; `…/pending`, `…/activate`) |
| Templates | `/api/templates/*` | Reusable molds for Solitary tasks (never enqueue) |
| Directories | `GET /api/directories`, `POST/PUT/DELETE /api/directories/favorites` | Picker suggestions (favorites, then recent); edit favorites |
| WorkItems | `GET /api/work-items[/:id]`, `POST .../cancel\|force-fail\|read`, `POST /api/work-items/re-enqueue` | The queue and its recovery actions |
| Agents | `/api/agents/*` | Register, heartbeat, next-work, claim, state, comments, directives |
| Directives | `/api/leader/directives`, `/api/spawn-requests` | Spawn/dismiss/reset asks; pending and failed spawns |
| Teammate transcript | `/api/agents/:id/transcript[/stream\|/watch]` | Watch-only live view (streams only while watched) |
| Teammate pairing | `POST /api/agents/:id/pair\|messages\|release`, `GET .../pairing[/state]` | Talk to a paused teammate from the browser |
| Usage | `POST /api/agents/:id/usage`, `GET /api/usage/daily\|day` | Token and cost ledger; dashboard rollups |
| Assistant | `/api/assistant/*` | The chat: messages, SSE stream, receipts, thoughts peek, sessions, persona; `POST /api/assistant/start` starts the assistant (idempotent, start only) |
| Personas | `/api/personas[/:id[/usage\|/duplicate]]` | The persona library (team, built-in, package) |
| Thoughts | `/api/thoughts/*`, `/api/thought-groups/*` | Markdown sticky-note board |
| Workflows | `GET /api/workflows[/:name]`, `GET .../usage`, `DELETE /api/workflows/:name`, `PUT .../states/:state` | Workflows; delete one (moved to `workflows/.deleted/`); select a state's persona |

Full route table: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#api-routes)

---

## Project Structure

```
my-pizza-team/
├── main.ts            # The npm package's `mpt` entry (→ cli/main.ts; dist/main.js once built)
├── plugin/            # `my-pizza-team/plugin`: the types and constants plugin authors import
├── daemon/            # HTTP server (Hono on @hono/node-server), Store, terminal supervisor (tmux / herdr)
│   ├── server.ts      # Route orchestrator
│   ├── store.ts       # SQLite index + file sync (a facade over domain modules in store/)
│   └── routes/        # Route modules
├── cli/               # The mpt command (start, setup, doctor, lead, upgrade, service)
├── ui/                # Web UI (React + Vite + shadcn/ui)
├── shared/            # Types, protocol contracts, constants
├── runtime/           # Harness-agnostic daemon client (DaemonClient, transcript mirror, …); copied into the extension
├── harnesses/pi/      # The Pi extension (its own package.json; embedded in mpt)
├── agent/             # mpt agent: the ACP supervisor for experimental harnesses
├── desktop/           # Tray/menu-bar apps (macOS, Windows)
├── scripts/           # Build, packaging, release, code generation
├── tests/             # Fast suite; tests/e2e/ is the slow suite
└── docs/              # ARCHITECTURE.md (the map), DESIGN.md (the why), PLUGINS.md (plugin authors),
                       #   guide/ (the user guide: one page per topic, also the in-app Help)
```

---

## Development

```bash
npm install            # Once (Node >=24): the daemon's npm dependencies
npm run dev            # Auto-reload daemon (the same daemon `mpt start` runs)
npm run mpt -- <cmd>   # Run the CLI from source
npm run ui:dev         # Vite dev server for the UI
```

There is no build step in development: Node runs the `.ts` sources directly
(type stripping). Only the npm package is compiled to `dist/` (see Building).

Gates — all must pass before a commit:

```bash
npm run check            # type-check daemon/, cli/, runtime/, shared/, scripts/, tests/ + generated files in step
npm test                 # fast suite (seconds; node:test, Node >=24)
npm run test:e2e         # real git, tmux, herdr (when installed), shell, a scripted Pi, the phone-route smoke test — before pushing
npm run test:all         # npm test, then npm run test:e2e
npm run typecheck:ext    # the Pi extension
npm run test:ext         # the Pi extension's suites
(cd ui && npx tsc -b && npx eslint .)   # the web UI (lint includes jsx-a11y)
npm run test:a11y        # the UI's accessibility scan (axe-core in headless Chromium, light + dark, structure + keyboard walks + live regions)
```

The UI targets WCAG 2.2 AA — keyboard-only and screen-reader use included (a skip link,
page titles, focus that follows the page, accessible confirm dialogs, reduced motion, and
live announcements of replies, queue changes, saves and errors);
the checks, the rules for UI code and the current status are in
[docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md).

The root `package.json` owns the version; the extension's `package.json` and the lockfile
are generated from it (`npm run sync-version`), and its shared constants, agent-protocol definitions and `src/runtime/` from `shared/types.ts`, `shared/agent-protocol.ts` and the root `runtime/` (`npm run sync-shared`); CI fails
if either is out of step.

## Building

```bash
npm run build                  # UI + tsc → dist/ (the npm package's JS; `npm pack` runs it via prepack)
npm pack                       # my-pizza-team-<version>.tgz; install with `npm i -g ./my-pizza-team-*.tgz`
./scripts/package-macos-menubar.sh   # macOS: the menu bar app → desktop/macos/dist/ (universal)
```

## Releasing

```bash
./scripts/publish.sh [MAJOR|MINOR|PATCH|x.y.z]   # bump the version, sync copies, commit, tag, push
```

The `v*` tag runs `.github/workflows/release.yml` on Node 24: it checks the tag
matches `package.json`, runs `npm ci`, `npm run check` and `npm test`, smoke-tests
the `npm pack` tarball (installs it into a scratch prefix and runs
`mpt setup --dry-run`), then `npm publish --provenance --access public` (skipped
if that version is already on npm, so re-running a tag only redoes the GitHub
Release). A best-effort job builds the macOS menu bar app, signs and notarizes it,
and the GitHub Release gets generated notes, the smoke-tested
`my-pizza-team-<version>.tgz` and the DMG. There are no per-platform binaries or
checksums any more (nor the bridge for the old binary's `mpt upgrade` that releases
up to 0.36.x carried — see "Upgrading from before 0.36.0"); users install with `npm i -g my-pizza-team` and upgrade with
`mpt upgrade`.

npm publishing uses **Trusted Publishing** — no npm token. The package's trusted
publisher on npmjs.com (Settings → Trusted Publisher) is GitHub Actions,
`timzen/my-pizza-team`, workflow `release.yml`; the job's `id-token: write`
permission is the credential, and npm adds provenance itself.

Repository secrets:

- `APPLE_CERTIFICATE_P12`, `APPLE_CERTIFICATE_PASSWORD`, `MPT_SIGNATURE`,
  `APPLE_ID`, `APPLE_APP_PASSWORD`, `APPLE_TEAM_ID` — optional: Developer ID
  signing and notarization of the DMG (otherwise it is ad-hoc signed).

---

## License

MIT
