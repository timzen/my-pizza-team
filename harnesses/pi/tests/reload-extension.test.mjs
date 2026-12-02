// Reload the extension in place, in the Pi harness (src/teammate.ts's poll,
// wired in src/index.ts; my-pizza-team docs/DESIGN.md "One Protocol, One
// Version"): the Team tab's skew banner asks a teammate behind the daemon to
// reload its code from disk. A new session can't do that — Pi caches an
// extension's module across ctx.newSession() and only clears it on a reload —
// so this is its own `reload-extension` self-directive, realized with
// ctx.reload(), which keeps the session.
//
// The loop takes it only when nothing in memory would be lost (no run in
// flight, no item held, not paired) — until then it stays pending — acks it
// before acting (the reloaded instance must not find it again), and fails it
// when nothing is wired. index.ts declares the capability and realizes it.
//
// Run: node --test --experimental-strip-types tests/reload-extension.test.mjs

import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";

const { TeammateLoop } = await import("../src/teammate.ts");

/** An idle, autonomous loop whose daemon has one reload-extension waiting. */
function idleLoop() {
  const marked = [];
  const client = {
    getSelfDirectives: async () => ({ directives: [{ id: "r1", action: "reload-extension", params: {} }] }),
    completeSelfDirective: async (id, status) => { marked.push([id, status]); },
  };
  const loop = new TeammateLoop({}, client);
  loop["running"] = true;
  loop["autonomous"] = true;
  loop.onSessionDirective = () => { throw new Error("a reload must not roll the session"); };
  const reloads = [];
  loop.onReloadDirective = () => { reloads.push("r1"); };
  return { loop, marked, reloads };
}

test("an idle teammate acks a reload-extension, then reloads", async () => {
  const { loop, marked, reloads } = idleLoop();
  await loop["pollSessionDirectives"]();
  assert.deepStrictEqual(marked, [["r1", undefined]], "acked done before acting");
  assert.deepStrictEqual(reloads, ["r1"]);
});

test("a busy, working or paired teammate leaves it pending until it is idle", async () => {
  for (const busy of [
    (l) => { l["agentRunning"] = true; },
    (l) => { l["currentWorkItemId"] = "wi-1"; },
    (l) => { l["autonomous"] = false; },
  ]) {
    const { loop, marked, reloads } = idleLoop();
    busy(loop);
    await loop["pollSessionDirectives"]();
    assert.deepStrictEqual(marked, [], "neither acked nor failed: realized once idle");
    assert.deepStrictEqual(reloads, []);
  }
});

test("unwired, a reload-extension is failed rather than retried forever", async () => {
  const { loop, marked } = idleLoop();
  loop.onReloadDirective = null;
  await loop["pollSessionDirectives"]();
  assert.deepStrictEqual(marked, [["r1", "failed"]]);
});

test("index.ts declares reload-extension and realizes it with ctx.reload(), keeping the registration", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "../src/index.ts"), "utf8");
  assert.ok(/const capabilities = \[[^\]]*RELOAD_EXTENSION_CAPABILITY[,\]]/.test(src), "declared at registration");
  const cmd = src.slice(src.indexOf('registerCommand("ppt-reload-extension"'));
  const body = cmd.slice(0, cmd.indexOf("});"));
  assert.ok(body.includes("await cmdCtx.reload();"), "a reload, not a new session");
  assert.ok(body.includes("resettingForFreshSession = true;"), "no offline blip: the reloaded instance re-registers");
  const wiring = src.slice(src.indexOf("loop.onReloadDirective ="));
  assert.ok(wiring.includes('"/ppt-reload-extension"'));
  assert.ok(wiring.includes("expandPromptTemplates: true"), "else the command reaches the LLM as text");
});
