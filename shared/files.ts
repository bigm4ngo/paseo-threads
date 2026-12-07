// Validation and sorting of side-chat attachments. No imports, so tests run it directly.

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
// Base64 grows a third; this keeps one message under the relay's 32 MiB frame limit.
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 10;

/** Image types every vision-capable provider accepts; anything else is saved as a file. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Whether a MIME type is sent to the model as a native image (also rendered as a thumbnail). */
export function isImageType(mimeType: string): boolean {
  return IMAGE_TYPES.has(mimeType.toLowerCase());
}

export interface IncomingFile {
  name: string;
  mimeType: string;
  data: string;
}

export interface PlannedFile {
  name: string;
  mimeType: string;
  data: string;
  bytes: number;
  kind: "image" | "file";
}

const NON_CLEAN_B64 = /[^A-Za-z0-9+/=]/;
const INVALID_B64 = /[^A-Za-z0-9+/=\s]/;
const WHITESPACE = /\s/g;

/** Single-pass base64 validator + byte-length calculator using V8 C++ regex fast path. Returns -1 if invalid. */
export function scanBase64(data: string): number {
  if (!NON_CLEAN_B64.test(data)) {
    if (data.length === 0) return 0;
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  }
  if (INVALID_B64.test(data)) return -1;
  const clean = data.replace(WHITESPACE, "");
  if (clean.length === 0) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Bytes a base64 string decodes to, avoiding string copies on clean base64. */
export function base64Bytes(data: string): number {
  const clean = !/\s/.test(data) ? data : data.replace(WHITESPACE, "");
  if (clean.length === 0) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** A file name that cannot escape its folder: no path parts, no control or odd characters. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^\w.\- ()]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return cleaned || "file";
}

/** Validates attachments and sorts them into images (sent to the model) and files (saved to disk). */
export function planFiles(files: readonly IncomingFile[]): PlannedFile[] {
  if (files.length > MAX_FILES) throw new Error(`Attach at most ${MAX_FILES} files at a time.`);
  let total = 0;
  const planned: PlannedFile[] = [];
  for (const file of files) {
    const bytes = scanBase64(file.data);
    if (bytes < 0) throw new Error("An attachment is not valid base64.");
    const name = safeFileName(file.name);
    if (bytes > MAX_FILE_BYTES) throw new Error(`${name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    total += bytes;
    const kind: PlannedFile["kind"] = isImageType(file.mimeType) ? "image" : "file";
    planned.push({ name, mimeType: file.mimeType, data: file.data, bytes, kind });
  }
  if (total > MAX_TOTAL_BYTES) throw new Error(`Attachments total more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB.`);
  return planned;
}

/** Message text for agent transcripts: names what was attached, since the contents are not re-sent. */
export function withAttachmentNote(message: { text: string; attachments?: readonly { name: string }[] }): string {
  const names = message.attachments?.map((a) => a.name) ?? [];
  return names.length ? `${message.text}\n\n[Attached: ${names.join(", ")}]` : message.text;
}
