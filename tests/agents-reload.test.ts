/**
 * tests/agents-reload.test.ts — The skew banner's Restart on the daemon's side:
 * `POST /api/agents/:id/directives { action: "reload-extension" }`
 * (daemon/routes/agents.ts, MemberStore `requestExtensionReload`).
 *
 * A fresh session can't bring an agent onto an upgraded extension — Pi keeps an
 * extension's module across `ctx.newSession()` — so the Restart asks the agent
 * to reload its extension in place. Only a harness that declared
 * `reload-extension` gets one: for any other the route is 409 `unsupported` and
 * nothing is queued that it would ignore or fail. `GET /api/agents` says which
 * agents can (`reloadSupported`), and a Reset is still a plain `new-session`.
 */

import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "./_assert.ts";
import { makeTeam, get, post, type Team } from "./_team.ts";
import { RELOAD_EXTENSION_ACTION, RELOAD_EXTENSION_CAPABILITY, type AgentListResponse } from "../shared/protocol.ts";

/** A team with Pi teammate m1 declaring `capabilities`. */
function team(capabilities: string[]): Team {
  const t = makeTeam();
  t.store.registerMember("m1", "bright-muad-dib", "/tmp", {}, { harness: "pi", capabilities });
  return t;
}

type Directives = { directives: Array<{ id: string; action: string }> };

test("reload-extension: queued for an agent that can, polled by it, never doubled, never the leader's", async () => {
  const t = team([RELOAD_EXTENSION_CAPABILITY]);
  try {
    const agents = await (await get(t.app, "/api/agents")).json() as AgentListResponse;
    assertEquals(agents.agents.find((a) => a.id === "m1")?.reloadSupported, true);
    const res = await post(t.app, "/api/agents/m1/directives", { action: RELOAD_EXTENSION_ACTION });
    assertEquals(res.status, 201);
    const { directive } = await res.json() as { directive: { id: string; action: string } };
    assertEquals(directive.action, RELOAD_EXTENSION_ACTION);
    // A second click while it waits for the agent to go idle: the same ask.
    const again = await (await post(t.app, "/api/agents/m1/directives", { action: RELOAD_EXTENSION_ACTION })).json() as { directive: { id: string } };
    assertEquals(again.directive.id, directive.id);
    const polled = await (await get(t.app, "/api/agents/m1/directives")).json() as Directives;
    assertEquals(polled.directives.map((d) => d.action), [RELOAD_EXTENSION_ACTION]);
    assertEquals(t.store.getLeaderDirectives().length, 0, "self-handled: the spawner never sees it");
  } finally { t.cleanup(); }
});

test("reload-extension: 409 unsupported for a harness that didn't declare it; 404 for no such agent", async () => {
  const t = team([]);
  try {
    assertEquals((await post(t.app, "/api/agents/ghost/directives", { action: RELOAD_EXTENSION_ACTION })).status, 404);
    const res = await post(t.app, "/api/agents/m1/directives", { action: RELOAD_EXTENSION_ACTION });
    assertEquals(res.status, 409);
    const body = await res.json() as { unsupported?: boolean; error?: string };
    assertEquals(body.unsupported, true);
    assertStringIncludes(body.error ?? "", "restart it by hand");
    const agents = await (await get(t.app, "/api/agents")).json() as AgentListResponse;
    assertEquals(agents.agents.find((a) => a.id === "m1")?.reloadSupported, false);
    // Even one queued somehow is never handed to a harness that can't realize it.
    t.store.createLeaderDirectiveForMember("m1", RELOAD_EXTENSION_ACTION, {});
    assertEquals(t.store.getMemberDirectives("m1").length, 0);
  } finally { t.cleanup(); }
});

test("the directives route still takes new-session (Reset) and refuses anything else", async () => {
  const t = team([]);
  try {
    const reset = await post(t.app, "/api/agents/m1/directives", { action: "new-session" });
    assertEquals(reset.status, 201);
    const bad = await post(t.app, "/api/agents/m1/directives", { action: "resume-session" });
    assertEquals(bad.status, 400);
    assertStringIncludes((await bad.json() as { error: string }).error, RELOAD_EXTENSION_ACTION);
  } finally { t.cleanup(); }
});
