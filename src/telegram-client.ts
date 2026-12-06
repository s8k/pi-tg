/** Structural fetch — the real global `fetch` satisfies it; tests inject a fake. */
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ReadableStream } from "node:stream/web";
import { BOT_COMMANDS } from "./bot-commands.ts";
import type { TgBlock } from "./rich-blocks.ts";
import type { OutFile, UploadProgressEvent } from "./files.ts";
import { formatBytes } from "./files.ts";

/** A staged file that cannot be sent (missing/unreadable/empty/not a file). Carries path + filename for per-file exclusion. */
export class FileAccessError extends Error {
  readonly filePath: string;
  readonly filename: string;
  readonly reason: string;
  constructor(filePath: string, filename: string, reason: string) {
    super(`${filename}: ${reason}`);
    this.filePath = filePath;
    this.filename = filename;
    this.reason = reason;
  }
}

/**
 * 100%-ASCII filename header for multipart Content-Disposition (WHATWG
 * `FormData` escaping): `"` → %22, `\r` → %0D, `\n` → %0A, and any other
 * non-ASCII code unit (> 0x7e or < 0x20) percent-encoded via
 * `encodeURIComponent`. When non-ASCII was present, also appends an RFC 5987
 * `filename*=UTF-8''<rfc5987>` so the original name survives the round trip.
 */
export function encodeMultipartFilename(name: string): string {
  let safe = "";
  let hasNonAscii = false;
  for (const c of name) {
    const code = c.codePointAt(0)!;
    if (c === '"' || c === "\r" || c === "\n") {
      safe += c === '"' ? "%22" : c === "\r" ? "%0D" : "%0A";
      continue;
    }
    if (code > 0x7e) {
      hasNonAscii = true; // true non-ASCII — the RFC 5987 extension preserves it
      safe += encodeURIComponent(c);
      continue;
    }
    if (code < 0x20) {
      safe += encodeURIComponent(c); // control chars — fallback-only, no filename*
      continue;
    }
    safe += c;
  }
  const fallback = `filename="${safe}"`;
  if (!hasNonAscii) return fallback;
  return `${fallback}; filename*=UTF-8''${rfc5987(name)}`;
}

/** RFC 5987 §3 value-string percent-encoding. encodeURIComponent leaves
 * ', (, ), * unencoded — none of which are attr-char (§3: ALPHA/DIGIT plus
 * !, #, $, &, +, -, ., ^, _, backtick, |, ~) — so they must be percent-encoded
 * explicitly for strict filename* parsers. */
function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Pre-validate + pre-encode a multipart body, then stream it via
 * `ReadableStream.from` + `createReadStream` (flat memory, FD cleanup in
 * `finally`). Used per attempt: the caller regenerates the stream each 429
 * retry. Every file is statSync'd + accessSync'd here (before any fetch) —
 * a failure throws `FileAccessError` immediately (no fetch call).
 * `maxFileBytes` (when provided) is re-checked per attempt — a file that
 * grew past the cap since preflight is excluded, not streamed.
 *
 * `contentLength` is computed from the exact pre-encoded Uint8Array headers
 * + the refreshed file stat size, so it always matches the body stream.
 *
 * `fieldNames` is the per-file multipart field name (`document` for
 * sendDocument, `f<i>` for sendMediaGroup) — explicit so the transport is
 * never coupled to array length.
 */
export function buildMultipartStream(
  files: OutFile[],
  fields: Record<string, string>,
  fieldNames: string[],
  maxFileBytes?: number,
  onProgress?: (ev: UploadProgressEvent) => void,
  signal?: AbortSignal,
): { body: ReadableStream<Uint8Array>; contentType: string; contentLength: number } {
  const boundary = `----pi-tg-${randomUUID()}`;
  const te = new TextEncoder();
  const CRLF = Buffer.from([0x0d, 0x0a]);
  const closingBytes = te.encode(`--${boundary}--\r\n`);

  // Pre-flight every file part (fresh stat per attempt, before any stream exists).
  const prepared = files.map((file, i) => {
    let stat;
    try {
      stat = statSync(file.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      throw new FileAccessError(file.path, file.filename, code === "ENOENT" ? "file not found" : "unreadable file");
    }
    if (!stat.isFile()) throw new FileAccessError(file.path, file.filename, "not a regular file");
    try {
      accessSync(file.path, constants.R_OK);
    } catch {
      throw new FileAccessError(file.path, file.filename, "unreadable file");
    }
    if (stat.size === 0) throw new FileAccessError(file.path, file.filename, "empty file");
    // Re-check the size cap per attempt (the file may have grown between the
    // preflight and this attempt) — never stream oversized bytes.
    if (maxFileBytes !== undefined && stat.size > maxFileBytes)
      throw new FileAccessError(
        file.path,
        file.filename,
        `exceeds Telegram limit (${formatBytes(stat.size)} > ${formatBytes(maxFileBytes)})`,
      );
    const fieldName = fieldNames[i];
    if (fieldName === undefined) throw new Error(`missing field name for file #${i}`);
    const encoded = encodeMultipartFilename(file.filename);
    const mimeType = file.mimeType ?? "application/octet-stream";
    const headerBytes = te.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; ${encoded}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    );
    return { file, headerBytes, size: stat.size };
  });

  const fieldParts = Object.entries(fields).map(([name, value]) => ({
    headerBytes: te.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`),
    bodyBytes: te.encode(value),
  }));

  const contentLength =
    fieldParts.reduce((n, p) => n + p.headerBytes.byteLength + p.bodyBytes.byteLength + 2, 0) +
    prepared.reduce((n, p) => n + p.headerBytes.byteLength + p.size + 2, 0) +
    closingBytes.byteLength;

  const contentType = `multipart/form-data; boundary=${boundary}`;

  // A throwing progress callback must NEVER abort the upload: a throw from a
  // per-chunk call would be caught by the stream error handler below and
  // misclassified as a FileAccessError ("file changed during upload") —
  // excluding a perfectly healthy file.
  const reportProgress = (ev: UploadProgressEvent): void => {
    try {
      onProgress?.(ev);
    } catch {
      // best effort — progress reporting must never break the upload
    }
  };

  const body = ReadableStream.from((async function* (): AsyncGenerator<Uint8Array> {
    // Per-ATTEMPT byte progress: reset to 0 on every build() call so a 429
    // retry restarts progress cleanly (never accumulating past the file size).
    let batchBytesSent = 0;
    for (const part of fieldParts) {
      yield part.headerBytes;
      yield part.bodyBytes;
      yield CRLF;
    }
    for (let i = 0; i < prepared.length; i++) {
      const fp = prepared[i]!;
      // file-start tick: the file begins at the batch's current byte count
      reportProgress({ fileIndex: i, filename: fp.file.filename, fileSize: fp.size, batchBytesSent });
      yield fp.headerBytes;
      const s = createReadStream(fp.file.path, { start: 0, end: fp.size - 1 });
      let received = 0;
      try {
        for await (const chunk of s) {
          if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
          received += chunk.length;
          yield chunk;
          batchBytesSent += chunk.length;
          reportProgress({ fileIndex: i, filename: fp.file.filename, fileSize: fp.size, batchBytesSent });
        }
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        if (received < fp.size) {
          throw new FileAccessError(fp.file.path, fp.file.filename, "file changed during upload");
        }
      } catch (err) {
        if (signal?.aborted || err instanceof FileAccessError) throw err;
        throw new FileAccessError(fp.file.path, fp.file.filename, "file changed during upload");
      } finally {
        s.destroy();
      }
      yield CRLF;
    }
    // Terminal signal: every byte of every file was yielded. Carries the
    // final per-file numbers so consumers can render a full bar; emitted
    // once per attempt (a 429 rebuild emits a fresh one per attempt).
    if (prepared.length > 0) {
      const last = prepared[prepared.length - 1]!;
      reportProgress({
        fileIndex: prepared.length - 1,
        filename: last.file.filename,
        fileSize: last.size,
        batchBytesSent,
        done: true,
      });
    }
    yield closingBytes;
  })());

  return { body, contentType, contentLength };
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class TgError extends Error {
  method: string;
  code: number;
  description: string;
  retryAfter?: number;
  constructor(method: string, code: number, description: string, retryAfter?: number) {
    super(`${method}: ${code} ${description}`);
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

export class TgNetworkError extends Error {
  method: string;
  constructor(method: string, cause: unknown) {
    super(`network error calling ${method}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.method = method;
    this.cause = cause;
  }
}

export interface ClientOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface TgChat {
  id: number;
  type: string; // "private" | "group" | "supergroup" | "channel"
  first_name?: string;
  last_name?: string;
  username?: string;
  title?: string;
}

export interface TgFrom {
  id: number;
  is_bot: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgFrom;
  text?: string;
  /** R9 (live-confirmed 2026-10-08): an incoming rich message (e.g. a
   * forwarded rich message) carries blocks and NO `text` field. */
  rich_message?: InputRichMessage;
  reply_to_message?: { message_id: number };
  /** Photos attached to the message (smallest resolution first, largest last). */
  photo?: TgPhotoSize[];
  /** Album / overflow-group id — items sharing it are one multi-file upload. */
  media_group_id?: string;
  /** Inbound media attachments (Bot API). A GIF carries BOTH `animation` and
   * `document` — the router checks one consistent order and emits exactly one
   * media item per message. */
  document?: TgDocument;
  video?: TgVideo;
  audio?: TgAudio;
  voice?: TgVoice;
  animation?: TgAnimation;
  sticker?: TgSticker;
  /** Literal caption — never routed through / command parsing. */
  caption?: string;
}

/** One PhotoSize entry — the largest (last) is the highest resolution. */
export interface TgPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

/** A document (sendDocument) — file_name/mime_type/file_size are optional
 * (Telegram omits them when unknown). */
export interface TgDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** A video (sendVideo) — same shape as a document. */
export interface TgVideo {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** An audio file (sendAudio) — same shape as a document. */
export interface TgAudio {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** A voice message (sendVoice) — Telegram sends NO file_name for voice. */
export interface TgVoice {
  file_id: string;
  file_unique_id: string;
  mime_type?: string;
  file_size?: number;
}

/** An animation/GIF (sendAnimation) — Telegram sets BOTH `animation` and
 * `document` on GIFs; this is the more specific field. */
export interface TgAnimation {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/** A sticker (Bot API Sticker) — static (.webp), animated (.tgs), or video (.webm).
 * Telegram omits file_name and mime_type; format is indicated by is_animated / is_video. */
export interface TgSticker {
  file_id: string;
  file_unique_id: string;
  type?: string; // "regular" | "mask" | "custom_emoji"
  width: number;
  height: number;
  is_animated: boolean;
  is_video: boolean;
  thumbnail?: TgPhotoSize;
  emoji?: string;
  set_name?: string;
  file_size?: number;
}

/** Result of getFile: the file's path relative to the file endpoint. */
export interface TgFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

export interface TgCallbackQuery {
  id: string;
  from: TgFrom;
  message?: TgMessage;
  data?: string;
}

/**
 * Incoming inline query (Bot API). NOTE: the current API has NO `chat_id`
 * here (only `chat_type`) — the originating chat cannot be learned from the
 * query itself; chosen_inline_result likewise carries no chat id.
 */
export interface TgInlineQuery {
  id: string;
  from: TgFrom;
  query: string; // includes the prefilled leading "/"
  offset: string;
  chat_type?: string; // "sender" | "private" | "group" | "supergroup" | "channel"
}

/**
 * The user chose one of OUR inline results (Bot API). `inline_message_id`
 * is present only when the result carried a reply_markup (ours never do,
 * so it is always absent).
 */
export interface TgChosenInlineResult {
  result_id: string;
  from: TgFrom;
  query: string;
  chat_type: string; // "sender" | "private" | "group" | "supergroup" | "channel"
  inline_message_id?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
  /** Bot API 10.3: the user pressed the Stop button on a draft we created. */
  stopped_message_generation?: MessageGenerationStopped;
  inline_query?: TgInlineQuery;
  chosen_inline_result?: TgChosenInlineResult;
}

/** Blocks-tier rich message (Bot API 10.2+, InputRichMessage). The markdown/html tiers retire with this migration. */
export interface InputRichMessage {
  blocks: TgBlock[];
}

/**
 * Update sent when a user stops a draft message (Bot API 10.3).
 * Spike 2026-08-31: `draft_id` arrives as a *string* (e.g. "6"), despite the
 * docs calling it an Integer; `chat` is a full Chat object, not `chat_id`.
 */
export interface MessageGenerationStopped {
  chat: TgChat;
  message_thread_id?: number;
  draft_id: string;
}

export interface TgBotMe {
  id: number;
  is_bot: true;
  first_name: string;
  username?: string;
  /** True if the bot supports inline queries — only getMe returns it. */
  supports_inline_queries?: boolean;
}

export interface TgSentMessage {
  message_id: number;
  chat: TgChat;
  date: number;
  text?: string;
}

export interface PollerDeps {
  client: TelegramClient;
  getOffset(): number;
  setOffset(n: number): void;
  /**
   * One update (replays already filtered by the loop). THROWING is contained:
   * the loop reports it via onError and moves on — one bad update must not
   * wedge the offset and force endless redelivery of the whole batch.
   */
  onUpdate(update: TgUpdate): Promise<void>;
  /** update_id already handled (replay guard — see pollLoop). */
  isSeen(id: number): boolean;
  markSeen(id: number): void;
  /** Network/other errors (red toast, backoff + retry). */
  onError(err: unknown): void;
  /** 409 Conflict — another poller is active (warning toast, backoff + retry). */
  onConflict(err: unknown): void;
  shouldStop(): boolean;
  sleep(ms: number): Promise<void>;
  /** Generation signal: aborting it rejects the in-flight long poll, so a
   * dying generation exits in milliseconds (not at the 50 s long-poll edge)
   * and can never overlap a replacement poller's first getUpdates. */
  signal?: AbortSignal;
}

const BACKOFF_START_MS = 1000;
const BACKOFF_CAP_MS = 30_000;

/**
 * Long-poll loop. Per update: a REPLAYED `update_id` (isSeen) is skipped —
 * the offset can regress after a crash or a 409 twin, and Telegram
 * redelivers unconfirmed updates, so handling must be idempotent via the
 * caller's seen-tracker. A handler that THROWS is contained (onError) and
 * the offset still advances past it — one bad update cannot wedge the batch
 * into endless redelivery (incident 2026-09-27: one /stop answered three
 * times after an outage). The offset advances per update, never backwards.
 * 409 ("terminated by other getUpdates request") means another poller is
 * active — warn and retry with backoff; NEVER die on it: a single conflict
 * (including our own dying twin during a restart) must not deafen the bot.
 * Other errors back off 1s→30s and retry. Aborting `signal` rejects the
 * in-flight long poll → quiet exit (not an error, no toast). `shouldStop`
 * is checked between iterations.
 */
export async function pollLoop(deps: PollerDeps): Promise<void> {
  let backoff = BACKOFF_START_MS;
  for (;;) {
    if (deps.shouldStop()) return;
    try {
      const updates = await deps.client.getUpdates(deps.getOffset(), 50, deps.signal);
      for (const u of updates) {
        if (deps.isSeen(u.update_id)) continue; // replay — already handled
        deps.markSeen(u.update_id);
        try {
          await deps.onUpdate(u);
        } catch (err) {
          if (deps.shouldStop() || deps.signal?.aborted) return;
          deps.onError(err); // contained — the offset still advances past it
        }
        const next = u.update_id + 1;
        if (next > deps.getOffset()) deps.setOffset(next); // never regress
      }
      backoff = BACKOFF_START_MS;
    } catch (err) {
      // Generation died (restart/shutdown) — the in-flight long poll was
      // aborted or the loop is otherwise superseded: exit quietly.
      if (deps.shouldStop() || deps.signal?.aborted) return;
      if (err instanceof TgError && err.code === 409) {
        deps.onConflict(err);
      } else {
        deps.onError(err);
      }
      await deps.sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_CAP_MS);
    }
  }
}

const MAX_429_RETRIES = 3;

/**
 * Ephemeral-payload methods: the content ages out during a 429 backoff, so a
 * retry (or a late success) ships stale state. They fail fast with
 * `retryAfter`; the caller (Mirror) paces the retry with fresh content.
 */
const NO_429_RETRY = new Set<string>(["sendRichMessageDraft", "sendChatAction"]);

export class TelegramClient {
  token: string;
  private fetchImpl: FetchLike;
  private sleep: (ms: number) => Promise<void>;

  constructor(token: string, opts: ClientOptions = {}) {
    this.token = token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One Bot API call: JSON POST, ok:false → TgError, 429 → sleep retry_after & retry (max 3).
   *  `opts.signal` (optional): aborting it rejects the in-flight request (used by the poller). */
  async call(method: string, params: Record<string, unknown> = {}, opts?: { signal?: AbortSignal }): Promise<unknown> {
    const url = `https://api.telegram.org/bot${this.token}/${method}`;
    const max429 = NO_429_RETRY.has(method) ? 0 : MAX_429_RETRIES;
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: opts?.signal,
        });
      } catch (err) {
        throw new TgNetworkError(method, err);
      }
      let data: {
        ok: boolean;
        result?: unknown;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      };
      try {
        data = (await res.json()) as typeof data;
      } catch {
        throw new TgNetworkError(method, new Error(`non-JSON response (HTTP ${res.status})`));
      }
      if (data.ok) return data.result;
      const code = data.error_code ?? 0;
      if (code === 429 && attempt < max429) {
        attempt++;
        await this.sleep((data.parameters?.retry_after ?? 3) * 1000);
        continue;
      }
      throw new TgError(method, code, data.description ?? "unknown error", data.parameters?.retry_after);
    }
  }

  getMe(): Promise<TgBotMe> {
    return this.call("getMe") as Promise<TgBotMe>;
  }

  /** Set the global bot menu (idempotent; the caller treats this best-effort). */
  setMyCommands(): Promise<unknown> {
    return this.call("setMyCommands", { commands: BOT_COMMANDS });
  }

  sendMessage(
    chatId: number,
    text: string,
    opts?: { parseMode?: "HTML" | null; replyToId?: number; replyMarkup?: unknown; disableNotification?: boolean },
  ): Promise<TgSentMessage> {
    const p: Record<string, unknown> = { chat_id: chatId, text };
    if (opts?.parseMode) p.parse_mode = opts.parseMode;
    if (opts?.replyToId) p.reply_to_message = { message_id: opts.replyToId };
    if (opts?.replyMarkup) p.reply_markup = opts.replyMarkup;
    if (opts?.disableNotification) p.disable_notification = true;
    return this.call("sendMessage", p) as Promise<TgSentMessage>;
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    opts?: { parseMode?: "HTML" | null; replyMarkup?: unknown },
  ): Promise<boolean> {
    try {
      const p: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
      if (opts?.parseMode) p.parse_mode = opts.parseMode;
      if (opts?.replyMarkup) p.reply_markup = opts.replyMarkup;
      await this.call("editMessageText", p);
      return true;
    } catch (err) {
      if (err instanceof TgError && err.code === 400 && /not modified/i.test(err.description)) return false;
      throw err;
    }
  }

  /** Idempotent: "Message to delete not found" (already deleted / too old) resolves. */
  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
    } catch (err) {
      if (err instanceof TgError && err.code === 400 && /not found/i.test(err.description)) return;
      throw err;
    }
  }

  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<unknown> {
    const p: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) p.text = text;
    return this.call("answerCallbackQuery", p);
  }

  /** Answer an inline query (≤50 results). The results are InlineQueryResultArticle payloads. */
  answerInlineQuery(inlineQueryId: string, results: unknown[], opts?: { cacheTime?: number; isPersonal?: boolean }): Promise<boolean> {
    const p: Record<string, unknown> = { inline_query_id: inlineQueryId, results };
    if (opts?.cacheTime !== undefined) p.cache_time = opts.cacheTime;
    if (opts?.isPersonal) p.is_personal = true;
    return this.call("answerInlineQuery", p) as Promise<boolean>;
  }

  sendRichMessage(
    chatId: number,
    richMessage: InputRichMessage,
    opts?: { replyToId?: number; disableNotification?: boolean; replyMarkup?: unknown },
  ): Promise<TgSentMessage> {
    const p: Record<string, unknown> = { chat_id: chatId, rich_message: richMessage };
    if (opts?.replyToId) p.reply_to_message = { message_id: opts.replyToId };
    if (opts?.disableNotification) p.disable_notification = true;
    if (opts?.replyMarkup) p.reply_markup = opts.replyMarkup;
    return this.call("sendRichMessage", p) as Promise<TgSentMessage>;
  }

  /**
   * Edits a rich message in place (Bot API: editMessageText takes a
   * `rich_message` parameter instead of `text`). Omitting `reply_markup`
   * REMOVES the message's inline keyboard (live-verified) — stamps use this
   * to disable dialog buttons; pass a new markup to replace it. "Message is
   * not modified" is not an error (returns false, like editMessageText).
   */
  async editRichMessage(
    chatId: number,
    messageId: number,
    richMessage: InputRichMessage,
    opts?: { replyMarkup?: unknown },
  ): Promise<boolean> {
    try {
      const p: Record<string, unknown> = { chat_id: chatId, message_id: messageId, rich_message: richMessage };
      if (opts?.replyMarkup) p.reply_markup = opts.replyMarkup;
      await this.call("editMessageText", p);
      return true;
    } catch (err) {
      if (err instanceof TgError && err.code === 400 && /not modified/i.test(err.description)) return false;
      throw err;
    }
  }

  /**
   * Creates or updates an ephemeral draft (~30 s window). `canStop` adds the
   * native Stop button, which produces a `stopped_message_generation` update;
   * `keepOnStop` keeps the draft when Stop is pressed (so the bot can
   * persist it as a real message). Returns true on success, false if the
   * draft no longer exists.
   */
  sendRichMessageDraft(
    chatId: number,
    draftId: number,
    richMessage: InputRichMessage,
    canStop?: boolean,
    keepOnStop?: boolean,
  ): Promise<boolean> {
    const p: Record<string, unknown> = { chat_id: chatId, draft_id: draftId, rich_message: richMessage };
    if (canStop) p.can_stop = true;
    if (keepOnStop) p.keep_on_stop = true;
    return this.call("sendRichMessageDraft", p) as Promise<boolean>;
  }

  getUpdates(offset: number, timeoutSec = 50, signal?: AbortSignal): Promise<TgUpdate[]> {
    return this.call("getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query", "edited_message", "stopped_message_generation", "inline_query", "chosen_inline_result"] }, { signal }) as Promise<TgUpdate[]>;
  }

  /**
   * Multipart POST (multipart/form-data) shared by the file-upload methods.
   * `buildForm()` is called FRESH on every attempt — a consumed FormData body
   * cannot be re-sent, so the 429 retry rebuilds the stream from disk.
   * `duplex: "half"` + `content-length` header for streamed bodies.
   * Shares call()'s response handling: JSON parse, ok:false → TgError,
   * 429 → sleep retry_after & retry (max 3). A pre-flight or mid-stream
   * FileAccessError is rethrown DIRECTLY (never wrapped in TgNetworkError).
   */
  private async callMultipartStream(
    method: string,
    build: () => { body: ReadableStream<Uint8Array>; contentType: string; contentLength: number },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = `https://api.telegram.org/bot${this.token}/${method}`;
    const max429 = NO_429_RETRY.has(method) ? 0 : MAX_429_RETRIES;
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const { body, contentType, contentLength } = build();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": contentType, "content-length": String(contentLength) } as Record<string, string>,
          body,
          duplex: "half",
          ...(signal ? { signal } : {}),
        } as RequestInit);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof FileAccessError) throw err;
        // Walk the .cause chain (bounded, cycle-guard) — Undici may wrap the
        // failure a level or two deep; the preflight/mid-stream failure must
        // reach the caller as the FileAccessError it is.
        let cur: unknown = err;
        for (let depth = 0; depth < 16 && cur !== undefined && cur !== null; depth++) {
          const cause = (cur as { cause?: unknown } | undefined)?.cause;
          if (cause instanceof FileAccessError) throw cause;
          if (cause === cur || cause === undefined || cause === null) break;
          cur = cause;
        }
        throw new TgNetworkError(method, err);
      }
      let data: {
        ok: boolean;
        result?: unknown;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      };
      try {
        data = (await res.json()) as typeof data;
      } catch {
        throw new TgNetworkError(method, new Error(`non-JSON response (HTTP ${res.status})`));
      }
      if (data.ok) return data.result;
      const code = data.error_code ?? 0;
      if (code === 429 && attempt < max429) {
        attempt++;
        await this.sleep((data.parameters?.retry_after ?? 3) * 1000);
        continue;
      }
      throw new TgError(method, code, data.description ?? "unknown error", data.parameters?.retry_after);
    }
  }

  /** Resolve a file_id to its (relative) path via the Bot API file endpoint. */
  getFile(fileId: string): Promise<TgFile> {
    return this.call("getFile", { file_id: fileId }) as Promise<TgFile>;
  }

  /**
   * Download a file by its (relative) file_path: GET the file endpoint.
   * Network failure → TgNetworkError; a non-OK response → TgError with the
   * server's error_code (falling back to the HTTP status).
   */
  async downloadFile(filePath: string): Promise<Uint8Array> {
    const url = `https://api.telegram.org/file/bot${this.token}/${filePath}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "GET" });
    } catch (err) {
      throw new TgNetworkError("downloadFile", err);
    }
    if (!res.ok) {
      let code = res.status;
      let description = "download failed";
      try {
        const data = (await res.json()) as { error_code?: number; description?: string };
        if (typeof data.error_code === "number") code = data.error_code;
        if (typeof data.description === "string" && data.description !== "") description = data.description;
      } catch {
        // non-JSON error body — keep the HTTP status + default description
      }
      throw new TgError("downloadFile", code, description);
    }
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  /**
   * Send one unmodified document (multipart/form-data, streamed from disk).
   * A pre-flight or mid-stream FileAccessError propagates directly (mirror
   * catches it and excludes the file per-file).
   */
  async sendDocument(
    chatId: number,
    file: OutFile,
    opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void; signal?: AbortSignal },
  ): Promise<TgSentMessage> {
    const fields: Record<string, string> = {
      chat_id: String(chatId),
      // Bot API: prevents Telegram's server-side content-type detection from
      // re-classifying an uploaded .webp document as a sticker.
      disable_content_type_detection: "true",
    };
    if (opts?.disableNotification) fields.disable_notification = "true";
    if (opts?.replyToId !== undefined) fields.reply_parameters = JSON.stringify({ message_id: opts.replyToId, allow_sending_without_reply: true });
    const result = await this.callMultipartStream(
      "sendDocument",
      () => buildMultipartStream([file], fields, ["document"], opts?.maxFileBytes, opts?.onProgress, opts?.signal),
      opts?.signal,
    );
    return result as TgSentMessage;
  }

  /** Send 2..10 unmodified documents as a media group (streamed from disk). */
  async sendMediaGroup(
    chatId: number,
    files: OutFile[],
    opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void; signal?: AbortSignal },
  ): Promise<TgSentMessage[]> {
    const fields: Record<string, string> = {
      chat_id: String(chatId),
      // disable_content_type_detection on every InputMediaDocument — same
      // sticker-reclassification guard as sendDocument (JSON boolean here).
      media: JSON.stringify(
        files.map((_, i) => ({
          type: "document",
          media: `attach://f${i}`,
          disable_content_type_detection: true,
        })),
      ),
    };
    if (opts?.disableNotification) fields.disable_notification = "true";
    if (opts?.replyToId !== undefined) fields.reply_parameters = JSON.stringify({ message_id: opts.replyToId, allow_sending_without_reply: true });
    const result = await this.callMultipartStream(
      "sendMediaGroup",
      () => buildMultipartStream(files, fields, files.map((_, i) => `f${i}`), opts?.maxFileBytes, opts?.onProgress, opts?.signal),
      opts?.signal,
    );
    return result as TgSentMessage[];
  }

  /**
   * Start an "upload_document" (etc.) chat action. Fire-and-forget from the
   * caller's perspective — the mirror's heartbeat swallows rejections.
   * Exempt from 429 sleep-and-retry (a short transient pause is not worth it).
   */
  sendChatAction(
    chatId: number,
    action: "upload_document" | "typing" | "upload_photo" | "upload_video" | "upload_audio" | "upload_voice" | "upload_video_note" | "record_video",
  ): Promise<boolean> {
    return this.call("sendChatAction", { chat_id: chatId, action }) as Promise<boolean>;
  }
}
