// pi-pizza-team extension entry point
//
// Role detection logic:
// 1. If --ppt-teammate flag (or its deprecated alias --ppt-worker; teammate-flag.ts)
//    → Teammate (autonomous agent)
// 2. If --ppt-lead flag OR .my-pizza-team/config.json exists → Leader, which is
//    also the agent you chat with (see chat.ts; there is no separate assistant)
// 3. Otherwise → Inactive (only /ppt-help available)
//
// A would-be leader the daemon refuses because another leader is live
// (LEADER_ALREADY_CONNECTED — e.g. a pane a terminal's session restore relaunched
// as a bare `pi` here) is inactive too: one warning, and only /ppt-help.
//
// --ppt-assistant is retired: it named a dedicated chat process that the leader
// now subsumes. The flag is still accepted so an old spawn command doesn't hard
// fail — it just explains itself and stays inactive.
//
// Daemon URL resolution (priority order):
//   --ppt-daemon flag → config.json port/daemonUrl → default (localhost:7437)
//
// See docs/ARCHITECTURE.md for the full module map and data flow.

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TEAM_DIR, LEGACY_TEAM_DIR, DEFAULT_DAEMON_URL, PRE_CUTOFF_UPGRADE_MESSAGE } from "./shared/types.js";
import { DaemonClient } from "./runtime/client.js";
import { readTerminalMetadata, registerTerminalFlags } from "./terminal.js";
import { readTeammateFlag, registerTeammateFlags } from "./teammate-flag.js";
import { setWaitToolActive } from "./wait-tool.js";
import { applyPersonaSection, personaSystemPromptText } from "./persona-prompt.js";
import { PersonaToolScope, applyPersonaScope, checkSkillCommand, checkToolCall, reportScopeOnce } from "./persona-scope.js";
import { PersonaModelSwitch, modelProblem } from "./persona-model.js";
import { ModelListReporter, ModelPreferences, SetModelRealizer, availableModels } from "./model-choice.js";
import { mcpRequirementProblem, registeredMcpServers } from "./persona-mcp.js";
import { INTERRUPT_CAPABILITY, MODEL_FAILOVER_CAPABILITY, PERSONA_SYSTEM_PROMPT_CAPABILITY, RELOAD_EXTENSION_CAPABILITY, SET_MODEL_CAPABILITY, isCommandTimeoutMinutes } from "./shared/agent-protocol.js";
import { classifyPiModelError } from "./model-error.js";
import { summarizeRun, hasUsage } from "./runtime/usage.js";
import { attachSessionStats } from "./stats-report.js";
import { attachActivity } from "./activity-report.js";
import { CommandTimeoutDefault, attachCommandTimeout } from "./command-timeout.js";
import { ActivityTracker } from "./runtime/activity.js";
import { InterruptRealizer } from "./runtime/interrupt.js";

/**
 * This extension's build version, read from its own package.json.
 *
 * Reported at registration so the UI can flag an agent running an older build than
 * the daemon (docs/DESIGN.md "One Protocol, One Version" — the teammate watch view and the usage
 * ledger both failed silently that way). The value is generated from the repo
 * root's package.json by `npm run sync-version`, so it matches the daemon's when
 * both halves are current.
 *
 * Read here rather than in client.ts: that module is the harness-agnostic root
 * runtime/ (copied here by `npm run sync-shared`) and must stay free of node: imports.
 */
function readHarnessVersion(): string | undefined {
  try {
    const manifest = path.join(import.meta.dirname, "..", "package.json");
    return JSON.parse(fs.readFileSync(manifest, "utf-8")).version as string;
  } catch {
    return undefined; // an unreadable manifest must not stop the agent starting
  }
}

const HARNESS_VERSION = readHarnessVersion();

export default function (pi: ExtensionAPI) {
  // ─── Flag Registration ─────────────────────────────────────────────

  registerTeammateFlags(pi);

  pi.registerFlag("ppt-lead", {
    description: "Run as the team's assistant, the agent you chat with (connect to daemon via --ppt-daemon or auto-detect)",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("ppt-name", {
    description: "Agent name (for teammate/assistant)",
    type: "string",
    default: "",
  });

  // Retired (kept so old spawn commands / templates don't crash on an unknown
  // flag). The leader answers the chat now.
  pi.registerFlag("ppt-assistant", {
    description: "Deprecated: the assistant (--ppt-lead) is the chat agent; this flag does nothing",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("ppt-daemon", {
    description: "Daemon URL (default: http://localhost:7437)",
    type: "string",
    default: "",
  });

  // Set by the daemon when it opens an agent's window (the leader's too), so the
  // agent can report its own terminal location back as opaque metadata: the daemon
  // uses it to address the window (dismiss, /ppt-hop). The harness only relays these
  // values — it never interprets them or runs a terminal (terminal.ts).
  registerTerminalFlags(pi);

  // ─── Session Start ─────────────────────────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    const cwd = ctx.cwd;

    const { teammate: isTeammate, deprecation } = readTeammateFlag(pi);
    const isAssistant = pi.getFlag("ppt-assistant") as boolean;
    const isLead = pi.getFlag("ppt-lead") as boolean;
    const pptDaemon = (pi.getFlag("ppt-daemon") as string) || "";
    const agentName = (pi.getFlag("ppt-name") as string) || "";

    // Detect leader via config file. A lone pre-rename team directory is from
    // before 0.36.0: not used, just reported (the daemon refuses it too).
    const configFile = path.join(cwd, TEAM_DIR, "config.json");
    const hasConfig = fs.existsSync(configFile);
    if (!hasConfig && fs.existsSync(path.join(cwd, LEGACY_TEAM_DIR)) && ctx.hasUI) {
      ctx.ui.notify(`🍕 Found ${LEGACY_TEAM_DIR}/ but no ${TEAM_DIR}/ here. ${PRE_CUTOFF_UPGRADE_MESSAGE}`, "warning");
    }

    // Resolve daemon URL (priority: --ppt-daemon > config > default)
    let daemonUrl = pptDaemon || "";
    if (!daemonUrl && hasConfig) {
      try {
        const config = JSON.parse(fs.readFileSync(configFile, "utf-8"));
        if (config.daemonUrl) daemonUrl = config.daemonUrl;
        else if (config.port) daemonUrl = `http://localhost:${config.port}`;
      } catch { /* ignore parse errors */ }
    }
    if (!daemonUrl) daemonUrl = DEFAULT_DAEMON_URL;

    // ─── TEAMMATE ROLE ─────────────────────────────────────────────

    if (isTeammate) {
      if (deprecation) {
        if (ctx.hasUI) ctx.ui.notify(deprecation, "warning");
        else console.warn(deprecation);
      }
      const memberId = agentName || process.env.TMUX_PANE || `teammate-${Date.now()}`;
      const client = new DaemonClient(daemonUrl, memberId, { harnessVersion: HARNESS_VERSION });
      // All teammates are generalists biased by their working directory (the pi
      // cwd). Directory affinity is the only work-selection signal.
      await setupTeammate(pi, ctx, client, memberId, cwd);
      return;
    }

    // ─── RETIRED ASSISTANT ROLE ────────────────────────────────────

    if (isAssistant) {
      // Registering as a second chat participant would double-answer every
      // message, so do nothing but explain (the daemon designates one leader).
      if (ctx.hasUI) {
        ctx.ui.notify(
          "🤖 --ppt-assistant is retired: the assistant started by `mpt assistant` (or the web UI's Start button) is the agent you chat with. Close this window and chat with it there.",
          "warning",
        );
      }
      return;
    }

    // ─── LEADER ROLE ───────────────────────────────────────────────

    if (isLead || hasConfig) {
      const client = new DaemonClient(daemonUrl, "leader", { harnessVersion: HARNESS_VERSION });
      const { setupLeader } = await import("./leader.js");
      const result = await setupLeader(pi, ctx, client, cwd);
      if (result === "rejected") {
        registerHelp(pi, "Why this Pi is inactive", [
          "🍕 This team already has a leader: another Pi in this directory is connected",
          "to the daemon as the team's assistant, so this one stays inactive (two would",
          "both answer the chat).",
          "",
          "Chat with the team from the web UI or the leader's own window. To make this",
          "Pi the leader, close the other one and restart this Pi.",
        ]);
      }
      return;
    }

    // ─── INACTIVE — register /ppt-help only ────────────────────────

    registerHelp(pi, "How to set up my-pizza-team in this directory", [
      "🍕 my-pizza-team is not set up in this directory.",
      "",
      "To get started:",
      "  1. Install mpt: https://github.com/timzen/my-pizza-team/releases",
      "  2. Run `mpt start` in this directory (creates .my-pizza-team/)",
      "  3. Restart Pi — it will run as the team's assistant automatically.",
      "",
      "Or point Pi at an existing team:",
      "  cd /path/to/project-with-.my-pizza-team && pi",
    ]);
  });
}

/** Register /ppt-help for an inactive Pi: a single command that shows `lines`. */
function registerHelp(pi: ExtensionAPI, description: string, lines: string[]): void {
  pi.registerCommand("ppt-help", {
    description,
    handler: async (_args, cmdCtx) => { cmdCtx.ui.notify(lines.join("\n"), "info"); },
  });
}

// ═══════════════════════════════════════════════════════════════════════
// TEAMMATE SETUP
// ═══════════════════════════════════════════════════════════════════════

async function setupTeammate(
  pi: ExtensionAPI,
  ctx: any,
  client: DaemonClient,
  memberId: string,
  cwd: string,
): Promise<void> {
  const { TeammateLoop } = await import("./teammate.js");
  const { registerPermissionBypass, registerAutonomousAuthorizer, warnIfPermissionSystemAbsent, PERMISSION_SYSTEM_INSTALL } =
    await import("./permissions.js");
  // The permission system keys its service by session (≥ 27), so every lookup
  // needs this session's id.
  const sessionId: string | undefined = ctx.sessionManager?.getSessionId?.();
  const { registerTeammateTools } = await import("./tools.js");
  // This harness puts the claim's persona in its system prompt (see the
  // before_agent_start hook below), so the daemon leaves it out of the work prompt.
  // And it switches models on request (`set-model`, model-choice.ts).
  // And it applies a failover substitute only over the failed models, and runs a
  // revert probe on the primary (`model-failover`; docs/DESIGN.md "Model Failover").
  // And it interrupts a stuck run on request (`interrupt`, runtime/interrupt.ts).
  // And it reloads its own code from disk on request (`reload-extension`:
  // /ppt-reload-extension below), so the skew banner's Restart can bring it onto
  // an upgraded extension.
  const capabilities = [PERSONA_SYSTEM_PROMPT_CAPABILITY, SET_MODEL_CAPABILITY, MODEL_FAILOVER_CAPABILITY, INTERRUPT_CAPABILITY, RELOAD_EXTENSION_CAPABILITY];
  // The agent's model preferences (model-choice.ts): the user's pin comes back
  // in every registration reply, so it holds from this session's start.
  const modelPrefs = new ModelPreferences();

  // Check daemon reachability
  const serverUp = await client.checkHealth();
  if (!serverUp && ctx.hasUI) {
    ctx.ui.notify(`🍕 Cannot reach daemon at ${client.url} — will retry...`, "warning");
  }

  // Register with the daemon. The agent's working directory (its pi cwd) is the
  // only work-selection signal — the daemon biases matching by directory.
  const initialModels = availableModels(ctx.modelRegistry);
  // The team's default command timeout (absent from an older daemon: the default).
  let teamCommandTimeout: number | undefined;
  try {
    const res = await client.register({
      name: memberId,
      directory: cwd,
      metadata: readTerminalMetadata(pi),
      capabilities,
      models: initialModels,
    });
    modelPrefs.pin = res.modelPin ?? null;
    teamCommandTimeout = res.commandTimeoutMinutes;
  } catch {
    if (ctx.hasUI) {
      ctx.ui.notify(`🍕 Failed to register — will keep trying via polling`, "warning");
    }
  }

  // ─── Debug logging (enable with PPT_DEBUG=1) ────────────────────────

  const debugEnabled = process.env.PPT_DEBUG === "1";
  const debugLogPath = path.join(cwd, "ppt-debug.log");
  const debug = debugEnabled
    ? (msg: string) => {
        const ts = new Date().toISOString();
        fs.appendFileSync(debugLogPath, `${ts} ${msg}\n`);
      }
    : () => {};
  debug(`teammate setup complete. memberId=${memberId} cwd=${cwd}`);

  // Create work loop
  const loop = new TeammateLoop(pi, client);
  loop.debugLog = debug;
  if (isCommandTimeoutMinutes(teamCommandTimeout)) loop.teamCommandTimeoutMinutes = teamCommandTimeout;

  // ─── Default command timeout (my-pizza-team docs/DESIGN.md "Stalled Teammates") ──
  // A bash call the model gave no timeout gets the claim's (or the team's)
  // `commandTimeoutMinutes`; an explicit one is never changed (command-timeout.ts).
  attachCommandTimeout(pi, new CommandTimeoutDefault(() => loop.commandTimeoutMinutes));

  // ─── Session stats (the Team tab's model, context fill, session cost) ──
  // stats-report.ts: after every turn, compaction and model switch.
  const stats = attachSessionStats(pi, client, ctx);
  // ─── Activity (the stall check): sent with every heartbeat ──────────
  const activity = attachActivity(pi, new ActivityTracker());
  loop.activityReport = () => activity.report();
  // …and the models this Pi can use (the web UI's picker), again when they change.
  const modelList = new ModelListReporter((models) => client.reportAvailableModels(models), initialModels);

  // Register tools. The `fail` tool lets the agent give up on a claimed work
  // item with a comment when it can't proceed, and `wait_for_next_check` ends
  // a poll state's check with "not yet"; after either the loop skips COMPLETE.
  registerTeammateTools(
    pi, client, () => loop.currentTask || loop.lastTask,
    (workItemId) => loop.markReturned(workItemId),
    (workItemId) => loop.markReturned(workItemId),
  );
  // The wait tool is offered only while the claimed item's state polls.
  loop.onClaimCompletion = (completion) => setWaitToolActive(pi, completion === "poll");

  // Warn loudly when the permission system is absent (P2-8). The extension works
  // without it, but an autonomous teammate then stalls on the first permission
  // prompt with nothing to explain why — a hung agent instead of a missing package.
  // Said once, at start, where someone will see it — after giving the permission
  // system a moment to start, since its session_start may run after ours.
  const cancelPermissionWarning = warnIfPermissionSystemAbsent(pi.events, sessionId, () => {
    const message = "🍕 @gotgenes/pi-permission-system is not installed — this teammate will stop " +
      `on permission prompts instead of working autonomously.\n   Install it: ${PERMISSION_SYSTEM_INSTALL}`;
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.warn(message);
    debug("permission system absent — autonomous runs will prompt");
  });

  // Permission bypass (auto-pause on interactive input). Returns this agent's
  // lease on the directory's shared permission config (see permissions.ts).
  const permissions = registerPermissionBypass(
    pi,
    () => loop.isAutonomous,
    () => {
      loop.pause();
      if (ctx.hasUI) {
        ctx.ui.setWidget("pi-pizza-team", ["🍕 pairing mode — autonomous work paused"]);
        ctx.ui.notify("🍕 Autonomous work paused — use /ppt-worker-resume when done.", "info");
      }
    },
    cwd
  );

  // Authorizer chain link: auto-allows fail-closed asks (e.g. the bash
  // indirection-wrapper floor on `timeout`/`nohup` commands, which even
  // yoloMode can't approve) while autonomous; defers to the human while
  // pairing. Activated via `authorizerChain` in the config we write.
  const disposeAuthorizer = registerAutonomousAuthorizer(pi.events, sessionId, () => loop.isAutonomous);

  // Wire permission toggler to the loop
  loop.setAutonomousPermissions = (autonomous: boolean) => {
    permissions.setYolo(autonomous);
  };

  // ─── before_agent_start: the persona, in the system prompt ──────
  // The held item's persona becomes its own prompt section for every run while
  // the item is held (its work run, a resume nudge, a pairing turn on it), and
  // the section is removed on any other run, so a reused session never carries
  // an earlier item's persona (persona-prompt.ts; my-pizza-team docs/DESIGN.md
  // "The persona in the system prompt").

  // The same persona's `tools` and `skills` scope the run (persona-scope.ts):
  // the active tools and the skill listing are set here on every run — and put
  // back once no persona with a policy is held — and what can't be applied as
  // written is posted once on the item's thread.
  const toolScope = new PersonaToolScope(pi);
  const reportedScope = new Set<string>();

  // And its `model` (persona-model.ts): the claim's `modelId` (the team's alias,
  // resolved by the daemon for this harness) is switched in at claim — before
  // the work prompt is sent — and the previous model put back when the item
  // ends. A model this Pi can't use is said once on the thread; the current
  // model is kept.
  //
  // The persona's model is one input of the effective model (model-choice.ts
  // ModelPreferences.resolve: a user's pin wins over it); whichever wins is
  // what the switch applies.
  const modelSwitch = new PersonaModelSwitch(pi, ctx);
  const reportedModel = new Set<string>();
  const applyModel = async (workItemId: string | null, persona: typeof loop.persona) => {
    // A failover revert probe runs the item on the primary; otherwise the
    // failover substitute applies over whatever this resolves to (model-choice.ts).
    const probe = workItemId && workItemId === loop.currentTask ? loop.failoverProbe : null;
    const target = modelPrefs.resolve(persona || probe ? workItemId : null, persona, { probe, harnessModel: modelSwitch.baseModel });
    const problem = await modelSwitch.applyTarget(target);
    if (problem && workItemId) {
      reportScopeOnce(reportedModel, workItemId, [problem], (text) => {
        debug(`[ppt-debug persona model] ${text}`);
        client.postComment(workItemId, text).catch(() => {});
      });
    } else if (problem) debug(`[ppt-debug model] ${problem}`);
    return { origin: target?.origin ?? null, problem };
  };
  // The pin holds from the session's start, before any work is claimed.
  await applyModel(null, null);

  // `set-model` directives (model-choice.ts): realized between runs — one that
  // arrives mid-run waits for agent_settled — then marked done or failed.
  const modelRealizer = new SetModelRealizer({
    prefs: modelPrefs,
    check: (modelId) => modelProblem(ctx.modelRegistry, modelId),
    apply: () => applyModel(loop.currentTask, loop.persona),
    complete: (id, status, error) => client.completeSelfDirective(id, status, error),
    log: (text) => debug(`[ppt-debug set-model] ${text}`),
  });
  loop.onModelDirective = (directive) => modelRealizer.offer(directive);
  // `interrupt` directives (runtime/interrupt.ts; docs/DESIGN.md "Stalled
  // Teammates"): the run in flight is aborted at once the way Pi's Escape does
  // (`ctx.abort()`: the bash tool kills its command's whole process group), the
  // loop keeps the item (its aborted run is no completion), and once the run
  // has settled the nudge goes in as the item's next run.
  const interrupts = new InterruptRealizer({
    workItemId: () => loop.currentTask,
    isRunning: () => loop.isAgentRunning,
    isAutonomous: () => loop.isAutonomous,
    activity: () => activity.report(),
    markInterrupted: (workItemId) => loop.markInterrupted(workItemId),
    abort: () => ctx.abort(),
    sendNudge: (text) => loop.sendWorkFollowUp(text),
    complete: (id, status, error) => client.completeSelfDirective(id, status, error),
    log: (text) => debug(`[ppt-debug interrupt] ${text}`),
  });
  loop.onInterruptDirective = (directive) => interrupts.offer(directive);
  pi.on("agent_settled", async () => {
    // The nudge first: it is the held item's next run, and runs requested here
    // start once every settled handler has finished.
    await interrupts.runSettled();
    await modelRealizer.runSettled();
    modelList.check(ctx.modelRegistry);
  });
  pi.on("model_select", async () => { modelList.check(ctx.modelRegistry); });
  // And its `requires.mcp` (persona-mcp.ts): checked once per item at claim
  // against the MCP servers this Pi has (its mcp.json files, read-only, and
  // extension registrations). Missing ones are said once on the thread; the
  // work goes on — MPT never starts or installs a server.
  const reportedMcp = new Set<string>();
  const checkMcp = (workItemId: string | null, persona: typeof loop.persona) => {
    if (!workItemId || !persona?.requires?.mcp?.length) return;
    let problem: string | null = null;
    try {
      const trusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() === true : false;
      problem = mcpRequirementProblem(persona, { cwd: ctx.cwd ?? cwd, projectTrusted: trusted, registered: registeredMcpServers(pi) });
    } catch { /* best-effort: a check that can't run says nothing */ }
    if (problem) {
      reportScopeOnce(reportedMcp, workItemId, [problem], (text) => {
        debug(`[ppt-debug persona mcp] ${text}`);
        client.postComment(workItemId, text).catch(() => {});
      });
    }
  };
  loop.onPersonaChange = async (persona) => {
    toolScope.applyTools(persona?.tools);
    await applyModel(loop.currentTask, persona);
    checkMcp(loop.currentTask, persona);
  };

  pi.on("before_agent_start", async (event) => {
    const persona = loop.persona;
    const problems = applyPersonaScope(pi, toolScope, persona, event);
    const workItemId = loop.currentTask;
    if (workItemId) {
      reportScopeOnce(reportedScope, workItemId, problems, (text) => {
        debug(`[ppt-debug persona scope] ${text}`);
        client.postComment(workItemId, text).catch(() => {});
      });
    }
    // Normally a no-op (applied at claim, once per item); restores the model on
    // a run with no persona model held.
    await applyModel(workItemId, persona);
    return applyPersonaSection(event, personaSystemPromptText(loop.persona));
  });

  // Defence in depth: a tool the persona doesn't permit is refused even when it
  // is called anyway — by name, or from another tool (codemode) — and so is
  // `/skill:<name>` for a skill outside its list.
  pi.on("tool_call", async (event) => checkToolCall(loop.persona, event as { toolName: string; parentToolCallId?: string }));
  pi.on("input", async (event) => checkSkillCommand(loop.persona, event.text));

  // ─── agent_start: track loop activity ──────────────────────────
  // Also marks the run that picks up a work prompt as that WorkItem's own run,
  // so agent_end can tell completion from a foreign run (see teammate.ts).

  pi.on("agent_start" as any, async () => {
    debug(`[ppt-debug agent_start] fired. isAutonomous=${loop.isAutonomous} currentTask=${loop.currentTask}`);
    loop.handleAgentStart();
    modelRealizer.runStarted();
  });

  // ─── agent_end: capture results ──────────────────────────────────

  // The latest assistant prose from any run — the summary if a web pairing is
  // released with "complete" while idle (the run that produced it is over).
  let lastAssistantText = "";

  pi.on("agent_end", async (event) => {
    const debugPrefix = `[ppt-debug agent_end]`;
    debug(`${debugPrefix} fired. isAutonomous=${loop.isAutonomous} currentTask=${loop.currentTask}`);
    // Bookkeeping first (unconditional): no run is in flight anymore, so the
    // loop is free to claim again.
    loop.handleAgentEnd();

    const usage = summarizeRun(event.messages as any);
    const lastText = usage.lastText;

    // Every run goes in the usage ledger, labelled by what it was (usage.ts):
    // this item's own run → `work` (billed to the item); a run while a human
    // pairs → `pairing` (still on the held item, if any); anything else (a
    // slash command, the previous item's wrap-up) → `other`, never billed to
    // the item. Decided before release/completion below changes the state.
    if (hasUsage(usage)) {
      const kind = !loop.isAutonomous ? "pairing" : loop.ownsCurrentRun ? "work" : "other";
      const workItemId = kind === "other" ? undefined : loop.currentTask ?? undefined;
      await client.reportUsage({
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        model: usage.model,
        costUsd: usage.costUsd,
        kind,
        workItemId,
      }).catch(() => {});
    }

    if (lastText) lastAssistantText = lastText;

    // A web-pairing release that arrived mid-run lands now that the run is over
    // (see TeammateLoop.releasePairing) — and this run is not a completion.
    if (loop.hasPendingRelease) {
      debug(`${debugPrefix} applying deferred pairing release`);
      await loop.applyPendingRelease(lastAssistantText);
      return;
    }

    if (!loop.isAutonomous || !loop.currentTask) {
      debug(`${debugPrefix} skipping — guard failed`);
      return;
    }

    debug(`${debugPrefix} lastText length=${lastText.length}, tokens in=${usage.inputTokens} out=${usage.outputTokens} cacheR=${usage.cacheReadTokens} cacheW=${usage.cacheWriteTokens}, cost=${usage.costUsd}, model=${usage.model}, sessionError=${usage.sessionError ?? "none"}`);

    // A run whose model call failed (stopReason "error") is not a completion —
    // handleAgentComplete fails it for a daemon-side retry instead.
    // Its kind (model-error.ts) and model go along, for the daemon's failover.
    const errorDetail = usage.sessionError
      ? { errorKind: classifyPiModelError(usage.sessionError, usage.sessionErrorStopReason), model: usage.sessionErrorModel }
      : {};
    await loop.handleAgentComplete(lastText, usage.sessionError, errorDetail);
  });

  // ─── Live transcript (web UI watch view) ─────────────────────────
  // Mirrors this session to the daemon only while someone has the teammate's
  // view open (see transcript.ts). Wired by the one function the leader uses
  // too (session-transcript.ts), so both views are fed identically.
  const { TranscriptMirror } = await import("./runtime/transcript.js");
  const { attachTranscriptMirror, deliverWebMessage } = await import("./session-transcript.js");
  const transcript = attachTranscriptMirror(pi, new TranscriptMirror(client), ctx.sessionManager);

  // ─── Web pairing (talk to this teammate from the browser) ────────
  // Pairing pauses the work loop (like typing in this pane, but permissions
  // stay autonomous — nobody is at this terminal to answer a prompt); messages
  // are handed to Pi, queued behind a run in flight unless sent as "steer";
  // release hands the held work item back (see pairing.ts, teammate.ts).
  const { WebPairing } = await import("./runtime/pairing.js");
  const pairing = new WebPairing(client, {
    onPair: () => {
      loop.pause();
      if (ctx.hasUI) {
        ctx.ui.setWidget("pi-pizza-team", ["🍕 paired from the web UI — autonomous work paused"]);
        ctx.ui.notify("🍕 Paired from the web UI — autonomous work paused until released there.", "info");
      }
    },
    onMessage: (text, mode) => { deliverWebMessage(pi, transcript, text, mode, loop.isAgentRunning); },
    onRelease: async (action) => {
      await loop.releasePairing(action, lastAssistantText);
      if (ctx.hasUI) ctx.ui.notify(`🍕 Released from web pairing (${action}).`, "info");
    },
  }, () => transcript.isWatched);
  pairing.start();

  // ─── Commands ────────────────────────────────────────────────────

  // Tracking state for widget and status command
  let taskStartedAt: number | null = null;

  // Fresh session per work item (context hygiene): the loop queues this
  // command after each completed/returned task. Session control only exists
  // on command contexts (event handlers could deadlock), hence the documented
  // queue-a-command pattern. ctx.newSession() tears this instance down
  // (session_shutdown → loop.stop) and re-runs session_start in the fresh
  // session, which re-registers this member (same flags → same memberId) and
  // starts a new loop that polls for the next task.
  //
  // The flag makes session_shutdown skip deregistration for self-resets: the
  // member row stays put (no offline blip in the UI) and the re-register
  // upserts it moments later. If the reset dies mid-way, the daemon's
  // heartbeat timeout marks the member offline as usual.
  let resettingForFreshSession = false;
  pi.registerCommand("ppt-fresh-session", {
    description: "Start a fresh session before the next work item (used by the work loop)",
    handler: async (_args: unknown, cmdCtx: any) => {
      resettingForFreshSession = true;
      try {
        const result = await cmdCtx.newSession();
        // Cancelled by another extension — we're staying in this session.
        if (result?.cancelled) resettingForFreshSession = false;
      } catch (e) {
        resettingForFreshSession = false;
        throw e;
      }
    },
  });

  loop.requestFreshSession = () => {
    debug(`[ppt-debug] work item finished — queueing /ppt-fresh-session`);
    // expandPromptTemplates must be true: pi.sendUserMessage() defaults to
    // false, which delivers "/ppt-fresh-session" to the LLM as *literal text*
    // instead of dispatching the registered extension command. That silently
    // skipped the reset (teammates would narrate the slash command back at the
    // lead and keep their stale context) — see DESIGN.md "Fresh session".
    pi.sendUserMessage("/ppt-fresh-session", { deliverAs: "followUp", expandPromptTemplates: true });
  };

  // Reset from the web UI (the Team tab's ↺, the skew banner's Restart): the
  // daemon asks this teammate for a `new-session` (TeammateLoop.pollSessionDirectives),
  // and this realizes it. It used to be the leader typing Pi's built-in `/new`
  // into this window; this keeps exactly what that did — so, unlike
  // /ppt-fresh-session, it does NOT skip deregistration. Mid-work-item, the run is
  // abandoned with the old session, and deregistering moves the held item to
  // MORIBUND for a human to recover (the Queue's recovery actions), as `/new` did.
  // Idle, the member blinks offline and the fresh instance re-registers.
  // Extension commands run at once even mid-run, as `/new` did; expandPromptTemplates
  // must be true (see requestFreshSession below).
  pi.registerCommand("ppt-reset-session", {
    description: "Start a fresh session now (used by Reset in the web UI)",
    handler: async (_args: unknown, cmdCtx: any) => {
      await cmdCtx.newSession();
    },
  });

  loop.onSessionDirective = () => {
    debug(`[ppt-debug] reset requested from the web UI — queueing /ppt-reset-session`);
    pi.sendUserMessage("/ppt-reset-session", { deliverAs: "followUp", expandPromptTemplates: true });
  };

  // Restart from the skew banner, for a teammate behind the daemon: reload this
  // extension from disk (TeammateLoop.pollSessionDirectives hands it over only
  // while idle). A new session can't do this — Pi keeps an extension's module
  // across ctx.newSession() and only clears its cache on a reload. ctx.reload()
  // keeps the session and its context; it tears this instance down
  // (session_shutdown) and runs the new code's session_start, which re-registers
  // the same member with its new harnessVersion. Like a fresh session, the
  // registration is kept across the swap, so the row doesn't blink offline.
  // Treat reload as terminal: nothing runs after it (Pi's ctx.reload() contract).
  pi.registerCommand("ppt-reload-extension", {
    description: "Reload the pizza-team extension from disk, keeping the session (used by the skew banner's Restart)",
    handler: async (_args: unknown, cmdCtx: any) => {
      resettingForFreshSession = true;
      try {
        await cmdCtx.reload();
      } catch (e) {
        resettingForFreshSession = false;
        throw e;
      }
    },
  });

  loop.onReloadDirective = () => {
    debug(`[ppt-debug] extension reload requested from the web UI — queueing /ppt-reload-extension`);
    pi.sendUserMessage("/ppt-reload-extension", { deliverAs: "followUp", expandPromptTemplates: true });
  };

  pi.registerCommand("ppt-worker-resume", {
    description: "Resume autonomous work after pairing session",
    handler: async () => {
      loop.resume();
      loop.setAutonomousPermissions?.(true);
      if (ctx.hasUI) {
        ctx.ui.setWidget("pi-pizza-team", ["🍕 autonomous mode — waiting for work..."]);
        ctx.ui.notify("🍕 Resuming autonomous work", "info");
      }
    },
  });

  pi.registerCommand("ppt-worker-status", {
    description: "Show current teammate status",
    handler: async () => {
      let output = `🍕 Teammate: ${memberId}\nMode: ${loop.isAutonomous ? "autonomous" : "pairing"}\n\n`;
      if (loop.currentTask) {
        const elapsed = taskStartedAt ? Math.round((Date.now() - taskStartedAt) / 60000) : 0;
        output += `🔨 Current task: ${loop.currentTask} (${elapsed}m)\n`;
      } else {
        output += `☕ No active task (waiting for work)\n`;
      }
      if (ctx.hasUI) ctx.ui.notify(output, "info");
    },
  });

  // ─── Start + Widget ──────────────────────────────────────────────

  loop.resume();
  await loop.start();

  loop.onTaskComplete = () => { taskStartedAt = null; };

  loop.onDismissed = () => {
    if (ctx.hasUI) {
      ctx.ui.notify("🍕 Agent dismissed by lead. Shutting down.", "warning");
    }
    clearInterval(widgetInterval);
    // Exit the process so the tmux window closes
    setTimeout(() => process.exit(0), 500);
  };

  // Re-register when the daemon reports it doesn't know us (restart/upgrade),
  // so an `mpt upgrade` or daemon restart doesn't shut down a running teammate.
  loop.reregister = async () => {
    const res = await client.register({
      name: memberId, directory: cwd, metadata: readTerminalMetadata(pi), capabilities, models: availableModels(ctx.modelRegistry),
    }).catch(() => null);
    // The pin is persisted daemon-side, so this normally changes nothing.
    if (res && "modelPin" in res) modelPrefs.pin = res.modelPin ?? null;
    if (res && isCommandTimeoutMinutes(res.commandTimeoutMinutes)) loop.teamCommandTimeoutMinutes = res.commandTimeoutMinutes;
    // A restarted daemon forgot our stats (they're in-memory); tell it again.
    stats.resend();
    if (ctx.hasUI) ctx.ui.notify("🍕 Reconnected to daemon (it had restarted).", "info");
  };

  const updateWidget = () => {
    if (!ctx.hasUI || !loop.isAutonomous) return;
    if (loop.currentTask) {
      if (!taskStartedAt) taskStartedAt = Date.now();
      const elapsed = Math.round((Date.now() - taskStartedAt) / 60000);
      const timeStr = elapsed > 0 ? ` (${elapsed}m)` : "";
      ctx.ui.setWidget("pi-pizza-team", [`🔨 Working: ${loop.currentTask}${timeStr}`]);
    } else {
      ctx.ui.setWidget("pi-pizza-team", ["🍕 waiting for work..."]);
    }
  };
  const widgetInterval = setInterval(updateWidget, 5000);

  if (ctx.hasUI) {
    ctx.ui.setWidget("pi-pizza-team", ["🍕 teammate ready — waiting for work..."]);
    ctx.ui.setStatus("pi-pizza-team", `🍕 ${memberId}`);
  }

  // ─── Cleanup ─────────────────────────────────────────────────────

  pi.on("session_shutdown", async () => {
    clearInterval(widgetInterval);
    loop.stop();
    modelRealizer.stop();
    interrupts.stop();
    pairing.stop();
    // Drop our lease; the last agent out restores the directory's config. A
    // fresh-session reset re-acquires in the new instance moments later.
    permissions.release();
    // The next session registers its own link, on its own service.
    disposeAuthorizer();
    cancelPermissionWarning();
    // Self-reset between work items: keep the daemon registration alive so
    // the member doesn't flicker offline; the fresh instance re-registers.
    if (resettingForFreshSession) return;
    await client.deregister().catch(() => {});
  });
}

