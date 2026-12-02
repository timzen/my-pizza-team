/**
 * tests/attachments.test.ts — Tests for the file attachment endpoints.
 *
 * Verifies POST /api/work-defs/:id/attachments, GET list, and GET download.
 *
 * These were written against the board-only `/api/work-defs/:id/attachments` pair,
 * which was retired with mpt-mcp-server (its only remaining client) in P1a-5. The
 * ref-scoped WorkDef routes are the canonical ones and work for any WorkDef —
 * board, Solitary, or Scheduled — so the edge cases are ported here rather than
 * dropped: 404 on an unknown ref, 400 without a name, the addedAt/storedName
 * relationship, and newest-first ordering. Binary uploads (base64) must be
 * stored byte-for-byte with their decoded size reported — on the UI route and
 * the agents' route — and bodies without `encoding` still store text.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { assertEquals, assertExists } from "./_assert.ts";
import { TEST_CONFIG } from "./_config.ts";
import { createApp } from "../daemon/app.ts";

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpt-attach-test-"));
fs.writeFileSync(`${testDir}/config.json`, JSON.stringify(TEST_CONFIG));

const { app, store } = await createApp(testDir);

// Create a story and task for testing via the store directly
store!.createStory("attach-story", "Test story", "desc", "open", [], [{ title: "Test task", description: "A task" }]);
const taskId = "attach-story-1";

test("POST /api/work-defs/:id/attachments uploads a file", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "changes.diff", content: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n" }),
  });
  assertEquals(res.status, 200);
  const data = await res.json() as { success: boolean; storedName: string; type: string; size: number };
  assertEquals(data.success, true);
  assertEquals(data.type, "diff");
  assertEquals(typeof data.storedName, "string");
  assertEquals(data.size > 0, true);
});

test("POST /api/work-defs/:id/attachments returns 404 for bad task", async () => {
  const res = await app.request("/api/work-defs/nonexistent/attachments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "file.txt", content: "hello" }),
  });
  assertEquals(res.status, 404);
});

test("POST /api/work-defs/:id/attachments returns 400 without name", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "hello" }),
  });
  assertEquals(res.status, 400);
});

test("GET /api/work-defs/:id/attachments lists uploaded files", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments`);
  assertEquals(res.status, 200);
  const data = await res.json() as { attachments: Array<{ name: string; storedName: string; size: number; addedAt: number }> };
  assertEquals(data.attachments.length >= 1, true);
  assertEquals(data.attachments[0]!.name.includes("changes"), true);
});

test("GET /api/work-defs/:id/attachments includes addedAt and sorts newest first", async () => {
  // Upload a second file with the same display name — the timestamps are how
  // the UI tells same-named uploads apart.
  const upload = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "changes.diff", content: "second upload" }),
  });
  assertEquals(upload.status, 200);
  await upload.body?.cancel();

  const res = await app.request(`/api/work-defs/${taskId}/attachments`);
  const data = await res.json() as { attachments: Array<{ storedName: string; addedAt: number }> };
  assertEquals(data.attachments.length >= 2, true);
  for (const att of data.attachments) {
    // addedAt is the epoch-ms prefix of the stored name.
    assertEquals(typeof att.addedAt, "number");
    assertEquals(String(att.addedAt), att.storedName.split("-")[0]);
  }
  // Newest first.
  for (let i = 1; i < data.attachments.length; i++) {
    assertEquals(data.attachments[i - 1]!.addedAt >= data.attachments[i]!.addedAt, true);
  }
});

test("GET /api/work-defs/:id/attachments/:filename downloads the file", async () => {
  // Get the stored name of the original upload (list is newest first, so
  // the first upload is last).
  const listRes = await app.request(`/api/work-defs/${taskId}/attachments`);
  const listData = await listRes.json() as { attachments: Array<{ storedName: string }> };
  const storedName = listData.attachments[listData.attachments.length - 1]!.storedName;

  const res = await app.request(`/api/work-defs/${taskId}/attachments/${storedName}`);
  assertEquals(res.status, 200);
  const content = await res.text();
  assertEquals(content.includes("-old"), true);
  assertEquals(content.includes("+new"), true);
});

test("GET /api/work-defs/:id/attachments/:filename returns 404 for missing", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments/nonexistent.txt`);
  assertEquals(res.status, 404);
});

/** Bytes that aren't valid UTF-8: a zip local-file header, then lone high bytes. */
const BINARY = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x00, 0xa0, 0xa1, 0xef, 0xbf]);

/** The file a stored name points at, under the task's attachments directory. */
function storedBytes(storedName: string): Buffer {
  const p = store!.getAttachmentPathForRef({ workDefId: taskId }, storedName);
  assertExists(p);
  return fs.readFileSync(p);
}

test("POST /api/work-defs/:id/attachments stores a base64 .docx byte-for-byte and reports its decoded size", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Work Summary.docx", content: BINARY.toString("base64"), encoding: "base64" }),
  });
  assertEquals(res.status, 200);
  const data = await res.json() as { success: boolean; storedName: string; size: number };
  assertEquals(data.size, BINARY.length);
  assertEquals(storedBytes(data.storedName).equals(BINARY), true);
  // And the download serves the same bytes.
  const dl = await app.request(`/api/work-defs/${taskId}/attachments/${data.storedName}`);
  assertEquals(Buffer.from(await dl.arrayBuffer()).equals(BINARY), true);
});

test("POST /api/work-defs/:id/attachments: a body without encoding is text, sized in UTF-8 bytes", async () => {
  const text = "héllo — wörld";
  const res = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "note.txt", content: text }),
  });
  assertEquals(res.status, 200);
  const data = await res.json() as { storedName: string; size: number; type: string };
  assertEquals(data.type, "text");
  assertEquals(data.size, Buffer.byteLength(text));
  assertEquals(storedBytes(data.storedName).toString("utf8"), text);
});

test("POST /api/work-defs/:id/attachments accepts an empty base64 file", async () => {
  const res = await app.request(`/api/work-defs/${taskId}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "empty.bin", content: "", encoding: "base64" }),
  });
  assertEquals(res.status, 200);
  const data = await res.json() as { storedName: string; size: number };
  assertEquals(data.size, 0);
  assertEquals(storedBytes(data.storedName).length, 0);
});

test("POST /api/agents/work-items/:id/attachments stores base64 byte-for-byte too", async () => {
  // A new board task is enqueued at once; its active run is the agent's handle on the ref.
  const item = store!.getActiveWorkItem(taskId);
  assertExists(item);
  const res = await app.request(`/api/agents/work-items/${item.id}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "paper.pdf", content: BINARY.toString("base64"), encoding: "base64" }),
  });
  assertEquals(res.status, 200);
  const data = await res.json() as { storedName: string; size: number; type: string };
  assertEquals(data.size, BINARY.length);
  assertEquals(data.type, "other");
  assertEquals(storedBytes(data.storedName).equals(BINARY), true);
});

// Cleanup
test("cleanup attachments test", () => {
  store?.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});
