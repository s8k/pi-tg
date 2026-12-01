import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sniffImageMime,
  ensureTempDir,
  saveInboundPhoto,
  stageLocalFile,
  mimeFor,
  preflightAndGroupFiles,
  GROUP_MAX_BYTES,
  GROUP_MAX_FILES,
  type OutFile,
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
