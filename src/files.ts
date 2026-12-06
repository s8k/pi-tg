/**
 * File helpers for bidirectional image/file support (pi-tg #15):
 * cross-platform temp-directory creation, 12-byte image MIME sniffing,
 * inbound photo persistence, and outbound local-file staging.
 *
 * Pi-free on purpose (tests/boundary.test.ts): no pi package imports,
 * and zero new runtime dependencies.
 *
 * Outbound staging is stat-only: an OutFile is { path, filename, size,
 * mimeType? } — file bytes are streamed from disk at send time
 * (src/telegram-client.ts builds a ReadableStream from the file), keeping
 * memory flat regardless of file size. preflightAndGroupFiles() re-validates
 * and batch-packs staged files just before m3 delivery.
 */
import { accessSync, constants, mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";

export interface OutFile {
  /** Absolute path resolved at staging time. */
  path: string;
  /** Original basename used in the multipart body (never trusts network input). */
  filename: string;
  /** Bytes on disk at staging time; preflightAndGroupFiles() re-stats and refreshes. */
  size: number;
  /** MIME type inferred at staging time; Telegram falls back to application/octet-stream. */
  mimeType?: string;
}

export type StageFileResult =
  | { ok: true; file: OutFile; resolvedPath: string }
  | { ok: false; displayPath: string; reason: string };

/** The kind of Telegram media an inbound attachment carried. */
export type InboundMediaKind = "photo" | "document" | "video" | "audio" | "voice" | "animation" | "sticker";

/** A persisted inbound attachment (src/files.ts saves it; the bridge turns it into prompt text + an optional image part). */
export interface SavedAttachment {
  /** Absolute path under tempDir (sanitized filename, mode 0o600). */
  path: string;
  /** True iff the bytes are a Pi-supported raster image (magic-byte sniffed) — only these get an inline ImageContent. */
  isImage: boolean;
  /** The sniffed (raster) or Telegram-declared MIME type. */
  mimeType?: string;
  /** base64 of the raw bytes — present only when isImage. */
  base64?: string;
}

export interface ExcludedFile {
  path: string;
  filename: string;
  reason: string;
}

/** Largest Telegram media group (10 files per batch). */
export const GROUP_MAX_FILES = 10;
/** Largest cumulative batch size: 30 MB (safely below Telegram's 50 MB file limit). */
export const GROUP_MAX_BYTES = 30 * 1024 * 1024;
/**
 * Public api.telegram.org getFile download cap: files larger than 20 MB
 * cannot be downloaded by a bot at all. Pre-checking `file_size` against
 * this fails fast with a clear message before the getFile call.
 */
export const TG_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Human-readable byte size: `867 B`, `12.5 KB`, `60 MB`. */
export function formatBytes(n: number): string {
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

// ─────────────────────── upload progress (m3) ───────────────────────

/**
 * One chunk-level byte-progress tick from a multipart upload attempt
 * (buildMultipartStream → Out.sendFileBatch → Mirror.deliverFiles). Emitted
 * before each file's bytes AND after every yielded chunk; `batchBytesSent`
 * counts the file payload bytes yielded so far in THIS attempt (excludes
 * multipart headers) and RESETS to 0 on every build() call — a 429 retry
 * restarts progress cleanly from 0 instead of double-counting.
 */
export interface UploadProgressEvent {
  /** 0-based index of the file currently streaming within the batch. */
  fileIndex: number;
  /** Display filename of the file currently streaming. */
  filename: string;
  /** Refreshed byte size of the file currently streaming. */
  fileSize: number;
  /** Total file payload bytes yielded so far in THIS batch attempt (excludes multipart headers). */
  batchBytesSent: number;
  /**
   * Terminal marker: emitted exactly once per attempt, after the LAST byte
   * of the FINAL file was yielded. Lets consumers stop scheduling progress
   * UI without comparing bytes against a preflight size (robust even if a
   * file shrank mid-stream — review #9). Optional: per-chunk events omit it.
   */
  done?: boolean;
}

/** The rendered pieces of one upload progress draft update (2- or 3-line card). */
export interface UploadProgressParts {
  headerLine: string; // "📤 Sending video_clip.mp4" | "📤 Sending 2 of 10 files"
  bar: string; // "[￭￭￭･･･････]" — 10 slots, inline code
  sizePair: string; // "28% (12.4 / 44.4 MB)" — integer % + shared-unit size pair
  /** "Current: video_clip.mp4 (5.5 MB)" when totalFiles > 1; omitted for a single file. */
  currentLine?: string;
}

/**
 * Format one upload progress update. Both byte numbers share the unit of
 * `totalBytes` (MB ≥ 1 MiB, KB ≥ 1 KiB — each with 1 decimal — else plain
 * integer B); the 10-slot bar (`￭` filled, `･` empty) clamps to 0..10.
 */
export function formatUploadProgressParts(input: {
  currentFileNumber: number;
  totalFiles: number;
  uploadedBytes: number;
  totalBytes: number;
  filename: string;
  fileSize: number;
}): UploadProgressParts {
  const totalFiles = Math.max(1, Math.round(input.totalFiles));
  const currentFileNumber = Math.min(totalFiles, Math.max(1, Math.round(input.currentFileNumber)));
  const uploaded = Math.min(input.totalBytes, Math.max(0, input.uploadedBytes));
  const filled =
    input.totalBytes > 0 ? Math.min(10, Math.max(0, Math.round((uploaded / input.totalBytes) * 10))) : 0;
  const pct =
    input.totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((uploaded / input.totalBytes) * 100))) : 0;
  const bar = `[${"\uFFED".repeat(filled)}${"\uFF65".repeat(10 - filled)}]`;
  let sizeText: string;
  if (input.totalBytes >= 1024 * 1024) {
    sizeText = `${(uploaded / (1024 * 1024)).toFixed(1)} / ${(input.totalBytes / (1024 * 1024)).toFixed(1)} MB`;
  } else if (input.totalBytes >= 1024) {
    sizeText = `${(uploaded / 1024).toFixed(1)} / ${(input.totalBytes / 1024).toFixed(1)} KB`;
  } else {
    sizeText = `${Math.round(uploaded)} / ${Math.round(input.totalBytes)} B`;
  }
  const sizePair = `${pct}% (${sizeText})`;
  const headerLine =
    totalFiles === 1 ? `📤 Sending ${input.filename}` : `📤 Sending ${currentFileNumber} of ${totalFiles} files`;
  return totalFiles > 1
    ? { headerLine, bar, sizePair, currentLine: `Current: ${input.filename} (${formatBytes(input.fileSize)})` }
    : { headerLine, bar, sizePair };
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".csv": "text/csv",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/toml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".svg": "image/svg+xml",
};

/**
 * MIME type for a filename by extension (case-insensitive), or `undefined`
 * for an unknown/absent extension — the caller falls back to
 * application/octet-stream at send time.
 */
export function mimeFor(filename: string): string | undefined {
  // extname, not a raw string's lastIndexOf — a dotfile like ".json"
  // has no extension (extname(".json") === "") and must not classify
  // as application/json.
  const ext = extname(filename).toLowerCase();
  if (ext === "") return undefined;
  return MIME_BY_EXT[ext];
}

/**
 * 12-byte magic-byte sniff for the four Pi-supported raster image types
 * (JPEG/PNG/GIF/WebP). Returns `undefined` on no match — callers that want
 * a JPEG default (inbound `message.photo`, which Telegram always transcodes
 * to JPEG) use `sniffImageMime` instead.
 */
export function sniffRasterImageMime(bytes: Uint8Array): { mimeType: string; ext: string } | undefined {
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
  return undefined;
}

/**
 * 12-byte magic-byte sniff for inbound Telegram photos. Telegram always
 * transcodes `message.photo` to JPEG, so the unknown/short default is JPEG —
 * the same behavior as the spec ("defaults to image/jpeg").
 */
export function sniffImageMime(bytes: Uint8Array): { mimeType: string; ext: string } {
  return sniffRasterImageMime(bytes) ?? { mimeType: "image/jpeg", ext: "jpg" };
}

/** True iff the MIME type is one of the four Pi-supported inline raster types. */
export function isInlineImageMime(mimeType: string | undefined): boolean {
  return mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/gif" || mimeType === "image/webp";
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

/** Fallback extension per media kind when Telegram sends no file_name. */
const INBOUND_FALLBACK_EXT: Record<InboundMediaKind, string> = {
  photo: "jpg",
  document: "bin",
  video: "mp4",
  audio: "mp3",
  voice: "ogg",
  animation: "mp4",
  sticker: "webp",
};
/** A few common Telegram-declared MIME types → extension (fallback-name only). */
const INBOUND_EXT_BY_MIME: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/x-tgsticker": "tgs",
  "text/plain": "txt",
};

/**
 * Sanitize a network-supplied filename for safe writing under tempDir:
 * keep only the last path segment (never trust `/` or `..`), replace
 * Windows-illegal and control characters with `_`, strip leading
 * dots/spaces, cap the total length at 120 chars (preserving the
 * extension), and fall back to `attachment.<ext>` when nothing survives.
 */
export function sanitizeInboundFilename(raw: string | undefined, fallbackExt: string): string {
  const fallback = `attachment.${fallbackExt.replace(/^\./, "") || "bin"}`;
  if (raw === undefined) return fallback;
  const last = raw.split(/[/\\]/).pop() ?? "";
  // Leading dots/spaces are stripped (hidden/parent-like names); trailing
  // dots/spaces are stripped too — NTFS rejects them, so leaving one would
  // make the write fail even after we "cleaned" the name.
  const cleaned = last.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
  if (cleaned === "") return fallback;
  if (cleaned.length <= 120) return cleaned;
  const ext = extname(cleaned);
  if (ext.length >= 120) {
    // Degenerate: the extension alone is too long — take the first 120
    // chars and re-strip (the slice may land on a space/dot, and NTFS
    // rejects those), falling back if nothing survives.
    const degenerate = cleaned.slice(0, 120).replace(/[\s.]+$/, "");
    return degenerate === "" ? fallback : degenerate;
  }
  // The slice may land on a space/dot (e.g. "aaaa… ") — strip again so the
  // capped name is NTFS-safe; fall back if nothing survives the strip.
  const truncated = cleaned.slice(0, 120 - ext.length).replace(/[\s.]+$/, "");
  return truncated === "" ? fallback : truncated + ext;
}

/**
 * Persist a downloaded inbound attachment of ANY media kind. Photos
 * delegate to saveInboundPhoto (`photo-<chat>-<msg>.<ext>`, always an
 * image). Everything else is written UNMODIFIED to
 * `file-<chat>-<msg>-<sanitizedName>` (mode 0o600); only a `document` or a
 * `sticker` whose magic bytes sniff as a Pi-supported raster image is
 * reported as an image (mislabeled files — e.g. SVG bytes with an image/png
 * MIME — never get an ImageContent, so vision APIs can't break on them).
 */
export function saveInboundAttachment(
  dir: string,
  chatId: number,
  messageId: number,
  bytes: Uint8Array,
  meta: { mediaKind: InboundMediaKind; filename?: string; mimeType?: string },
): SavedAttachment {
  if (meta.mediaKind === "photo") {
    const saved = saveInboundPhoto(dir, chatId, messageId, bytes);
    return { path: saved.path, isImage: true, mimeType: saved.mimeType, base64: saved.base64 };
  }
  const raster =
    meta.mediaKind === "document" || meta.mediaKind === "sticker"
      ? sniffRasterImageMime(bytes)
      : undefined;
  // Prefer magic-byte truth for synthesized fallback extensions (when filename
  // is absent) so the on-disk extension matches the sniffed MIME type.
  const fallbackExt =
    raster?.ext ?? INBOUND_EXT_BY_MIME[meta.mimeType ?? ""] ?? INBOUND_FALLBACK_EXT[meta.mediaKind];
  const safeName = sanitizeInboundFilename(meta.filename, fallbackExt);
  const path = join(dir, `file-${chatId}-${messageId}-${safeName}`);
  writeFileSync(path, bytes, { mode: 0o600 });
  if (raster) {
    return { path, isImage: true, mimeType: raster.mimeType, base64: Buffer.from(bytes).toString("base64") };
  }
  return { path, isImage: false, ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType } : {}) };
}

/**
 * Validate a local file for outbound delivery to Telegram. Never throws:
 * every failure is a typed `{ ok: false }` result (the caller logs a ⚠️
 * warning and keeps going). Strips a single leading `@`, resolves against
 * `cwd`, and validates: exists/readable (statSync + accessSync R_OK — no
 * bytes are read at staging time), regular file, non-empty, within
 * `maxFileBytes`. The returned OutFile carries path/filename/size/mimeType.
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
  try {
    accessSync(resolvedPath, constants.R_OK);
  } catch {
    return { ok: false, displayPath, reason: "unreadable file" };
  }
  if (stat.size === 0) return { ok: false, displayPath, reason: "empty file" };
  if (stat.size > maxFileBytes)
    return {
      ok: false,
      displayPath,
      reason: `exceeds Telegram limit (${formatBytes(stat.size)} > ${formatBytes(maxFileBytes)})`,
    };
  return {
    ok: true,
    file: {
      path: resolvedPath,
      filename: basename(resolvedPath),
      size: stat.size,
      mimeType: mimeFor(basename(resolvedPath)),
    },
    resolvedPath,
  };
}

/**
 * Re-validate a staged OutFile and batch-pack it for m3 delivery. Each file
 * is statSync'd again at send time (post-stage growth/deletion/truncation is
 * caught here, per-file — one bad file never aborts its healthy siblings).
 * A file that is missing/not-a-regular-file/unreadable/0-byte/over
 * `maxFileBytes` goes to `excluded` with a reason; surviving files carry
 * their refreshed `size`.
 *
 * Packing rules (in file order):
 *   file.size > GROUP_MAX_BYTES → flushes any open batch, then the file alone
 *   cur.length >= GROUP_MAX_FILES || curBytes + file.size > GROUP_MAX_BYTES
 *     → flushes `cur`, starts a new batch with the current file
 *   otherwise → appends to `cur`
 * Files never get re-ordered.
 */
export function preflightAndGroupFiles(
  files: OutFile[],
  maxFileBytes: number,
): { batches: OutFile[][]; excluded: ExcludedFile[] } {
  const survivors: OutFile[] = [];
  const excluded: ExcludedFile[] = [];
  for (const file of files) {
    let stat;
    try {
      stat = statSync(file.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      excluded.push({
        path: file.path,
        filename: file.filename,
        reason: code === "ENOENT" ? "file not found" : "unreadable file",
      });
      continue;
    }
    if (!stat.isFile()) {
      excluded.push({ path: file.path, filename: file.filename, reason: "not a regular file" });
      continue;
    }
    try {
      accessSync(file.path, constants.R_OK);
    } catch {
      excluded.push({ path: file.path, filename: file.filename, reason: "unreadable file" });
      continue;
    }
    if (stat.size === 0) {
      excluded.push({ path: file.path, filename: file.filename, reason: "empty file" });
      continue;
    }
    if (stat.size > maxFileBytes) {
      excluded.push({
        path: file.path,
        filename: file.filename,
        reason: `exceeds Telegram limit (${formatBytes(stat.size)} > ${formatBytes(maxFileBytes)})`,
      });
      continue;
    }
    survivors.push({ ...file, size: stat.size });
  }

  const batches: OutFile[][] = [];
  let cur: OutFile[] = [];
  let curBytes = 0;
  const flush = (): void => {
    if (cur.length > 0) batches.push(cur);
    cur = [];
    curBytes = 0;
  };
  for (const file of survivors) {
    if (file.size > GROUP_MAX_BYTES) {
      flush();
      batches.push([file]);
      continue;
    }
    if (cur.length >= GROUP_MAX_FILES || curBytes + file.size > GROUP_MAX_BYTES) {
      flush();
      cur = [file];
      curBytes = file.size;
      continue;
    }
    cur.push(file);
    curBytes += file.size;
  }
  flush();
  return { batches, excluded };
}

/** Format the non-error text returned to the LLM from `pi_tg_send_file`. */
export function formatSendFileToolResult(
  queued: number,
  skipped: readonly { displayPath: string; reason: string }[],
): string {
  if (skipped.length === 0) return "Queued for Telegram delivery.";
  const items = skipped.map((s) => `${basename(s.displayPath) || s.displayPath || "(empty)"} (${s.reason})`).join(", ");
  return queued > 0 ? `Queued ${queued} file(s). Skipped: ${items}.` : `Skipped: ${items}.`;
}
