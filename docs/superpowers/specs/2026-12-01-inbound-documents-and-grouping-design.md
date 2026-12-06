# Design: Inbound Document Attachments & Multi-File Grouping

**Date:** 2026-12-01  
**Branch:** `feat/image-support` (extends [2026-11-27-image-support-design.md](2026-11-27-image-support-design.md))

---

## Intent & Why

Today `pi-tg` only accepts compressed Telegram photos (`message.photo`) and dispatches each Telegram update immediately as its own Pi prompt. Users working from Telegram frequently need to send:
- Uncompressed images ("photo as a file") and videos ("video as a file"),
- Office/data/text files (`.xlsx`, `.docx`, `.txt`, `.md`, `.json`, `.pdf`, `.csv`, `.zip`, etc.),
- Multi-file uploads — including **> 10 files at once**, which Telegram splits into multiple media groups / messages — accompanied by a single caption/instruction.

Extending inbound handling to all document/media attachments and coalescing multi-file sends into one Pi prompt lets the agent inspect and act on the entire set of files in a single turn.

---

## Goals, Non-Goals & Anti-Goals

### Goals
- **Accept all Telegram file/media attachments:** `message.photo`, `message.document` (any file type: uncompressed photos, videos as files, `.xlsx`, `.docx`, `.txt`, `.md`, `.json`, `.pdf`, archives, etc.), plus direct `message.video`, `message.audio`, `message.voice`, and `message.animation`.
- **Coalesce multi-file sends (including > 10 files) into one prompt:** Use album-triggered coalescing with a **1.5 s rolling debounce window** so:
  - A standalone single attachment (`!media_group_id` and no open batch for that chat) dispatches immediately (`0 ms` added latency).
  - An attachment carrying `media_group_id` opens a 1.5 s rolling window for that chat; every subsequent attachment arriving within 1.5 s (same `media_group_id`, a second overflow `media_group_id` for items 11–20, or a solo 11th item with no `media_group_id`) merges into the same batch and resets the 1.5 s timer.
- **Dual delivery for raster images, disk-path delivery for non-images:**
  - Supported raster images (`image/jpeg`, `image/png`, `image/gif`, `image/webp` — from `message.photo` or `message.document`): saved to `tempDir` (`0o600`), referenced via `[Attached image: <path>]`, **and** attached inline as `ImageContent`.
  - All other files (`.xlsx`, `.docx`, `.txt`, `.md`, `.json`, `.pdf`, `.svg`, `.heic`, video, audio, voice, archives, etc.): saved to `tempDir` (`0o600`) with a sanitized original filename preserving the extension, referenced via `[Attached file: <path>]` (no `ImageContent`).
- **Literal captions:** Captions on any attachment (image or non-image) are always treated as literal prompt text (`expandPromptTemplates: false`) — never routed through `/` command parsing, dialog routing, or Pi template expansion.
- **Resilient partial-failure handling:** If individual files in a batch fail to download (e.g. exceed Telegram's 20 MB `getFile` limit), emit `⚠️ <filename>: <reason>` in Telegram and still dispatch the surviving files + caption as one prompt. If all files fail, report `⚠️` and dispatch nothing (no early draft, no prompt).
- **Zero-regression lifecycle:** Integrates cleanly with the existing B6 manual-compaction gate, `SessionBridge` finalize-aware prompt queue (`submitOrQueuePrompt`), `/stop`, and `dispose()`.

### Non-Goals
- Running or configuring a self-hosted Local Bot API server (standard `api.telegram.org` 20 MB `getFile` download limit applies).
- Parsing `.xlsx` / `.docx` / `.pdf` / video inside `pi-tg` — `pi-tg` saves raw bytes to `tempDir` and hands paths to Pi's agent/tools.
- Merging two manually sent standalone single-file messages sent separately without `media_group_id`.

### Anti-Goals
- **Never delay standalone single attachments:** A single photo or document with no `media_group_id` and no active batch must dispatch immediately (`0 ms`).
- **Never execute `/` commands or expand templates from attachment captions:** Even for non-image documents where `images` is empty, `expandPromptTemplates: false` must be passed to Pi.
- **Never trust network-supplied filenames on disk:** Strip path separators, traversal (`..`), NUL/control chars, and Windows-illegal filename characters before writing to `tempDir`.
- **Never violate `tests/boundary.test.ts`:** Only `index.ts` imports `@earendil-works/pi-coding-agent`; `src/**` remains Pi-free with zero new npm runtime dependencies.

---

## Constraints & Live API Facts

1. **Telegram Bot API (`core.telegram.org/bots/api`):**
   - Each attachment in a multi-file send arrives as a **separate `Message` update**. Albums of `2..10` items share `media_group_id?: string`; sends of **> 10 files** split across multiple `media_group_id`s (or a trailing solo item without `media_group_id`), with the caption attached to one of the messages.
   - `Message` media fields: `photo?: TgPhotoSize[]`, `document?: TgDocument`, `video?: TgVideo`, `audio?: TgAudio`, `voice?: TgVoice`, `animation?: TgAnimation` (all carry `file_id`, optional `file_name`, `mime_type`, `file_size`).
   - Public `api.telegram.org` `getFile` rejects files `> 20 MB` (`20 * 1024 * 1024` bytes). Pre-checking `file_size > TG_MAX_DOWNLOAD_BYTES` (when Telegram provides `file_size`) lets us fail fast with a clear message before calling `getFile`, while still handling `getFile` errors when `file_size` is absent.
2. **Pi Coding Agent (`earendil-works/pi`):**
   - `pi.sendUserMessage(content, { deliverAs?, expandPromptTemplates: false })` supports `string` or `(TextContent | ImageContent)[]`.
   - `ImageContent` only supports raster image MIME types (`image/jpeg`, `image/png`, `image/gif`, `image/webp`); Pi's `_normalizePromptImages` auto-resizes each image part per model limits.

---

## Approaches Considered

1. **Approach 1 — Dedicated `InboundMediaCollector` in `src/inbound-media.ts` wired between `route()` and `SessionBridge` *(Chosen)***
   - `router.ts` stays pure, emitting a single `mediaPrompt` action per inbound media update.
   - `src/inbound-media.ts` (Pi-free, fake-timer testable) owns the per-chat 1.5 s rolling coalescing buffer, timer management, flush-before-text/command ordering, and `dispose()` cleanup.
   - `SessionBridge` handles a coalesced `mediaBatchPrompt` action (B6 gate → sequential/concurrent download with per-file `⚠️` exclusion → `submitOrQueuePrompt`).
   - *Why chosen:* Clean separation matching `PendingDialogs` (`src/ui-dialogs.ts`) and `Mirror` (`src/mirror.ts`), keeps `SessionBridge` focused on session control/queueing, and makes 1.5 s coalescing tests instant and deterministic with fake timers.
2. **Approach 2 — Coalescing timers & buffers directly inside `SessionBridge` *(Rejected)***
   - One fewer file, but mixes transport-level album reassembly with session/queue/compaction state inside an already ~1,460-line `SessionBridge`.

---

## Detailed Design

### 1. Telegram Types (`src/telegram-client.ts`)
Extend `TgMessage` with optional fields:
- `media_group_id?: string`
- `document?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number }`
- `video?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number }`
- `audio?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number }`
- `voice?: { file_id: string; file_unique_id: string; mime_type?: string; file_size?: number }`
- `animation?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number }`

### 2. Pure Routing (`src/router.ts`)
- Define `InboundMediaKind = "photo" | "document" | "video" | "audio" | "voice" | "animation"`.
- Define `InboundMediaItem`:
  ```ts
  export interface InboundMediaItem {
    messageId: number;
    fileId: string;
    mediaKind: InboundMediaKind;
    mediaGroupId?: string;
    filename?: string;
    mimeType?: string;
    fileSize?: number;
    caption?: string;
  }
  ```
- Replace `photoPrompt` with two actions (or keep `mediaPrompt` for single routed update and `mediaBatchPrompt` for coalesced dispatch):
  - `{ kind: "mediaPrompt"; chatId: number; item: InboundMediaItem }` — emitted by `route()` whenever `msg.photo` (non-empty), `msg.document`, `msg.video`, `msg.audio`, `msg.voice`, or `msg.animation` is present (checked in order: `photo` → `document` → `animation` → `video` → `audio` → `voice`; note Telegram sets both `animation` and `document` on GIFs, so checking `document` or `animation` consistently picks one without duplicating).
  - `{ kind: "mediaBatchPrompt"; chatId: number; items: InboundMediaItem[]; caption?: string }` — dispatched to `SessionBridge` (produced by `InboundMediaCollector` on flush).
- Preserve exact auth/pairing rules from `photoPrompt`: unpaired `/start` or `/start@...` caption pairs; non-owner → `notAuthorized`; bot sender → `ignore`; paired owner captions are always literal (never `/` commands or dialog answers).

### 3. Coalescing Collector (`src/inbound-media.ts`)
- Export `MEDIA_COALESCE_MS = 1_500`.
- `InboundMediaCollector` takes `{ setTimer, clearTimer, onFlush(batch: { chatId: number; items: InboundMediaItem[]; caption?: string }) => Promise<void> | void, coalesceMs?: number }`.
- **`push(chatId: number, item: InboundMediaItem): void`:**
  1. If `this.disposed`, ignore.
  2. Look up pending batch for `chatId`:
     - **No pending batch AND `!item.mediaGroupId`:** flush immediately (`onFlush({ chatId, items: [item], caption: item.caption })`) — `0 ms` delay for standalone single attachments.
     - **No pending batch AND `item.mediaGroupId` is set:** create pending batch `{ items: [item], timer }` and arm the `coalesceMs` (1.5 s) timer.
     - **Pending batch already open for `chatId`:** push `item` into `batch.items` (whether it has the same `mediaGroupId`, a new overflow `mediaGroupId`, or no `mediaGroupId` at all!) and reset the 1.5 s timer.
- **`flushChat(chatId: number): void`:**
  - Synchronously removes the pending batch for `chatId`, cancels its timer, merges non-empty captions in arrival order (`captions.join("\n\n")`), and invokes `onFlush(...)`.
  - Called automatically when the 1.5 s timer expires, and also called by `index.ts` right before dispatching a non-media owner message (`prompt` or command) so an in-flight batch lands chronologically before a follow-up message.
- **`clearChat(chatId: number): boolean`:** cancels and drops any pending batch for `chatId` (returns `true` if one existed — usable on `/stop` if idle with a pending collector batch).
- **`dispose(): void`:** cancels all timers and clears all pending batches.

### 4. Inbound File Persistence & Raster Detection (`src/files.ts`)
- Export `TG_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024` (20 MB).
- Export `sanitizeInboundFilename(raw: string | undefined, fallbackExt: string): string`:
  - Takes `basename`-equivalent after stripping `/` and `\`, replaces Windows-illegal & control chars (`<>:"|?*\x00-\x1f`) with `_`, strips leading dots/spaces, caps length to 120 chars preserving extension, and falls back to `attachment.<ext>` if empty.
- Export `isInlineImageMime(mimeType: string | undefined): boolean`:
  - Returns `true` iff `mimeType` is `"image/jpeg" | "image/png" | "image/gif" | "image/webp"`.
- Export `saveInboundAttachment(dir: string, chatId: number, messageId: number, bytes: Uint8Array, meta: { mediaKind: InboundMediaKind; filename?: string; mimeType?: string }): { path: string; isImage: boolean; mimeType?: string; base64?: string }`:
  - If `mediaKind === "photo"`: delegates to existing `saveInboundPhoto` (`photo-<chatId>-<messageId>.<ext>`, `isImage: true`, `mimeType`, `base64`).
  - Otherwise:
    - Sniff magic bytes (only recognizing JPEG/PNG/GIF/WebP — no JPEG default for non-photos!) to detect whether a `document` is a Pi-supported raster image (also matching `meta.mimeType` / extension if consistent, preferring magic bytes so mislabeled files don't break vision APIs).
    - Write unmodified `bytes` to `join(dir, \`file-${chatId}-${messageId}-${safeName}\`)` with `{ mode: 0o600 }`.
    - If raster image (`JPEG | PNG | GIF | WebP`): return `{ path, isImage: true, mimeType, base64: Buffer.from(bytes).toString("base64") }`.
    - Otherwise: return `{ path, isImage: false, mimeType: meta.mimeType }`.

### 5. Bridge Dispatch & Pi Wiring (`src/session-bridge.ts`, `src/wiring.ts`, `index.ts`)
- **`TelegramPi.sendPrompt` (`src/session-bridge.ts`, `src/wiring.ts`):**
  - Update signature to `sendPrompt(text: string, deliverAs: "now" | "steer", opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean } | PiImageInput[])` (or clean `opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean }`) so `makeTelegramPi` passes `expandPromptTemplates: false` whenever `opts?.expandPromptTemplates === false` — even when `images` is empty (non-image documents!).
- **`BridgeDeps.downloadAttachment`:**
  - Replaces `downloadPhoto`: `downloadAttachment?(item: InboundMediaItem, chatId: number): Promise<SavedAttachment>`.
  - Wired in `index.ts`: pre-checks `item.fileSize > TG_MAX_DOWNLOAD_BYTES` (throws clear `"exceeds Telegram's 20 MB bot download limit"`), calls `client.getFile(item.fileId)` + `client.downloadFile(f.file_path)`, and calls `saveInboundAttachment(getTempDir(), chatId, item.messageId, bytes, item)`.
- **`SessionBridge` `case "mediaBatchPrompt"`:**
  1. B6 manual-compaction gate (identical to `photoPrompt`: reject before downloading any files, re-raise compact draft).
  2. Download items in order (preserving arrival order); catch errors per item → record `⚠️ <label>: <msg>` without aborting siblings.
  3. Send any per-item `⚠️` warnings (`parseMode: null`).
  4. If zero items succeeded, return (no `onPromptAccepted`, no spinner draft, no prompt).
  5. Build prompt text:
     - Attachment lines in arrival order: `[Attached image: <path>]` when `isImage`, `[Attached file: <path>]` otherwise.
     - Combine optional `caption` + `"\n\n"` + `attachmentLines.join("\n")`.
     - Collect `images: PiImageInput[]` for items where `isImage === true`.
  6. Call `submitOrQueuePrompt(action.chatId, text, { images: images.length > 0 ? images : undefined, expandPromptTemplates: false })` — reusing the entire finalize-aware bridge queue (`pendingPrompts` stores `expandPromptTemplates?: boolean` alongside `images`).
- **`index.ts` wiring:**
  - Instantiate `InboundMediaCollector` per polling generation (disposed alongside `bridge?.dispose()` in `startPolling()`, `runConfig()`, `session_start`, and `session_shutdown`).
  - Route `action.kind === "mediaPrompt"` into `mediaCollector.push(action.chatId, action.item)` (fire-and-forget flush errors contained via `safe()`).
  - Flush any open collector batch for `action.chatId` before dispatching non-media owner prompts/commands (except `/stop`, which clears any pending batch cleanly if idle).

---

## Left to the Builder / Verification Plan
- Unit tests:
  - `tests/router.test.ts`: `document`, `video`, `audio`, `voice`, `animation`, `photo` + `media_group_id`, auth/pairing, literal captions.
  - `tests/inbound-media.test.ts` (new): solo immediate flush (`0 ms`), `media_group_id` 1.5 s rolling window, > 10 files spanning 2 `media_group_id`s + solo 11th file merging into 1 batch, caption merging, `flushChat`, `clearChat`, `dispose`.
  - `tests/files.test.ts`: `sanitizeInboundFilename` (traversal, Windows chars, long names, missing filename), `saveInboundAttachment` (raster PNG/JPG document → `isImage: true` + `base64`; `.xlsx`/`.docx`/`.json`/`.svg`/`.mp4` → `isImage: false`, no `base64`, `0o600`, exact bytes).
  - `tests/bridge-photos.test.ts` / `tests/bridge-queue.test.ts`: mixed photo + document batches, partial failure (> 20 MB) sends `⚠️` and dispatches survivors, all-fail sends `⚠️` and dispatches nothing, non-image document with `/status` caption passes `expandPromptTemplates: false` through both direct and queued paths.
  - `tests/index-smoke.test.ts`: end-to-end multi-document upload (> 10 items across 2 groups) coalesced into one `sendUserMessage` call.
- Docs: Update [README.md](../../../README.md) and [docs/development.md](../../development.md) to reflect inbound documents + multi-file grouping.
