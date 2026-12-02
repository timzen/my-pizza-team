/**
 * shared/protocol.ts — API request/response shapes for the HTTP protocol.
 *
 * Defines the contract between daemon, CLI, UI, and harnesses. All endpoints
 * return JSON conforming to these interfaces.
 *
 * The agent-facing half — `PROTOCOL_VERSION`, the feature names, and the agent
 * routes' replies — is defined in agent-protocol.ts (self-contained, so it can be
 * copied verbatim into the Pi extension by `npm run sync-shared`) and re-exported
 * here, so there is one definition for every side (docs/DESIGN.md "One Protocol,
 * One Version").
 */

import type {
  Comment, FeaturesConfig, PollTimeoutAction, TaskPollRecord, Member, MemberSessionStats, Persona, PersonaKind, PersonaRef, PersonaUsage, ThreadEntry, Thought, ThoughtGroup,
  TriageBadge, TriageOutcome, TriageProposalState, TriageSkipReason, WorkDefParent, WorkflowConfig, WorkItemState,
} from "./types.ts";
import type {
  AgentActivity,
  AgentRegisterResponse as AgentRegisterResponseOf,
  AssistantDelivery,
  AssistantOrigin,
  AvailableModel,
  LeaderDirective,
  ModelErrorKind,
  PairingReleaseAction,
  PersonaRequirements,
  PersonaSettings,
  PersonaToolPolicy,
  SetModelSource,
  StatusResponse as AgentStatusResponse,
} from "./agent-protocol.ts";

export {
  ACTIVITY_PREVIEW_MAX, DEFAULT_COMMAND_TIMEOUT_MINUTES, INTERRUPT_ACTION, INTERRUPT_CAPABILITY, cleanActivityPreview,
  isCommandTimeoutMinutes, resolveCommandTimeoutMinutes,
  LEADER_ALREADY_CONNECTED, MODEL_ERROR_KINDS, MODEL_FAILOVER_CAPABILITY, PERSONA_SYSTEM_PROMPT_CAPABILITY, PROTOCOL_VERSION,
  RELOAD_EXTENSION_ACTION, RELOAD_EXTENSION_CAPABILITY,
  SET_MODEL_ACTION, SET_MODEL_CAPABILITY, classifyModelError, isModelErrorKind,
} from "./agent-protocol.ts";
export type {
  AgentActivity, AgentActivityReport, AgentActivityState, InterruptParams,
  AvailableModel, ModelErrorKind, SetModelParams, SetModelSource,
  AgentCapability, AgentClaimResponse, ClaimPersona, AgentNextWorkResponse, AgentSetWorkItemStateResponse, AssistantDelivery, AssistantInboxItem,
  AssistantInboxResponse, AssistantOrigin, CreateLeaderDirectiveResponse, LeaderDirective, LeaderDirectivesResponse,
  PairingPoll, PairingReleaseAction, PersonaRequirements, PersonaSettings, PersonaToolPolicy, TranscriptBackfill, TranscriptWatchResponse,
} from "./agent-protocol.ts";

// ─── Protocol version ────────────────────────────────────────────────

// `PROTOCOL_VERSION` (and its history) lives in agent-protocol.ts with the rest of
// the agent-facing protocol, re-exported above.

/**
 * The lowest agent-protocol version this daemon still serves. Raise it in the
 * same commit that removes the compatibility it covers.
 *
 * Raised in step with each P1c break. A v1 extension polls a directive path that
 * no longer exists and would sit there silently spawning nobody; a v2 one reports
 * readiness to a path that 404s, silently losing the gating that stops overnight
 * cron pile-ups. Refusing at registration turns both into a message telling the
 * user to restart the agent.
 *
 * 6 when the Pi leader stopped touching tmux (docs/DESIGN.md "The Daemon Is the
 * Supervisor"). A v5 teammate never polls its own directives, and the leader that
 * used to reset it by typing `/new` into its window is gone, so its Reset would
 * silently do nothing; a v5 leader's /ppt-spawn would open a second window for a
 * spawn the daemon already realizes.
 */
export const MIN_PROTOCOL_VERSION = 6;

/** Which harness an agent runs under. Open-ended: Tier 0 harnesses self-report. */
export type HarnessKind = "pi" | (string & {});

// GET /api/status — what a harness reads (agent-protocol.ts), plus the rest the UI uses.
export interface StatusResponse extends AgentStatusResponse<WorkflowConfig> {
  running: boolean;
  /** The team's name — its repo's directory name (the web UI's tab titles). */
  teamName: string;
  /** Task distribution paused (control/pause). */
  paused: boolean;
  /** READY WorkItems — queued, not yet picked up (Pizza Team link badge). */
  queuedCount: number;
  /** Unread COMPLETE/FAILED WorkItems plus unread failover and stall notes — the Inbox's unread count (Pizza Team link badge). */
  unreadInboxCount: number;
  workflow?: WorkflowConfig;
  /**
   * Which work-item kinds are on, defaults applied (`resolveFeatures`), plus one
   * flag per toggleable plugin Work Source (daemon/features.ts `enabledFeatures`).
   */
  features: Required<FeaturesConfig> & Record<string, boolean>;
  /** The registered external (pull-only) Work Sources — one read-only Work tab each. */
  externalSources: ExternalSourceView[];
  /**
   * One-line, dismissable notices (`DELETE /api/notices/:id`) — today only the
   * "the context library was removed" line 0.34–0.36's persona migration left,
   * until it's dismissed.
   */
  notices: Array<{ id: string; message: string }>;
  /** The team-wide model failover (GET /api/failover), for the Team tab's banner. */
  failover: FailoverView;
  /** The teammates stalled right now (docs/DESIGN.md "Stalled Teammates"); empty when none. */
  stalled: StalledAgentView[];
}

// GET /api/stories
export interface StoriesResponse {
  stories: StoryView[];
}

export interface StoryView {
  id: string;
  title: string;
  description: string;
  status: "open" | "done";
  dependsOn: string[];
  ready: boolean;
  /** Where the work happens (soft affinity bias; agents cd here). */
  directory?: string;
  /** A pending story: nothing new is admitted or handed out; dependents wait. Reversible. */
  pending?: boolean;
  workflow?: string;
  tasks: TaskView[];
}

export interface TaskView {
  id: string;
  seq: number;
  title: string;
  status: string;
  /** A pending task: holds its place in the story, gets no WorkItem until activated. */
  pending?: boolean;
  /** Active WorkItem state for this task, if any (drives the board chip). */
  workItemState?: WorkItemState | null;
  description?: string;
  assignee: string | null;
  tokenUsage?: { totalCostUsd: number; totalInputTokens: number; totalOutputTokens: number };
  /** Set while the task sits in a poll state (docs/DESIGN.md "Polling States"). */
  poll?: TaskPollView;
}

/**
 * A poll-state task's status: its poll record (shared/types.ts
 * `TaskPollRecord`) plus, while polling, when the next check is due.
 */
export interface TaskPollView extends TaskPollRecord {
  /** When the next check is due (ISO); unset while one is in flight, or polling has stopped. */
  nextCheckAt?: string;
  /** When `pollTimeout` runs out (ISO). */
  timeoutAt: string;
  onTimeout: PollTimeoutAction;
}

// POST /api/tasks/:taskId/check-now — queue one check of a poll-state task now.
// 200 { success, workItem: { id } }; 404 unknown task; 409 not a poll state, a
// check already queued/running, pending, or the team not ready (then `readiness`
// carries the probe's reason).
export interface CheckNowResponse { success: boolean; workItem?: { id: string }; error?: string; readiness?: string }

// POST /api/tasks/:taskId/comment
export interface PostCommentRequest { from: string; body: string; attachments?: Array<{ name: string; size: number; type: string }> }
export interface PostCommentResponse { success: boolean }

// GET /api/tasks/:taskId/comments
export interface CommentsResponse { comments: Array<{ from: string; body: string; at: string; attachments?: Array<{ name: string; size: number; type: string }> }> }

// POST /api/stories
/**
 * `pending` creates the story pending (nothing runs until it is activated). The
 * legacy `paused` field is still accepted as a deprecated alias (one release).
 */
export interface CreateStoryRequest { id: string; title: string; description: string; status?: "open" | "done"; dependsOn?: string[]; directory?: string; pending?: boolean; /** @deprecated use `pending` */ paused?: boolean; workflow?: string; tasks?: Array<{ title: string; description: string; pending?: boolean; /** @deprecated use `pending` */ draft?: boolean }> }
export interface CreateStoryResponse { success: boolean; story?: StoryView; error?: string }

// POST /api/stories/:storyId/tasks
/**
 * `pending` creates it as pending: it holds its place in the story until activated.
 * The legacy `draft` field is still accepted as a deprecated alias (one release).
 */
export interface CreateTaskRequest { title: string; description: string; pending?: boolean; /** @deprecated use `pending` */ draft?: boolean }
export interface CreateTaskResponse { success: boolean; task?: { id: string; seq: number; title: string; description: string; status: string; pending?: boolean }; error?: string }

// PUT /api/tasks/:id

// DELETE /api/tasks/:id
export interface DeleteTaskResponse { success: boolean; error?: string }

// POST /api/stories/:storyId/tasks/reorder
export interface ReorderTasksRequest { order: string[] }
export interface ReorderTasksResponse { success: boolean; error?: string }

// POST /api/tasks/:id/move
export interface MoveTaskRequest { status: string }
export interface MoveTaskResponse { success: boolean; error?: string }

// POST /api/tasks/:id/token-usage
export interface TokenUsageRequest { inputTokens: number; outputTokens: number; model: string }
export interface TokenUsageResponse { success: boolean; costUsd?: number; error?: string }


// PUT /api/stories/:id
/** `pending` moves the story active ⇄ pending; `paused` is a deprecated alias (one release). */
export interface UpdateStoryRequest { title?: string; description?: string; status?: "open" | "done"; dependsOn?: string[]; directory?: string | null; pending?: boolean; /** @deprecated use `pending` */ paused?: boolean; workflow?: string | null }
export interface UpdateStoryResponse { success: boolean; error?: string }

// DELETE /api/stories/:id
export interface DeleteStoryResponse { success: boolean; error?: string }

// POST /api/stories/:id/archive
export interface ArchiveStoryResponse { success: boolean; synopsis?: string; error?: string }

// POST /api/stories/:id/pending, POST /api/stories/:id/activate
export interface SetStoryPendingResponse { success: boolean; pending?: boolean; error?: string }

// --- Capabilities removed: matching is now directory-affinity only (docs/DESIGN.md "Work Matching: Directory Affinity"). ---

// GET /api/archived
export interface ArchivedStoriesResponse { stories: Array<{ id: string; title: string; archivedAt: string; synopsis: string }> }

// --- Assistant Conversation (chat v2) ---
// The chat mirrors the assistant's Pi session: there are no response turns, the
// composer never locks, and delivery receipts advance queued -> delivered -> read
// as the agent picks a message up. See docs/DESIGN.md "Assistant Chat Model".

// `AssistantOrigin` and `AssistantDelivery` are agent-facing: agent-protocol.ts.

export interface AssistantMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  origin: AssistantOrigin;
  delivery: AssistantDelivery | null;
  /** 'ok' | 'failed' — only meaningful for assistant bubbles. */
  state: string;
  /** Id of the message this one quotes, if any. */
  replyTo: string | null;
  /** Resolved excerpt of `replyTo` for rendering the quote inline. */
  quoted: { id: string; role: "user" | "assistant" | "system"; content: string } | null;
  createdAt: string;
}

/** One continuous conversation, backed by one Pi session and one persona. */
export interface AssistantSession {
  id: string;
  personaId: string | null;
  personaTitle: string | null;
  title: string;
  piSessionPath: string | null;
  status: "active" | "ended";
  snapshotPath: string | null;
  startedAt: string;
  endedAt: string | null;
  messageCount: number;
}

// GET /api/assistant/messages?sessionId=
// `chatAgent` is the agent that answers (the designated leader), or null if none
// is online — the chat is answered by the leader, not a dedicated assistant.
export interface AssistantMessagesResponse { session: AssistantSession | null; messages: AssistantMessage[]; thinking: boolean; chatAgent: { id: string; name: string } | null }
// POST /api/assistant/messages
export interface AssistantSendRequest { content: string; replyTo?: string | null; origin?: AssistantOrigin }
/** `chatAgent` is the id of the agent that will answer, or null if none is online. */
export interface AssistantSendResponse { success: boolean; userMessage?: AssistantMessage; chatAgent?: string | null; error?: string }
export interface AssistantDeleteResponse { success: boolean; error?: string }

// GET /api/assistant/stream (SSE). Each frame is one of these, JSON-encoded.
export type AssistantStreamEvent =
  | { type: "hello"; thinking: boolean; session: AssistantSession | null }
  | { type: "message"; message: AssistantMessage }
  | { type: "message-deleted"; id: string }
  | { type: "delivery"; id: string; delivery: AssistantDelivery }
  | { type: "thinking"; active: boolean; chunk?: string }
  | { type: "session"; session: AssistantSession };

// --- Live teammate transcripts (docs/DESIGN.md "Watching and Pairing with a Teammate") ---
// The buffer itself is daemon/store/transcripts.ts.

/**
 * Where a user entry came from: typed in the tmux pane (`tui`), sent from the
 * web UI while pairing (`web`), or anything else the extension delivered — in
 * practice the work prompt (`extension`).
 */
export type TranscriptInputOrigin = "tui" | "web" | "extension";

/** The part of an entry the agent supplies (plus an optional upsert `key`). */
export type TranscriptEntryBody =
  /** A fresh Pi session started (teammates take one per work item). */
  | { kind: "session" }
  /**
   * User input. `delivery` is Pi's streamingBehavior when it arrived mid-run:
   * `followUp` (queued behind the current run) or `steer` (next tool step).
   */
  | { kind: "user"; text: string; origin: TranscriptInputOrigin; delivery?: "steer" | "followUp" }
  /** An agent run started/ended — drives the "working…" cursor. */
  | { kind: "run"; state: "start" | "end" }
  /** An assistant message; `text`/`thinking` are the full content so far. */
  | { kind: "message"; text?: string; thinking?: string }
  /**
   * A tool call. `args` is absent when the start happened before anyone was
   * watching (the view labels it "already running").
   */
  | { kind: "tool"; name: string; args?: unknown; state: "running" | "done" | "error"; result?: string }
  /** Daemon-inserted: a watching period began here (an agent that backfills replaces it). */
  | { kind: "watch" }
  /**
   * Daemon-inserted: opens a backfill the agent capped — `omitted` older entries
   * of its session were left out. Absent when the backfill is the whole session.
   */
  | { kind: "backfill"; omitted: number };

export type TranscriptEntry = TranscriptEntryBody & {
  /** Position in the transcript; stable across upserts. */
  seq: number;
  /** Upsert key, when the entry evolves over time. */
  key?: string;
  /** Epoch ms the entry was first seen. */
  at: number;
};

/**
 * A frame on `GET /api/agents/:id/transcript/stream` (SSE): the buffer on connect,
 * then each upsert. A `hello` can come again mid-stream: when the agent backfills
 * its session, the buffer is replaced, and the view replaces its copy.
 */
export type TranscriptStreamEvent =
  | { type: "hello"; entries: TranscriptEntry[] }
  | { type: "entry"; entry: TranscriptEntry };

// `PairingReleaseAction` and the agent's `PairingPoll` are in agent-protocol.ts.

/** `GET /api/agents/:id/pairing/state` (and the body of pair/release replies, with `success`). */
export interface PairingStateResponse {
  paired: boolean;
  since: number | null;
  /** A release the teammate hasn't picked up yet (it waits out a run in flight). */
  pendingRelease: PairingReleaseAction | null;
}

// --- Assistant agent-facing (the extension mirrors Pi <-> daemon) ---

// GET /api/assistant/inbox?agentId= — `AssistantInboxResponse`, agent-protocol.ts.
// POST /api/assistant/inbox/ack — empty `ids` with state 'read' promotes all delivered.
export interface AssistantAckRequest { ids?: string[]; state: AssistantDelivery }
export interface AssistantAckResponse { success: boolean; updated?: number; error?: string }
// POST /api/assistant/bubbles — mirror one paragraph of the agent's reply.
export interface AssistantBubbleRequest { content: string; failed?: boolean }
export interface AssistantBubbleResponse { success: boolean; message?: AssistantMessage; error?: string }
// POST /api/assistant/thoughts — ephemeral reasoning peek + the `…` indicator.
export interface AssistantThoughtRequest { chunk?: string; clear?: boolean; thinking?: boolean }
// GET /api/assistant/thoughts
export interface AssistantThoughtsResponse { chunks: string[]; updatedAt: string | null; thinking: boolean }
// POST /api/assistant/session — the extension reports its live Pi session file.
export interface AssistantReportSessionRequest { piSessionPath: string }
export interface AssistantReportSessionResponse { success: boolean; session?: AssistantSession; error?: string }

// --- Assistant sessions ---
// GET /api/assistant/sessions
export interface AssistantSessionsResponse { sessions: AssistantSession[] }
// POST /api/assistant/sessions/new, POST /api/assistant/sessions/:id/resume
export interface AssistantSessionResponse { success: boolean; session?: AssistantSession; contextRestored?: boolean; error?: string }

// --- Personas (docs/DESIGN.md "Personas: One Library, Selected by Reference") ---
// The context library (`/api/context*`) was removed (no route; 404).
// GET /api/personas[?kind=teammate|triage|assistant] — team, built-in, package (hinted kind first).
// DEPRECATED(worker→teammate): remove in remove-worker-aliases — `kind=worker` is still accepted, as `teammate`.
export interface PersonasResponse { personas: Persona[] }
// GET /api/personas/:id
export interface PersonaResponse { persona?: Persona; usedBy?: PersonaUsage[]; success?: boolean; error?: string }
// POST /api/personas (id optional: derived from the title)
export interface SavePersonaRequest extends PersonaSettings { id?: string; title: string; description?: string; tags?: string[]; kinds?: PersonaKind[]; content: string }
// PUT /api/personas/:id (team personas only)
/** A persona update: absent fields are kept; a settings field (`tools`, `skills`, `model`, `requires`) set to null is removed. */
export interface UpdatePersonaRequest {
  title?: string; description?: string; tags?: string[]; kinds?: PersonaKind[]; content?: string;
  tools?: PersonaToolPolicy | null; skills?: string[] | null; model?: string | null; requires?: PersonaRequirements | null;
}
/** Create/update/duplicate: the saved persona plus any lint warnings (errors refuse with 400). */
export interface SavePersonaResponse { success: boolean; persona?: Persona; warnings?: string[]; errors?: string[]; error?: string }
// DELETE /api/personas/:id — 409 with `usedBy` while referenced
export interface DeletePersonaResponse { success: boolean; usedBy?: PersonaUsage[]; error?: string }
// GET /api/personas/:id/usage
export interface PersonaUsageResponse { usedBy: PersonaUsage[] }
// POST /api/personas/:id/duplicate
export interface DuplicatePersonaRequest { id?: string; title?: string }
// GET /api/workflows — one summary per workflow: its state counts by type
export interface WorkflowSummary {
  name: string;
  stateCount: number;
  /** States of type `teammate`. */
  teammateCount: number;
  /** DEPRECATED(worker→teammate): remove in remove-worker-aliases — the old name of `teammateCount`, same value. */
  agentCount: number;
  manualCount: number;
  isDefault: boolean;
  /** The teammate states with `completion: "poll"`, in order (docs/DESIGN.md "Polling States"). */
  pollStates: string[];
}
// GET /api/workflows/:name/usage — the stories naming the workflow explicitly (archived ones aren't listed)
export interface WorkflowStoryRef { id: string; title: string }
export interface WorkflowUsageResponse { openStories: WorkflowStoryRef[]; doneStories: WorkflowStoryRef[] }
// DELETE /api/workflows/:name — 404 unknown; 409 default / last / used by open stories (`openStories`)
export interface DeleteWorkflowResponse { success: boolean; backup?: string; error?: string; openStories?: WorkflowStoryRef[] }
// PUT /api/workflows/:name/states/:state
export interface SetStatePersonaRequest { persona: string | null }
export interface SetStatePersonaResponse { success: boolean; workflow?: WorkflowConfig; error?: string }

// --- Scratch Pad (removed: replaced by the Thoughts board) ---

// --- Assistant Persona ---
// Swapping a persona ends the current session (snapshotted) and starts a new one.
// GET /api/assistant/persona
// `personaId` is the selection (null = `builtin:assistant`); `persona` is what it
// resolves to (the built-in when unset). `entry` is the selected persona, or null
// when none is selected — the pre-persona field name, kept for the chat UI.
// `modelId` / `modelProblem` (only when `persona.model` is set): the alias resolved
// for the leader's harness (shared/model-aliases.ts) — null id when unmapped or
// persona models are off, and why when unmapped. Additive.
export interface AssistantPersonaResponse {
  personaId: string | null; persona: Persona; entry: Persona | null; systemPrompt: string;
  modelId?: string | null; modelProblem?: string | null;
}
// PUT /api/assistant/persona
export interface SetAssistantPersonaRequest { personaId: string | null }
export interface SetAssistantPersonaResponse { success: boolean; personaId?: string | null; persona?: Persona; entry?: Persona | null; systemPrompt?: string; session?: AssistantSession; error?: string }

// --- Agents API (WorkItem-centric; see docs/DESIGN.md "The WorkItem") ---

// POST /api/agents/register
export interface AgentRegisterRequest {
  id: string;
  name: string;
  /** The agent's working directory (its pi cwd). Drives directory-affinity matching. */
  directory?: string;
  /** Opaque harness metadata (e.g. tmux window), relayed verbatim. */
  metadata?: Record<string, unknown>;
  /**
   * The agent-protocol version the harness speaks. Absent means a pre-handshake
   * harness: it is accepted and flagged rather than refused, so upgrading the
   * daemon first doesn't strand a running team.
   */
  protocolVersion?: number;
  /** Which harness this agent runs under (e.g. "pi"). Informational. */
  harness?: HarnessKind;
  /** The harness integration's own build version. Informational only. */
  harnessVersion?: string;
  /** Per-process id, so a process re-registering is told from another. */
  instanceId?: string;
  /**
   * What this harness does itself (agent-protocol.ts `AgentCapability`, e.g.
   * `persona-system-prompt`). Unknown values are ignored; absent = none.
   */
  capabilities?: string[];
  /** The models this harness can use now (agent-protocol.ts `AvailableModel`); absent = not reported. */
  models?: AvailableModel[];
}

// POST /api/agents/:id/models — the harness's available models changed.
export interface AgentModelsRequest { models: AvailableModel[] }
/** The registration reply (agent-protocol.ts), with the daemon's workflow config type. */
export type AgentRegisterResponse = AgentRegisterResponseOf<WorkflowConfig>;

// POST /api/agents/heartbeat — `activity` and `lastProgressAt` (agent-protocol.ts
// `AgentActivityReport`) are additive: an older harness sends neither.
export interface AgentHeartbeatRequest {
  id: string; status: "idle" | "working" | "pairing" | "offline"; currentTask?: string;
  activity?: AgentActivity; lastProgressAt?: number;
}
export interface AgentHeartbeatResponse { success: boolean }

// POST /api/agents/:id/session-stats — context-window fill and session cost,
// after every turn (see MemberSessionStats). The daemon stamps `at`.
export type AgentSessionStatsRequest = Omit<MemberSessionStats, "at">;
export interface AgentSessionStatsResponse { success: boolean; error?: string }

// GET /api/agents/next-work?agentId=X — `AgentNextWorkResponse`, agent-protocol.ts.

// POST /api/agents/claim/:workItemId
export interface AgentClaimRequest { agentId: string }
// Reply: `AgentClaimResponse`, agent-protocol.ts.

// POST /api/agents/work-items/:workItemId/state — the single state-setter.
// The daemon reacts: COMPLETE advances a task ref; FAILED leaves it stuck.
// FAILED with `sessionError` means the agent's session errored (the model call
// failed), not that the agent gave up: the daemon then retries with backoff and
// posts the attempt's comment itself (docs/DESIGN.md "Errored Sessions Retry").
// With `sessionError`, a harness may add `errorKind` (its classification;
// absent = the daemon classifies the text) and `model` (the model the failed
// call was on; absent = the session stats' model) — docs/DESIGN.md "Model Failover".
export interface AgentSetWorkItemStateRequest {
  agentId: string; state: "COMPLETE" | "FAILED"; result?: string; sessionError?: string;
  errorKind?: ModelErrorKind; model?: string;
}
// Reply: `AgentSetWorkItemStateResponse`, agent-protocol.ts.

// GET /api/agents/comments/:workItemId
export interface AgentCommentsResponse { comments: Array<{ from: string; body: string; at: string; attachments?: Array<{ name: string; size: number; type: string }> }> }

// POST /api/agents/comments/:workItemId
export interface AgentPostCommentRequest { agentId: string; body: string; attachments?: Array<{ name: string; size: number; type: string }> }
export interface AgentPostCommentResponse { success: boolean }

// GET /api/agents
/** One agent as `GET /api/agents` lists it (the Team tab's row). */
export interface AgentView {
  id: string;
  name: string;
  directory?: string;
  status: Member["status"];
  /** taskId of the WorkItem this agent currently holds, if any. */
  currentWork: string | null;
  lastHeartbeat: number;
  /** Agent-protocol version reported at registration; absent = pre-handshake. */
  protocolVersion?: number;
  /** Which harness the agent runs under (e.g. "pi"). */
  harness?: string;
  /** The harness integration's build version. */
  harnessVersion?: string;
  /** Model, context fill + session cost, when the harness reports them (null otherwise). */
  session: MemberSessionStats | null;
  /** The WorkItem in hand (IN_PROGRESS / MORIBUND), or null when idle. */
  workItemId: string | null;
  /** The persona that item was claimed with (its snapshot), or null — idle, or none. */
  persona: PersonaRef | null;
  // Model switching (docs/DESIGN.md "Choosing a Model"). Always sent by the
  // daemon; optional so a fixture (or an older daemon) without them reads as
  // "not supported", "never reported" and "no pin".
  /** Can this agent's harness switch models on request (`set-model`)? False: "not supported by this harness". */
  modelSwitching?: boolean;
  /** The models its harness reported it can use, or null when it never reported any. */
  models?: AvailableModel[] | null;
  /** The model a user pinned on it (`AvailableModel.ref`), or null for none. */
  modelPin?: string | null;
  // Stall detection (docs/DESIGN.md "Stalled Teammates"). Always sent by the
  // daemon; optional so a fixture (or an older daemon) reads as "not reported".
  /** What its harness last said it is doing (with its heartbeat), or null when it never said. */
  activity?: AgentActivity | null;
  /** When it last made progress (a model turn or tool call completed), as its harness reported; null when never. */
  lastProgressAt?: number | null;
  /** Set while it is stalled: live, holding a claimed item, and no progress for longer than the threshold. */
  stalled?: AgentStall | null;
  /** Can its harness realize `interrupt` (declared `INTERRUPT_CAPABILITY`)? False: the UI suggests Pair instead. */
  interruptSupported?: boolean;
  /** The latest interrupt asked of it (any status), or null. */
  lastInterrupt?: InterruptView | null;
  /**
   * Can its harness reload its own extension in-process (declared
   * `RELOAD_EXTENSION_CAPABILITY`)? The skew banner's Restart uses it for an agent
   * older than the daemon; false (or absent: an older daemon) means a restart by hand.
   */
  reloadSupported?: boolean;
}

/** An `interrupt` directive's state (MemberStore `getLastInterrupt`), for the teammate page. */
export interface InterruptView {
  id: string;
  status: "pending" | "done" | "failed" | "cancelled";
  /** Why it failed (e.g. "no run in flight to interrupt"), else null. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

// POST /api/agents/:id/interrupt — `{ reason? }`: 201 with the directive; 404
// unknown; 409 `unsupported: true` when its harness can't (the UI suggests Pair).
export interface InterruptResponse {
  success: boolean;
  directive: { id: string; action: string; status: string; params: Record<string, unknown>; createdAt: string };
}

/**
 * One stall episode's Inbox note (daemon/stall-notes.ts): named by the
 * teammate and when its progress stopped, so a stall is noted once however
 * long it lasts. `ended` once progress resumed (or the item ended).
 */
export interface StallNoteView {
  /** `stall-<memberId>-<since ms>`. */
  id: string;
  memberId: string;
  memberName: string;
  workItemId: string;
  /** The work item's title and its WorkDef (the link to the work item's page), when known. */
  workItemTitle: string | null;
  workDefId: string | null;
  /** The WorkDef's parent (a board task's story…), for the link (ui lib/work-item-link.ts). */
  parent?: WorkDefParent;
  /** When progress stopped. */
  since: string;
  /** When the stall was noticed (past the threshold). */
  notedAt: string;
  /** What it was doing (its harness's report), or null. */
  activity: AgentActivity | null;
  stallMinutes: number;
  read: boolean;
  /** Progress resumed, or the run ended: the stall is over. */
  ended: boolean;
  endedAt: string | null;
}

// GET /api/stalls/notes[?read=false] — the Inbox's stall notes, newest first.
export interface StallNotesResponse { notes: StallNoteView[] }

/**
 * A stalled teammate (shared/stall.ts `stallOf`): alive and working on a
 * claimed item, but nothing has completed for longer than the threshold. A
 * flag, not a status: it clears by itself when progress resumes.
 */
export interface AgentStall {
  /** When progress stopped (epoch ms): the last progress, or the claim when that came later. */
  since: number;
  /** What it is doing (its harness's last report), or null for a harness that doesn't report activity. */
  activity: AgentActivity | null;
  /** The threshold that applied, in minutes (the state's `stallMinutes`, else the team's). */
  stallMinutes: number;
  /** The claimed work item it is stuck on. */
  workItemId: string;
}

/** One stalled teammate as `GET /api/status` lists it (`mpt status` prints a line each). */
export interface StalledAgentView extends AgentStall {
  id: string;
  name: string;
}
export interface AgentListResponse { daemonVersion: string; protocolVersion: number; agents: AgentView[] }

// DELETE /api/agents/:id
export interface AgentDeleteResponse { success: boolean; error?: string }

// --- WorkItems (queue) ---
export interface WorkItemView {
  id: string;
  title: string;
  ref: { workDefId: string };
  /** The backing WorkDef's parent, so clients can route to the right detail page. */
  parent?: { kind: "story" | "schedule" | "thought" | "external"; id: string; source?: string };
  directory?: string;
  state: WorkItemState;
  read: boolean;
  memberId?: string;
  enqueuedAt: string;
  lastStateChangeAt: string;
  /** 1 for a first run; n for an automatic retry after an errored session. */
  attempt: number;
  /** A READY retry waits until this time (its backoff). */
  retryAt?: string;
  /** Why this attempt's agent session errored, if it did. */
  error?: string;
  /** The kind of that error (docs/DESIGN.md "Model Failover"), when it errored. */
  errorKind?: ModelErrorKind;
  /** The persona this run was given, snapshotted at claim (absent: no persona, or not claimed yet). */
  persona?: PersonaRef;
  /**
   * READY only: the active WorkItem holding an overlapping directory lease, when
   * that's why this one is waiting (`exclusiveDirectories`; docs/DESIGN.md
   * "Work Matching: Directory Affinity"). Absent when the item isn't blocked.
   */
  blockedBy?: { workItemId: string; title: string; directory?: string; memberId?: string; memberName?: string };
  /**
   * True when the item is a run on a triage-mode external item (docs/DESIGN.md
   * "External sources" — "Triage mode"): its result is an analysis with
   * proposals, so clients open the mirror's Triage tab rather than its Thread.
   * Absent otherwise (a note's triage run is told by `parent.kind: "thought"`).
   */
  triage?: boolean;
}
// GET /api/work-items?state=READY,IN_PROGRESS&read=false&workDefId=&limit=&offset=  (newest first)
export interface WorkItemsResponse { items: WorkItemView[]; total: number }
export interface WorkItemMutationResponse { success: boolean; error?: string }
// POST /api/work-items/:id/force-fail
export interface ForceFailWorkItemRequest { reEnqueue?: boolean }
// POST /api/work-items/re-enqueue
export interface ReEnqueueRequest { ref: { workDefId: string } }

// --- WorkDefs (every unit of work; parent-owned; see docs/DESIGN.md "WorkDefs & Parents") ---
export interface WorkDefView {
  id: string;
  title: string;
  /** Derived from parent kind: story→Board, schedule→Scheduled, thought→Triage, external→External, none→Solitary. */
  type: "Solitary" | "Scheduled" | "Board" | "Triage" | "External";
  parent?: { kind: "story" | "schedule" | "thought" | "external"; id: string; source?: string };
  goal: string;
  acceptanceCriteria: string;
  additionalContext?: string;
  directory?: string;
  /** Solitary/Scheduled (and a mirror's suggestion): the persona id it runs with. */
  persona?: string;
  /** Still pending: editable, never enqueued until activated (docs/DESIGN.md "Pending: Write, Review, Activate"). */
  pending: boolean;
  /** Aggregate token usage/cost across this def's runs (recorded on the ref). */
  tokenUsage?: { totalCostUsd: number; totalInputTokens: number; totalOutputTokens: number };
  /**
   * How many WorkItems were created for this def, CANCELED ones excluded — 0 means
   * "never run". Derived from the WorkItem table on every read, never stored
   * (docs/DESIGN.md "Execution Count: Derived, not Counted").
   */
  executionCount: number;
  /** When the latest counted WorkItem was enqueued (ISO), or null if never run. */
  lastRunAt: string | null;
  /**
   * Mirrored (External) defs only: where it comes from. Read-only — the edit,
   * delete, and create routes refuse it (pull only; docs/DESIGN.md "Work Sources").
   */
  mirror?: MirrorView;
}

/** A mirrored WorkDef's provenance (WorkDefView.mirror). */
export interface MirrorView {
  sourceId: string;
  /** The source's display name ("Jira"), for "Open in <label>". */
  sourceLabel: string;
  externalId: string;
  url?: string;
  /** The revision last mirrored (the source's change marker). */
  revision?: string;
  /** True once sync stopped reporting it (it was archived for that). */
  vanished: boolean;
  /**
   * "triage" when the item is in triage mode (its own or its source's
   * `mode`): a teammate triages it into proposals rather than working it —
   * see `GET /api/work-defs/:id/triage`. Default "work".
   */
  mode: "work" | "triage";
  /**
   * A person's persona override for this mirror (`PUT /api/work-defs/:id/persona`,
   * kept in the source's kv so re-syncs never touch it), when set. It wins over
   * the source's suggestion (`WorkDefView.persona`) and the source's settings.
   */
  personaOverride?: string;
}

/** One registered external (pull-only) Work Source (`/api/status` `externalSources`). */
export interface ExternalSourceView {
  id: string;
  label: string;
  /**
   * Its `features.<name>` toggle (by default its id), or absent when it opted
   * out (`toggle: null`) and is always on. The UI hides its Work tab while
   * that feature is off.
   */
  feature?: string;
}

/**
 * One toggleable feature as the Config page lists it (`GET /api/config`
 * `featureSources`, in display order): the source that owns it, the source's
 * label, and whether it's external — an external source with active mirrors
 * can be *disconnected* (`POST /api/sources/:id/disconnect`).
 */
export interface FeatureSourceView {
  feature: string;
  sourceId: string;
  label: string;
  external: boolean;
}

/** `POST /api/sources/:id/disconnect`: the feature switched off and the mirrors archived. */
export interface DisconnectSourceResponse {
  success: boolean;
  error?: string;
  feature?: string;
  archived?: string[];
}

/**
 * How one `TeamConfig.packages` entry fared at daemon startup
 * (daemon/plugins/loader.ts): `GET /api/sources` `plugins`, and `mpt doctor`.
 */
export interface PluginLoadStatus {
  /** The package's dedupe identity (daemon/plugins/spec.ts), or null for an entry that didn't parse. */
  identity: string | null;
  /** The spec as written in config.json. */
  spec: string;
  /** "loaded": every entry (and persona) registered cleanly; "error": the package, or at least one of its entries or personas, failed. */
  state: "loaded" | "error";
  /** What went wrong (several failures joined by "; "), when `state` is "error". */
  error?: string;
  /** The ids of the Work Sources it registered (a partly failed package may still have some). */
  sources: string[];
  /**
   * The full ids (`<package name>/<id>`) of the personas it registered
   * (docs/DESIGN.md "Persona packages"). A persona with a lint error is still
   * registered (and makes `state` "error"). Always set by this daemon; optional
   * so a CLI talking to an older daemon reads its statuses.
   */
  personas?: string[];
  /**
   * Non-fatal problems found at load: a source's settings that don't match its
   * `configSchema` (daemon/sources/config-schema.ts), or a schema outside the
   * supported subset; a persona's lint warnings; a persona glob matching no
   * files. The source (or persona) still loaded.
   */
  warnings?: string[];
}

/**
 * The deprecated `GET /api/work-sources` alias: the registered external sources
 * and each plugin package's load status. Use `GET /api/sources` (SourcesResponse).
 */
export interface WorkSourcesResponse {
  sources: ExternalSourceView[];
  plugins: PluginLoadStatus[];
}

/**
 * What `GET /api/sources` shows in place of a secret-looking setting (a string
 * under a token/secret/password/apiKey key, or a non-name in an env-var field).
 * Send it back unchanged in `PUT /api/sources/:id/config` / `preview` and the
 * stored value is kept (daemon/sources/settings.ts `restoreRedacted`).
 */
export const REDACTED_SETTING = "__mpt_redacted__";

/** One env-var reference in a source's settings: shown by name, with whether the daemon's environment has it. */
export interface SourceEnvVarRef {
  /** Where it is in the settings block: `key`, `group.key`, or `list[0]`. */
  path: string;
  /** The variable's name (never its value). */
  name: string;
  set: boolean;
}

/** One field-level settings problem (daemon/sources/config-schema.ts `ConfigFieldError`). */
export interface SourceFieldError {
  /** `""` for the block itself, else `key`, `group.key`, or `list[2]`. */
  path: string;
  message: string;
}

/** One registered Work Source as the Config page's Sources tab sees it (`GET /api/sources`). */
export interface SourceView {
  id: string;
  label: string;
  /**
   * Where it came from: `"built-in"` (stories, tasks, schedules, notes),
   * `"plugin"` (a `packages` entry — the only kind whose settings can be
   * saved), or `"external"` (an in-daemon external source, e.g. the dev fixture).
   */
  kind: "built-in" | "plugin" | "external";
  /** Declares `sync` (pull-only; mirrors items). */
  syncs: boolean;
  /** Its plugin package (`kind: "plugin"`): the spec as written and its identity. */
  package?: { spec: string; identity: string };
  /** External sources: `"work"` or `"triage"`. Absent for in-daemon kinds. */
  mode?: "work" | "triage";
  /** Its feature toggle, or null when it's always on. */
  toggle: { feature: string; enabled: boolean } | null;
  /**
   * Its declared settings schema (`WorkSource.configSchema`, a JSON Schema
   * subset with UI hints; plugin/index.ts `SourceConfigSchema`), when it has one.
   */
  configSchema?: Record<string, unknown>;
  /** Where that block lives in the package entry's `config`: all of it, or `config[<id>]`. */
  configScope: "package" | "source";
  /** Its current settings block (secrets replaced by `REDACTED_SETTING`). */
  options: Record<string, unknown>;
  /** Paths of the settings shown as `REDACTED_SETTING`. */
  redacted: string[];
  /** Env-var references in its settings, by name, and whether each is set. */
  envVars: SourceEnvVarRef[];
  /** Can `PUT /api/sources/:id/config` save it (a plugin source whose package entry is in config.json)? */
  configurable: boolean;
  /** Can `POST /api/sources/:id/preview` run it (it has `preview` or `sync`)? */
  previewable: boolean;
  /**
   * Why it isn't working: its last `init` failed (startup, or a re-init after
   * a Save), or — when init is fine — a persona problem: a triage-mode source
   * with no triage persona (or one that doesn't resolve), which doesn't sync
   * until one is set, or a work-mode source with triage-mode items waiting for
   * one (docs/DESIGN.md "Work Source personas"). Absent when fine.
   */
  initError?: string;
  /** The persona problem alone (also folded into `initError` when init is fine); absent when none. */
  personaError?: string;
  /**
   * The team's per-source persona setting for its work-mode items
   * (`sourcePersonas.<id>.persona`), or null. Set with `PUT /api/sources/:id/persona`.
   */
  persona: string | null;
  /** The source's declared `WorkSource.defaultPersona`, or null. */
  defaultPersona: string | null;
  /** The team's per-source triage persona (`sourcePersonas.<id>.triagePersona`), or null. */
  triagePersona: string | null;
  /** The source's declared `WorkSource.triagePersona`, or null. */
  defaultTriagePersona: string | null;
  /** External sources: sync health — the last sync that ran, and any backoff. Null otherwise. */
  sync: {
    running: boolean;
    failures: number;
    /** Backing off until (epoch ms); null when not. */
    backoffUntil: number | null;
    last: { at: number; ok: boolean; error?: string; mirrored: number; enqueued: number; archived: number; held: number } | null;
  } | null;
  /** External sources: how many active (non-archived) mirrored defs it has. Null otherwise. */
  activeMirrors: number | null;
}

/** `GET /api/sources`: every registered source, and each plugin package's load status. */
export interface SourcesResponse {
  sources: SourceView[];
  plugins: PluginLoadStatus[];
}

/** `POST /api/sources/:id/preview` body, and `PUT /api/sources/:id/config` body: the settings block. */
export interface SourceOptionsRequest {
  options: Record<string, unknown>;
}

/** One item a preview reports (`SourcePreviewResponse.items`). */
export interface SourcePreviewItem { externalId: string; revision: string; title: string; goal: string; url?: string; directory?: string; mode?: "work" | "triage" }

/**
 * `POST /api/sources/:id/preview`: what a sync with the draft settings would
 * report — nothing mirrored or enqueued. `fieldErrors` with a 400.
 */
export interface SourcePreviewResponse {
  success: boolean;
  error?: string;
  fieldErrors?: SourceFieldError[];
  /** Which hook answered: the source's own `preview`, or its `sync` on a no-side-effects ctx. */
  via?: "preview" | "sync";
  items?: SourcePreviewItem[];
  warnings?: string[];
  note?: string;
}

/**
 * `PUT /api/sources/:id/config`: saved to config.json, then re-initialized.
 * `success` with `reinit.ok: false` = saved, but its `init` failed (the
 * source is marked errored). `reinit` lists every source of the package
 * (they share its `config`).
 */
export interface SourceConfigResponse {
  success: boolean;
  error?: string;
  fieldErrors?: SourceFieldError[];
  reinit?: Array<{ id: string; ok: boolean; error?: string }>;
  source?: SourceView;
}

/**
 * `PUT /api/sources/:id/persona`: the team's persona settings for a source
 * (config.json `sourcePersonas.<id>`). Absent keeps a field; null or "" clears
 * it; an id must resolve (400). Never re-initializes the source.
 */
export interface SourcePersonaRequest {
  persona?: string | null;
  triagePersona?: string | null;
}

/** `PUT /api/sources/:id/persona`. */
export interface SourcePersonaResponse {
  success: boolean;
  error?: string;
  source?: SourceView;
}

/** `PUT /api/work-defs/:id/persona`: a person's persona override on a mirror (null clears it). */
export interface MirrorPersonaRequest {
  persona: string | null;
}

/** One row of `GET /api/sources/:id/defs`: a mirrored def and how its runs went. */
export interface MirroredDefRow {
  id: string;
  title: string;
  externalId: string;
  url?: string;
  revision?: string;
  status: "active" | "archived";
  /** State of its newest WorkItem (any state, CANCELED included), or null if never run. */
  latestState: string | null;
  /** WorkItems created, CANCELED excluded (as `executionCount`). */
  runCount: number;
  lastRunAt: string | null;
  /** "triage" for an item in triage mode (MirrorView.mode). */
  mode: "work" | "triage";
  /** Triage-mode items only: the latest analysis's badge, as on a note (TriageBadge; "none" once decided). */
  triageBadge?: TriageBadge;
}

// --- Thoughts (the notes canvas) ---

// GET /api/thoughts?status= — the notes and every group (groups aren't filtered by status).
export interface ThoughtsResponse { thoughts: Thought[]; groups: ThoughtGroup[] }

// --- Auto triage (docs/DESIGN.md "Auto Triage: a Note Is a Parent") ---

/** The thread a triage subject's page shows: analyses and decisions, proposals folded with what was decided. */
export interface TriageThreadView {
  entries: ThreadEntry[];
  proposals: TriageProposalState[];
  /** The proposals still undecided. */
  pending: TriageProposalState[];
  badge: TriageBadge;
  latestOutcome: TriageOutcome | null;
}

/** `GET /api/thoughts/:id/triage`: a note's triage page. */
export interface ThoughtTriageResponse extends TriageThreadView {
  note: Thought;
  workDefId: string;
  /** Whether the note's triage WorkDef exists yet (it's created on first use). */
  triaged: boolean;
  /** Why the sweep would skip this note now; null = it's due. */
  skipReason: TriageSkipReason | null;
}

/** `GET /api/work-defs/:id/triage`: any triage subject by WorkDef id (what a triage-mode mirror's page uses). */
export interface WorkDefTriageResponse extends TriageThreadView {
  workDefId: string;
  subject: "thought" | "mirror";
  /** `subject: "thought"` only. */
  thoughtId?: string;
  /** A mirror's provenance (absent for a note's triage WorkDef). */
  mirror?: MirrorView;
  /** The newest WorkItem's state (null = never run). */
  latestState: WorkItemState | null;
}

// GET /api/sources/:id/defs
export interface MirroredDefsResponse { source: ExternalSourceView; defs: MirroredDefRow[] }
export interface WorkDefsResponse { workDefs: WorkDefView[] }
// GET /api/work-defs/:id/comments — the thread, oldest first (an unknown id answers an empty list).
export interface WorkDefCommentsResponse { comments: Comment[] }
/** One file attached to a WorkDef (stored as `<epoch-ms>-<name>`). */
export interface AttachmentView { name: string; storedName: string; size: number; addedAt: number }
// GET /api/work-defs/:id/attachments
export interface AttachmentsResponse { attachments: AttachmentView[] }
export interface WorkDefResponse { workDef?: WorkDefView; success?: boolean; error?: string }
export interface SaveWorkDefRequest {
  title: string;
  /** Solitary (default) or Scheduled; Scheduled also creates a Schedule from `cron`. */
  type?: "Solitary" | "Scheduled";
  goal: string;
  acceptanceCriteria: string;
  additionalContext?: string;
  directory?: string;
  /** Optional persona id (Solitary/Scheduled only; every run of a schedule uses it). */
  persona?: string;
  /** Required when type === "Scheduled": the cron for the created Schedule. */
  cron?: string;
  /** When true (default) for Solitary, also enqueue a WorkItem immediately. Ignored when pending. */
  enqueue?: boolean;
  /** Save as pending: editable, never enqueued until `POST /api/work-defs/:id/activate`. */
  pending?: boolean;
  /** @deprecated Legacy alias for `pending`, accepted for one release. */
  draft?: boolean;
}
export interface UpdateWorkDefRequest {
  title?: string;
  goal?: string;
  acceptanceCriteria?: string;
  additionalContext?: string | null;
  directory?: string | null;
  /** Solitary/Scheduled only: the persona id (`null` clears it). Changeable after activating. */
  persona?: string | null;
  /** For a Scheduled WorkDef, update its parent Schedule's cron. */
  cron?: string | null;
}
export interface SaveWorkDefResponse { success: boolean; workDef?: WorkDefView; error?: string }
// POST /api/work-defs/:id/activate — end pending (409 if it isn't pending).
// `POST /api/work-defs/:id/publish` is a deprecated alias, kept for one release.
export interface ActivateWorkDefRequest {
  /** Solitary only: enqueue on activate (default true). Board/Scheduled follow their parent. */
  enqueue?: boolean;
}
export interface ActivateWorkDefResponse { success: boolean; workDef?: WorkDefView; workItemId?: string | null; error?: string }

// --- Task Templates (reusable molds for Solitary tasks; see docs/ARCHITECTURE.md) ---
export interface TemplateView {
  id: string;
  title: string;
  goal: string;
  acceptanceCriteria: string;
  additionalContext?: string;
  directory?: string;
}
export interface TemplatesResponse { templates: TemplateView[] }
export interface TemplateResponse { template?: TemplateView; success?: boolean; error?: string }
export interface SaveTemplateRequest {
  title: string;
  goal: string;
  acceptanceCriteria?: string;
  additionalContext?: string;
  directory?: string;
}
export interface UpdateTemplateRequest {
  title?: string;
  goal?: string;
  acceptanceCriteria?: string;
  additionalContext?: string | null;
  directory?: string | null;
}
export interface SaveTemplateResponse { success: boolean; template?: TemplateView; error?: string }

// --- Schedules (cron parents) ---
/** `pending` is the Schedule's reversible pending flag (docs/DESIGN.md "Pending schedules: reversible, no catch-up"). */
export interface ScheduleView { id: string; title?: string; cron: string; lastEnqueuedAt?: string; pending: boolean }
export interface SchedulesResponse { schedules: ScheduleView[] }
// GET /api/schedules/:id
export interface ScheduleResponse { schedule: ScheduleView }
// PUT /api/schedules/:id
export interface UpdateScheduleRequest { title?: string | null; cron?: string; pending?: boolean }
// POST /api/schedules/:id/pending, POST /api/schedules/:id/activate
export interface SetSchedulePendingResponse { success: boolean; schedule?: ScheduleView; error?: string }
// --- Leader Directives (the single daemon->leader work queue) ---

// `LeaderDirective` and `LeaderDirectivesResponse` (GET /api/leader/directives)
// are agent-facing: agent-protocol.ts.

// POST /api/leader/directives
export interface CreateLeaderDirectiveRequest { action: string; memberId?: string; params?: Record<string, unknown> }
// Reply: `CreateLeaderDirectiveResponse`, agent-protocol.ts.

// PUT /api/leader/directives/:id (and PUT /api/agents/:id/directives/:directiveId,
// where a `failed` status may carry the reason)
export interface UpdateLeaderDirectiveRequest { status: string; error?: string }

// --- Model switching (docs/DESIGN.md "Choosing a Model") ---

/** The latest `set-model` directive for an agent, as the UI reports it. */
export interface ModelChangeView {
  id: string;
  model: string | null;
  source: SetModelSource;
  reason?: string;
  status: "pending" | "done" | "failed" | "cancelled";
  /** Why it failed, when it did. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

// GET /api/agents/:id/model
export interface AgentModelResponse {
  /** False for a harness that can't switch models on request ("not supported by this harness"). */
  supported: boolean;
  /** What the harness reported it can use, or null when it never reported. */
  models: AvailableModel[] | null;
  /** The user's pin, or null. */
  pin: string | null;
  /** The model the session is running now (session stats), or null when unknown. */
  current: MemberSessionStats["model"];
  /** The latest set-model ask, or null. */
  lastChange: ModelChangeView | null;
}

// POST /api/agents/:id/model — pin a model (null clears the pin). 409 with
// `unsupported: true` for a harness that can't.
export interface SetAgentModelRequest { model: string | null; reason?: string }
export interface SetAgentModelResponse { success: boolean; directive?: LeaderDirective; error?: string; unsupported?: boolean }

// POST /api/agents/model — pin a model on every live teammate.
export interface SetTeamModelRequest { model: string | null; scope: "teammates"; reason?: string }
export interface SetTeamModelResponse {
  success: boolean;
  /** One set-model directive per teammate that can take it. */
  directives: Array<{ memberId: string; directiveId: string }>;
  /** Live teammates whose harness can't switch models. */
  unsupported: string[];
  error?: string;
}
// POST /api/agents/model/default — send every live unpinned agent the team
// default model (TeamConfig.defaultModel; daemon/default-model.ts).
export interface ApplyDefaultModelResponse {
  success: boolean;
  /** One set-model (source `default`) per agent sent one; `model` null = the default was cleared. */
  directives: Array<{ memberId: string; directiveId: string; model: string | null }>;
  /** Live agents left alone: a user pinned their model (or a pick of theirs is pending). */
  pinned: string[];
  /** Live agents whose harness can't switch models. */
  unsupported: string[];
  error?: string;
}
export interface UpdateLeaderDirectiveResponse { success: boolean; error?: string }

// --- Model failover (docs/DESIGN.md "Model Failover"; daemon/failover.ts) ---

/** One switch to the next chain entry. */
export interface FailoverTripView {
  at: string;
  /** The chain entry (model id or alias) that failed. */
  from: string;
  /** The chain entry switched to. */
  to: string;
  /** The error kind of the failure that tripped it. */
  kind: ModelErrorKind;
  /** How many failures, within the window, tripped it. */
  failures: number;
}

// GET /api/failover (and `failover` in GET /api/status)
export interface FailoverView {
  /** The policy is on (`TeamConfig.failover.enabled`). */
  enabled: boolean;
  /** A failover is in effect: the team runs `to` in place of the failed models. */
  active: boolean;
  /** The primary (chain[0]) while active, else null. */
  from: string | null;
  /** The chain entry in use while active, else null. */
  to: string | null;
  /** Every failed chain entry being substituted (chain[0 .. current-1]). */
  replaces: string[];
  /** When it first tripped (ISO), or null. */
  since: string | null;
  /** This failover's switches, oldest first. */
  trips: FailoverTripView[];
  /** When the next work item will be routed to the primary to probe it (ISO), or null. */
  nextProbeAt: string | null;
  /** The probe in flight, or null. */
  probe: { workItemId: string; memberId: string; startedAt: string } | null;
  /** The chain ran out: the last entry tripped too (normal retry handling continues). */
  exhausted: boolean;
  /** Recent failures counted toward the next trip (within the window). */
  recentFailures: number;
}

// POST /api/failover/end — end it now ("End failover now").
export interface EndFailoverResponse { success: boolean; failover: FailoverView; error?: string }

/**
 * One failover episode's Inbox note (daemon/failover-notes.ts): a line per
 * trip, escalation, exhaustion and end, newest last. A new line marks it unread.
 */
export interface FailoverNoteView {
  /** `failover-<ms when it first tripped>`. */
  id: string;
  startedAt: string;
  updatedAt: string;
  lines: Array<{ at: string; text: string }>;
  read: boolean;
  /** The episode is over (reverted or ended). */
  ended: boolean;
}

// GET /api/failover/notes[?read=false] — the Inbox's failover notes, newest first.
export interface FailoverNotesResponse { notes: FailoverNoteView[] }

// ─── Directory suggestions (docs/DESIGN.md "Favorite Directories") ───

// GET /api/directories — what every directory picker offers, in order.
export interface DirectoriesResponse {
  /** Favorites, in the user's order (team config `favoriteDirectories`). */
  favorites: string[];
  /** Recently used directories, most recent first, favorites excluded. */
  recent: string[];
}
// POST /api/directories/favorites  { directory }
export interface AddFavoriteDirectoryRequest { directory: string }
// PUT /api/directories/favorites   { directories } — replace (reorder) the list
export interface SetFavoriteDirectoriesRequest { directories: string[] }
// POST / PUT / DELETE /api/directories/favorites
export interface FavoriteDirectoriesResponse { success: boolean; favorites?: string[]; error?: string }

// ─── Onboarding (docs/DESIGN.md "First run: a checklist, not a tour") ───

/** The Welcome checklist's steps, in the order the card lists them. */
export const ONBOARDING_STEP_IDS = [
  "leaderOnline", "teammateOnline", "firstTaskCreated", "firstRunStarted",
  "firstRunReviewed", "assistantUsed", "thoughtCaptured",
] as const;
export type OnboardingStepId = typeof ONBOARDING_STEP_IDS[number];

/** One checklist step, derived from team state on every request (never stored). */
export interface OnboardingStep {
  id: OnboardingStepId;
  done: boolean;
  /** When it first became true (ISO), where the state records it; else absent. */
  at?: string;
}

/** The one-click sample task the card offers: prefill for the create form. */
export interface OnboardingSampleTask {
  title: string;
  goal: string;
  acceptanceCriteria: string;
  /** The leader's directory, or null when no leader is online (the card asks for one). */
  directory: string | null;
  /** The built-in teammate persona (`builtin:teammate`). */
  persona: string;
}

// GET /api/onboarding
export interface OnboardingResponse {
  /** Every step, in `ONBOARDING_STEP_IDS` order. */
  steps: OnboardingStep[];
  /** Every step is done. */
  complete: boolean;
  /**
   * Show the Welcome card: reopened, or none of dismissed / completed / a team
   * with history (`ONBOARDING_HISTORY_RUNS` finished runs).
   */
  visible: boolean;
  /** The team already has history, so it counts as onboarded. */
  hasHistory: boolean;
  /** Persisted (settings table): when the card was dismissed, reopened, first seen complete. */
  dismissedAt: string | null;
  reopenedAt: string | null;
  completedAt: string | null;
  /** The sample task to prefill, or null while Solitary tasks are switched off. */
  sampleTask: OnboardingSampleTask | null;
}

// POST /api/onboarding/sample-task — create and enqueue the sample (the card's Run).
// Every field is optional and defaults to `OnboardingSampleTask`'s.
export interface CreateSampleTaskRequest { title?: string; goal?: string; acceptanceCriteria?: string; directory?: string }
export interface CreateSampleTaskResponse { success: boolean; workDefId?: string; workItemId?: string | null; error?: string }
