/**
 * tests/e2e/pi-reload-extension.test.ts — The skew banner's Restart, end to end, on
 * a real Pi with no model (docs/DESIGN.md "One Protocol, One Version";
 * daemon/routes/agents.ts `reload-extension`, harnesses/pi/src/index.ts
 * /ppt-reload-extension).
 *
 * A scripted teammate runs a *copy* of the extension whose package.json says an
 * older version than the daemon's — an agent left behind by `mpt upgrade`. The
 * copy is then "upgraded" on disk, and:
 *
 *   - a `new-session` (Reset) does NOT bring it onto the new version: Pi keeps an
 *     extension's module across a new session — the reason the old Restart, which
 *     rolled the session, never cleared the banner;
 *   - a `reload-extension` does: the teammate reloads in place and re-registers
 *     with the daemon's version, so `harnessSkew` has nothing left to flag.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "../_assert.ts";
import { hasTmux, sandbox, type Sandbox } from "./_sandbox.ts";
import { hasPi, scriptedPiHarness } from "./_pi.ts";
import { harnessSkew, type Teammate } from "../../ui/src/lib/team.ts";

const REPO = path.resolve(import.meta.dirname, "../..");
const api = (sb: Sandbox) => `http://127.0.0.1:${sb.port}`;
async function get<T>(sb: Sandbox, p: string): Promise<T> {
  return await (await fetch(`${api(sb)}${p}`)).json() as T;
}
async function send<T>(sb: Sandbox, p: string, body: unknown): Promise<{ status: number; body: T }> {
  const r = await fetch(`${api(sb)}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as T };
}
const pane = async (sb: Sandbox, window: string) =>
  (await sb.tmux("capture-pane", "-p", "-J", "-t", `${sb.session}:${window}`)).stdout;

/** Copy the extension (package.json + src/) into `dir`, reporting `version`. */
function copyExtension(dir: string, version: string): { entry: string; setVersion: (v: string) => void } {
  fs.cpSync(path.join(REPO, "harnesses", "pi", "src"), path.join(dir, "src"), { recursive: true });
  const manifest = path.join(dir, "package.json");
  const base = JSON.parse(fs.readFileSync(path.join(REPO, "harnesses", "pi", "package.json"), "utf8")) as Record<string, unknown>;
  const setVersion = (v: string) => fs.writeFileSync(manifest, JSON.stringify({ ...base, version: v }, null, 2));
  setVersion(version);
  return { entry: path.join(dir, "src", "index.ts"), setVersion };
}

test("Restart reloads a scripted Pi teammate's extension in place; a new session doesn't", { skip: !hasTmux() || !hasPi() }, async () => {
  const started = Date.now();
  await using sb = await sandbox("pi-reload");
  const script = path.join(sb.root, "script.json");
  const log = path.join(sb.root, "requests.jsonl");
  fs.writeFileSync(script, JSON.stringify({ default: [{ name: "fallback", turns: [{ text: "nothing scripted for this" }] }] }, null, 2));
  const ext = copyExtension(path.join(sb.root, "ext"), "0.0.1");
  sb.writeTeamConfig({ minTeammates: 0, harnesses: { pi: scriptedPiHarness({ script, log, extension: ext.entry }) } });
  await sb.startDaemon();

  const spawn = await send<{ directive: { params: { name: string } } }>(sb, "/api/leader/directives", { action: "spawn", params: { cwd: sb.projectDir } });
  const name = spawn.body.directive.params.name;
  type List = { agents: Teammate[]; daemonVersion?: string };
  const list = () => get<List>(sb, "/api/agents");
  const teammate = async () => (await list()).agents.find((a) => a.name === name);
  assert(await sb.waitFor(async () => (await teammate())?.harnessVersion === "0.0.1", 30_000), `never registered:\n${await pane(sb, name)}`);
  const { daemonVersion } = await list();
  const id = (await teammate())!.id;
  assertEquals(harnessSkew((await teammate())!, daemonVersion)?.fix, "reload", "behind the daemon, and the Pi harness can reload");

  // `mpt upgrade` rewrites the extension on disk.
  ext.setVersion(daemonVersion!);

  // A new session keeps the old code: the teammate comes back still on 0.0.1.
  const reset = await send(sb, `/api/agents/${encodeURIComponent(id)}/directives`, { action: "new-session" });
  assertEquals(reset.status, 201, JSON.stringify(reset.body));
  assert(await sb.waitFor(async () => (await get<{ directives: unknown[] }>(sb, `/api/agents/${encodeURIComponent(id)}/directives`)).directives.length === 0, 15_000), "the reset was never taken");
  // The roll deregisters and re-registers within a second or two, with no signal on
  // the API to wait on; give it time, so the check below reads the new session's
  // registration and not the old one's.
  await new Promise((r) => setTimeout(r, 4_000));
  assert(await sb.waitFor(async () => (await teammate())?.status === "idle", 15_000), `not back after the reset:\n${await pane(sb, name)}`);
  assertEquals((await teammate())?.harnessVersion, "0.0.1", "a new session does not reload the extension");

  // The banner's Restart: a reload, which does.
  const reload = await send(sb, `/api/agents/${encodeURIComponent(id)}/directives`, { action: "reload-extension" });
  assertEquals(reload.status, 201, JSON.stringify(reload.body));
  assert(await sb.waitFor(async () => (await teammate())?.harnessVersion === daemonVersion, 20_000),
    `still on ${(await teammate())?.harnessVersion} after the reload:\n${await pane(sb, name)}`);
  const after = (await teammate())!;
  assertEquals(after.id, id, "the same member, re-registered");
  assertEquals(after.status === "offline", false);
  assertEquals(harnessSkew(after, daemonVersion), null, "nothing left for the banner");

  const seconds = (Date.now() - started) / 1000;
  console.log(`# scripted Pi reload-extension e2e: ${seconds.toFixed(1)}s`);
  assert(seconds < 60, `took ${seconds}s`);
});
