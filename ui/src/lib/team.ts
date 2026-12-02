/**
 * lib/team.ts — Types and small helpers shared by the Team tab's pieces
 * (hooks/useTeamData, components/team/*): who's on the team, and how an agent
 * is classified and linked, what its status means, and how its context fill and
 * session cost read. (The work queue's types are lib/queue.ts.)
 */

import type { MemberSessionStats } from "@shared/types";
import type { AgentView } from "@shared/protocol";
import { stallStatusText } from "./stall.ts";

export type Role = "leader" | "teammate";

/** One agent as `GET /api/agents` lists it. */
export type Teammate = AgentView;

/** An agent's model, context fill and session cost (`Teammate.session`). */
export type TeammateSession = MemberSessionStats;

/**
 * How to restart the daemon, as the repo documents it (README "Plugins",
 * docs/guide/07-sources.md): stop and start it, or restart the installed service.
 */
export const DAEMON_RESTART_COMMAND = "mpt stop && mpt start --daemon";

/**
 * What fixes an agent's skew:
 *
 *  - `reload` — the agent is behind the daemon and its harness can reload its own
 *    extension in place (`reloadSupported`): the banner's Restart does it.
 *  - `restart-agent` — behind the daemon (or from before version reporting), and
 *    its harness can't reload itself: it has to be restarted by hand. Rolling its
 *    session wouldn't help — Pi keeps an extension's code across a new session.
 *  - `restart-daemon` — the agent is *newer* than the daemon: the daemon is the
 *    stale side (an install or `mpt setup` the running daemon predates), and only
 *    restarting it clears the skew. Restarting the agent would change nothing.
 */
export type SkewFix = "reload" | "restart-agent" | "restart-daemon";

/** An agent's skew: why, in a sentence for its row and the banner, and what fixes it. */
export interface HarnessSkew {
  skewed: boolean;
  reason: string;
  fix: SkewFix;
}

/**
 * Compare two release versions (`0.41.0`, `v0.40.1`, `0.42.0-rc.1`) by their
 * numeric core; on an equal core a prerelease sorts before the release. Null
 * when either isn't a dotted number — the caller then can't tell the direction.
 */
export function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => {
    const [core, ...pre] = v.trim().replace(/^v/, "").split("-");
    const parts = core!.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
    return parts.some(Number.isNaN) ? null : { parts, pre: pre.length > 0 };
  };
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.parts.length, pb.parts.length); i++) {
    const d = (pa.parts[i] ?? 0) - (pb.parts[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1;
  return 0;
}

/**
 * Is this agent's harness out of step with the daemon — and which side is stale?
 *
 * Deliberately only about *build* version, and only for agents that are online:
 * the protocol version is already enforced at registration (an unservable one is
 * refused), so what's left to surface is the silent case — an agent still running
 * an older extension, which keeps working while streaming no transcript and
 * recording no usage (docs/DESIGN.md "One Protocol, One Version").
 *
 * The direction decides the fix (`SkewFix`): an agent behind the daemon needs
 * restarting; one *ahead* of it means the daemon is out of date, and restarting
 * the agent can never clear that. A version that doesn't parse is read as
 * "behind" — the old, agent-side advice.
 *
 * An agent that reported no version at all is also skewed: it predates the
 * handshake entirely, and has to be restarted by hand (it can't reload itself).
 */
export function harnessSkew(t: Teammate, daemonVersion: string | undefined): HarnessSkew | null {
  if (t.status === "offline" || !daemonVersion) return null;
  if (t.protocolVersion === undefined) {
    return { skewed: true, fix: "restart-agent", reason: `${t.name} runs an extension from before version reporting — restart it.` };
  }
  if (t.harnessVersion && t.harnessVersion !== daemonVersion) {
    if ((compareVersions(t.harnessVersion, daemonVersion) ?? -1) > 0) {
      return {
        skewed: true,
        fix: "restart-daemon",
        reason: `${t.name} runs extension ${t.harnessVersion}, newer than the daemon (${daemonVersion}) — the daemon is out of date: restart it.`,
      };
    }
    return {
      skewed: true,
      fix: t.reloadSupported ? "reload" : "restart-agent",
      reason: `${t.name} runs extension ${t.harnessVersion}; the daemon is ${daemonVersion} — restart it.`,
    };
  }
  return null;
}

/** One skewed agent, with why and what fixes it (useTeamData's `skewed`). */
export interface SkewedAgent {
  teammate: Teammate;
  reason: string;
  fix: SkewFix;
}

/** What the Team tab's skew banner says and offers (`skewBanner`). */
export interface SkewBanner {
  /** The banner's heading. */
  title: string;
  /** The agents the Restart button reloads (empty: no button). */
  restartable: SkewedAgent[];
  /** The button's label, or null when there's no button. */
  restartLabel: string | null;
  /** How to restart the daemon, when some agent is ahead of it; else null. */
  daemonGuidance: string | null;
  /** How to restart agents the button can't, when there are any; else null. */
  manualGuidance: string | null;
}

/**
 * What the Team tab's skew banner says and offers, from the skewed agents.
 *
 * Only agents the banner's Restart can actually fix (`reload`) are counted on the
 * button — the rest get guidance instead: restart the daemon when it is the
 * stale side, or restart those agents by hand. Null with no skew.
 */
export function skewBanner(skewed: SkewedAgent[]): SkewBanner | null {
  if (skewed.length === 0) return null;
  const restartable = skewed.filter((s) => s.fix === "reload");
  const daemonStale = skewed.some((s) => s.fix === "restart-daemon");
  const manual = skewed.filter((s) => s.fix === "restart-agent");
  const allAhead = skewed.every((s) => s.fix === "restart-daemon");
  return {
    title: allAhead
      ? "The daemon is older than your agents' extension"
      : `${skewed.length === 1 ? "An agent is" : `${skewed.length} agents are`} out of step with the daemon`,
    restartable,
    restartLabel: restartable.length === 0
      ? null
      : `Restart ${restartLabelTarget(restartable, skewed.length)} (reloads the extension, keeping context)`,
    daemonGuidance: daemonStale
      ? `Restart the daemon to load the installed version: ${DAEMON_RESTART_COMMAND} (or restart the mpt service). Restarting the agents won't help.`
      : null,
    manualGuidance: manual.length === 0
      ? null
      : `${manual.length === 1 ? `${manual[0]!.teammate.name} can't` : `${manual.length} of them can't`} reload in place — restart by hand: in a Pi agent's window type /reload, or quit the agent and start it again.`,
  };
}

/** Who the Restart button names: "it" (the only skewed agent), the one agent, "all N", or "the N behind the daemon". */
function restartLabelTarget(restartable: SkewedAgent[], skewedCount: number): string {
  if (restartable.length === 1) return skewedCount === 1 ? "it" : restartable[0]!.teammate.name;
  return restartable.length === skewedCount ? `all ${restartable.length}` : `the ${restartable.length} behind the daemon`;
}

/**
 * The phone's one-paragraph skew notice: the banner's title and guidance, with
 * the Restart button pointed at the desktop (the phone carries no actions).
 */
export function mobileSkewText(banner: SkewBanner): string {
  const parts = [banner.title + "."];
  if (banner.daemonGuidance) parts.push(banner.daemonGuidance);
  if (banner.restartable.length > 0) parts.push("Restart the agents behind it from the desktop Team tab.");
  if (banner.manualGuidance) parts.push(banner.manualGuidance);
  return parts.join(" ");
}

/** What the banner's Restart reports after a click (`restartSkewed`'s result), in a line. */
export function restartResultText(result: { asked: number; errors: string[] }): string {
  if (result.errors.length > 0) {
    const ok = result.asked > 0 ? `Asked ${result.asked} to restart; ` : "";
    return `${ok}couldn't restart ${result.errors.length}: ${result.errors[0]}`;
  }
  return `Restarting ${result.asked}… each reloads once idle, and the banner clears when it re-registers.`;
}

/** A pending spawn request the leader hasn't realized/acked yet. */
export interface SpawnRequest {
  id: string;
  name: string | null;
  cwd: string | null;
  createdAt: string;
}

/**
 * A spawn the daemon tried and could not complete.
 *
 * Failures used to be the leader's to report. Since the daemon realizes spawns
 * (P3-1) they are its own, and an unreported one looks exactly like a team that
 * never grew — so they get a row of their own with the reason.
 */
export interface FailedSpawn {
  id: string;
  name: string | null;
  cwd: string | null;
  error: string | null;
  at: string;
}

/**
 * What a status means, in words — the status icon's tooltip and label.
 * Status is shown by the icon's *shape*, never by color (docs/DESIGN.md
 * "Teammate Status: Shape, not Color").
 */
export function statusLabel(status: string): string {
  switch (status) {
    case "pairing": return "Pairing with you";
    case "working": return "Working";
    case "idle": return "Waiting for work";
    default: return "Lost contact";
  }
}

/**
 * What an agent's status icon says, in words: `statusLabel`, except while it is
 * stalled (docs/DESIGN.md "Stalled Teammates") — then "Stalled 13h — bash:
 * node --test …" (lib/stall.ts). The Team tab row's status tooltip, and the
 * first word of its summary.
 */
export function statusText(t: Pick<Teammate, "status" | "stalled">, now: number = Date.now()): string {
  return t.stalled ? stallStatusText(t.stalled, now) : statusLabel(t.status);
}

/** Compact token count: 950, 12.3k, 84k, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/**
 * How full the context window is, as a short label plus a precise tooltip.
 * The percentage when known (it's what decides "time for a fresh session"),
 * else the raw tokens; `null` when there's nothing to show. Just after a
 * compaction Pi doesn't know yet — that reads "?" rather than a fake 0%.
 */
export function formatContext(s: TeammateSession | null | undefined): { label: string; title: string } | null {
  if (!s) return null;
  const tokens = s.contextTokens, window = s.contextWindow;
  const of = window ? ` of ${window.toLocaleString("en-US")}` : "";
  if (s.contextPercent !== null) {
    const pct = s.contextPercent < 1 && s.contextPercent > 0 ? "<1" : String(Math.round(s.contextPercent));
    const detail = tokens !== null ? `${tokens.toLocaleString("en-US")}${of} tokens` : `${pct}%${of}`;
    return { label: `${pct}%`, title: `Context: ${detail} (${pct}%)` };
  }
  if (tokens !== null) return { label: formatTokens(tokens), title: `Context: ${tokens.toLocaleString("en-US")}${of} tokens` };
  if (window) return { label: "?", title: `Context: unknown until the next reply (window ${window.toLocaleString("en-US")} tokens)` };
  return null;
}

/** A model's tooltip: `provider/id` (just the id without a provider). */
export function modelTitle(m: { id: string; provider: string }): string {
  return `Model: ${m.provider ? `${m.provider}/` : ""}${m.id}`;
}

/**
 * Everything a teammate's row or avatar shows, in words, for its accessible
 * name and tooltip: "Worker-1 · Working · Claude Sonnet · ⚙️ Fix the build · as
 * Reviewer · 42% context · $1.25" (a stalled one: "Stalled 13h — bash: …"
 * in place of "Working"). The status always comes first as text —
 * the icon's shape only reinforces it (docs/DESIGN.md "Teammate Status:
 * Shape, not Color").
 */
export function teammateSummary(t: Teammate): string {
  const parts = [t.name, statusText(t)];
  if (t.session?.model) parts.push(t.session.model.name);
  if (t.currentWork) parts.push(`⚙️ ${t.currentWork}`);
  if (t.persona) parts.push(`as ${t.persona.title}`);
  const ctx = formatContext(t.session);
  if (ctx) parts.push(`${ctx.label} context`);
  if (t.session) parts.push(formatCost(t.session.costUsd));
  return parts.join(" · ");
}

/** Session cost: $0.00, <$0.01, $1.25, $12.40. */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/**
 * Classify an agent by name convention. There is no "assistant" role any more:
 * the leader is the agent you chat with (see DESIGN.md "One agent to talk to").
 */
export function roleOf(t: Pick<Teammate, "name">): Role {
  return t.name.toLowerCase().includes("leader") ? "leader" : "teammate";
}

/** Teammates (not the leader) open their live view in the center. */
export function viewPath(t: Teammate): string | null {
  return roleOf(t) === "teammate" ? `/teammates/${encodeURIComponent(t.id)}` : null;
}

/** Last path segment, for compact directory badges. */
export function dirName(dir: string | null | undefined): string | null {
  return dir ? dir.split("/").filter(Boolean).pop() ?? null : null;
}
