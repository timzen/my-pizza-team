/**
 * tests/harness-skew.test.ts — What the UI treats as version skew
 * (ui/src/lib/team.ts `harnessSkew`).
 *
 * The rule has to draw two lines carefully:
 *
 *   - Only *build* version, never protocol. An unservable protocol is already
 *     refused at registration (tests/handshake.test.ts), so what's left to
 *     surface is the silent case: an agent still on an older extension that keeps
 *     working while streaming no transcript and recording no usage
 *     (docs/DESIGN.md "One Protocol, One Version").
 *   - Only *online* agents. Flagging every offline row would make the warning
 *     ambient, and an ambient warning is one people stop reading — the same
 *     reason P1b-3 refuses to gate on build version.
 *
 * And it tells the two directions apart: an agent behind the daemon is fixed by
 * restarting (reloading) it; one *ahead* of the daemon means the daemon is the
 * stale side, and the banner must say so rather than offer a Restart that can't
 * help. Then the banner itself (`skewBanner`, `mobileSkewText`,
 * `restartResultText`) and, since the fast suite has no DOM, source checks of
 * the Restart button's states and the remedy acting only on agents it can fix.
 * The daemon's `reload-extension` route: tests/agents-reload.test.ts.
 */

import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { assert, assertEquals, assertStringIncludes } from "./_assert.ts";
import {
  compareVersions, DAEMON_RESTART_COMMAND, harnessSkew, mobileSkewText, restartResultText, skewBanner,
  type SkewedAgent, type Teammate,
} from "../ui/src/lib/team.ts";

const agent = (over: Partial<Teammate> = {}): Teammate => ({
  id: "a1",
  name: "swift-ripley",
  status: "idle",
  currentWork: null,
  lastHeartbeat: Date.now(),
  protocolVersion: 1,
  harness: "pi",
  harnessVersion: "0.17.2",
  session: null,
  workItemId: null,
  persona: null,
  ...over,
});

test("an agent on the daemon's version is not skewed", () => {
  assertEquals(harnessSkew(agent(), "0.17.2"), null);
});

test("an older extension is skewed, and the message names the fix", () => {
  const skew = harnessSkew(agent({ harnessVersion: "0.16.0" }), "0.17.2");
  assertEquals(skew?.skewed, true);
  assertEquals(
    skew?.reason,
    "swift-ripley runs extension 0.16.0; the daemon is 0.17.2 — restart it.",
  );
  // A harness that can't reload itself has to be restarted by hand…
  assertEquals(skew?.fix, "restart-agent");
  // …one that can is the banner's Restart to fix, with the same reason.
  const reloadable = harnessSkew(agent({ harnessVersion: "0.16.0", reloadSupported: true }), "0.17.2");
  assertEquals(reloadable?.fix, "reload");
  assertEquals(reloadable?.reason, skew?.reason);
});

test("a newer extension means the daemon is out of date — restarting the agent can't fix it", () => {
  // The reported case: agents on 0.41.0, the daemon still on 0.40.1.
  const skew = harnessSkew(agent({ harnessVersion: "0.41.0", reloadSupported: true }), "0.40.1");
  assertEquals(skew?.skewed, true);
  assertEquals(skew?.fix, "restart-daemon", "even an agent that could reload is no help");
  assertEquals(skew?.reason, "swift-ripley runs extension 0.41.0, newer than the daemon (0.40.1) — the daemon is out of date: restart it.");
});

test("the direction is a semver comparison, not a string one", () => {
  assertEquals(harnessSkew(agent({ harnessVersion: "0.10.0" }), "0.9.5")?.fix, "restart-daemon", "0.10 > 0.9");
  assertEquals(harnessSkew(agent({ harnessVersion: "0.9.5" }), "0.10.0")?.fix, "restart-agent");
  assertEquals(harnessSkew(agent({ harnessVersion: "0.41.0-rc.1" }), "0.41.0")?.fix, "restart-agent", "a prerelease is behind its release");
  assertEquals(harnessSkew(agent({ harnessVersion: "0.41.0" }), "0.41.0-rc.1")?.fix, "restart-daemon");
  // Unparseable: the old advice (restart the agent), never a guess that blames the daemon.
  assertEquals(harnessSkew(agent({ harnessVersion: "dev" }), "0.41.0")?.fix, "restart-agent");
  assertEquals(compareVersions("v1.2.3", "1.2.3"), 0);
  assertEquals(compareVersions("1.2", "1.2.0"), 0);
  assertEquals(compareVersions("1.2.4", "1.2.3"), 1);
  assertEquals(compareVersions("1.x", "1.2.3"), null);
});

test("a pre-handshake agent is skewed — it predates version reporting", () => {
  const skew = harnessSkew(agent({ protocolVersion: undefined, harnessVersion: undefined }), "0.17.2");
  assertEquals(skew?.skewed, true);
  assertEquals(skew?.reason.includes("before version reporting"), true);
  assertEquals(skew?.fix, "restart-agent", "it predates any in-place reload");
});

test("offline agents are never flagged", () => {
  // Restarting is the fix for skew, and an offline agent is already stopped.
  assertEquals(harnessSkew(agent({ status: "offline", harnessVersion: "0.16.0" }), "0.17.2"), null);
  assertEquals(harnessSkew(agent({ status: "offline", protocolVersion: undefined }), "0.17.2"), null);
});

test("nothing is flagged before the daemon's version is known", () => {
  // The first poll can resolve without it; a banner that flickers on load is
  // worse than one that appears a second late.
  assertEquals(harnessSkew(agent({ harnessVersion: "0.16.0" }), undefined), null);
});

test("a reported protocol version alone is enough to clear an agent", () => {
  // A Tier 0 harness may not report a build version at all. It handshook, so it
  // is not pre-handshake, and there is nothing to compare — don't cry wolf.
  const skew = harnessSkew(agent({ harness: "claude", harnessVersion: undefined }), "0.17.2");
  assertEquals(skew, null);
});

// ─── The remedy (P2-9) ───────────────────────────────────────────────

test("only skewed agents are selected for a restart", () => {
  // Resetting a healthy agent would throw away its context window for nothing, so
  // the restart-all affordance must act on the skewed set and not "everyone".
  const daemonVersion = "0.17.2";
  const team = [
    agent({ id: "a", name: "current", harnessVersion: "0.17.2" }),
    agent({ id: "b", name: "behind", harnessVersion: "0.16.0" }),
    agent({ id: "c", name: "pre-handshake", protocolVersion: undefined, harnessVersion: undefined }),
    agent({ id: "d", name: "offline-and-behind", status: "offline", harnessVersion: "0.16.0" }),
  ];

  const selected = team.filter((t) => harnessSkew(t, daemonVersion)?.skewed).map((t) => t.id);
  assertEquals(selected, ["b", "c"], "current and offline agents must be left alone");
});

// ─── The banner: the fix that can clear it ─────────────────────────────

const skewedOf = (team: Teammate[], daemonVersion: string): SkewedAgent[] =>
  team.flatMap((t) => {
    const s = harnessSkew(t, daemonVersion);
    return s ? [{ teammate: t, reason: s.reason, fix: s.fix }] : [];
  });

test("banner: every agent ahead of the daemon → restart the daemon, and no Restart button", () => {
  const banner = skewBanner(skewedOf([
    agent({ id: "a", name: "lead", harnessVersion: "0.41.0", reloadSupported: true }),
    agent({ id: "b", name: "ripley", harnessVersion: "0.41.0", reloadSupported: true }),
  ], "0.40.1"))!;
  assertEquals(banner.title, "The daemon is older than your agents' extension");
  assertEquals(banner.restartable, []);
  assertEquals(banner.restartLabel, null, "a per-agent Restart can't help");
  assertStringIncludes(banner.daemonGuidance ?? "", DAEMON_RESTART_COMMAND);
  assertStringIncludes(banner.daemonGuidance ?? "", "Restarting the agents won't help");
  assertEquals(banner.manualGuidance, null);
  assertStringIncludes(mobileSkewText(banner), DAEMON_RESTART_COMMAND);
  assert(!mobileSkewText(banner).includes("desktop Team tab"), "nothing to do on the desktop");
});

test("banner: agents behind the daemon that can reload get the button, counting only them", () => {
  const one = skewBanner(skewedOf([agent({ harnessVersion: "0.40.1", reloadSupported: true })], "0.41.0"))!;
  assertEquals(one.title, "An agent is out of step with the daemon");
  assertEquals(one.restartLabel, "Restart it (reloads the extension, keeping context)");
  assertEquals([one.daemonGuidance, one.manualGuidance], [null, null]);

  const team = [
    agent({ id: "a", name: "current", harnessVersion: "0.41.0", reloadSupported: true }),
    agent({ id: "b", name: "behind-1", harnessVersion: "0.40.1", reloadSupported: true }),
    agent({ id: "c", name: "behind-2", harnessVersion: "0.40.0", reloadSupported: true }),
    agent({ id: "d", name: "old-harness", harnessVersion: "0.40.1" }),
    agent({ id: "e", name: "ahead", harnessVersion: "0.42.0" }),
  ];
  const mixed = skewBanner(skewedOf(team, "0.41.0"))!;
  assertEquals(mixed.title, "4 agents are out of step with the daemon");
  assertEquals(mixed.restartable.map((s) => s.teammate.id), ["b", "c"], "only the agents a reload fixes");
  assertEquals(mixed.restartLabel, "Restart the 2 behind the daemon (reloads the extension, keeping context)");
  assert(mixed.daemonGuidance !== null, "one agent is ahead: the daemon needs a restart too");
  assertEquals(mixed.manualGuidance, "old-harness can't reload in place — restart by hand: in a Pi agent's window type /reload, or quit the agent and start it again.");
  assertStringIncludes(mobileSkewText(mixed), "from the desktop Team tab");

  const all = skewBanner(skewedOf(team.slice(1, 3), "0.41.0"))!;
  assertEquals(all.restartLabel, "Restart all 2 (reloads the extension, keeping context)");
  const single = skewBanner(skewedOf(team.slice(1, 2).concat(team.slice(3, 4)), "0.41.0"))!;
  assertEquals(single.restartLabel, "Restart behind-1 (reloads the extension, keeping context)");
  assertEquals(skewBanner([]), null);
});

test("banner: agents behind that can't reload themselves get manual guidance, not a button", () => {
  const banner = skewBanner(skewedOf([
    agent({ id: "a", harnessVersion: "0.40.1" }),
    agent({ id: "b", name: "pre", protocolVersion: undefined, harnessVersion: undefined }),
  ], "0.41.0"))!;
  assertEquals(banner.restartLabel, null);
  assertEquals(banner.daemonGuidance, null);
  assertStringIncludes(banner.manualGuidance ?? "", "2 of them can't reload in place");
});

test("the Restart result: how many were asked, or why it failed", () => {
  assertEquals(restartResultText({ asked: 2, errors: [] }), "Restarting 2… each reloads once idle, and the banner clears when it re-registers.");
  assertEquals(restartResultText({ asked: 1, errors: ["b: offline"] }), "Asked 1 to restart; couldn't restart 1: b: offline");
  assertEquals(restartResultText({ asked: 0, errors: ["b: offline", "c: gone"] }), "couldn't restart 2: b: offline");
});

const uiSrc = (rel: string) => fs.readFileSync(path.resolve(import.meta.dirname, "../ui/src", rel), "utf8");

test("the Restart button: pending while it runs, then the result — never a silent no-op", () => {
  const panel = uiSrc("components/team/TeamPanel.tsx");
  const notice = panel.slice(panel.indexOf("function SkewNotice("));
  assert(notice.includes("const banner = skewBanner(team.skewed);"), "what it says comes from skewBanner");
  assert(notice.includes("{banner.restartLabel && ("), "the button only when a restart can fix something");
  assert(notice.includes("disabled={restarting}") && notice.includes("aria-busy={restarting}"), "disabled and busy while it runs");
  assert(notice.includes(`{restarting ? "Restarting…" : banner.restartLabel}`), "a pending label");
  assert(notice.includes("restartResultText(res)") && notice.includes("announce(text)"), "the result is shown and announced");
  assert(notice.includes("Couldn't restart:"), "a thrown error is shown too");
  assert(notice.includes("{banner.daemonGuidance &&"), "the daemon guidance in place of the button");
  assert(!panel.includes("void team.restartSkewed()"), "no fire-and-forget click");
  const mobile = uiSrc("mobile/MobileTeam.tsx");
  assert(mobile.includes("mobileSkewText(skewBannerData)"), "the phone says the same fix");
});

test("restartSkewed reloads only the agents it can fix, reports failures, and refetches", () => {
  const hook = uiSrc("hooks/useTeamData.ts");
  const fn = hook.slice(hook.indexOf("restartSkewed: async () => {"), hook.indexOf("cancelSpawn: async"));
  assert(fn.includes(`skewed.filter((s) => s.fix === "reload")`), "never a healthy agent, nor one a reload can't fix");
  assert(fn.includes(`{ action: "reload-extension" }`), "a reload, not a new session (Pi keeps the extension across one)");
  assert(!fn.includes("resetSession("), "not the session roll that can't clear skew");
  assert(fn.includes("errors.push("), "failures are reported");
  assert(fn.indexOf("refetch();") > fn.lastIndexOf("for ("), "and the agents are refetched afterwards");
});
