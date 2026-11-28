/**
 * File helpers for bidirectional image/file support (pi-tg #15):
 * cross-platform temp-directory creation, 12-byte image MIME sniffing,
 * inbound photo persistence, and outbound local-file validation/staging.
 *
 * Pi-free on purpose (tests/boundary.test.ts): no pi package imports,
 * and zero new runtime dependencies.
 */
import { mkdtempSync, mkdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export interface OutFile {
  bytes: Uint8Array;
  filename: string;
  mimeType?: string;
}

export type StageFileResult =
  | { ok: true; file: OutFile; resolvedPath: string }
  | { ok: false; displayPath: string; reason: string };

/** Human-readable byte size: `867 B`, `12.5 KB`, `60 MB`. */
function formatBytes(n: number): string {
  if (n >= 1024 * 1024) {
    const mb = Math.round((n / (1024 * 1024)) * 10) / 10;
    return `${mb} MB`;
  }
  if (n >= 1024) {
    const kb = Math.round((n / 1024) * 10) / 10;
    return `${kb} KB`;
  }
  return `${n} B`;
}

/**
 * 12-byte magic-byte sniff for inbound Telegram photos. Telegram always
 * transcodes `message.photo` to JPEG, so the unknown/short default is JPEG —
 * the same behavior as the spec ("defaults to image/jpeg").
 */
export function sniffImageMime(bytes: Uint8Array): { mimeType: string; ext: string } {
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return { mimeType: "image/jpeg", ext: "jpg" };
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  )
    return { mimeType: "image/png", ext: "png" };
  // GIF: "GIF87a" / "GIF89a"
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  )
    return { mimeType: "image/gif", ext: "gif" };
  // WebP: "RIFF" + 4-byte size + "WEBP"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  )
    return { mimeType: "image/webp", ext: "webp" };
  return { mimeType: "image/jpeg", ext: "jpg" };
}

/**
 * A unique, guaranteed-writable per-process temp directory. Tries the OS temp
 * dir first (`mkdtempSync(join(tmpRoot ?? tmpdir(), "pi-tg-"))`); when that
 * fails (e.g. a read-only/non-existent `tmpdir()` in a container) and a
 * fallback root is provided, creates and returns `tmp-<random>` there
 * instead. With no fallback root the original error propagates.
 */
export function ensureTempDir(opts?: { tmpRoot?: string; fallbackRoot?: string }): string {
  try {
    return mkdtempSync(join(opts?.tmpRoot ?? tmpdir(), "pi-tg-"));
  } catch (err) {
    if (!opts?.fallbackRoot) throw err;
    mkdirSync(opts.fallbackRoot, { recursive: true });
    return mkdtempSync(join(opts.fallbackRoot, "tmp-"));
  }
}

/**
 * Persist a downloaded inbound photo: `photo-<chatId>-<messageId>.<ext>` with
 * mode 0o600. Returns the path, detected MIME type and base64-encoded bytes
 * (for the base64 image part of the prompt).
 */
export function saveInboundPhoto(
  dir: string,
  chatId: number,
  messageId: number,
  bytes: Uint8Array,
): { path: string; mimeType: string; base64: string } {
  const { mimeType, ext } = sniffImageMime(bytes);
  const path = join(dir, `photo-${chatId}-${messageId}.${ext}`);
  writeFileSync(path, bytes, { mode: 0o600 });
  return { path, mimeType, base64: Buffer.from(bytes).toString("base64") };
}

/**
 * Validate + read a local file for outbound delivery to Telegram. Never
 * throws: every failure is a typed `{ ok: false }` result (the caller logs a
 * ⚠️ warning and keeps going). Strips a single leading `@`, resolves against
 * `cwd`, and validates: exists/readable, regular file, non-empty, within
 * `maxFileBytes`.
 */
export function stageLocalFile(rawPath: string, cwd: string, maxFileBytes: number): StageFileResult {
  const cleaned = rawPath.trim().replace(/^@/, "").trim();
  const displayPath = cleaned;
  if (cleaned === "") return { ok: false, displayPath: displayPath || rawPath.trim(), reason: "empty path" };
  const resolvedPath = resolve(cwd, cleaned);
  let stat;
  try {
    stat = statSync(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { ok: false, displayPath, reason: code === "ENOENT" ? "file not found" : "unreadable file" };
  }
  if (!stat.isFile()) return { ok: false, displayPath, reason: "not a regular file" };
  if (stat.size === 0) return { ok: false, displayPath, reason: "empty file" };
  if (stat.size > maxFileBytes)
    return {
      ok: false,
      displayPath,
      reason: `exceeds Telegram limit (${formatBytes(stat.size)} > ${formatBytes(maxFileBytes)})`,
    };
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(resolvedPath);
  } catch {
    return { ok: false, displayPath, reason: "unreadable file" };
  }
  return { ok: true, file: { bytes, filename: basename(resolvedPath) }, resolvedPath };
}
