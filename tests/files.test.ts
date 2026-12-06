import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sniffImageMime,
  sniffRasterImageMime,
  isInlineImageMime,
  sanitizeInboundFilename,
  saveInboundAttachment,
  ensureTempDir,
  saveInboundPhoto,
  stageLocalFile,
  mimeFor,
  preflightAndGroupFiles,
  formatUploadProgressParts,
  formatSendFileToolResult,
  GROUP_MAX_BYTES,
  GROUP_MAX_FILES,
  TG_MAX_DOWNLOAD_BYTES,
  type OutFile,
  type SavedAttachment,
} from "../src/files.ts";

// Temp dirs accumulate per test and are cleaned up in the file-level after() —
// without this, ~150 MB of throwaway files would pile up in the system tmp dir
// on every test run.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
after(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

// ── Upload progress formatting (unified upload progress draft) ──

test("formatUploadProgressParts: single file → 2-line card (no Current line)", () => {
  const MB = 1024 * 1024;
  const p = formatUploadProgressParts({
    currentFileNumber: 1,
    totalFiles: 1,
    uploadedBytes: 1.2 * MB,
    totalBytes: 5.5 * MB,
    filename: "video_clip.mp4",
    fileSize: 5.5 * MB,
  });
  assert.equal(p.headerLine, "📤 Sending video_clip.mp4");
  assert.equal(p.bar, "[￭￭････････]", `round((1.2/5.5)*10) = 2 filled, got ${p.bar}`);
  assert.equal(p.sizePair, "22% (1.2 / 5.5 MB)");
  assert.equal(p.currentLine, undefined, "single file has no Current: line");
});

test("formatUploadProgressParts: multi file → 3-line card with Current line", () => {
  const MB = 1024 * 1024;
  const p = formatUploadProgressParts({
    currentFileNumber: 2,
    totalFiles: 10,
    uploadedBytes: 12.4 * MB,
    totalBytes: 44.4 * MB,
    filename: "video_clip.mp4",
    fileSize: 5.5 * MB,
  });
  assert.equal(p.headerLine, "📤 Sending 2 of 10 files");
  assert.equal(p.bar, "[￭￭￭･･･････]", `round((12.4/44.4)*10) = 3 filled, got ${p.bar}`);
  assert.equal(p.sizePair, "28% (12.4 / 44.4 MB)");
  assert.equal(p.currentLine, "Current: video_clip.mp4 (5.5 MB)");
});

test("formatUploadProgressParts: shared unit scaling — KB keeps both numbers in KB", () => {
  const p = formatUploadProgressParts({
    currentFileNumber: 1,
    totalFiles: 1,
    uploadedBytes: 500,
    totalBytes: 512 * 1024,
    filename: "small.bin",
    fileSize: 512 * 1024,
  });
  assert.equal(p.sizePair, "0% (0.5 / 512.0 KB)", "uploaded is formatted in the TOTAL's unit");
  assert.equal(p.bar, "[･･････････]", "0.1% rounds to 0 filled slots");
});

test("formatUploadProgressParts: clamping — bytes past total fill the bar and cap the pair", () => {
  const p = formatUploadProgressParts({
    currentFileNumber: 3,
    totalFiles: 2,
    uploadedBytes: 900,
    totalBytes: 800,
    filename: "tiny.bin",
    fileSize: 800,
  });
  assert.equal(p.bar, "[￭￭￭￭￭￭￭￭￭￭]", "900/800 clamps to a full bar");
  assert.equal(p.sizePair, "100% (800 / 800 B)", "both numbers cap at the total");
  assert.equal(p.headerLine, "📤 Sending 2 of 2 files", "file number clamps to totalFiles");
});

test("TG_MAX_DOWNLOAD_BYTES is the public getFile 20 MB cap", () => {
  assert.equal(TG_MAX_DOWNLOAD_BYTES, 20 * 1024 * 1024);
});

test("sanitizeInboundFilename: traversal, Windows-illegal chars, control chars, long names, missing name", () => {
  // path traversal — only the last segment survives, no / or ..
  assert.equal(sanitizeInboundFilename("../../etc/passwd", "bin"), "passwd");
  assert.ok(!sanitizeInboundFilename("../../etc/passwd", "bin").includes("/"));
  assert.ok(!sanitizeInboundFilename("../../etc/passwd", "bin").includes(".."));
  // backslash path prefix stripped; Windows-illegal chars replaced
  assert.equal(sanitizeInboundFilename('a\\b\\my:file*?.xlsx', "xlsx"), "my_file__.xlsx");
  // undefined / empty / only-dots → attachment.<fallbackExt>
  assert.equal(sanitizeInboundFilename(undefined, "ogg"), "attachment.ogg");
  assert.equal(sanitizeInboundFilename("", "ogg"), "attachment.ogg");
  assert.equal(sanitizeInboundFilename("...", "ogg"), "attachment.ogg");
  // fallbackExt with a leading dot is normalized
  assert.equal(sanitizeInboundFilename(undefined, ".ogg"), "attachment.ogg");
  // a 200-char basename is capped to ≤ 120 chars and keeps its extension
  const long = "a".repeat(195) + ".docx";
  const capped = sanitizeInboundFilename(long, "docx");
  assert.ok(capped.length <= 120, `capped length ${capped.length} ≤ 120`);
  assert.ok(capped.endsWith(".docx"), "the extension survives the cap");
  // a name without an extension is capped to 120
  assert.equal(sanitizeInboundFilename("b".repeat(200), "bin").length, 120);
  // leading dots/spaces are stripped
  assert.equal(sanitizeInboundFilename("  .hidden.md", "md"), "hidden.md");
});

test("sniffRasterImageMime: JPEG / PNG / GIF / WebP magic bytes; non-raster → undefined (never a JPEG default)", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffRasterImageMime(jpeg), { mimeType: "image/jpeg", ext: "jpg" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual(sniffRasterImageMime(png), { mimeType: "image/png", ext: "png" });
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffRasterImageMime(gif), { mimeType: "image/gif", ext: "gif" });
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.deepEqual(sniffRasterImageMime(webp), { mimeType: "image/webp", ext: "webp" });
  // non-raster bytes never default to JPEG
  assert.equal(sniffRasterImageMime(new TextEncoder().encode("<svg></svg>")), undefined);
  assert.equal(sniffRasterImageMime(new TextEncoder().encode("PK\\x03\\x04")), undefined);
  assert.equal(sniffRasterImageMime(new Uint8Array([])), undefined);
  // too-short magic prefixes
  assert.equal(sniffRasterImageMime(new Uint8Array([0xff, 0xd8])), undefined);
  // sniffImageMime keeps its JPEG default on top of the raster sniff
  assert.deepEqual(sniffImageMime(new TextEncoder().encode("<svg></svg>")), { mimeType: "image/jpeg", ext: "jpg" });
});

test("isInlineImageMime: exactly the four Pi-supported raster MIME types", () => {
  assert.equal(isInlineImageMime("image/jpeg"), true);
  assert.equal(isInlineImageMime("image/png"), true);
  assert.equal(isInlineImageMime("image/gif"), true);
  assert.equal(isInlineImageMime("image/webp"), true);
  assert.equal(isInlineImageMime("image/svg+xml"), false);
  assert.equal(isInlineImageMime("image/heic"), false);
  assert.equal(isInlineImageMime("application/pdf"), false);
  assert.equal(isInlineImageMime(undefined), false);
});

test("saveInboundAttachment: photo delegates to saveInboundPhoto (isImage, base64)", () => {
  const dir = tempDir("pi-tg-test-att-photo-");
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const att = saveInboundAttachment(dir, 7, 10, jpeg, { mediaKind: "photo" });
  assert.equal(att.path, join(dir, "photo-7-10.jpg"));
  assert.equal(att.isImage, true);
  assert.equal(att.mimeType, "image/jpeg");
  assert.equal(att.base64, Buffer.from(jpeg).toString("base64"));
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), jpeg);
  const mode = statSync(att.path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("saveInboundAttachment: document with PNG magic + filename → raster image (isImage, base64, 0o600)", () => {
  const dir = tempDir("pi-tg-test-att-doc-png-");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const att = saveInboundAttachment(dir, 7, 11, png, { mediaKind: "document", filename: "shot.png", mimeType: "image/png" });
  assert.equal(att.path, join(dir, "file-7-11-shot.png"));
  assert.equal(att.isImage, true);
  assert.equal(att.mimeType, "image/png");
  assert.equal(att.base64, Buffer.from(png).toString("base64"));
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), png, "exact bytes on disk");
  const mode = statSync(att.path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("saveInboundAttachment: mislabeled raster document (SVG bytes, image/png MIME) → NOT an image (Review Focus #2)", () => {
  const dir = tempDir("pi-tg-test-att-doc-fake-");
  const svg = new TextEncoder().encode("<svg></svg>");
  const att = saveInboundAttachment(dir, 7, 12, svg, { mediaKind: "document", filename: "fake.png", mimeType: "image/png" });
  assert.equal(att.path, join(dir, "file-7-12-fake.png"));
  assert.equal(att.isImage, false, "magic bytes govern isImage — non-raster bytes never produce an ImageContent");
  assert.equal(att.base64, undefined);
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), svg, "the raw (non-raster) bytes are persisted");
});

test("saveInboundAttachment: .xlsx document → file-<chat>-<msg>-<name>, exact bytes, isImage false", () => {
  const dir = tempDir("pi-tg-test-att-doc-xlsx-");
  const xlsx = new TextEncoder().encode("PK\\x03\\x04fake-xlsx");
  const att = saveInboundAttachment(dir, 7, 13, xlsx, { mediaKind: "document", filename: "Q1 report.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  assert.equal(att.path, join(dir, "file-7-13-Q1 report.xlsx"), "the sanitized original filename (with space) is preserved");
  assert.equal(att.isImage, false);
  assert.equal(att.base64, undefined);
  assert.equal(att.mimeType, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), xlsx, "exact bytes on disk");
  const mode = statSync(att.path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("saveInboundAttachment: voice with no filename → attachment.ogg fallback, isImage false", () => {
  const dir = tempDir("pi-tg-test-att-voice-");
  const ogg = new TextEncoder().encode("OggS");
  const att = saveInboundAttachment(dir, 7, 14, ogg, { mediaKind: "voice", mimeType: "audio/ogg" });
  assert.equal(att.path, join(dir, "file-7-14-attachment.ogg"));
  assert.equal(att.isImage, false);
  assert.equal(att.base64, undefined);
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), ogg);
});

test("saveInboundAttachment: static WebP sticker → attachment.webp, magic-sniffed raster image (isImage, base64, 0o600)", () => {
  const dir = tempDir("pi-tg-test-att-sticker-webp-");
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
  const att = saveInboundAttachment(dir, 7, 15, webp, { mediaKind: "sticker", mimeType: "image/webp" });
  assert.equal(att.path, join(dir, "file-7-15-attachment.webp"), "no file_name → attachment.<webp from image/webp MIME>");
  assert.equal(att.isImage, true, "RIFF…WEBP magic bytes → raster image");
  assert.equal(att.mimeType, "image/webp");
  assert.equal(att.base64, Buffer.from(webp).toString("base64"));
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), webp, "exact bytes on disk");
  const mode = statSync(att.path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("saveInboundAttachment: static sticker with non-raster bytes (mislabeled/corrupted) → NOT an image", () => {
  const dir = tempDir("pi-tg-test-att-sticker-fake-");
  const junk = new TextEncoder().encode("not a real webp at all");
  const att = saveInboundAttachment(dir, 7, 16, junk, { mediaKind: "sticker", mimeType: "image/webp" });
  assert.equal(att.path, join(dir, "file-7-16-attachment.webp"));
  assert.equal(att.isImage, false, "magic bytes govern isImage — non-raster sticker bytes never get an ImageContent");
  assert.equal(att.base64, undefined);
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), junk, "the raw bytes are persisted");
});

test("saveInboundAttachment: animated sticker (tgsticker MIME, gzip bytes) → attachment.tgs, isImage false", () => {
  const dir = tempDir("pi-tg-test-att-sticker-tgs-");
  const tgs = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 3]);
  const att = saveInboundAttachment(dir, 7, 17, tgs, { mediaKind: "sticker", mimeType: "application/x-tgsticker" });
  assert.equal(att.path, join(dir, "file-7-17-attachment.tgs"), "application/x-tgsticker → tgs fallback ext");
  assert.equal(att.isImage, false);
  assert.equal(att.mimeType, "application/x-tgsticker");
  assert.equal(att.base64, undefined);
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), tgs);
});

test("saveInboundAttachment: video sticker (webm MIME, EBML bytes) → attachment.webm, isImage false", () => {
  const dir = tempDir("pi-tg-test-att-sticker-webm-");
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x02, 0x00, 0x00]);
  const att = saveInboundAttachment(dir, 7, 18, ebml, { mediaKind: "sticker", mimeType: "video/webm" });
  assert.equal(att.path, join(dir, "file-7-18-attachment.webm"));
  assert.equal(att.isImage, false);
  assert.equal(att.mimeType, "video/webm");
  assert.equal(att.base64, undefined);
  assert.deepEqual(new Uint8Array(readFileSync(att.path)), ebml);
});

test("saveInboundAttachment: sticker with no mimeType → INBOUND_FALLBACK_EXT.sticker (attachment.webp)", () => {
  const dir = tempDir("pi-tg-test-att-sticker-nomime-");
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
  const att = saveInboundAttachment(dir, 7, 19, webp, { mediaKind: "sticker" });
  assert.equal(att.path, join(dir, "file-7-19-attachment.webp"));
  assert.equal(att.isImage, true);
  assert.equal(att.mimeType, "image/webp");
  assert.equal(att.base64, Buffer.from(webp).toString("base64"));
  const nonRaster = new TextEncoder().encode("unknown sticker bytes");
  const att2 = saveInboundAttachment(dir, 7, 20, nonRaster, { mediaKind: "sticker" });
  assert.equal(att2.path, join(dir, "file-7-20-attachment.webp"));
  assert.equal(att2.isImage, false);
  assert.equal(att2.mimeType, undefined);
  assert.equal(att2.base64, undefined);
});

test("saveInboundAttachment: filename-less raster uses magic-byte ext over declared MIME; explicit filename stays preserved", () => {
  const dir = tempDir("pi-tg-test-att-magic-ext-");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  // Filename-less sticker whose raw bytes are PNG despite declared image/webp → attachment.png
  const att = saveInboundAttachment(dir, 7, 21, png, { mediaKind: "sticker", mimeType: "image/webp" });
  assert.equal(att.path, join(dir, "file-7-21-attachment.png"), "sniffed magic-byte ext wins over declared MIME when filename is absent");
  assert.equal(att.isImage, true);
  assert.equal(att.mimeType, "image/png");
  // Explicit filename on a document is still preserved verbatim
  const attDoc = saveInboundAttachment(dir, 7, 22, png, { mediaKind: "document", filename: "keep.webp", mimeType: "image/webp" });
  assert.equal(attDoc.path, join(dir, "file-7-22-keep.webp"), "explicit filename is not overwritten");
  assert.equal(attDoc.isImage, true);
  assert.equal(attDoc.mimeType, "image/png");
});

test("sniffImageMime: JPEG / PNG / GIF / WebP magic bytes, unknown → jpeg default", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(jpeg), { mimeType: "image/jpeg", ext: "jpg" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(png), { mimeType: "image/png", ext: "png" });
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(gif), { mimeType: "image/gif", ext: "gif" });
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.deepEqual(sniffImageMime(webp), { mimeType: "image/webp", ext: "webp" });
  const unknown = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(sniffImageMime(unknown), { mimeType: "image/jpeg", ext: "jpg" });
  assert.deepEqual(sniffImageMime(new Uint8Array([0xff, 0xd8])), { mimeType: "image/jpeg", ext: "jpg" });
});

test("ensureTempDir: creates unique dirs under tmpRoot; falls back when tmpRoot is unusable", () => {
  const tmpRoot = tempDir("pi-tg-test-root-");
  const a = ensureTempDir({ tmpRoot });
  const b = ensureTempDir({ tmpRoot });
  assert.notEqual(a, b);
  assert.ok(existsSync(a), "a exists");
  assert.ok(existsSync(b), "b exists");
  assert.ok(a.startsWith(tmpRoot));
  assert.ok(b.startsWith(tmpRoot));

  const fallbackRoot = tempDir("pi-tg-test-fallback-");
  const filePath = join(fallbackRoot, "a-file");
  writeFileSync(filePath, "x", "utf-8");
  const c = ensureTempDir({ tmpRoot: filePath, fallbackRoot });
  assert.ok(existsSync(c), "fallback dir exists");
  assert.ok(c.startsWith(fallbackRoot), "fallback dir lives under fallbackRoot");
});

test("saveInboundPhoto: writes photo-<chatId>-<messageId>.<ext> with 0o600 and returns path/mimeType/base64", () => {
  const dir = tempDir("pi-tg-test-photo-");
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // jpeg
  const { path, mimeType, base64 } = saveInboundPhoto(dir, 7, 10, bytes);
  assert.equal(path, join(dir, "photo-7-10.jpg"));
  assert.equal(mimeType, "image/jpeg");
  assert.equal(base64, Buffer.from(bytes).toString("base64"));
  assert.deepEqual(new Uint8Array(readFileSync(path)), bytes);
  const mode = statSync(path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("stageLocalFile: resolves relative + leading @ paths; returns path/filename/size/mimeType", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  mkdirSync(join(cwd, "sub"), { recursive: true });
  writeFileSync(join(cwd, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(join(cwd, "sub", "b.pdf"), "%PDF-ish");

  const rel = stageLocalFile("./sub/b.pdf", cwd, 50 * 1024 * 1024);
  assert.equal(rel.ok, true);
  if (rel.ok) {
    assert.equal(rel.resolvedPath, join(cwd, "sub", "b.pdf"));
    assert.equal(rel.file.path, rel.resolvedPath);
    assert.equal(rel.file.filename, "b.pdf");
    assert.equal(rel.file.size, Buffer.from("%PDF-ish").length);
    assert.equal(rel.file.mimeType, "application/pdf");
    assert.equal("bytes" in rel.file, false, "OutFile must not carry bytes");
  }

  const at = stageLocalFile("@a.png", cwd, 50 * 1024 * 1024);
  assert.equal(at.ok, true);
  if (at.ok) {
    assert.equal(at.resolvedPath, join(cwd, "a.png"));
    assert.equal(at.file.filename, "a.png");
    assert.equal(at.file.mimeType, "image/png");
  }
});

test("stageLocalFile: missing file → file not found", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  const r = stageLocalFile("nope.png", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "file not found");
    assert.equal(r.displayPath, "nope.png");
  }
});

test("stageLocalFile: empty 0-byte file → empty file", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  writeFileSync(join(cwd, "empty.png"), "");
  const r = stageLocalFile("empty.png", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "empty file");
});

test("stageLocalFile: directory → not a regular file", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  mkdirSync(join(cwd, "screenshots"));
  const r = stageLocalFile("screenshots", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "not a regular file");
    assert.equal(r.displayPath, "screenshots");
  }
});

test("stageLocalFile: file > maxFileBytes → exceeds Telegram limit", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  writeFileSync(join(cwd, "big.bin"), Buffer.alloc(2048));
  const r = stageLocalFile("big.bin", cwd, 1024);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /exceeds Telegram limit/);
});

test("stageLocalFile: valid .png / .pdf / .zip → ok with path + size + mimeType", () => {
  const cwd = tempDir("pi-tg-test-stage-");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  writeFileSync(join(cwd, "shot.png"), png);
  writeFileSync(join(cwd, "doc.pdf"), "%PDF-1.7 fake");
  writeFileSync(join(cwd, "arch.zip"), "PK\x03\x04fake");
  for (const [name, bytes, mime] of [
    ["shot.png", png, "image/png"],
    ["doc.pdf", Buffer.from("%PDF-1.7 fake"), "application/pdf"],
    ["arch.zip", Buffer.from("PK\x03\x04fake"), "application/zip"],
  ] as const) {
    const r = stageLocalFile(name, cwd, 50 * 1024 * 1024);
    assert.equal(r.ok, true, name);
    if (r.ok) {
      assert.equal(r.file.filename, name);
      assert.equal(r.file.path, join(cwd, name));
      assert.equal(r.file.size, bytes.length);
      assert.equal(r.file.mimeType, mime);
    }
  }
});

test("stageLocalFile: unreadable file (chmod 000) → unreadable file (POSIX)", (t) => {
  if (process.platform === "win32") return t.skip("chmod is not reliable on Windows");
  const cwd = tempDir("pi-tg-test-stage-");
  const p = join(cwd, "locked.png");
  writeFileSync(p, "data");
  chmodSync(p, 0o000);
  const r = stageLocalFile("locked.png", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "unreadable file");
    assert.equal(r.displayPath, "locked.png");
  }
  chmodSync(p, 0o644);
});

test("mimeFor: known extensions map case-insensitively; unknown → undefined", () => {
  assert.equal(mimeFor("shot.png"), "image/png");
  assert.equal(mimeFor("photo.JPG"), "image/jpeg");
  assert.equal(mimeFor("photo.jpeg"), "image/jpeg");
  assert.equal(mimeFor("clip.gif"), "image/gif");
  assert.equal(mimeFor("clip.webp"), "image/webp");
  assert.equal(mimeFor("a.HEIC"), "image/heic");
  assert.equal(mimeFor("a.heif"), "image/heif");
  assert.equal(mimeFor("report.pdf"), "application/pdf");
  assert.equal(mimeFor("notes.txt"), "text/plain");
  assert.equal(mimeFor("debug.log"), "text/plain");
  assert.equal(mimeFor("README.md"), "text/markdown");
  assert.equal(mimeFor("data.json"), "application/json");
  assert.equal(mimeFor("feed.xml"), "application/xml");
  assert.equal(mimeFor("page.html"), "text/html");
  assert.equal(mimeFor("page.htm"), "text/html");
  assert.equal(mimeFor("table.csv"), "text/csv");
  assert.equal(mimeFor("config.yaml"), "text/yaml");
  assert.equal(mimeFor("config.yml"), "text/yaml");
  assert.equal(mimeFor("Cargo.toml"), "text/toml");
  assert.equal(mimeFor("arch.zip"), "application/zip");
  assert.equal(mimeFor("arch.gz"), "application/gzip");
  assert.equal(mimeFor("arch.tar"), "application/x-tar");
  assert.equal(mimeFor("arch.7z"), "application/x-7z-compressed");
  assert.equal(mimeFor("arch.rar"), "application/vnd.rar");
  assert.equal(mimeFor("clip.mp4"), "video/mp4");
  assert.equal(mimeFor("clip.mov"), "video/quicktime");
  assert.equal(mimeFor("clip.webm"), "video/webm");
  assert.equal(mimeFor("icon.svg"), "image/svg+xml");
  assert.equal(mimeFor("no-extension"), undefined);
  assert.equal(mimeFor("file.unknown"), undefined);
});

/** Create a real file of `size` bytes and return a stat-like OutFile for it. */
function writeRealFile(dir: string, name: string, size: number): OutFile {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(size, 0x61));
  return { path: p, filename: name, size, mimeType: mimeFor(name) };
}

test("preflightAndGroupFiles: 10 small files → 1 batch", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const files = Array.from({ length: 10 }, (_, i) => writeRealFile(dir, `f${i}.bin`, 100 * (i + 1)));
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.length, 10);
});

test("preflightAndGroupFiles: > 10 small files → batches of 10 + remainder", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const files = Array.from({ length: 12 }, (_, i) => writeRealFile(dir, `f${i}.bin`, 100));
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.deepEqual(batches.map((b) => b.length), [10, 2]);
});

test("preflightAndGroupFiles: 10 × 4 MB files → cumulative ≤ 30 MB split (7 + 3)", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const fourMb = 4 * 1024 * 1024;
  const files = Array.from({ length: 10 }, (_, i) => writeRealFile(dir, `f${i}.bin`, fourMb));
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.deepEqual(batches.map((b) => b.length), [7, 3]);
  for (const b of batches) {
    const total = b.reduce((n, f) => n + f.size, 0);
    assert.ok(total <= GROUP_MAX_BYTES, `batch total ${total} ≤ ${GROUP_MAX_BYTES}`);
    assert.ok(b.length <= GROUP_MAX_FILES);
  }
});

test("preflightAndGroupFiles: 15 MB + 15 MB → 1 batch (cumulative exactly 30 MB fits)", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const fifteenMb = 15 * 1024 * 1024;
  const files = [writeRealFile(dir, "a.bin", fifteenMb), writeRealFile(dir, "b.bin", fifteenMb)];
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0]!.map((f) => f.filename), ["a.bin", "b.bin"]);
});

test("preflightAndGroupFiles: 30 MB + 1 B → split", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const thirtyMb = 30 * 1024 * 1024;
  const files = [writeRealFile(dir, "a.bin", thirtyMb), writeRealFile(dir, "b.bin", 1)];
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.deepEqual(batches.map((b) => b.length), [1, 1]);
});

test("preflightAndGroupFiles: a single 35 MB file → 1-file batch alone, never merged with neighbors", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const thirtyFiveMb = 35 * 1024 * 1024;
  const files = [
    writeRealFile(dir, "small-a.bin", 1024),
    writeRealFile(dir, "big.bin", thirtyFiveMb),
    writeRealFile(dir, "small-b.bin", 1024),
  ];
  const { batches, excluded } = preflightAndGroupFiles(files, 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.deepEqual(batches.map((b) => b.length), [1, 1, 1]);
  assert.equal(batches[0]![0]!.filename, "small-a.bin");
  assert.equal(batches[1]![0]!.filename, "big.bin");
  assert.equal(batches[2]![0]!.filename, "small-b.bin");
});

test("preflightAndGroupFiles: missing / zero-byte / over-maxFileBytes files → excluded; surviving sizes refreshed", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const grown = join(dir, "grown.bin");
  writeFileSync(grown, Buffer.alloc(10 * 1024 * 1024)); // 10 MB
  const good = writeRealFile(dir, "good.bin", 512);
  const stale: OutFile = { path: grown, filename: "grown.bin", size: 10 * 1024 * 1024 };
  const zero = join(dir, "zero.bin");
  writeFileSync(zero, "");
  const zeroOut: OutFile = { path: zero, filename: "zero.bin", size: 0 };
  const missing: OutFile = { path: join(dir, "missing.bin"), filename: "missing.bin", size: 123 };
  const { batches, excluded } = preflightAndGroupFiles([stale, zeroOut, missing, good], 8 * 1024 * 1024);
  const reasons = new Map(excluded.map((e) => [e.filename, e.reason]));
  assert.equal(reasons.get("grown.bin"), "exceeds Telegram limit (10 MB > 8 MB)");
  assert.equal(reasons.get("zero.bin"), "empty file");
  assert.equal(reasons.get("missing.bin"), "file not found");
  assert.equal(excluded.length, 3);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]![0]!.filename, "good.bin");
  assert.equal(batches[0]![0]!.size, 512);
});

test("preflightAndGroupFiles: surviving files with stale sizes get refreshed stat.size", () => {
  const dir = tempDir("pi-tg-test-pre-");
  const p = join(dir, "grew.bin");
  writeFileSync(p, Buffer.alloc(100));
  const staged: OutFile = { path: p, filename: "grew.bin", size: 100 }; // stale after the rewrite
  writeFileSync(p, Buffer.alloc(50 * 1024)); // grows to 50 KB
  const { batches, excluded } = preflightAndGroupFiles([staged], 50 * 1024 * 1024);
  assert.equal(excluded.length, 0);
  assert.equal(batches[0]![0]!.size, 50 * 1024, "size is refreshed from disk");
});

test("sanitizeInboundFilename: trailing spaces/dots are stripped (NTFS rejects them)", () => {
  assert.equal(sanitizeInboundFilename("report.", "bin"), "report");
  assert.equal(sanitizeInboundFilename("notes.  ", "bin"), "notes");
  assert.equal(sanitizeInboundFilename("file. ", "bin"), "file");
  // an extension-only name: leading dots are stripped → "png" (NOT the fallback)
  assert.equal(sanitizeInboundFilename(".png", "bin"), "png");
  // nothing left → attachment.<fallbackExt>
  assert.equal(sanitizeInboundFilename("... ", "bin"), "attachment.bin");
  // leading/trailing dots & spaces around a valid extension are stripped,
  // the extension survives
  assert.equal(sanitizeInboundFilename("  report.xlsx.  ", "bin"), "report.xlsx");
  // a normal name is untouched
  assert.equal(sanitizeInboundFilename("report.xlsx", "bin"), "report.xlsx");
});

test("sanitizeInboundFilename: >120-char truncation never lands on a space/dot (NTFS)", () => {
  // slice(0, 120) lands exactly on a stretch of spaces right after the a's
  const spaced = sanitizeInboundFilename("a".repeat(119) + "   " + "b".repeat(10), "bin");
  assert.ok(spaced.length <= 120, `spaced length ${spaced.length} ≤ 120`);
  assert.ok(!/[\s.]$/.test(spaced), `must not end with a space/dot: ${JSON.stringify(spaced.slice(-5))}`);
  assert.equal(spaced, "a".repeat(119));
  // the degenerate extension-only branch: slice(0, 120) lands on a dot
  const dotted = sanitizeInboundFilename("a".repeat(119) + "." + "b".repeat(150), "bin");
  assert.ok(dotted.length <= 120, `dotted length ${dotted.length} ≤ 120`);
  assert.ok(!/[\s.]$/.test(dotted), `must not end with a space/dot: ${JSON.stringify(dotted.slice(-5))}`);
  assert.equal(dotted, "a".repeat(119));
});

test("formatSendFileToolResult: all valid, mixed queued + skipped, and all skipped", () => {
  assert.equal(formatSendFileToolResult(2, []), "Queued for Telegram delivery.");
  assert.equal(
    formatSendFileToolResult(1, [{ displayPath: "/proj/out/video.mp4", reason: "exceeds Telegram limit (70 MB > 50 MB)" }]),
    "Queued 1 file(s). Skipped: video.mp4 (exceeds Telegram limit (70 MB > 50 MB)).",
  );
  assert.equal(
    formatSendFileToolResult(0, [
      { displayPath: "video.mp4", reason: "exceeds Telegram limit (70 MB > 50 MB)" },
      { displayPath: "/tmp/missing.png", reason: "file not found" },
    ]),
    "Skipped: video.mp4 (exceeds Telegram limit (70 MB > 50 MB)), missing.png (file not found).",
  );
});
