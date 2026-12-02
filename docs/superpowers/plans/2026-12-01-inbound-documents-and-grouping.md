# Inbound Document Attachments & Multi-File Grouping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Accept all Telegram inbound file/media attachments (`photo`, `document`, `video`, `audio`, `voice`, `animation`) with literal captions and coalesce multi-file uploads (including > 10 files split across Telegram albums) into a single Pi prompt via a 1.5 s rolling window.

**Architecture:** `src/files.ts` sanitizes filenames, sniffs raster-image magic bytes (`jpeg`/`png`/`gif`/`webp`), and persists inbound files (`0o600`). A new Pi-free `InboundMediaCollector` (`src/inbound-media.ts`) sits between `route()` (`src/router.ts`) and `SessionBridge` (`src/session-bridge.ts`), dispatching solo attachments immediately (`0 ms`) and coalescing `media_group_id` albums plus any overflow items (`11..N`) arriving within `1_500 ms` into one `mediaBatchPrompt`. `SessionBridge` downloads each item with per-file `⚠️` partial-failure isolation and submits one prompt with `expandPromptTemplates: false` through the existing finalize-aware queue.

**Tech Stack:** TypeScript (strict, Node ≥ 22.19 native type-stripping), `node:test`, `node:fs`, `node:path`, zero new runtime dependencies.

**Spec:** [docs/superpowers/specs/2026-12-01-inbound-documents-and-grouping-design.md](../specs/2026-12-01-inbound-documents-and-grouping-design.md)

## Global Constraints

- Only root `index.ts` may import `@earendil-works/pi-coding-agent`; `src/**` and `tests/**` must remain Pi-free (`tests/boundary.test.ts`).
- Zero new npm runtime dependencies; Node ≥ 22.19.0.
- Public Telegram Bot API `getFile` download limit is `20 MB` (`20 * 1024 * 1024` bytes).
- Standalone single attachments (`!mediaGroupId` and no open batch for that chat) must dispatch with `0 ms` delay.
- Album-triggered rolling coalesce window is `1_500 ms` (`MEDIA_COALESCE_MS`).
- Raster images (`image/jpeg`, `image/png`, `image/gif`, `image/webp`) emit `[Attached image: <path>]` + inline `ImageContent`; all other files emit `[Attached file: <path>]` only.
- All attachment captions (image or non-image) are literal (`expandPromptTemplates: false`).
- Saved inbound files use mode `0o600` inside `tempDir` with sanitized filenames (never trusting raw network paths).

## Review Focus

1. **Telegram sets both `animation` and `document` on GIF/MP4 animations:** `route()` must emit exactly one `mediaPrompt`, never duplicate it (pinned in Task 4).
2. **Mislabeled raster-image document (e.g. `.png` filename / `image/png` MIME containing SVG or corrupt bytes):** magic-byte sniffing must govern `isImage` so non-raster bytes never produce `ImageContent` (pinned in Task 1).
3. **> 10 attachments split into 10 (`media_group_id: "g1"`) + 1 solo (`media_group_id: undefined`) within 1.5 s:** the 11th solo item must merge into the open batch rather than flushing ahead of items 1–10 (pinned in Task 2).
4. **Non-image document (`.xlsx`) with a `/`-prefixed caption (`/status check`) queued while `Mirror.isFinalizing()` is `true`:** `expandPromptTemplates: false` must survive `pendingPrompts` and reach `pi.sendUserMessage` even with `images` unset (pinned in Task 3).
5. **Plain text message or `/stop` arriving while a 1.5 s media batch is open:** plain text flushes the open batch first (chronological order); `/stop` while idle clears the open batch instead of replying `"Nothing to stop — session is idle."` and letting the timer fire 1 s later (pinned in Task 4).

---

## File Structure

- **Modify `src/files.ts`:** Add `TG_MAX_DOWNLOAD_BYTES`, `InboundMediaKind`, `SavedAttachment`, `sanitizeInboundFilename`, `isInlineImageMime`, `sniffRasterImageMime`, `saveInboundAttachment`.
- **Create `src/inbound-media.ts`:** `MEDIA_COALESCE_MS = 1_500`, `InboundMediaItem`, `InboundMediaBatch`, `InboundMediaCollector` (`push`, `flushChat`, `clearChat`, `hasPending`, `dispose`).
- **Modify `src/telegram-client.ts`:** Extend `TgMessage` with `media_group_id`, `document`, `video`, `audio`, `voice`, `animation` types.
- **Modify `src/router.ts`:** Add `mediaPrompt` and `mediaBatchPrompt` to `TgAction`; route `photo`, `document`, `animation`, `video`, `audio`, `voice` → `mediaPrompt`; retire `photoPrompt`.
- **Modify `src/wiring.ts`:** Update `makeTelegramPi.sendPrompt` to honor explicit `expandPromptTemplates: false` even when `images` is absent.
- **Modify `src/session-bridge.ts`:** Update `TelegramPi.sendPrompt` & `pendingPrompts` for `expandPromptTemplates?: boolean`; add `BridgeDeps.downloadAttachment` and `case "mediaBatchPrompt"` (B6 gate, per-file `⚠️` partial failure, `[Attached image/file: <path>]` assembly); retire `photoPrompt` / `downloadPhoto` in Task 4.
- **Modify `index.ts`:** Wire `InboundMediaCollector` per polling generation, `downloadAttachment` (with 20 MB pre-check), flush-before-text, `/stop` clear, and `dispose()`.
- **Tests:** `tests/files.test.ts`, `tests/inbound-media.test.ts` (new), `tests/wiring.test.ts`, `tests/bridge-photos.test.ts`, `tests/bridge-queue.test.ts`, `tests/router.test.ts`, `tests/fake-pi.ts`, `tests/index-smoke.test.ts`.
- **Docs:** `README.md`, `docs/development.md`.

---

### Task 1: Inbound Attachment Persistence, Filename Sanitization & Raster Sniffing (`src/files.ts`)

**Files:**
- Modify: `src/files.ts:103-170`
- Test: `tests/files.test.ts`

**Interfaces:**
- Consumes: existing `sniffImageMime`, `saveInboundPhoto`, `MIME_BY_EXT` in `src/files.ts`.
- Produces (exported from `src/files.ts`):
  - `export const TG_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;`
  - `export type InboundMediaKind = "photo" | "document" | "video" | "audio" | "voice" | "animation";`
  - `export interface SavedAttachment { path: string; isImage: boolean; mimeType?: string; base64?: string; }`
  - `export function isInlineImageMime(mimeType: string | undefined): boolean`
  - `export function sniffRasterImageMime(bytes: Uint8Array): { mimeType: string; ext: string } | undefined`
  - `export function sanitizeInboundFilename(raw: string | undefined, fallbackExt: string): string`
  - `export function saveInboundAttachment(dir: string, chatId: number, messageId: number, bytes: Uint8Array, meta: { mediaKind: InboundMediaKind; filename?: string; mimeType?: string }): SavedAttachment`

- [x] **Step 1: Write failing tests in `tests/files.test.ts`**

Add tests asserting:
1. `sanitizeInboundFilename`:
   - `"../../etc/passwd"` → `"passwd"` (no `/` or `..`)
   - `'a\\b\\my:file*?.xlsx'` → `'my_file__.xlsx'` (strips path prefix, replaces Windows-illegal & control chars)
   - `undefined` / `""` / `"..."` with `fallbackExt: "ogg"` → `"attachment.ogg"`
   - 200-char basename with `".docx"` → length `<= 120` and still ends with `".docx"`
2. `sniffRasterImageMime`:
   - JPEG / PNG / GIF / WebP magic bytes → matching `{ mimeType, ext }`
   - Non-raster bytes (`"<svg></svg>"`, `"PK\x03\x04"`, empty) → `undefined` (never defaults to JPEG)
3. `saveInboundAttachment`:
   - `mediaKind: "photo"` → writes `photo-<chatId>-<messageId>.jpg` (`0o600`), `{ isImage: true, mimeType: "image/jpeg", base64 }`
   - `mediaKind: "document"` with PNG magic bytes and `filename: "shot.png"` → writes `file-<chatId>-<messageId>-shot.png` (`0o600`), `{ isImage: true, mimeType: "image/png", base64 }`
   - `mediaKind: "document"` with `filename: "fake.png"`, `mimeType: "image/png"`, but `<svg>` bytes (Review Focus #2) → writes `file-<chatId>-<messageId>-fake.png`, `{ isImage: false, base64: undefined }`
   - `mediaKind: "document"` with `.xlsx` bytes and `filename: "Q1 report.xlsx"` → writes `file-<chatId>-<messageId>-Q1 report.xlsx` (`0o600`), exact bytes on disk, `{ isImage: false, mimeType: ..., base64: undefined }`
   - `mediaKind: "voice"` with no `filename`, `mimeType: "audio/ogg"` → writes `file-<chatId>-<messageId>-attachment.ogg` (or `voice.ogg`), `{ isImage: false }`

- [x] **Step 2: Run test to verify it fails**

Run: `node --test tests/files.test.ts`  
Expected: FAIL (`sanitizeInboundFilename` / `saveInboundAttachment` not exported).

- [x] **Step 3: Implement the exports in `src/files.ts`**

- `sniffRasterImageMime(bytes)`: same 4 magic-byte checks as `sniffImageMime` (JPEG/PNG/GIF/WebP), returning `undefined` on no match; refactor `sniffImageMime` to `sniffRasterImageMime(bytes) ?? { mimeType: "image/jpeg", ext: "jpg" }`.
- `isInlineImageMime(m)`: `m === "image/jpeg" || m === "image/png" || m === "image/gif" || m === "image/webp"`.
- `sanitizeInboundFilename(raw, fallbackExt)`: split on `/[/\\]/` taking last segment, replace `/[<>:"|?*\x00-\x1f]/g` with `"_"`, strip leading dots/spaces, cap to 120 chars preserving extension, fallback to `attachment.${fallbackExt.replace(/^\./, "") || "bin"}`.
- `saveInboundAttachment`: for `mediaKind === "photo"` delegate to `saveInboundPhoto` (`isImage: true`); otherwise pick fallback extension from `meta.mimeType` / `mediaKind` (`voice → ogg`, `video → mp4`, `audio → mp3`, `animation → mp4`, else `bin`), write unmodified `bytes` to `join(dir, \`file-${chatId}-${messageId}-${safeName}\`)` with `{ mode: 0o600 }`, and set `isImage: true` + `base64` iff `mediaKind === "document"` and `sniffRasterImageMime(bytes)` returns a match.

- [x] **Step 4: Run tests to verify pass**

Run: `./node_modules/.bin/tsc --noEmit` and `node --test tests/files.test.ts tests/boundary.test.ts`  
Expected: PASS, 0 TS errors.

- [x] **Step 5: Commit**

```bash
git add src/files.ts tests/files.test.ts
git commit -m "feat: add inbound attachment sanitization, raster sniffing, and persistence"
```

---

### Task 2: `InboundMediaCollector` 1.5 s Rolling Coalescer (`src/inbound-media.ts`)

**Files:**
- Create: `src/inbound-media.ts`
- Create: `tests/inbound-media.test.ts`

**Interfaces:**
- Consumes: `InboundMediaKind` from `./files.ts`.
- Produces (exported from `src/inbound-media.ts`):
  - `export const MEDIA_COALESCE_MS = 1_500;`
  - `export interface InboundMediaItem { messageId: number; fileId: string; mediaKind: InboundMediaKind; mediaGroupId?: string; filename?: string; mimeType?: string; fileSize?: number; caption?: string; }`
  - `export interface InboundMediaBatch { chatId: number; items: InboundMediaItem[]; caption?: string; }`
  - `export interface InboundMediaCollectorDeps { setTimer(fn: () => void, ms: number): unknown; clearTimer(handle: unknown): void; onFlush(batch: InboundMediaBatch): void; coalesceMs?: number; }`
  - `export class InboundMediaCollector` with `push(chatId: number, item: InboundMediaItem): void`, `flushChat(chatId: number): boolean`, `clearChat(chatId: number): boolean`, `hasPending(chatId: number): boolean`, `dispose(): void`.

- [x] **Step 1: Write failing tests in `tests/inbound-media.test.ts`**

Using a tiny fake timer harness (`advance(ms)`):
1. Solo item (`!mediaGroupId`, no open batch) → `onFlush` fires synchronously (`0 ms`), `hasPending(chatId) === false`.
2. Album (`mediaGroupId: "g1"`, 3 items arriving 300 ms apart, caption on item 0) → no flush until `1_500 ms` after item 2, then 1 `onFlush` with all 3 items in order and merged caption.
3. **> 10 files across 2 groups + solo 11th item (Review Focus #3):** 10 items with `mediaGroupId: "g1"` + 4 items with `mediaGroupId: "g2"` (arriving 400 ms later) + 1 item with `mediaGroupId: undefined` (arriving 400 ms later) → all 15 merge into **one** `onFlush` 1,500 ms after item 15.
4. Multiple captions in one batch → joined with `"\n\n"` in arrival order; whitespace-only captions omitted.
5. `flushChat(chatId)` while batch is open → cancels timer, flushes immediately, returns `true`; subsequent timer advance does not double-flush.
6. `clearChat(chatId)` → cancels timer, drops items without calling `onFlush`, returns `true` (`false` when nothing pending).
7. `dispose()` → cancels all timers across all chats, drops pending items, ignores subsequent `push()`.

- [x] **Step 2: Run test to verify it fails**

Run: `node --test tests/inbound-media.test.ts`  
Expected: FAIL (module `../src/inbound-media.ts` not found).

- [x] **Step 3: Implement `src/inbound-media.ts`**

- Keep `private pending = new Map<number, { items: InboundMediaItem[]; timer: unknown }>()`.
- On `push(chatId, item)`: if `disposed` return; if `!existing && !item.mediaGroupId` call `onFlush({ chatId, items: [item], ...(item.caption ? { caption: item.caption } : {}) })` immediately; else append to `existing` (or create new entry), cancel prior timer if any, and arm `setTimer(() => this.flushChat(chatId), this.coalesceMs)`.
- On `flushChat(chatId)`: delete entry from `pending`, `clearTimer(entry.timer)`, merge non-empty `item.caption`s with `"\n\n"`, invoke `onFlush`.

- [x] **Step 4: Run tests to verify pass**

Run: `./node_modules/.bin/tsc --noEmit` and `node --test tests/inbound-media.test.ts tests/boundary.test.ts`  
Expected: PASS, 0 TS errors.

- [x] **Step 5: Commit**

```bash
git add src/inbound-media.ts tests/inbound-media.test.ts
git commit -m "feat: add InboundMediaCollector with 1.5s album-triggered coalescing"
```

---

### Task 3: Literal `sendPrompt`, `downloadAttachment` & `mediaBatchPrompt` Dispatch (`src/wiring.ts`, `src/session-bridge.ts`, `src/router.ts`)

**Files:**
- Modify: `src/router.ts:19-58` (add `mediaBatchPrompt` & `mediaPrompt` to `TgAction` — keep `photoPrompt` until Task 4 switches `index.ts`)
- Modify: `src/wiring.ts:182-201`
- Modify: `src/session-bridge.ts:67-76, 178-186, 350-355, 447-554, 966-997`
- Modify: `tests/fake-pi.ts`
- Test: `tests/wiring.test.ts`, `tests/bridge-photos.test.ts`, `tests/bridge-queue.test.ts`

**Interfaces:**
- Consumes: `SavedAttachment` (`./files.ts`), `InboundMediaItem` (`./inbound-media.ts`).
- Produces:
  - `TelegramPi.sendPrompt(text: string, deliverAs: "now" | "steer", opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean }): void` (in `src/session-bridge.ts` & `src/wiring.ts`).
  - `BridgeDeps.downloadAttachment?(item: InboundMediaItem, chatId: number): Promise<SavedAttachment>`.
  - `SessionBridge` `case "mediaBatchPrompt"` handling B6 compaction gate, per-item download + `⚠️ <label>: <msg>` partial failures, `[Attached image: <path>]` / `[Attached file: <path>]` prompt assembly, and `submitOrQueuePrompt(..., { images, expandPromptTemplates: false })` preserving `expandPromptTemplates` through `pendingPrompts`.

- [x] **Step 1: Write failing tests**

1. In `tests/wiring.test.ts`:
   - `makeTelegramPi.sendPrompt("hi", "now", { expandPromptTemplates: false })` (no `images`) calls `pi.sendUserMessage("hi", { expandPromptTemplates: false })`.
   - `makeTelegramPi.sendPrompt("hi", "steer", { images: [...], expandPromptTemplates: false })` calls `pi.sendUserMessage([{ type: "text", text: "hi" }, ...images], { deliverAs: "steer", expandPromptTemplates: false })`.
2. In `tests/bridge-photos.test.ts`:
   - `mediaBatchPrompt` with 1 raster image + 1 `.xlsx` document + caption `"/status check these"` → calls `downloadAttachment` for both, dispatches 1 prompt with text `"/status check these\n\n[Attached image: <p1>]\n[Attached file: <p2>]"`, `images: [img1]`, `expandPromptTemplates: false`.
   - `mediaBatchPrompt` with non-image `.xlsx` only + caption `"/status"` → `images` is `undefined`, `expandPromptTemplates: false`!
   - `mediaBatchPrompt` partial failure (item 1 throws `"exceeds Telegram's 20 MB bot download limit"`, item 2 succeeds) → sends `⚠️ big.zip: exceeds Telegram's 20 MB bot download limit` (`parseMode: null`) AND still dispatches item 2 + caption.
   - `mediaBatchPrompt` all items fail → sends `⚠️` lines, `onPromptAccepted` NOT called, `sendPrompt` NOT called.
   - `mediaBatchPrompt` while manual compaction is in flight → B6 rejection, 0 `downloadAttachment` calls, compact draft re-raised.
3. In `tests/bridge-queue.test.ts` (Review Focus #4):
   - Queued `mediaBatchPrompt` with a non-image `.xlsx` + caption `"/status check"` while `isFinalizing()` is `true` → after `whenFinalized()` resolves, dispatches with `expandPromptTemplates: false` and `images: undefined`.

- [x] **Step 2: Run tests to verify failure**

Run: `node --test tests/wiring.test.ts tests/bridge-photos.test.ts tests/bridge-queue.test.ts`  
Expected: FAIL.

- [x] **Step 3: Implement updates in `src/router.ts`, `src/wiring.ts`, `src/session-bridge.ts`, `tests/fake-pi.ts`**

- Add `mediaPrompt` and `mediaBatchPrompt` variants to `TgAction` in `src/router.ts` (importing `InboundMediaItem` from `./inbound-media.ts`).
- Update `TelegramPi.sendPrompt` (`src/session-bridge.ts`), `makeTelegramPi.sendPrompt` (`src/wiring.ts`), and `FakePi.sendPrompt` (`tests/fake-pi.ts`) to accept `opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean }` (defaulting `expandPromptTemplates` to `true` when omitted and `images` is empty, `false` when `opts?.expandPromptTemplates === false` or `images?.length > 0`).
- Store `expandPromptTemplates?: boolean` on `pendingPrompts` items in `SessionBridge` and forward `{ images, expandPromptTemplates }` in both `submitOrQueuePrompt` and `drain()`.
- Add `BridgeDeps.downloadAttachment` and `case "mediaBatchPrompt"` in `SessionBridge.handle()` (keeping `case "photoPrompt"` delegating or intact until Task 4 removes it).

- [x] **Step 4: Run tests to verify pass**

Run: `./node_modules/.bin/tsc --noEmit` and `node --test tests/wiring.test.ts tests/bridge-*.test.ts tests/boundary.test.ts`  
Expected: PASS, 0 TS errors.

- [x] **Step 5: Commit**

```bash
git add src/router.ts src/wiring.ts src/session-bridge.ts tests/fake-pi.ts tests/wiring.test.ts tests/bridge-photos.test.ts tests/bridge-queue.test.ts
git commit -m "feat: add mediaBatchPrompt dispatch, partial-failure handling, and literal sendPrompt"
```

---

### Task 4: Telegram Media Types, `route()`, `index.ts` Collector Wiring, E2E Tests & Docs

**Files:**
- Modify: `src/telegram-client.ts:202-226`
- Modify: `src/router.ts:44, 169-185` (emit `mediaPrompt` for all 6 media types; retire `photoPrompt`)
- Modify: `src/session-bridge.ts` (retire `photoPrompt` & `downloadPhoto`)
- Modify: `index.ts:23, 88-115, 228-245, 342-370, 562-567, 740-745, 779-785`
- Modify: `tests/router.test.ts`, `tests/bridge-photos.test.ts`, `tests/bridge-queue.test.ts`, `tests/index-smoke.test.ts`
- Modify: `README.md`, `docs/development.md`

**Interfaces:**
- Consumes: `TG_MAX_DOWNLOAD_BYTES`, `saveInboundAttachment` (`./src/files.ts`), `InboundMediaCollector` (`./src/inbound-media.ts`), `mediaPrompt` / `mediaBatchPrompt` (`./src/router.ts`).
- Produces: Complete end-to-end inbound document/media support + 1.5 s coalescing wired in `index.ts`.

- [x] **Step 1: Write failing tests**

1. In `tests/router.test.ts`:
   - `message.photo` (with and without `media_group_id`) → `{ kind: "mediaPrompt", chatId, item: { mediaKind: "photo", fileId: largest, mediaGroupId?, caption? } }`.
   - `message.document` (`.xlsx`, uncompressed `.png`, `file_name`, `mime_type`, `file_size`, `media_group_id`) → `mediaPrompt` with `mediaKind: "document"` and literal caption (never `/` command parsed).
   - `message.video`, `message.audio`, `message.voice`, `message.animation` → `mediaPrompt` with matching `mediaKind`.
   - **Review Focus #1:** message carrying BOTH `animation` and `document` → emits exactly one `mediaPrompt` (no duplicate).
   - Unpaired `/start` caption on a document pairs; non-owner → `notAuthorized`; bot → `ignore`.
2. In `tests/index-smoke.test.ts`:
   - E2E multi-document upload: **12 documents** (10 with `media_group_id: "g1"`, 2 with `media_group_id: "g2"`, caption on item 1, mix of PNG document + `.xlsx` document) → coalesced after 1.5 s into **one** `pi.sendUserMessage` call containing `[Attached image: ...]` + `[Attached file: ...]` lines, PNG `ImageContent` only for the PNG, and `expandPromptTemplates: false`.
   - **Review Focus #5:** plain text message arriving while a `media_group_id` batch is open flushes the batch *before* the text prompt; `/stop` while idle with a pending collector batch clears the batch and replies `"⏹️ Cleared queued message(s)."` without dispatching the batch when the timer elapses.

- [x] **Step 2: Run tests to verify failure**

Run: `node --test tests/router.test.ts tests/index-smoke.test.ts`  
Expected: FAIL.

- [x] **Step 3: Implement wiring across `src/telegram-client.ts`, `src/router.ts`, `src/session-bridge.ts`, `index.ts`**

- `src/telegram-client.ts`: add `TgDocument`, `TgVideo`, `TgAudio`, `TgVoice`, `TgAnimation` and fields on `TgMessage` (+ `media_group_id?: string`).
- `src/router.ts`: extract media from `msg` in priority order `photo → animation → document → video → audio → voice`, emit `{ kind: "mediaPrompt", chatId, item }`, remove `photoPrompt`.
- `src/session-bridge.ts`: remove retired `case "photoPrompt"` and `downloadPhoto` from `BridgeDeps` (migrate any remaining `photoPrompt` test fixtures in `tests/bridge-photos.test.ts` and `tests/bridge-queue.test.ts` to `mediaBatchPrompt`).
- `index.ts`:
  - Wire `downloadAttachment` in `BridgeDeps`: if `item.fileSize !== undefined && item.fileSize > TG_MAX_DOWNLOAD_BYTES` throw `new Error("exceeds Telegram's 20 MB bot download limit")`; call `client!.getFile(item.fileId)` → `client!.downloadFile(f.file_path)` → `saveInboundAttachment(getTempDir(), chatId, item.messageId, bytes, item)`.
  - Instantiate `mediaCollector = new InboundMediaCollector({ setTimer, clearTimer, onFlush: (batch) => safe(bridge?.dispatch({ kind: "mediaBatchPrompt", ...batch })) })` in `startPolling()`; call `mediaCollector?.dispose()` next to `bridge?.dispose()` in `startPolling()`, `runConfig()`, `session_start`, and `session_shutdown`.
  - In `handleUpdate`:
    - If `action.kind === "mediaPrompt"`: `mediaCollector?.push(action.chatId, action.item); return;`
    - If `action.kind === "stop"` and `piAdapter?.isIdle()` and `mediaCollector?.clearChat(action.chatId)`: `await out.send(action.chatId, "⏹️ Cleared queued message(s)."); return;`
    - Before dispatching any other owner `prompt` or `/tg` command (when `"chatId" in action`): `mediaCollector?.flushChat(action.chatId)`.
- Update `README.md` (`## Images & file attachments` and `## Known limitations (v1)`) and `docs/development.md` (add `src/inbound-media.ts` row, update `src/files.ts` and `src/router.ts` rows).

- [x] **Step 4: Run full verification**

Run: `./node_modules/.bin/tsc --noEmit` and `node --test`  
Expected: 0 TS errors; all tests pass (0 failures), including `tests/boundary.test.ts`.

- [x] **Step 5: Commit**

```bash
git add src/telegram-client.ts src/router.ts src/session-bridge.ts index.ts tests/router.test.ts tests/bridge-photos.test.ts tests/bridge-queue.test.ts tests/index-smoke.test.ts README.md docs/development.md
git commit -m "feat: support inbound documents/media and 1.5s multi-file coalescing"
```
