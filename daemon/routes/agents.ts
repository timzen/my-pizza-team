/**
 * daemon/routes/agents.ts — Agent protocol routes (WorkItem-centric) and
 * spawn requests.
 *
 * The streamlined agent-facing interface: register → poll → claim → set state.
 * A WorkItem is the single unit of agent execution; its polymorphic ref points
 * at a story task or a WorkDef. The daemon owns the prompt and reacts to a
 * terminal WorkItem state (COMPLETE advances a task; FAILED leaves it stuck;
 * WAITED, a poll state's "not yet", leaves it for its next check).
 * See docs/DESIGN.md "The WorkItem".
 *
 * Also includes leader directives + spawn request endpoints.
 */

import type { RouteContext } from "./types.ts";
import { readBody, fail } from "./http.ts";
import { attachmentType, decodeUpload, isValidUpload } from "./uploads.ts";
import { buildWorkDefPrompt, stateFraming } from "../prompt.ts";
import { personaRefOf, personaSettingsOf } from "../personas/resolve.ts";
import { DEFAULT_HARNESS, isExperimentalHarness, type ResolvedPersona, type TeamConfig, type TriageOutcome, type TriageProposal, type WorkDef, type WorkItemRef } from "../../shared/types.ts";
import {
  INTERRUPT_CAPABILITY, LEADER_ALREADY_CONNECTED, RELOAD_EXTENSION_ACTION, RELOAD_EXTENSION_CAPABILITY, MIN_PROTOCOL_VERSION, PERSONA_SYSTEM_PROMPT_CAPABILITY, PROTOCOL_VERSION, SET_MODEL_CAPABILITY,
  isModelErrorKind, resolveCommandTimeoutMinutes, type AgentClaimResponse, type AgentListResponse, type AgentRegisterResponse, type ClaimPersona,
} from "../../shared/protocol.ts";
import { packageVersion } from "../../shared/paths.ts";
import { resolvePersonaModel } from "../../shared/model-aliases.ts";
import { readActivityReport } from "../../shared/stall.ts";
import { parseAvailableModels } from "../agent-models.ts";
import { offerDefaultModelAfterUnpin, offerDefaultModelOnRegister } from "../default-model.ts";
import { dismissParams, focusMember } from "../spawner.ts";

/** The longest wait `reason` accepted: a one-line status, not a report (that goes in a comment). */
const MAX_WAIT_REASON_LENGTH = 500;

export function registerAgentRoutes(ctx: RouteContext): void {
  const { app, store, config, isPaused } = ctx;

  // ─── Register / Heartbeat ──────────────────────────────────────────

  app.post("/api/agents/register", async (c) => {
    const body = await readBody(c) as {
      id?: string; name?: string;
      directory?: string;
      metadata?: Record<string, unknown>;
      protocolVersion?: number;
      harness?: string;
      harnessVersion?: string;
      /** Per-process id (e.g. one per Pi process), so a process re-registering is told from another. */
      instanceId?: string;
      /** What the harness does itself (shared/agent-protocol.ts PERSONA_SYSTEM_PROMPT_CAPABILITY). */
      capabilities?: unknown;
      /** The models the harness can use now (shared/agent-protocol.ts AvailableModel). */
      models?: unknown;
    };
    if (!body.id || !body.name) {
      return fail(c, 400, "Fields 'id' and 'name' are required");
    }

    // ── Version handshake (P1b) ──────────────────────────────────────
    //
    // Gate on the *protocol* version only. A harness whose protocol this daemon
    // cannot serve is refused here, loudly, rather than allowed to half-work: the
    // DESIGN.md "One Protocol, One Version" failure mode is an old extension that keeps running while streaming no
    // transcript and recording no usage, with nothing to indicate why.
    //
    // Build versions are never gated on — that would reject the whole team on
    // every patch release. They are reported for the UI's skew banner instead.
    //
    // A missing protocolVersion means a pre-handshake harness. Accepted, and
    // recorded as null so the UI can flag it: upgrading the daemon first must not
    // strand a running team.
    if (typeof body.protocolVersion === "number") {
      if (body.protocolVersion > PROTOCOL_VERSION) {
        return fail(c, 409, `This agent speaks protocol v${body.protocolVersion} but the daemon serves up to ` +
          `v${PROTOCOL_VERSION}. The daemon is older than the harness — upgrade it with \`mpt upgrade\`.`,
          { protocolVersion: PROTOCOL_VERSION, daemonVersion: packageVersion() });
      }
      if (body.protocolVersion < MIN_PROTOCOL_VERSION) {
        return fail(c, 409, `This agent speaks protocol v${body.protocolVersion} but the daemon needs at least ` +
          `v${MIN_PROTOCOL_VERSION}. Restart the agent so it picks up the current extension.`,
          { protocolVersion: PROTOCOL_VERSION, daemonVersion: packageVersion() });
      }
    }

    // ── Experimental harnesses ───────────────────────────────────────
    // Non-Pi teammates (`mpt agent`) are opt-in until they're better vetted. Refused
    // here, with the fix, so a hand-started one fails as loudly as a spawned one.
    const gate = experimentalGate(config, body.harness);
    if (gate) return fail(c, 409, gate);

    // ── One live leader ──────────────────────────────────────────────
    // A second leader would answer every chat message too (a terminal's session
    // restore relaunching teammate panes as bare `pi` in the team directory made
    // three). Refused, typed, so that harness stays inactive; once the live one
    // goes offline or is reaped, a new leader takes over (MemberStore
    // leaderRegistrationConflict; docs/DESIGN.md "One Host, One Leader").
    const instanceId = typeof body.instanceId === "string" && body.instanceId.trim() ? body.instanceId.trim() : undefined;
    if (store.leaderRegistrationConflict(body.id, body.name, instanceId)) {
      return fail(c, 409, "This team already has a leader connected (another process). This one stays inactive.",
        { code: LEADER_ALREADY_CONNECTED, protocolVersion: PROTOCOL_VERSION, daemonVersion: packageVersion() });
    }

    // The harness may attach opaque metadata (e.g. its tmux window) it later
    // uses to realize control intents. The daemon stores it verbatim.
    store.registerMember(body.id, body.name, body.directory, body.metadata || {}, {
      protocolVersion: body.protocolVersion,
      harness: body.harness,
      harnessVersion: body.harnessVersion,
      instanceId,
      // Additive: unknown or malformed entries are ignored, absent = none.
      capabilities: Array.isArray(body.capabilities)
        ? body.capabilities.filter((x): x is string => typeof x === "string")
        : undefined,
      // Additive too: absent (or not a list) = not reported (daemon/agent-models.ts).
      models: parseAvailableModels(body.models),
    });
    // The team default model for its harness, as a set-model it realizes once it
    // polls (unpinned agents only; daemon/default-model.ts).
    offerDefaultModelOnRegister(store, config, body.id);
    // A team-wide failover in effect: its substitute too (daemon/failover.ts).
    store.failover.onRegister(body.id);

    return c.json({
      success: true,
      config: { defaultWorkflow: config.defaultWorkflow, workflows: store.getWorkflows(), tmuxSession: config.tmuxSession },
      protocolVersion: PROTOCOL_VERSION,
      daemonVersion: packageVersion(),
      // The user's model pin, applied from the start of this session by a harness
      // that can switch models (docs/DESIGN.md "Choosing a Model").
      modelPin: store.getModelPin(body.id),
      // The team's default command timeout, for commands outside a claimed item
      // (a claim sends its state's; docs/DESIGN.md "Stalled Teammates").
      commandTimeoutMinutes: resolveCommandTimeoutMinutes(config.commandTimeoutMinutes),
    } satisfies AgentRegisterResponse);
  });

  app.post("/api/agents/heartbeat", async (c) => {
    const body = await readBody(c) as { id?: string; status?: string; activity?: unknown; lastProgressAt?: unknown };
    if (!body.id || !body.status) return fail(c, 400, "Fields 'id' and 'status' are required");
    const member = store.getMember(body.id);
    if (!member) {
      // Distinguish an explicit dismissal (shut down) from a merely-unknown
      // member (re-register). A daemon restart wipes the members table, so
      // treating unknown as "dismissed" would kill every running agent on
      // restart/upgrade; instead we tell them to re-register.
      if (store.isDismissed(body.id)) {
        // The agent exits on hearing this; noted so its window can be closed
        // promptly rather than at the dismiss deadline (daemon/spawner.ts).
        store.noteDismissedHeartbeat(body.id);
        return c.json({ success: false, dismissed: true });
      }
      return c.json({ success: false, reregister: true });
    }
    // What the harness is doing, for the stall check (docs/DESIGN.md "Stalled
    // Teammates"). Additive: absent or malformed = an older harness, whose
    // stall check falls back to its session stats' age.
    store.heartbeat(body.id, body.status, readActivityReport(body));
    return c.json({ success: true });
  });

  // ─── Session stats ─────────────────────────────────────────────────
  // Model, context-window fill, and session cost, reported after every turn so the
  // Team tab can show them (shared/types.ts MemberSessionStats). Additive and
  // optional: an agent that never reports simply shows no numbers.

  app.post("/api/agents/:id/session-stats", async (c) => {
    const id = c.req.param("id");
    if (!store.getMember(id)) return fail(c, 404, `Agent "${id}" not found`);
    const body = await readBody(c) as Record<string, unknown>;
    // Unknown or nonsense numbers become null (never a fake 0%), except cost,
    // which is a running total that starts at 0.
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    const contextPercent = count(body.contextPercent);
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
    const m = (body.model && typeof body.model === "object" ? body.model : {}) as Record<string, unknown>;
    const modelId = text(m.id);
    store.setMemberSessionStats(id, {
      contextTokens: count(body.contextTokens),
      contextWindow: count(body.contextWindow) || null,
      contextPercent: contextPercent === null ? null : Math.min(100, contextPercent),
      costUsd: count(body.costUsd) ?? 0,
      // A model needs at least an id; its name falls back to the id.
      model: modelId ? { id: modelId, name: text(m.name) ?? modelId, provider: text(m.provider) ?? "" } : null,
    });
    return c.json({ success: true });
  });

  // ─── Next Work ─────────────────────────────────────────────────────

  app.get("/api/agents/next-work", (c) => {
    const agentId = c.req.query("agentId");
    if (!agentId) return c.json({ workItem: null });
    if (isPaused()) return c.json({ workItem: null });

    const member = store.getMember(agentId);
    if (!member) return c.json({ workItem: null });

    const item = store.getNextWorkItem({ id: member.id, directory: member.directory });
    if (!item) return c.json({ workItem: null });

    return c.json({ workItem: { id: item.id, title: item.title } });
  });

  // ─── Claim ─────────────────────────────────────────────────────────

  app.post("/api/agents/claim/:workItemId", async (c) => {
    const workItemId = c.req.param("workItemId");
    const body = await readBody(c) as { agentId?: string };
    if (!body.agentId) return fail(c, 400, "Field 'agentId' is required");

    const item = store.getWorkItem(workItemId);
    if (!item) return fail(c, 404, `WorkItem "${workItemId}" not found`);

    // Resolve the persona once: the prompt carries it and the claim records it
    // (the WorkItem snapshot — docs/DESIGN.md "The in-flight persona").
    const def = store.getWorkDef(item.ref.workDefId);
    const persona = def ? store.resolveWorkPersona(def) : null;
    const ok = store.claimWorkItem(workItemId, body.agentId, persona ? personaRefOf(persona) : null);
    if (!ok) {
      // Lost a race for the item's directory lease (another agent claimed
      // overlapping work first) — say so rather than the generic refusal.
      const blocker = store.getWorkItem(workItemId)?.state === "READY" ? store.getDirectoryBlocker(item) : null;
      const holder = blocker?.memberId ? store.getMember(blocker.memberId)?.name ?? blocker.memberId : "unknown";
      const error = blocker
        ? `WorkItem not claimable: directory busy (${holder}, ${blocker.title})`
        : "WorkItem not claimable (already claimed, or not ready)";
      return fail(c, 409, error);
    }

    store.updateMemberStatus(body.agentId, "working");

    // The role block goes in the harness's system prompt when it said it puts it
    // there (docs/DESIGN.md "The persona in the system prompt"); otherwise the
    // prompt is exactly as before, with the role inline.
    const systemPrompt = store.memberHasCapability(body.agentId, PERSONA_SYSTEM_PROMPT_CAPABILITY);
    const { prompt, persona: claimPersona } = def
      ? claimPromptAndPersona(store, item.ref, def, persona, systemPrompt)
      : { prompt: "", persona: null };
    // The persona's model alias, resolved for this agent's harness (shared/model-aliases.ts).
    // An alias with no mapping sets no model; the run's thread says so, once per claim.
    if (claimPersona?.model) {
      const harness = store.getMember(body.agentId)?.harness || DEFAULT_HARNESS;
      const { modelId, problem } = resolvePersonaModel(config, claimPersona.model, harness);
      claimPersona.modelId = modelId;
      if (problem) store.addCommentForRef(item.ref, "daemon", `[persona model] ${problem}`);
    }
    // A poll state's run may end with wait (docs/DESIGN.md "Polling States"):
    // say so, and the harness offers its wait tool. Additive: an older harness
    // ignores it, and never sends WAITED.
    const completion = store.completionFor(item.ref.workDefId);
    // A team-wide failover (daemon/failover.ts): a persona model that failed is
    // substituted, and once the revert timer is up this claim may be the probe
    // that runs on the primary. Additive: `failoverProbe` is absent otherwise.
    const chosen = store.failover.claimModel(body.agentId, item.id, claimPersona?.modelId ?? null);
    if (claimPersona && claimPersona.modelId != null) claimPersona.modelId = chosen.modelId;
    // The default timeout for the run's shell commands that set none
    // (docs/DESIGN.md "Stalled Teammates"). Additive: an older harness ignores it.
    const commandTimeoutMinutes = store.commandTimeoutMinutesFor(item.ref.workDefId);

    return c.json({
      success: true, workItem: { id: item.id }, prompt, completion, persona: claimPersona, commandTimeoutMinutes,
      ...(chosen.probe ? { failoverProbe: chosen.probe } : {}),
    } satisfies AgentClaimResponse);
  });

  // ─── Set WorkItem State (the single state-setter) ──────────────────
  //
  // The agent transitions its WorkItem to COMPLETE or FAILED. The daemon reacts
  // (COMPLETE advances a task ref; FAILED leaves it stuck). "Giving up" is the
  // agent composing a comment + FAILED — the daemon bundles nothing.
  //
  // FAILED with `sessionError` is different: the agent's session *errored* (the
  // model call failed), so nobody gave up. The daemon retries it with backoff
  // and posts the attempt's comment itself (docs/DESIGN.md "Errored Sessions
  // Retry"; Store.failWorkItemForSessionError).
  //
  // WAITED (with a `reason`) is a poll state's "not yet" (docs/DESIGN.md
  // "Polling States"): the item ends, the task stays put for its next check.
  // Refused (400) for any task whose state completes once.

  app.post("/api/agents/work-items/:workItemId/state", async (c) => {
    const workItemId = c.req.param("workItemId");
    const body = await readBody(c) as { agentId?: string; state?: string; sessionError?: unknown; errorKind?: unknown; model?: unknown; reason?: unknown };
    if (!body.agentId) return fail(c, 400, "Field 'agentId' is required");
    if (body.state !== "COMPLETE" && body.state !== "FAILED" && body.state !== "WAITED") {
      return fail(c, 400, "Field 'state' must be 'COMPLETE', 'FAILED' or 'WAITED'");
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (body.state === "WAITED" && !reason) {
      return fail(c, 400, "Field 'reason' is required with 'WAITED' (why the work isn't done yet)");
    }
    if (reason.length > MAX_WAIT_REASON_LENGTH) {
      return fail(c, 400, `Field 'reason' must be at most ${MAX_WAIT_REASON_LENGTH} characters (put the detail in a comment)`);
    }

    const item = store.getWorkItem(workItemId);
    if (!item) return fail(c, 404, `WorkItem "${workItemId}" not found`);
    if (item.memberId && item.memberId !== body.agentId) {
      return fail(c, 403, "WorkItem not held by this agent");
    }

    if (body.state === "FAILED" && typeof body.sessionError === "string") {
      // The kind is the harness's when it sent one, else the daemon reads the
      // text (QueueStore.failWorkItemForSessionError); the model is the harness's,
      // else the session's last-reported one (docs/DESIGN.md "Model Failover").
      const kind = isModelErrorKind(body.errorKind) ? body.errorKind : undefined;
      const res = store.failWorkItemForSessionError(workItemId, body.sessionError, Date.now(), kind);
      store.updateMemberStatus(body.agentId, "idle");
      if (!res.ok) return fail(c, 400, res.error);
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 200) : store.getMemberModelRef(body.agentId);
      store.failover.recordFailure({ memberId: body.agentId, workItemId, kind: res.errorKind ?? "other", model });
      return c.json({ success: true, ...(res.retry ? { retry: res.retry } : {}) });
    }

    if (body.state === "WAITED") {
      const res = store.waitWorkItem(workItemId, reason);
      // A refused wait leaves the item in flight: the agent can still finish it.
      if (!res.ok) return fail(c, 400, res.error);
      store.updateMemberStatus(body.agentId, "idle");
      // The model call worked: a failover probe on this item succeeded.
      store.failover.recordSuccess(workItemId);
      return c.json({ success: true, waited: true, ...(res.poll ? { checks: res.poll.checks } : {}) });
    }

    const res = store.setWorkItemState(workItemId, body.state);
    store.updateMemberStatus(body.agentId, "idle");
    if (!res.ok) return fail(c, 400, res.error);
    // COMPLETE, or a FAILED the agent chose: either way its model calls worked,
    // so a failover probe on this item succeeded (daemon/failover.ts).
    store.failover.recordSuccess(workItemId);
    return c.json({ success: true, newStatus: res.newStatus, completed: res.completed });
  });

  // ─── Triage proposals (the `propose_work` tool) ─────────────────────
  //
  // The structured half of a triage analysis: prose plus an outcome plus the work
  // it proposes (docs/DESIGN.md "Auto Triage"). Only the agent holding the triage
  // item may post, and a bad proposal comes back as a fixable error rather than a
  // broken thread line. The subject is a note or a triage-mode external item.

  app.post("/api/agents/work-items/:workItemId/proposals", async (c) => {
    const workItemId = c.req.param("workItemId");
    const body = await readBody(c) as {
      agentId?: string; body?: string; outcome?: string; proposals?: unknown[];
    };
    if (!body.agentId) return fail(c, 400, "Field 'agentId' is required");
    if (typeof body.body !== "string" || !body.body.trim()) {
      return fail(c, 400, "Field 'body' (your written analysis) is required");
    }

    const item = store.getWorkItem(workItemId);
    if (!item) return fail(c, 404, `WorkItem "${workItemId}" not found`);
    if (item.memberId && item.memberId !== body.agentId) {
      return fail(c, 403, "WorkItem not held by this agent");
    }
    // The triage subject is the item's WorkDef: a note's triage container, or a
    // triage-mode mirror of an external item (docs/DESIGN.md "External sources").
    const workDefId = item.ref.workDefId;
    const subject = store.triageSubjectOf(workDefId);
    if (!subject) {
      return fail(c, 400, "propose_work is only for a triage work item (a note's triage, or an item from an external source in triage mode)");
    }

    const res = store.addTriageAnalysisForWorkDef(
      workDefId,
      body.agentId,
      body.body,
      body.outcome as TriageOutcome,
      body.proposals as TriageProposal[] | undefined,
    );
    if (!res.ok) return fail(c, 400, res.error);
    return c.json({ success: true, workDefId, ...(subject.kind === "thought" ? { thoughtId: subject.thoughtId } : {}) });
  });

  // ─── Attachments (resolved to the backing ref) ─────────────────────

  app.post("/api/agents/work-items/:workItemId/attachments", async (c) => {
    const item = store.getWorkItem(c.req.param("workItemId"));
    if (!item) return fail(c, 404, "WorkItem not found");
    const body = await readBody(c) as { name?: string; content?: string; encoding?: string };
    if (!isValidUpload(body)) return fail(c, 400, "Fields 'name' and 'content' are required");

    const { data, size } = decodeUpload(body.content, body.encoding);
    const storedName = store.saveAttachmentForRef(item.ref, body.name, data);
    if (!storedName) return fail(c, 500, "Failed to save attachment");
    return c.json({ success: true, storedName, type: attachmentType(body.name), size });
  });

  // ─── WorkItem Comments (on the ref) ────────────────────────────────

  app.get("/api/agents/comments/:workItemId", (c) => {
    const item = store.getWorkItem(c.req.param("workItemId"));
    if (!item) return c.json({ comments: [] });
    return c.json({ comments: store.getCommentsForRef(item.ref) });
  });

  app.post("/api/agents/comments/:workItemId", async (c) => {
    const item = store.getWorkItem(c.req.param("workItemId"));
    const body = await readBody(c) as { agentId?: string; body?: string; attachments?: Array<{ name: string; size: number; type: string }> };
    if (!body.agentId || !body.body) return fail(c, 400, "Fields 'agentId' and 'body' are required");
    if (!item) return fail(c, 404, "WorkItem not found");
    store.addCommentForRef(item.ref, body.agentId, body.body, body.attachments);
    return c.json({ success: true });
  });

  // ─── Agent List / Delete ───────────────────────────────────────────

  app.get("/api/agents", (c) => {
    const members = store.getMembers();
    // Each member's in-flight item, for the persona it is working with (the
    // claim-time snapshot; docs/DESIGN.md "The in-flight persona").
    const inFlight = store.getWorkItems({ states: ["IN_PROGRESS", "MORIBUND"] }).items;
    return c.json({
      daemonVersion: packageVersion(),
      protocolVersion: PROTOCOL_VERSION,
      agents: members.map(m => {
        const assignment = store.getAssignmentForMember(m.id);
        const item = inFlight.find((wi) => wi.memberId === m.id);
        const report = store.getMemberActivity(m.id);
        return {
          id: m.id, name: m.name, directory: m.directory, status: m.status,
          currentWork: assignment?.taskId || null, lastHeartbeat: m.lastHeartbeat,
          // Version handshake (P1b), so the UI can flag an agent whose extension
          // is behind the daemon — DESIGN.md "One Protocol, One Version" section's silent-skew failure made visible.
          protocolVersion: m.protocolVersion, harness: m.harness, harnessVersion: m.harnessVersion,
          // Context fill + session cost, when the harness reports them.
          session: store.getMemberSessionStats(m.id) ?? null,
          // The persona of the work in hand: null when idle or it has none.
          workItemId: item?.id ?? null,
          persona: item?.persona ?? null,
          // Model switching (daemon/routes/models.ts): can its harness, what it can
          // use, and the user's pin.
          modelSwitching: store.memberHasCapability(m.id, SET_MODEL_CAPABILITY),
          models: store.getAvailableModels(m.id),
          modelPin: store.getModelPin(m.id),
          // Stall detection (docs/DESIGN.md "Stalled Teammates"): what its harness
          // last said it is doing, and the stall flag when it is stuck.
          activity: report?.activity ?? null,
          lastProgressAt: report?.lastProgressAt ?? null,
          stalled: store.getMemberStall(m.id),
          // Interrupt (POST /api/agents/:id/interrupt): can its harness, and the latest ask.
          interruptSupported: store.memberHasCapability(m.id, INTERRUPT_CAPABILITY),
          lastInterrupt: store.getLastInterrupt(m.id),
          // Extension reload (the skew banner's Restart for an agent behind the daemon).
          reloadSupported: store.memberHasCapability(m.id, RELOAD_EXTENSION_CAPABILITY),
        };
      }),
    } satisfies AgentListResponse);
  });

  app.delete("/api/agents/:id", (c) => {
    const agentId = c.req.param("id");
    const member = store.getMember(agentId);
    if (!member) {
      // A dismissed agent deregistering on its way out (an `mpt agent` teammate
      // does): that is the "it has exited" signal its window close waits on.
      if (store.isDismissed(agentId)) {
        store.noteDismissedDeregistered(agentId);
        return c.json({ success: true });
      }
      return fail(c, 404, `Agent "${agentId}" not found`);
    }
    // `?dismiss=true` (a human clicking "dismiss") tombstones the id so its next
    // heartbeat shuts the agent down, and queues a `dismiss` directive that closes
    // its tmux window once it has exited (or after a grace period) — spawn typed
    // the harness into a shell, which would otherwise be left at a prompt. A plain
    // DELETE (clean self-deregister on shutdown) just removes it: no tombstone and
    // no window close, so a teammate quitting on its own keeps its window and any
    // error stays visible. See ARCHITECTURE.md "Spawner".
    if (c.req.query("dismiss") === "true") {
      const params = dismissParams(member, config);
      store.dismissMember(agentId);
      if (params) store.createLeaderDirective("dismiss", { params });
    } else store.removeMember(agentId);
    return c.json({ success: true });
  });

  // Bring an agent's window to the front (the leader's /ppt-hop), in the terminal it
  // was started under (tmux `select-window`, herdr `tab focus`; spawner.ts
  // focusMember). The daemon is the only thing that touches the terminal
  // (docs/DESIGN.md "The Daemon Is the Supervisor"), so a harness asks here rather
  // than running it itself. 409 with the reason when the window can't be selected.
  app.post("/api/agents/:id/focus", (c) => {
    const member = store.getMember(c.req.param("id"));
    if (!member) return fail(c, 404, `Agent "${c.req.param("id")}" not found`);
    const error = focusMember(member, config);
    if (error) return fail(c, 409, `Could not focus ${member.name}: ${error}`);
    return c.json({ success: true });
  });

  // ─── Leader Directives (the one queue of asks for the leader) ────────
  //
  // Not keyed by host: there is exactly one leader (docs/DESIGN.md "One Host, One Leader").
  // These were /api/hosts/:hostId/leader/directives until P1c-1 — a breaking
  // change, which is why PROTOCOL_VERSION moved with it. An extension speaking v1
  // is refused at registration rather than left polling a 404 forever and never
  // spawning anyone.

  app.post("/api/leader/directives", async (c) => {
    const body = await readBody(c) as { action?: string; memberId?: string; params?: Record<string, unknown> };
    if (!body.action || typeof body.action !== "string") return fail(c, 400, "Field 'action' is required");
    if (body.action === "spawn") {
      const harness = typeof body.params?.harness === "string" && body.params.harness ? body.params.harness : config.defaultHarness ?? DEFAULT_HARNESS;
      const gate = experimentalGate(config, harness);
      if (gate) return fail(c, 400, gate);
    }
    if (body.action === "reset-session") {
      // An older UI or client asking the leader to reset a teammate. Translated to
      // the agent's own session ask (`resetMemberSession`) — the leader no longer
      // types `/new` into a window for an agent that can take it itself.
      if (!body.memberId || typeof body.memberId !== "string") return fail(c, 400, "Field 'memberId' is required for reset-session");
      const directive = store.resetMemberSession(body.memberId);
      if (!directive) return fail(c, 404, `Agent "${body.memberId}" not found`);
      return c.json({ success: true, directive }, 201);
    }
    const directive = store.createLeaderDirective(body.action, { memberId: body.memberId, params: body.params });
    return c.json({ success: true, directive }, 201);
  });

  app.get("/api/leader/directives", (c) => {
    // `spawn` and `dismiss` are the daemon's alone (daemon/spawner.ts): it realizes
    // them, or fails them with a reason. A leader is never handed one — there used
    // to be a leader-realized fallback for when the daemon couldn't reach tmux, and
    // it was a second copy of the tmux code. An older leader still polling simply
    // never sees them.
    const directives = store.getLeaderDirectives().filter((d) => !DAEMON_REALIZED_ACTIONS.has(d.action));
    return c.json({ directives });
  });

  app.put("/api/leader/directives/:id", async (c) => {
    const body = await readBody(c) as { status?: string };
    if (!body.status || typeof body.status !== "string") return fail(c, 400, "Field 'status' is required");
    const ok = store.updateLeaderDirective(c.req.param("id"), body.status);
    if (!ok) return fail(c, 404, "Directive not found");
    return c.json({ success: true });
  });

  // ─── Agent self-directives (realized in-process, not via tmux) ───────
  //
  // Session replacement (`new-session`, `resume-session`) has to run inside the
  // target agent via its own session APIs (Pi's `ctx.newSession()`, a fresh ACP
  // session), so the agent polls its own queue rather than the leader delivering
  // keystrokes. The leader's chat and every teammate poll it. See docs/DESIGN.md
  // "Assistant Chat Model" and "Leader Directives".

  // Ask an agent for a fresh session (the Team tab's Reset) or to reload its
  // extension from disk (the skew banner's Restart, for an agent behind the
  // daemon: a fresh session keeps the old extension code — Pi caches its module).
  // Not `resume-session`: it names a chat session file, which only the chat's own
  // resume (POST /api/assistant/sessions/:id/resume) knows. A `reload-extension`
  // for a harness that didn't declare it is 409 `unsupported: true`.
  app.post("/api/agents/:id/directives", async (c) => {
    const body = await readBody(c) as { action?: string };
    if (body.action === RELOAD_EXTENSION_ACTION) {
      const res = store.requestExtensionReload(c.req.param("id"));
      if ("error" in res) {
        if (res.error === "unknown") return fail(c, 404, `Agent "${c.req.param("id")}" not found`);
        return fail(c, 409, "This agent's harness can't reload its extension in place — restart it by hand", { unsupported: true });
      }
      return c.json({ success: true, directive: res.directive }, 201);
    }
    if (body.action !== "new-session") return fail(c, 400, `Field 'action' must be "new-session" or "${RELOAD_EXTENSION_ACTION}"`);
    const directive = store.resetMemberSession(c.req.param("id"));
    if (!directive) return fail(c, 404, `Agent "${c.req.param("id")}" not found`);
    return c.json({ success: true, directive }, 201);
  });

  app.get("/api/agents/:id/directives", (c) => {
    return c.json({ directives: store.getMemberDirectives(c.req.param("id")) });
  });

  // The agent's report. A `failed` one may say why (`error`: e.g. a set-model's
  // unknown model); a done user set-model sets the pin (completeMemberDirective).
  app.put("/api/agents/:id/directives/:directiveId", async (c) => {
    const body = await readBody(c) as { status?: string; error?: unknown };
    const error = typeof body.error === "string" && body.error.trim() ? body.error.trim().slice(0, 1000) : undefined;
    const directive = store.getLeaderDirective(c.req.param("directiveId"));
    const status = body.status || "done";
    const ok = store.completeMemberDirective(c.req.param("directiveId"), status, error);
    if (!ok) return fail(c, 404, "Directive not found");
    // A cleared pin falls back to the team default, never sent while pinned.
    if (directive) offerDefaultModelAfterUnpin(store, config, directive, status);
    return c.json({ success: true });
  });

  // ─── Pending spawn requests (visibility + cancel) ────────────────────

  app.get("/api/spawn-requests", (c) => {
    return c.json({
      requests: store.getPendingSpawnRequests(),
      // Failures used to be the leader's to report; the daemon owns them now, and an
      // unreported failure looks exactly like a team that never grew (P3-1).
      failed: store.getFailedSpawnRequests(),
    });
  });

  app.delete("/api/spawn-requests/:id", (c) => {
    const ok = store.updateLeaderDirective(c.req.param("id"), "cancelled");
    if (!ok) return fail(c, 404, "Spawn request not found");
    return c.json({ success: true });
  });
}

/** Directive actions only the daemon realizes (daemon/spawner.ts), never handed to a leader. */
const DAEMON_REALIZED_ACTIONS = new Set(["spawn", "dismiss"]);

/**
 * Assemble the canonical claim prompt for a WorkItem's ref — the daemon's base
 * prompt, then the owning Work Source's `buildPrompt` contribution, if it has
 * one (docs/DESIGN.md "Work Sources: WorkDef Kinds as Plugins"); a triage-mode
 * external item gets the triage prompt instead — and the claim's `persona`.
 *
 * With `systemPrompt` (the harness declared `persona-system-prompt`) the role
 * block is left out of the prompt: the base is built without it, and a
 * built-in source that rebuilds the prompt (Story, triage) still opens with the
 * block, which is taken off the front — it is rendered by the same function
 * (`Store.claimRoleFor`), so it matches exactly. Should a source's hook keep
 * it somewhere else, `persona.inline` says so and the harness adds nothing.
 * Without `systemPrompt` the prompt is untouched and `inline` is true.
 */
function claimPromptAndPersona(
  store: RouteContext["store"], ref: WorkItemRef, def: WorkDef, persona: ResolvedPersona | null, systemPrompt: boolean,
): { prompt: string; persona: ClaimPersona | null } {
  const base = buildBasePrompt(store, ref, def, persona, !systemPrompt);
  // Store.buildPromptFor: the source's hook, or — for a triage-mode mirror — the
  // triage prompt, with the same resolved persona as its instructions.
  let prompt = store.buildPromptFor(def, base, persona);
  const role = store.claimRoleFor(def, persona);
  if (!role.block) return { prompt, persona: null };
  if (systemPrompt && prompt.startsWith(role.block)) prompt = prompt.slice(role.block.length);
  return {
    prompt,
    persona: {
      id: persona?.id ?? null,
      title: persona?.title ?? null,
      body: persona?.body ?? null,
      // The persona's harness settings (docs/DESIGN.md "Persona settings"), only those it has.
      ...(persona ? personaSettingsOf(persona) : {}),
      ...(role.state ? { state: role.state } : {}),
      ...(role.state && !persona ? { stateFraming: stateFraming(role.state) } : {}),
      prompt: role.block.trimEnd(),
      inline: !systemPrompt || prompt.includes(role.block),
    },
  };
}

/**
 * The daemon's base prompt for a WorkDef: the persona (when it has one — a
 * Solitary/Scheduled WorkDef's `persona`, or a work-mode mirror's Work Source
 * chain, resolved by `Store.resolveWorkPersona`; left out when `inlinePersona`
 * is false), the authored WorkDef, and lead comments — no kind-specific framing.
 * A source that needs more (Story: the state persona and story; Thought: the
 * triage prompt) rebuilds it in its `buildPrompt`; a plugin's hook wraps it, so
 * it never needs a persona API (docs/DESIGN.md "Prompt composition").
 */
function buildBasePrompt(
  store: RouteContext["store"], ref: WorkItemRef, def: WorkDef, persona: ResolvedPersona | null, inlinePersona: boolean,
): string {
  const comments = store.getCommentsForRef(ref);
  return buildWorkDefPrompt({
    workDef: {
      title: def.title, goal: def.goal, acceptanceCriteria: def.acceptanceCriteria,
      additionalContext: def.additionalContext, directory: def.directory,
    },
    persona: persona?.body,
    comments: comments.length > 0 ? comments : undefined,
    inlinePersona,
  });
}

/**
 * Why `harness` isn't allowed on this team, or null if it is: every non-Pi harness
 * needs `experimental.harnesses` (TODO.md "Next: other harnesses").
 */
export function experimentalGate(config: Pick<TeamConfig, "experimental">, harness: string | undefined): string | null {
  if (!isExperimentalHarness(harness) || config.experimental?.harnesses) return null;
  return `The "${harness}" harness is experimental. To try it, turn on Experimental harnesses in ` +
    `Config → Teammates (applies immediately), or set "experimental": { "harnesses": true } in the ` +
    `team's config.json and restart the daemon.`;
}
