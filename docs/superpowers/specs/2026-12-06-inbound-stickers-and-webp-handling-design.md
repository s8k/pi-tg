# Design: Inbound Sticker Support & Outbound WebP Handling

**Date:** 2026-12-06  
**Branch:** `feat/image-support-improvements` (extends [2026-12-01-inbound-documents-and-grouping-design.md](2026-12-01-inbound-documents-and-grouping-design.md))

---

## 1. Context & Problem

1. **Inbound `.webp` images silently dropped as stickers:**
   Telegram Desktop and Telegram's backend automatically ingest `.webp` files as `message.sticker` (`is_animated: false`, `is_video: false`) even when the user sends a `.webp` image as a document/uncompressed file. Because `src/router.ts` (`extractMediaItem`) only extracts `photo → animation → document → video → audio → voice`, `route()` returns `{ kind: "ignore" }` and silently drops the message.
2. **Outbound `.webp` documents risk server-side sticker conversion:**
   `src/telegram-client.ts` does not pass Telegram Bot API's `disable_content_type_detection: true` on `sendDocument` or `sendMediaGroup`, allowing Telegram to re-classify uploaded `.webp` documents as stickers.

---

## 2. Goals & Requirements

1. **Inbound static stickers (`.webp`):**
   - Route `message.sticker` through the existing `mediaPrompt` → `InboundMediaCollector` → `mediaBatchPrompt` pipeline.
   - Download unmodified bytes (subject to the existing 20 MB `TG_MAX_DOWNLOAD_BYTES` check), save to `tempDir` (`mode 0o600`), sniff magic bytes via `sniffRasterImageMime(bytes)`, and deliver as **both** `[Attached image: <path>]` **and** inline `ImageContent` (`image/webp`, base64) — matching photos and raster-image documents.
2. **Inbound animated (`.tgs`) and video (`.webm`) stickers:**
   - Persist unmodified bytes to `tempDir` (`mode 0o600`) with `.tgs` / `.webm` extension and deliver as `[Attached file: <path>]` with **no** `ImageContent` — uniform with `video`, `animation`, `audio`, and `voice`.
   - Magic-byte sniffing governs `isImage`, so non-raster bytes can never produce an `ImageContent` even if Telegram flags are unexpected.
3. **Outbound `disable_content_type_detection: true`:**
   - Pass `disable_content_type_detection: "true"` in `TelegramClient.sendDocument()` multipart fields.
   - Pass `disable_content_type_detection: true` on every `InputMediaDocument` object in `TelegramClient.sendMediaGroup()`.

---

## 3. Constraints & Invariants

- **Module boundaries:** Keep `src/**` Pi-free (`tests/boundary.test.ts` enforces that only `index.ts` imports `@earendil-works/pi-coding-agent`). Add zero new runtime dependencies.
- **Auth & pairing rules:** Keep existing `route()` media auth intact — bot sender → `ignore`; unpaired or non-owner → `notAuthorized`; paired owner → `mediaPrompt`.
- **No coalescing or bridge changes required:** `src/inbound-media.ts`, `src/session-bridge.ts`, and `index.ts` already handle any `InboundMediaKind` generically:
  - Standalone stickers carry no `media_group_id` and flush immediately (`0 ms`).
  - Stickers arriving during an open `media_group_id` window fold into that batch automatically.
  - Download failure warnings use `item.filename ?? item.mediaKind` (`⚠️ sticker: <reason>`).
- **Telegram Bot API reference (`https://core.telegram.org/bots/api`):**
  - `Sticker` has `file_id`, `file_unique_id`, `type`, `width`, `height`, `is_animated`, `is_video`, optional `thumbnail`, `emoji`, `set_name`, `file_size`, and **no** `file_name` or `mime_type`.
  - `sendDocument` accepts `disable_content_type_detection?: Boolean` (serialized as `"true"` in `multipart/form-data`).
  - `InputMediaDocument` (inside `sendMediaGroup`'s `media` JSON array) accepts `disable_content_type_detection?: Boolean` (JSON boolean `true`).

---

## 4. File-by-File Changes

### 4.1 `src/telegram-client.ts`

1. **Add `TgSticker` type & `TgMessage.sticker` field** (lines 252–332):
   ```ts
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
   ```
   Add `sticker?: TgSticker;` to `TgMessage`.

2. **Add `disable_content_type_detection` in `sendDocument()`** (lines 785–799):
   ```ts
   const fields: Record<string, string> = {
     chat_id: String(chatId),
     disable_content_type_detection: "true",
   };
   ```

3. **Add `disable_content_type_detection` in `sendMediaGroup()`** (lines 802–819):
   ```ts
   const fields: Record<string, string> = {
     chat_id: String(chatId),
     media: JSON.stringify(
       files.map((_, i) => ({
         type: "document",
         media: `attach://f${i}`,
         disable_content_type_detection: true,
       })),
     ),
   };
   ```

### 4.2 `src/files.ts`

1. **Extend `InboundMediaKind`** (line 35):
   ```ts
   export type InboundMediaKind = "photo" | "document" | "video" | "audio" | "voice" | "animation" | "sticker";
   ```

2. **Extend fallback extension & MIME maps** (lines 281–306):
   - In `INBOUND_FALLBACK_EXT`: add `sticker: "webp"`.
   - In `INBOUND_EXT_BY_MIME`: add `"application/x-tgsticker": "tgs"` (`"image/webp": "webp"` and `"video/webm": "webm"` are already present).

3. **Enable magic-byte raster detection for stickers in `saveInboundAttachment()`** (lines 348–370):
   - Change line 363 from:
     ```ts
     if (meta.mediaKind === "document") {
     ```
     to:
     ```ts
     if (meta.mediaKind === "document" || meta.mediaKind === "sticker") {
     ```
   - Update the JSDoc comment on `saveInboundAttachment` to note that both `document` and `sticker` are magic-byte sniffed for raster images (`JPEG`/`PNG`/`GIF`/`WebP`).
   - Resulting disk filenames (consistent with `voice`, which also lacks `file_name`):
     - Static WebP sticker → `file-<chatId>-<messageId>-attachment.webp` (`isImage: true`, `mimeType: "image/webp"`, `base64` populated).
     - Animated sticker → `file-<chatId>-<messageId>-attachment.tgs` (`isImage: false`, `mimeType: "application/x-tgsticker"`, no `base64`).
     - Video sticker → `file-<chatId>-<messageId>-attachment.webm` (`isImage: false`, `mimeType: "video/webm"`, no `base64`).

### 4.3 `src/router.ts`

1. Import `TgSticker` from `./telegram-client.ts` (line 1).
2. Update media-list comments at lines 176 and 250 to `photo → animation → document → video → audio → voice → sticker`.
3. In `extractMediaItem()` (lines 255–291), add after `if (msg.voice)`:
   ```ts
   if (msg.sticker) {
     const s: TgSticker = msg.sticker;
     const mimeType = s.is_animated
       ? "application/x-tgsticker"
       : s.is_video
         ? "video/webm"
         : "image/webp";
     return {
       ...base,
       fileId: s.file_id,
       mimeType,
       ...(s.file_size !== undefined ? { fileSize: s.file_size } : {}),
       mediaKind: "sticker",
     };
   }
   ```

### 4.4 Documentation Updates

- **`README.md`** (lines 91–93, 184):
  - Mention stickers in inbound media (static WebP stickers are passed inline as images like photos/raster documents; animated/video stickers are saved as files).
  - Replace `"Stickers and other media types are ignored."` at line 184 with `"Other unsupported media types are ignored."`.
- **`docs/development.md`** (lines 72–82, 131):
  - Update extraction order to `photo → animation → document → video → audio → voice → sticker`.
  - Note that static stickers (like raster-image documents) attach inline `ImageContent` when magic bytes verify as a raster image.

---

## 5. Test Plan

1. **`tests/router.test.ts`:**
   - Owner static sticker (`is_animated: false, is_video: false`) → `mediaPrompt` with `mediaKind: "sticker"`, `mimeType: "image/webp"`, `fileSize` preserved when present and omitted when absent.
   - Owner animated sticker (`is_animated: true, is_video: false`) → `mimeType: "application/x-tgsticker"`.
   - Owner video sticker (`is_animated: false, is_video: true`) → `mimeType: "video/webm"`.
   - Auth guards: non-owner sticker → `notAuthorized`; unpaired sticker → `notAuthorized`; bot sticker → `ignore`.

2. **`tests/files.test.ts`:**
   - Static WebP sticker (`RIFF....WEBP` magic bytes) → `file-<chat>-<msg>-attachment.webp`, `mode 0o600` (non-Windows), exact bytes on disk, `isImage: true`, `mimeType: "image/webp"`, `base64` set.
   - Static sticker with non-raster bytes (mislabeled/corrupted) → `isImage: false`, `base64: undefined` (magic bytes govern `isImage`).
   - Animated sticker (`mimeType: "application/x-tgsticker"`, gzip header bytes) → `file-<chat>-<msg>-attachment.tgs`, `isImage: false`, `base64: undefined`.
   - Video sticker (`mimeType: "video/webm"`, EBML bytes) → `file-<chat>-<msg>-attachment.webm`, `isImage: false`, `base64: undefined`.

3. **`tests/bridge-photos.test.ts`:**
   - Static sticker `mediaBatchPrompt` (no caption) → dispatches `[Attached image: <path>]` + inline `{ type: "image", mimeType: "image/webp", data }` with `expandPromptTemplates: false`.
   - Animated/video sticker `mediaBatchPrompt` → dispatches `[Attached file: <path>]` with no `images` and `expandPromptTemplates: false`.

4. **`tests/telegram-client.test.ts`:**
   - `sendDocument` test (lines 561–586): assert multipart body includes `name="disable_content_type_detection"` with value `true`.
   - `sendMediaGroup` test (lines 658–661): update expected `media` JSON array to include `disable_content_type_detection: true` on each element.
   - UTF-8 filename ASCII-header test (line 804): `text.split("\r\n\r\n").slice(0, 2)` previously covered `chat_id` + `document` headers; with the new `disable_content_type_detection` field, update the slice (e.g. `slice(0, 3)` or check all headers prior to the file payload) so the `document` part's `Content-Disposition` header remains covered by the ASCII check.

---

## 6. Verification Commands

Run both checks after implementation and confirm zero errors:

```bash
npm run typecheck
npm test
```
