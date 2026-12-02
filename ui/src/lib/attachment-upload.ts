/**
 * lib/attachment-upload.ts — The request body for a run-thread file upload
 * (`POST /api/work-defs/:id/attachments`, used by components/RunThread.tsx),
 * and the comment that sends staged uploads.
 *
 * Every file is read as bytes and sent base64-encoded (`encoding: "base64"`),
 * whatever its MIME type. Reading a file with `file.text()` decodes it as
 * UTF-8 and replaces every invalid byte with U+FFFD, which corrupted .docx,
 * .pdf, .zip and empty-type uploads, so there is no text path. Kept pure (no
 * React) so it is unit-tested in tests/attachment-upload.test.ts.
 */

/** The JSON body of an attachment upload. */
export interface AttachmentUploadBody {
  name: string;
  content: string;
  encoding: "base64";
}

/** The parts of a browser `File` the upload reads (Node's `File` has them too). */
export interface UploadFile {
  name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The daemon's reply to an upload (`daemon/routes/work-defs.ts`). */
export interface AttachmentUploadResponse {
  success?: boolean;
  error?: string;
  storedName?: string;
  type?: string;
  /** The stored file's size in bytes. */
  size?: number;
}

/** A comment's record of one attachment (`Comment.attachments`). */
export interface CommentAttachment { name: string; size: number; type: string }

/**
 * Base64-encode raw bytes with `btoa`, which takes a "binary string" (one
 * char per byte), so the bytes are mapped to char codes first (in chunks, so a
 * large file doesn't blow the argument limit of `String.fromCharCode`).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Build the upload body for `file`: its bytes, base64-encoded, for every type. */
export async function attachmentUploadBody(file: UploadFile): Promise<AttachmentUploadBody> {
  const content = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
  return { name: file.name, content, encoding: "base64" };
}

/**
 * The comment's record of a successful upload. The name is the stored name
 * without its `<epoch-ms>-` prefix — the display name the attachments list
 * reports — so the thread's badge opens the file. Throws the daemon's error
 * when the upload failed, so the caller can show it.
 */
export function uploadedAttachment(fileName: string, res: AttachmentUploadResponse | null | undefined): CommentAttachment & { storedName: string } {
  if (!res?.success || !res.storedName) throw new Error(res?.error || `Couldn't upload ${fileName}`);
  return { name: res.storedName.replace(/^\d+-/, ""), storedName: res.storedName, size: res.size ?? 0, type: res.type || "other" };
}

/** The body of a comment that only sends attachments (the composer's text was blank). */
export function attachmentsOnlyBody(names: string[]): string {
  return `Attached ${names.join(", ")}.`;
}
