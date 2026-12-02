/**
 * daemon/routes/uploads.ts — Decoding an attachment upload's JSON body
 * (`{ name, content, encoding? }`), shared by `POST /api/work-defs/:id/attachments`
 * (work-defs.ts, the web UI) and `POST /api/agents/work-items/:id/attachments`
 * (agents.ts, harnesses).
 *
 * `encoding: "base64"` means `content` is the file's bytes, base64-encoded, and
 * they are stored byte-for-byte — the only lossless way to send a binary file
 * (a .docx, .pdf, .zip …) in JSON. Any other value (none, or "utf-8") means
 * `content` is the text itself, stored as UTF-8; bodies without `encoding`
 * predate base64 uploads and stay accepted.
 */

/** A decoded upload: what to write to disk, and its size in bytes. */
export interface DecodedUpload {
  data: Uint8Array | string;
  /** The stored file's length in bytes (not the base64 or UTF-16 length). */
  size: number;
}

/** Decode an upload's `content` per its `encoding` (see the file comment). */
export function decodeUpload(content: string, encoding?: string): DecodedUpload {
  if (encoding === "base64") {
    const bytes = new Uint8Array(Buffer.from(content, "base64"));
    return { data: bytes, size: bytes.byteLength };
  }
  return { data: content, size: Buffer.byteLength(content, "utf8") };
}

/** Whether an upload body has the required fields; an empty base64 `content` is an empty file. */
export function isValidUpload(body: { name?: string; content?: unknown; encoding?: string }): body is { name: string; content: string; encoding?: string } {
  if (!body.name || typeof body.content !== "string") return false;
  return body.content !== "" || body.encoding === "base64";
}

/** The attachment kind a file name implies (by extension); "other" when unknown. */
export function attachmentType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const typeMap: Record<string, string> = { diff: "diff", patch: "diff", md: "markdown", txt: "text", json: "json", png: "image", jpg: "image", jpeg: "image" };
  return typeMap[ext] || "other";
}
