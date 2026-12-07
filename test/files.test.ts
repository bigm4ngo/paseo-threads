import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  base64Bytes,
  isImageType,
  planFiles,
  safeFileName,
  withAttachmentNote,
} from "../shared/files.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("base64Bytes matches real decoded lengths, including padding", () => {
  for (const s of ["", "a", "ab", "abc", "abcd", "hello world!"]) assert.equal(base64Bytes(b64(s)), Buffer.byteLength(s));
});

test("safeFileName strips paths, traversal, hidden-file dots and odd characters", () => {
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Users\\me\\report final.pdf"), "report final.pdf");
  assert.equal(safeFileName(".bashrc"), "bashrc");
  assert.equal(safeFileName("a<b>|c?.txt"), "a_b__c_.txt");
  assert.equal(safeFileName("../"), "file");
  assert.equal(safeFileName("x".repeat(300)).length, 120);
});

test("planFiles sorts images from files and enforces limits", () => {
  const planned = planFiles([
    { name: "shot.PNG", mimeType: "image/png", data: b64("png") },
    { name: "notes.pdf", mimeType: "application/pdf", data: b64("pdf") },
    { name: "vector.svg", mimeType: "image/svg+xml", data: b64("<svg/>") },
  ]);
  assert.deepEqual(planned.map((f) => [f.name, f.kind, f.bytes]), [["shot.PNG", "image", 3], ["notes.pdf", "file", 3], ["vector.svg", "file", 6]]);
  const big = "A".repeat(Math.ceil(((MAX_FILE_BYTES + 1) * 4) / 3));
  assert.throws(() => planFiles([{ name: "big.bin", mimeType: "application/octet-stream", data: big }]), /larger than 10 MB/);
  assert.throws(() => planFiles(Array.from({ length: 11 }, () => ({ name: "a", mimeType: "text/plain", data: "" }))), /at most 10/);
  assert.throws(() => planFiles([{ name: "x", mimeType: "text/plain", data: "not base64!" }]), /not valid base64/);
  const chunk = "A".repeat(Math.ceil((((MAX_FILE_BYTES * 3) / 4) * 4) / 3));
  assert.throws(
    () =>
      planFiles(
        [0, 1, 2].map((i) => ({ name: `${i}.bin`, mimeType: "application/octet-stream", data: chunk })),
      ),
    new RegExp(`more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB`),
  );
});

test("isImageType accepts only model-supported raster images", () => {
  assert.equal(isImageType("image/png"), true);
  assert.equal(isImageType("IMAGE/WEBP"), true);
  assert.equal(isImageType("image/svg+xml"), false);
  assert.equal(isImageType("application/pdf"), false);
});

test("withAttachmentNote names attachments for agent transcripts only when there are some", () => {
  assert.equal(withAttachmentNote({ text: "hi" }), "hi");
  assert.equal(withAttachmentNote({ text: "hi", attachments: [] }), "hi");
  assert.equal(withAttachmentNote({ text: "", attachments: [{ name: "a.png" }, { name: "b.pdf" }] }), "\n\n[Attached: a.png, b.pdf]");
});

test("scanBase64 and planFiles handle whitespace-padded and large clean base64 inputs accurately", () => {
  const raw = b64("hello world!");
  const padded = `${raw.slice(0, 4)}\n  ${raw.slice(4, 8)}\t${raw.slice(8)}\r\n`;
  assert.equal(base64Bytes(padded), Buffer.byteLength("hello world!"));
  const [planned] = planFiles([{ name: "padded.txt", mimeType: "text/plain", data: padded }]);
  assert.equal(planned?.bytes, Buffer.byteLength("hello world!"));

  const clean4Mb = "A".repeat(4 * 1024 * 1024);
  const [large] = planFiles([{ name: "big-clean.bin", mimeType: "application/octet-stream", data: clean4Mb }]);
  assert.equal(large?.bytes, 3 * 1024 * 1024);
});
