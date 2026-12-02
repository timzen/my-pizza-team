/**
 * TeamPanel — The dock's **Team** tab: the connected agents and the live queue.
 *
 * What used to be the right-hand TeammateSidebar, now a tab beside the
 * assistant in the left SideDock (DESIGN.md "The Shell: a Dock and a Center"):
 *
 *  - a team-wide model failover, while one is in effect (FailoverBanner): one
 *    line — from → to, since when, why — linking to Config → Models, and End now.
 *  - version skew, while any agent's extension differs from the daemon's build
 *    (SkewNotice): why, and the fix that can clear it — Restart for agents
 *    behind the daemon that can reload in place, how to restart the daemon when
 *    it is the stale side, how to restart the rest by hand.
 *  - unmanaged windows — tabs in the team's terminal container that no
 *    teammate, leader or starting spawn accounts for (UnmanagedWindows); shown
 *    only when there are any, each with a Close button.
 *  - the teammates — the teammates (not the leader: it's the Assistant tab), each
 *    with status, current work, and working directory. Teammates open their live
 *    view in the center (`/teammates/:id`) and stay highlighted while it's
 *    there. Pending spawn requests and offline agents are listed too.
 *
 * The work queue isn't here: it's the dock's summary strip (under both tabs)
 * and the Queue tab on the home page.
 *
 * Presentational over `useTeamData` (owned by the dock, so badges stay live on
 * the other tab). The team-size and spawn buttons live in the dock's tab row
 * (right side, while this tab is active), and their dialogs are the dock's too,
 * so the rail can open them.
 *
 * With nobody online (and no spawn on its way) it shows TeamEmpty: what a
 * teammate is, who the leader is, Spawn a teammate (when a spawn would
 * happen), and how to start the leader. Offline teammates are still listed
 * under it.
 */

import { useState } from "react";
import { useMatch } from "react-router-dom";
import type { TeamData } from "@/hooks/useTeamData";
import { restartResultText, skewBanner } from "@/lib/team";
import { useAnnounce } from "@/hooks/useAnnounce";
import { FailedSpawnRow, SpawnRequestRow, TeammateRow } from "./TeamParts";
import { TeamEmpty } from "./TeamEmpty";
import { UnmanagedWindows } from "./UnmanagedWindows";
import { FailoverBanner } from "./FailoverBanner";

export function TeamPanel({ team, onSpawn }: { team: TeamData; onSpawn: () => void }) {
  // Which teammate's view (if any) is in the center.
  const viewingId = useMatch("/teammates/:id")?.params.id ?? null;
  const { online, offline, pendingSpawns, failedSpawns, skewed } = team;
  const skewReasonFor = (id: string) => skewed.find((s) => s.teammate.id === id)?.reason;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        <FailoverBanner />
        {/*
          Version skew (P1b-4): until it's fixed these agents keep working while
          quietly skipping whatever the newer protocol added — the silent failure
          docs/DESIGN.md "One Protocol, One Version" describes.
        */}
        <SkewNotice team={team} />

        {failedSpawns.length > 0 && (
          <div className="pb-1">
            <p className="px-1 pb-1 text-xs font-medium uppercase tracking-wide text-destructive">
              Failed spawns ({failedSpawns.length})
            </p>
            {failedSpawns.map((f) => <FailedSpawnRow key={f.id} failure={f} onDismiss={team.cancelSpawn} />)}
          </div>
        )}

        {pendingSpawns.length > 0 && (
          <div className="pb-1">
            <p className="px-1 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Pending spawns ({pendingSpawns.length})
            </p>
            {pendingSpawns.map((s) => (
              <SpawnRequestRow key={s.id} request={s} onCancel={team.cancelSpawn} />
            ))}
          </div>
        )}

        {team.loaded && online.length === 0 && pendingSpawns.length === 0 && (
          <TeamEmpty leaderPresent={!!team.pool?.leaderPresent} onSpawn={onSpawn} />
        )}

        {online.map((t) => (
          <TeammateRow key={t.id} teammate={t} selected={t.id === viewingId} onDismiss={team.dismiss} onReset={team.reset} skewReason={skewReasonFor(t.id)} />
        ))}

        {/* Windows in the team's terminal no teammate accounts for: shown, closed only on request. */}
        <UnmanagedWindows windows={team.unmanagedWindows} onClose={team.closeUnmanagedWindow} />

        {offline.length > 0 && (
          <div className="pt-2">
            <p className="px-1 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Offline</p>
            {offline.map((t) => (
              <TeammateRow key={t.id} teammate={t} selected={t.id === viewingId} onDismiss={team.dismiss} />
            ))}
          </div>
        )}

      </div>
    </div>
  );
}

/**
 * The version-skew banner: which agents are out of step, and the fix that can
 * actually clear it (lib/team.ts `skewBanner`). Agents behind the daemon whose
 * harness can reload in place get the Restart button — it acts on those agents
 * only, never a healthy one, and shows its pending state and result, then
 * refetches. When the daemon is the stale side (an agent ahead of it) the banner
 * says to restart the daemon instead: restarting agents can't help there. Agents
 * that can't reload themselves get how to restart them by hand.
 */
function SkewNotice({ team }: { team: TeamData }) {
  const [restarting, setRestarting] = useState(false);
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(null);
  const announce = useAnnounce();
  const banner = skewBanner(team.skewed);
  if (!banner) return null;

  const restart = async () => {
    if (restarting) return;
    setRestarting(true);
    setResult(null);
    try {
      const res = await team.restartSkewed();
      const text = restartResultText(res);
      setResult({ text, error: res.errors.length > 0 });
      announce(text);
    } catch (e) {
      setResult({ text: `Couldn't restart: ${(e as Error).message}`, error: true });
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
      <p className="font-medium text-amber-700 dark:text-amber-400">{banner.title}</p>
      <ul className="mt-1 space-y-0.5 text-muted-foreground">
        {team.skewed.map((s) => <li key={s.teammate.id}>{s.reason}</li>)}
      </ul>
      {banner.daemonGuidance && <p className="mt-1.5 text-amber-800 dark:text-amber-300">{banner.daemonGuidance}</p>}
      {banner.manualGuidance && <p className="mt-1.5 text-muted-foreground">{banner.manualGuidance}</p>}
      {/*
        Restarting one row at a time is the kind of chore people skip — so the
        banner carries the action, for the agents it can fix.
      */}
      {banner.restartLabel && (
        <button
          onClick={() => void restart()}
          disabled={restarting}
          aria-busy={restarting}
          className="mt-1.5 text-[11px] font-medium text-amber-700 underline hover:no-underline disabled:cursor-wait disabled:opacity-60 dark:text-amber-400"
        >
          {restarting ? "Restarting…" : banner.restartLabel}
        </button>
      )}
      {result && (
        <p className={result.error ? "mt-1 text-destructive" : "mt-1 text-muted-foreground"}>{result.text}</p>
      )}
    </div>
  );
}
