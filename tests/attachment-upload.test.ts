/**
 * tests/attachment-upload.test.ts — The run thread's upload body
 * (ui/src/lib/attachment-upload.ts): every file goes base64, byte-exact,
 * whatever its MIME type (a UTF-8 text read once corrupted .docx uploads), plus
 * the comment record of an upload and the attachments-only comment body.
 */

import { test } from "node:test";
import { assertEquals, assertThrows } from "./_assert.ts";
import { attachmentsOnlyBody, attachmentUploadBody, bytesToBase64, uploadedAttachment } from "../ui/src/lib/attachment-upload.ts";

/** Bytes that aren't valid UTF-8 (a zip header, then lone high bytes). */
const BINARY = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x00, 0xa0, 0xa1]);

test("bytesToBase64: matches Buffer's base64, including high bytes and empty input", () => {
  const bytes = new Uint8Array([0, 1, 127, 128, 200, 255, 72, 105]);
  assertEquals(bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
  assertEquals(bytesToBase64(new Uint8Array()), "");
  assertEquals(bytesToBase64(new TextEncoder().encode("hi")), "aGk=");
});

test("bytesToBase64: a large buffer (more than one chunk) round-trips", () => {
  const big = new Uint8Array(200_000).map((_, i) => (i * 31) & 0xff);
  assertEquals(Buffer.from(bytesToBase64(big), "base64").equals(Buffer.from(big)), true);
});

test("attachmentUploadBody: an image is base64 with encoding set", async () => {
  const file = new File([new Uint8Array([255, 0, 10])], "pic.png", { type: "image/png" });
  assertEquals(await attachmentUploadBody(file), { name: "pic.png", content: "/wAK", encoding: "base64" });
});

for (const [name, type] of [
  ["summary.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["bundle.zip", "application/zip"],
  ["paper.pdf", "application/pdf"],
  ["mystery", ""],
] as const) {
  test(`attachmentUploadBody: ${name} (type "${type}") goes base64, byte-exact`, async () => {
    const body = await attachmentUploadBody(new File([BINARY], name, { type }));
    assertEquals(body.encoding, "base64");
    assertEquals(body.name, name);
    assertEquals(Buffer.from(body.content, "base64").equals(Buffer.from(BINARY)), true);
  });
}

test("attachmentUploadBody: a text file is base64 too, and decodes to the same UTF-8", async () => {
  const file = new File(["line 1\nline 2 — ünïcode"], "notes.md", { type: "text/markdown" });
  const body = await attachmentUploadBody(file);
  assertEquals(body.encoding, "base64");
  assertEquals(Buffer.from(body.content, "base64").toString("utf8"), "line 1\nline 2 — ünïcode");
});

test("uploadedAttachment: records the display name, size and type; throws the daemon's error", () => {
  assertEquals(
    uploadedAttachment("My Doc.docx", { success: true, storedName: "1700000000000-My-Doc.docx", size: 18, type: "other" }),
    { name: "My-Doc.docx", storedName: "1700000000000-My-Doc.docx", size: 18, type: "other" },
  );
  assertThrows(() => uploadedAttachment("a.docx", { success: false, error: "WorkDef not found" }), Error, "WorkDef not found");
  assertThrows(() => uploadedAttachment("a.docx", null), Error, "a.docx");
});

test("attachmentsOnlyBody: names the files", () => {
  assertEquals(attachmentsOnlyBody(["a.docx", "b.pdf"]), "Attached a.docx, b.pdf.");
});
