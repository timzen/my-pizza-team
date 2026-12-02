/**
 * useTeamData — Everything the Team tab (and the dock's collapsed rail) shows:
 * connected agents, pending spawns, the live work queue, and the teammate pool,
 * plus the actions on them.
 *
 * Owned by the SideDock rather than the Team panel so the data (and the badges
 * derived from it — online count, "needs attention") stay live
 * while you're on the Assistant tab or the dock is collapsed.
 *
 * **Teammates only — the leader is left out.** The leader is the agent behind
 * the Assistant tab (its presence is the status dot there), so listing and
 * counting it on the Team tab too was double-booking one agent. It still
 * matters to the team indirectly: `poolBlocked` is "no leader to spawn" (or the
 * daemon can't spawn at all — the pool's `spawnBlocked`).
 */

import { useApi, apiDelete, apiPost } from "@/hooks/useApi";
import type { TeammatePool } from "@/components/TeamSizeDialog";
import type { UnmanagedWindow } from "@shared/types";
import { harnessSkew, roleOf, type FailedSpawn, type SkewedAgent, type SpawnRequest, type Teammate } from "@/lib/team";

export interface TeamData {
  /** Pool teammates (never the leader). */
  teammates: Teammate[];
  /** False until the first `/api/agents` poll has answered. */
  loaded: boolean;
  online: Teammate[];
  offline: Teammate[];
  pendingSpawns: SpawnRequest[];
  /** Spawns the daemon tried and couldn't complete, newest first. */
  failedSpawns: FailedSpawn[];
  pool: TeammatePool | null;
  /** A declared size nothing can realize yet (no leader to act on spawns). */
  poolBlocked: boolean;
  /** The team wants a human: a declared size it can't meet (at-risk work is the queue strip's job). */
  needsAttention: boolean;
  /** The daemon's build version, for comparing against each agent's harness. */
  daemonVersion?: string;
  /**
   * Agents whose extension differs from the daemon's build, each with what fixes
   * it (`SkewFix`): reload or restart the agent when it is behind, restart the
   * daemon when the agent is ahead. Until then they keep working while quietly
   * skipping anything the newer protocol added (docs/DESIGN.md "One Protocol,
   * One Version").
   */
  skewed: SkewedAgent[];
  dismiss: (id: string) => Promise<void>;
  reset: (t: Teammate) => Promise<void>;
  /**
   * Ask every agent the skew banner can fix (`fix: "reload"` — behind the daemon,
   * and its harness can reload in place) to reload its extension from disk.
   *
   * After `mpt upgrade` the extension on disk is new but running agents still hold
   * the old code, so the skew banner appears and nothing clears it on its own. This
   * is that remedy (P2-9). Rolling the session (Reset) is *not*: Pi keeps an
   * extension's module across a new session. Agents ahead of the daemon, or that
   * can't reload themselves, are never asked. Refetches the agents afterwards;
   * resolves to how many were asked and each failure's reason.
   */
  restartSkewed: () => Promise<{ asked: number; errors: string[] }>;
  cancelSpawn: (id: string) => Promise<void>;
  /**
   * Windows in the team's terminal container that aren't a registered teammate,
   * the leader, or a spawn starting up (the pool's `unmanagedWindows`). Shown,
   * never closed automatically.
   */
  unmanagedWindows: UnmanagedWindow[];
  /** Close one unmanaged window (a human's Close). Resolves to the daemon's error, or null when it closed. */
  closeUnmanagedWindow: (window: string) => Promise<string | null>;
  refetchPool: () => void;
  refetchSpawns: () => void;
}

export function useTeamData(): TeamData {
  const { data, refetch } = useApi<{ agents: Teammate[]; daemonVersion?: string }>("/api/agents", [], { pollInterval: 10_000 });
  const { data: spawnData, refetch: refetchSpawns } = useApi<{ requests: SpawnRequest[]; failed: FailedSpawn[] }>("/api/spawn-requests", [], { pollInterval: 10_000 });
  const { data: pool, refetch: refetchPool } = useApi<TeammatePool>("/api/teammate-pool", [], { pollInterval: 10_000 });

  const teammates = (data?.agents || []).filter((a) => roleOf(a) === "teammate");
  // The pool queues nothing while either holds, so the team stays short until someone looks.
  const poolBlocked = !!pool && pool.minTeammates > 0 && (!pool.leaderPresent || !!pool.spawnBlocked);

  // Skew covers *every* agent including the leader: the leader answers the chat,
  // so a stale leader is the most user-visible kind of drift.
  const skewed = (data?.agents || [])
    .map((t): SkewedAgent | null => {
      const skew = harnessSkew(t, data?.daemonVersion);
      return skew ? { teammate: t, reason: skew.reason, fix: skew.fix } : null;
    })
    .filter((x): x is SkewedAgent => x !== null);

  return {
    teammates,
    loaded: data !== null,
    online: teammates.filter((a) => a.status !== "offline"),
    offline: teammates.filter((a) => a.status === "offline"),
    pendingSpawns: spawnData?.requests || [],
    failedSpawns: spawnData?.failed || [],
    pool,
    poolBlocked,
    // A failed spawn wants a human as much as an unmet size does: the team is short
    // and will stay short until someone looks.
    needsAttention: poolBlocked || (spawnData?.failed?.length ?? 0) > 0,
    daemonVersion: data?.daemonVersion,
    skewed,

    // `?dismiss=true` tombstones the id so the agent actually shuts down (a plain
    // DELETE would just remove it, and the agent would re-register on its next
    // heartbeat, treating it like a daemon restart).
    dismiss: async (id) => {
      await apiDelete(`/api/agents/${encodeURIComponent(id)}?dismiss=true`);
      refetch();
    },
    // Reset a teammate's session (clears its context window): a `new-session` ask
    // the teammate realizes itself (docs/DESIGN.md "Leader Directives").
    reset: async (t) => {
      await resetSession(t.id);
    },
    // Only the skewed ones a reload fixes: a healthy agent is never touched, and
    // one ahead of the daemon (or unable to reload) wouldn't be helped.
    restartSkewed: async () => {
      let asked = 0;
      const errors: string[] = [];
      for (const { teammate } of skewed.filter((s) => s.fix === "reload")) {
        try {
          const res = await apiPost<{ success?: boolean; error?: string }>(
            `/api/agents/${encodeURIComponent(teammate.id)}/directives`, { action: "reload-extension" }, // RELOAD_EXTENSION_ACTION
          );
          if (res.success) asked++;
          else errors.push(`${teammate.name}: ${res.error ?? "the daemon refused"}`);
        } catch (e) {
          errors.push(`${teammate.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      refetch();
      return { asked, errors };
    },
    cancelSpawn: async (id) => {
      await apiDelete(`/api/spawn-requests/${encodeURIComponent(id)}`);
      refetchSpawns();
    },
    unmanagedWindows: pool?.unmanagedWindows ?? [],
    closeUnmanagedWindow: async (window) => {
      const res = await apiPost<{ success: boolean; error?: string }>("/api/unmanaged-windows/close", { window });
      refetchPool();
      return res.success ? null : (res.error ?? "Couldn't close the window");
    },
    refetchPool,
    refetchSpawns,
  };
}

/**
 * Ask an agent for a fresh session. It goes to the agent itself; the daemon
 * decides whether that agent can take it or (an older one) needs the leader's help.
 */
async function resetSession(id: string): Promise<void> {
  await apiPost(`/api/agents/${encodeURIComponent(id)}/directives`, { action: "new-session" });
}
