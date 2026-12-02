/**
 * tests/e2e/thread-attachments.test.ts — attaching a binary file in a pending
 * standalone task's Thread tab, in a real browser, end to end.
 *
 * Why: two bugs in components/RunThread.tsx and lib/attachment-upload.ts. (1)
 * Only image/* and octet-stream files were sent as bytes; a .docx (and a PDF,
 * a zip, an empty-type file) was read with `file.text()`, so every invalid-UTF-8
 * byte was stored as U+FFFD and the file was corrupt. (2) Attach uploaded the
 * file at once and nothing tied it to a comment — the thread only shows
 * attachments a comment names — so on a pending task (no run, so no other
 * comments) the files sat on disk and the thread showed nothing. Now Attach
 * stages the file in the composer and Post uploads it (base64) and records it
 * on the comment.
 *
 * A real daemon (tests/e2e/_sandbox.ts) serves the built UI (ui/dist, built
 * when stale — tests/e2e/_ui.ts); Playwright's Chromium drives it (skips when
 * not installed). No model is involved.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { assert, assertEquals } from "../_assert.ts";
import { sandbox, type Sandbox } from "./_sandbox.ts";
import { ensureUiBuilt, hasChromium } from "./_ui.ts";

const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** A zip-like payload full of invalid UTF-8 (lone high bytes, a truncated sequence), as a .docx is. */
const DOCX_BYTES = Buffer.from([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00,
  0xff, 0xfe, 0x80, 0x81, 0xc3, 0x28, 0xa0, 0xa1, 0xe2, 0x28, 0xa1, 0xf0, 0x90, 0x28, 0xbc, 0xef, 0xbf,
  ...Array.from({ length: 512 }, (_, i) => (i * 37 + 11) & 0xff),
]);

async function api<T = any>(sb: Sandbox, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${sb.port}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null as T;
}

test("thread: a .docx attached and sent on a pending task shows in the thread, stored byte-for-byte", { skip: !hasChromium() && "Playwright's Chromium isn't installed", timeout: 300_000 }, async () => {
  ensureUiBuilt();
  await using sb = await sandbox("thread-attachments");
  sb.writeTeamConfig({ minTeammates: 0, tmuxSession: sb.session });
  await sb.startDaemon("source");
  const base = `http://127.0.0.1:${sb.port}`;

  const { workDef } = await api(sb, "/api/work-defs", {
    title: "Convert the work summaries", goal: "Attachments on a pending task", acceptanceCriteria: "-",
    directory: sb.projectDir, pending: true,
  });
  assertEquals(workDef.pending, true, "the task isn't pending");
  const id: string = workDef.id;
  const attachDir = path.join(sb.teamDir, "tasks", id, "attachments");

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.goto(`${base}/work-defs/${encodeURIComponent(id)}?tab=thread`, { waitUntil: "load" });

    // Attach stages the file in the composer: nothing is uploaded until Post.
    await page.locator('input[type="file"]').setInputFiles({ name: "Work Summaries 2021.docx", mimeType: DOCX_TYPE, buffer: DOCX_BYTES });
    const unsent = page.getByRole("list", { name: "Attachments not sent yet" });
    await unsent.getByText("Work Summaries 2021.docx").waitFor();
    assert(!fs.existsSync(attachDir) || fs.readdirSync(attachDir).length === 0, "the file was uploaded before the comment was sent");

    await page.getByRole("textbox", { name: "Add a note" }).fill("Here are the summaries to convert.");
    await page.getByRole("button", { name: "Post", exact: true }).click();

    // The comment and its attachment badge show in the thread; the composer is clear.
    await page.getByText("Here are the summaries to convert.").waitFor();
    await page.getByText("📎 Work-Summaries-2021.docx").waitFor();
    await unsent.waitFor({ state: "detached" });
    assertEquals(pageErrors, [], "page errors");

    // The thread records the attachment, and the stored bytes are the uploaded ones.
    const { comments } = await api(sb, `/api/work-defs/${encodeURIComponent(id)}/comments`);
    assertEquals(comments.length, 1);
    assertEquals(comments[0].body, "Here are the summaries to convert.");
    assertEquals(comments[0].attachments.map((a: { name: string; size: number }) => [a.name, a.size]), [["Work-Summaries-2021.docx", DOCX_BYTES.length]]);
    const stored = fs.readdirSync(attachDir);
    assertEquals(stored.length, 1);
    assert(fs.readFileSync(path.join(attachDir, stored[0]!)).equals(DOCX_BYTES), "the stored .docx isn't byte-identical to the upload");
    // Still pending: posting didn't enqueue or activate anything.
    assertEquals((await api(sb, `/api/work-defs/${encodeURIComponent(id)}`)).workDef.pending, true);
  } finally {
    await browser.close();
  }
});

test("thread: a failed post shows an error and leaves no uploaded file behind", { skip: !hasChromium() && "Playwright's Chromium isn't installed", timeout: 300_000 }, async () => {
  ensureUiBuilt();
  await using sb = await sandbox("thread-attach-fail");
  sb.writeTeamConfig({ minTeammates: 0, tmuxSession: sb.session });
  await sb.startDaemon("source");
  const base = `http://127.0.0.1:${sb.port}`;
  const { workDef } = await api(sb, "/api/work-defs", {
    title: "A post that fails", goal: "-", acceptanceCriteria: "-", directory: sb.projectDir, pending: true,
  });
  const id: string = workDef.id;
  const attachDir = path.join(sb.teamDir, "tasks", id, "attachments");

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    // The daemon refuses the comment (as it would a bad request).
    await page.route("**/comment", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ success: false, error: "simulated refusal" }) }));
    await page.goto(`${base}/work-defs/${encodeURIComponent(id)}?tab=thread`, { waitUntil: "load" });
    await page.locator('input[type="file"]').setInputFiles({ name: "x.docx", mimeType: DOCX_TYPE, buffer: DOCX_BYTES });
    await page.getByRole("textbox", { name: "Add a note" }).fill("This one fails.");
    await page.getByRole("button", { name: "Post", exact: true }).click();

    await page.getByText("Couldn't post: simulated refusal").waitFor();
    // The text and the staged file stay, so the user can retry.
    assertEquals(await page.getByRole("textbox", { name: "Add a note" }).inputValue(), "This one fails.");
    await page.getByRole("list", { name: "Attachments not sent yet" }).getByText("x.docx").waitFor();
    // The file uploaded for the failed comment was deleted again.
    assert(await sb.waitFor(() => !fs.existsSync(attachDir) || fs.readdirSync(attachDir).length === 0, 5000), "the failed comment's upload was left behind");
    assertEquals((await api(sb, `/api/work-defs/${encodeURIComponent(id)}/comments`)).comments.length, 0);
  } finally {
    await browser.close();
  }
});
