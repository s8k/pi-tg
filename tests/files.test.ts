import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sniffImageMime, ensureTempDir, saveInboundPhoto, stageLocalFile } from "../src/files.ts";

test("sniffImageMime: JPEG / PNG / GIF / WebP magic bytes, unknown → jpeg default", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(jpeg), { mimeType: "image/jpeg", ext: "jpg" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(png), { mimeType: "image/png", ext: "png" });
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(sniffImageMime(gif), { mimeType: "image/gif", ext: "gif" });
  // RIFF....WEBP (12 bytes: "RIFF" + size(4) + "WEBP")
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.deepEqual(sniffImageMime(webp), { mimeType: "image/webp", ext: "webp" });
  const unknown = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(sniffImageMime(unknown), { mimeType: "image/jpeg", ext: "jpg" });
  // too short → default as well
  assert.deepEqual(sniffImageMime(new Uint8Array([0xff, 0xd8])), { mimeType: "image/jpeg", ext: "jpg" });
});

test("ensureTempDir: creates unique dirs under tmpRoot; falls back when tmpRoot is unusable", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "pi-tg-test-root-"));
  const a = ensureTempDir({ tmpRoot });
  const b = ensureTempDir({ tmpRoot });
  assert.notEqual(a, b);
  assert.ok(existsSync(a), "a exists");
  assert.ok(existsSync(b), "b exists");
  assert.ok(a.startsWith(tmpRoot));
  assert.ok(b.startsWith(tmpRoot));

  // tmpRoot that does not exist AND cannot be created (a file occupies the path)
  const fallbackRoot = mkdtempSync(join(tmpdir(), "pi-tg-test-fallback-"));
  const filePath = join(fallbackRoot, "a-file");
  writeFileSync(filePath, "x", "utf-8");
  // mkdtempSync(join(filePath, "pi-tg-")) throws → fallback root is used
  const c = ensureTempDir({ tmpRoot: filePath, fallbackRoot });
  assert.ok(existsSync(c), "fallback dir exists");
  assert.ok(c.startsWith(fallbackRoot), "fallback dir lives under fallbackRoot");
});

test("saveInboundPhoto: writes photo-<chatId>-<messageId>.<ext> with 0o600 and returns path/mimeType/base64", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-tg-test-photo-"));
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // jpeg
  const { path, mimeType, base64 } = saveInboundPhoto(dir, 7, 10, bytes);
  assert.equal(path, join(dir, "photo-7-10.jpg"));
  assert.equal(mimeType, "image/jpeg");
  assert.equal(base64, Buffer.from(bytes).toString("base64"));
  assert.deepEqual(new Uint8Array(readFileSync(path)), bytes);
  // mode 0o600 (best-effort check — Windows may not honor it, so only check on POSIX)
  const mode = statSync(path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode, 0o600);
});

test("stageLocalFile: resolves relative + leading @ paths against cwd", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  mkdirSync(join(cwd, "sub"), { recursive: true });
  writeFileSync(join(cwd, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(join(cwd, "sub", "b.pdf"), "%PDF-ish");

  const rel = stageLocalFile("./sub/b.pdf", cwd, 50 * 1024 * 1024);
  assert.equal(rel.ok, true);
  if (rel.ok) {
    assert.equal(rel.resolvedPath, join(cwd, "sub", "b.pdf"));
    assert.equal(rel.file.filename, "b.pdf");
    assert.deepEqual(new Uint8Array(rel.file.bytes), new Uint8Array(Buffer.from("%PDF-ish")));
  }

  const at = stageLocalFile("@a.png", cwd, 50 * 1024 * 1024);
  assert.equal(at.ok, true);
  if (at.ok) assert.equal(at.resolvedPath, join(cwd, "a.png"));
});

test("stageLocalFile: missing file → file not found", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  const r = stageLocalFile("nope.png", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "file not found");
    assert.equal(r.displayPath, "nope.png");
  }
});

test("stageLocalFile: empty 0-byte file → empty file", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  writeFileSync(join(cwd, "empty.png"), "");
  const r = stageLocalFile("empty.png", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "empty file");
});

test("stageLocalFile: file exceeding maxFileBytes → exceeds Telegram limit", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  writeFileSync(join(cwd, "big.bin"), Buffer.alloc(2048));
  const r = stageLocalFile("big.bin", cwd, 1024);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /exceeds Telegram limit/);
});

test("stageLocalFile: valid .png / .pdf / .zip → ok with bytes + filename", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  writeFileSync(join(cwd, "shot.png"), png);
  writeFileSync(join(cwd, "doc.pdf"), "%PDF-1.7 fake");
  writeFileSync(join(cwd, "arch.zip"), "PK\x03\x04fake");
  for (const [name, bytes] of [["shot.png", png], ["doc.pdf", Buffer.from("%PDF-1.7 fake")], ["arch.zip", Buffer.from("PK\x03\x04fake")]] as const) {
    const r = stageLocalFile(name, cwd, 50 * 1024 * 1024);
    assert.equal(r.ok, true, name);
    if (r.ok) {
      assert.equal(r.file.filename, name);
      assert.deepEqual(new Uint8Array(r.file.bytes), new Uint8Array(bytes));
      assert.equal(r.resolvedPath, join(cwd, name));
    }
  }
});

test("stageLocalFile: directory → not a regular file (Review Focus #2)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tg-test-stage-"));
  mkdirSync(join(cwd, "screenshots"));
  const r = stageLocalFile("screenshots", cwd, 50 * 1024 * 1024);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "not a regular file");
    assert.equal(r.displayPath, "screenshots");
  }
});
