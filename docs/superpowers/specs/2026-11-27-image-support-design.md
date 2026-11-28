# Design: Bidirectional Image Support (Pilot)

Date: 2026-11-27 · Issue: [#15](https://github.com/s8k/pi-tg/issues/15) · Branch: `s8k/image-support`

## Intent & Why

Users driving a local Pi Coding Agent session from Telegram need a visual feedback and asset-handoff loop without walking back to their computer:

1. **Receive images from Pi (`Pi → Telegram`):** Ask the agent to update a web UI, run a script, or render a chart, and receive screenshots back in Telegram to visually verify before approving a commit/push.
2. **Send images to Pi (`Telegram → Pi`):** Send a photo from phone/desktop Telegram either for **vision analysis** (e.g., UI bug screenshot) or as a **usable local file** (e.g., *"add this image to the landing page"*), matching how images work in Pi locally.

---

## Scope: Goals, Non-Goals, and Anti-Goals

### Goals (Pilot v1)
- **Inbound single compressed photos (`message.photo`):** Download Telegram's highest-resolution `PhotoSize`, save it to a local temp file, and immediately dispatch a user prompt to Pi carrying **both** the local file path in text and base64 `ImageContent` — whether or not the photo has a caption, and whether or not the active model supports vision.
- **Outbound `pi_tg_send_image` tool (`pi.registerTool`):** Register an extension tool that stages local image file(s) during a run and delivers them at run finalization (`Mirror.finalize()`) inside `m2` (`sendRichMessage` using `InputRichBlockPhoto` for 1 image or `InputRichBlockCollage` for 2+ images above the rich answer text).
- **Zero footprint when inactive:** Gate tool visibility on `cfg.ownerId !== undefined && cfg.level !== "mute"` via `pi.setActiveTools()`, so unpaired sessions and `/level_mute` expose zero extra tools or system-prompt lines, while paired active sessions keep a stable KV-cache prompt prefix across TUI and Telegram turns.
- **LLM-neutral limit handling:** If the agent stages an image that cannot be sent to Telegram (missing/unreadable, unsupported format, or over Telegram's photo limits), **do not fail or alter the LLM's output** — print a `⚠️` warning line in `m1` (the work log) and skip sending only the offending image.
- **Task 0 live Bot API spike:** Verify `InputRichBlockPhoto`, `InputRichBlockCollage`, and `multipart/form-data` `attach://<name>` with `sendRichMessage` against a live Telegram client before full implementation, with a clean fallback (`sendPhoto` / `sendMediaGroup` + separate `m2`) if any rich media block shape is rejected or renders poorly.

### Non-Goals (Deferred Post-Pilot)
- **Uncompressed `message.document` attachments:** Post-pilot will support attaching *any* file (`document` of arbitrary MIME type, not just images) to the prompt.
- **Inbound multi-photo albums (`message.media_group_id`):** Coalescing multi-update Telegram albums on inbound is deferred to post-pilot.
- **Auto-mirroring `ToolResultMessage` images:** `mirror.ts` will *not* auto-upload `ImageContent` from `read` or MCP tool results.
- **Markdown `![alt](path)` extraction:** Assistant markdown text is not scanned for local file paths to upload.

### Anti-Goals
- **Never steer or derail the LLM over Telegram constraints:** `pi_tg_send_image` is a delivery side-channel. Telegram upload limits or network errors must never return tool errors that make the model rewrite its answer or loop trying to resize screenshots for Telegram.
- **Never spam Telegram with internal agent reads:** Calling `read("icon.png")` for the model's own inspection must never send photos to the user's phone.
- **Never lose the text answer (`m2`) because of media:** If media upload fails on the wire at finalization, `m2`'s text answer must still be delivered.
- **Never violate the repo's module boundary (`tests/boundary.test.ts`):** Only `index.ts` may import `@earendil-works/pi-coding-agent`; `src/**` and `tests/**` remain 100% Pi-package-free with zero new npm runtime dependencies.

---

## Constraints & Live API Facts

### Pi Coding Agent (verified against live `earendil-works/pi`)
1. **`pi.sendUserMessage(content, options)`:** Accepts `string | (TextContent | ImageContent)[]` with `{ deliverAs?: "steer" | "followUp", expandPromptTemplates?: boolean }`. Pi automatically normalizes/resizes `ImageContent` per the active model's `inputLimits.images.resize` (including queued `"steer"` messages at delivery time), and `pi-ai` substitutes a safe placeholder per request when `!model.input.includes("image")` while preserving the `ImageContent` in session history across mid-session model switches.
2. **Assistant output:** `AssistantMessage.content` only contains `text | thinking | toolCall` — never `ImageContent`. Models reference generated/captured files by local path (`"Show file paths clearly when working with files"`).
3. **Tool visibility & system prompt:** `ToolDefinition` supports `promptSnippet` (injected into `<tools>`) and `promptGuidelines` (injected into `<rules>`). Calling `pi.setActiveTools(names)` synchronously activates/deactivates an extension's tool in `agent.state.tools` and rebuilds `<tools>` / `<rules>` cleanly via transcript delta `SystemMessage`s without rewriting `SystemMessage[0]`.

### Telegram Bot API (verified against live `core.telegram.org/bots/api`)
1. **Why `sendPhoto` / `sendMediaGroup` captions cannot carry `m2`:** Neither `sendPhoto` nor `InputMediaPhoto` accepts `rich_message`; `caption` is legacy HTML/MarkdownV2 capped at **1,024 chars** with no tables, headings, math, or `<details>` blocks.
2. **Media inside `sendRichMessage` (`m2`):** `InputRichMessage` (`blocks` tier, 32,768 chars, 500 blocks, up to **50 media attachments**) supports:
   - Single photo: `InputRichBlockPhoto` (`{ type: "photo", photo: { type: "photo", media: "attach://p0" }, caption?: RichBlockCaption }`)
   - Multi-photo album grid: `InputRichBlockCollage` (`{ type: "collage", blocks: [InputRichBlockPhoto, ...], caption?: RichBlockCaption }`)
   - Uploaded by sending `sendRichMessage` as `multipart/form-data` with JSON-serialized `rich_message` + binary `Blob` parts `p0`, `p1`, … (Node ≥ 22 built-in `FormData` and `Blob`).
3. **Photo limits & Telegram Premium nuance:**
   - Telegram Premium lifts file-size (4 GB) and caption (2,048 chars) limits for **human user accounts** in client apps, *not* standard Bot API uploads on `api.telegram.org`.
   - On `api.telegram.org`, Bot API `multipart/form-data` photo uploads enforce **`≤ 10 MB`**, **`width + height ≤ 10,000`**, and **`max(width / height, height / width) ≤ 20`** (`getFile` downloads allow up to `20 MB`, which Telegram-compressed `message.photo` JPEGs never approach).
   - However, a self-hosted Local Bot API server lifts Bot API upload file-size limits up to **2,000 MB** (and future Bot API updates may lift cloud limits). Therefore, `maxPhotoBytes` is a configurable `TelegramConfig` field (default `10 * 1024 * 1024`, clampable up to `2_000 * 1024 * 1024`) rather than an unchangeable magic constant, and wire-level `400` handling acts as the ultimate authority if server limits differ.

---

## Approaches Considered

### Outbound Trigger
1. **Dedicated `pi_tg_send_image` tool *(Chosen)*:** Explicit intent via `<tools>`/`<rules>`, works uniformly for `bash`/Playwright CLI screenshots, Python plots, MCP files, and repo assets, uploads crisp original files from disk, and never spams Telegram on internal `read()` calls.
2. **Auto-mirror `ToolResultMessage` `ImageContent` *(Rejected)*:** Spams the user's phone whenever the model `read()`s project icons/images for its own context, misses `bash`-created screenshots entirely, and only sees LLM-downscaled image buffers.
3. **Extract `![alt](path)` from final markdown *(Rejected)*:** Brittle false positives when the agent writes READMEs or markdown examples containing relative image syntax.

### Outbound Delivery & Live-Draft Handling
Because any persistent send to a Telegram chat immediately clears the active `richMessageDraft`, three ways of delivering staged photos were evaluated:

1. **Immediate upload inside `pi_tg_send_image.execute()` + draft segmentation *(Rejected)*:** Reuses `pauseForDialog`-style segmentation to call `sendPhoto`/`sendMediaGroup` mid-run. Gives immediate upload, *but* fragments the work log into multiple segments whenever a model calls `pi_tg_send_image` separately per page instead of batching, and keeps photos separate from `m2`.
2. **Stage during run, flush at `Mirror.finalize()` with photos embedded at top of `m2` (`sendRichMessage`) *(Chosen)*:** `pi_tg_send_image` validates & stages files on the run; the live draft streams uninterrupted; `finalize()` sends `m1` (work log + any `⚠️` skipped-image warnings + `Completed ✔️`) and then `m2` (`sendRichMessage` starting with an `InputRichBlockPhoto` or `InputRichBlockCollage` followed by the full rich-formatted answer). Preserves the clean 2-message (`m1` + `m2`) end state and coalesces multiple `pi_tg_send_image` calls across turns into one album automatically.
3. **Legacy `sendPhoto`/`sendMediaGroup` with `m2` in `caption` *(Infeasible — fallback without rich caption only)*:** `caption` is capped at 1,024 chars with no blocks-tier support. Kept *only* as a two-part fallback (`sendPhoto`/`sendMediaGroup` followed by a separate `sendRichMessage` `m2`) if Task 0 finds a blocker with `InputRichBlockPhoto`/`InputRichBlockCollage`.

---

## Detailed Design

### 0. Task 0 — Live Bot API Media-Block Spike (Gate)
Before implementing the outbound sender, run a throwaway probe script (deleted afterward, findings recorded in the implementation plan just like `2026-10-03-blocks-mirroring.md` Task 0) against a real Telegram bot + desktop/mobile clients to verify:
1. `sendRichMessage` over `multipart/form-data` with 1 `InputRichBlockPhoto` (`photo: { type: "photo", media: "attach://p0" }`) + markdown paragraphs/tables/`details` below it in the same `blocks` array.
2. `sendRichMessage` over `multipart/form-data` with `InputRichBlockCollage` containing 2 and 3 `InputRichBlockPhoto` items + rich blocks below it.
3. Caption rendering (`RichBlockCaption`: `{ text: ... }`) on `photo` and `collage`.
4. Exact 400 error code/behavior when an attached image violates photo dimensions (`1200×12000`).
- **Fallback rule:** If `sendRichMessage` does not support `attach://` uploads on `photo`/`collage` or renders broken on clients, `finalize()` falls back cleanly to: `m1` (silent) → `sendPhoto` (1 image) / `sendMediaGroup` (2–10 images per batch, silent if `m2` text follows) → `m2` (`sendRichMessage` text). Nothing else in the architecture changes.

### 1. Tool Registration & Visibility Gate (`index.ts`, `src/wiring.ts`, `src/session-bridge.ts`)
- **Tool name:** `pi_tg_send_image`
  - `label`: `"Send Image (Telegram)"`
  - `description`: `"Send one or more local image files (such as screenshots, charts, or assets) to the user."`
  - `promptSnippet`: `"Send local image file(s) or screenshots to the user"`
  - `promptGuidelines`: `["When the user asks you to send, show, or share an image or screenshot, call pi_tg_send_image with the local file path(s). Pass multiple related images in a single pi_tg_send_image call when possible."]`
  - `parameters`: `{ paths: string[] (minItems: 1), caption?: string }` (plain TypeBox/JSON-Schema object in `index.ts` so no new runtime dependency is added to `package.json`).
- **Visibility gate (`cfg.ownerId !== undefined && cfg.level !== "mute"`):**
  - `syncToolVisibility()` checks `pi.getActiveTools()` and calls `pi.setActiveTools(...)` only when `pi_tg_send_image`'s presence differs from `want`.
  - Invoked synchronously at:
    1. `session_start` (after `loadConfig`)
    2. Pairing completion (`pair` in `SessionBridge`)
    3. `/tg:unpair` and token-change reset in `/tg:config`
    4. `/level_mute`, `/level_minimal`, `/level_full` in `SessionBridge`

### 2. Outbound Staging, Validation & `m1` Warnings (`src/images.ts`, `src/mirror.ts`)
- **New pure/Node-FS helper module `src/images.ts` (Pi-free):**
  - Resolves each path in `paths` against the current session `cwd` (stripping a leading `@` if present).
  - Inspects the file on disk (stat + read bytes + lightweight zero-dep header parser for PNG, JPEG, GIF, WebP magic bytes and pixel `width`/`height`):
    - Missing or unreadable file → invalid (`"file not found"` / `"cannot read file"`)
    - Unsupported format (e.g. `.svg`, `.bmp`, corrupt bytes) → invalid (`"unsupported image format (expected PNG, JPEG, GIF, or WebP)"`)
    - `byteLength === 0` → invalid (`"empty image file"`)
    - `byteLength > cfg.maxPhotoBytes` (default 10 MB) → invalid (`"exceeds Telegram photo size limit (… MB > … MB)"`)
    - `width + height > 10_000` or `max(width / height, height / width) > 20` → invalid (`"dimensions WxH exceed Telegram photo limits (max W+H 10000, max ratio 20:1)"`)
- **LLM-neutral tool execution:**
  - `pi_tg_send_image.execute()` **always resolves `isError: false`** with a neutral text summary (e.g. `[{ type: "text", text: "Image delivery queued." }]`), regardless of whether individual files were staged or skipped, or whether `ownerChatId` is not yet learned in a TUI-started session.
  - For each valid image (up to the 50-media rich-message cap; extras beyond 50 are skipped with a warning), `currentMirror.stageImage({ bytes, mimeType, filename, caption })` appends to the run's `stagedImages` queue.
  - For each invalid/skipped image, `currentMirror.warnImageSkipped(displayPath, reason)` appends a warning block to `this.log` (rendered in the live draft and in `m1` as `⚠️ <displayPath>: <reason>`, matching existing `⚠️` log blocks in `mirror.ts`) and triggers `requestUpdate()`.
- **Mirror lifecycle rules for `stagedImages`:**
  - Multiple `pi_tg_send_image` calls during one run coalesce in order into `stagedImages`.
  - **Carried over** on provider auto-retry (`onAgentStart` when `phase === "work" && endKind === "error"`) and preserved across mid-run `pauseForDialog()` / `moveDraftToBottom()` segments so images still land on final `m2`.
  - **Cleared** whenever a fresh run starts (`onAgentStart` without carryover, `onPromptAccepted`, `rearmForQueuedContinuation`) and in `finalize()`'s `finally`.
  - **Aborted / error runs (`endKind !== "clean"`):** Staged images are dropped (never uploaded on `/stop` or terminal provider error).
- **Finalization (`Mirror.finalize()`):**
  - **`level === "full"`, clean end:**
    - **With staged images (`stagedImages.length > 0`):**
      1. Step 1: update live draft to `Completed ✔️` preview (text blocks only — `sendRichMessageDraft` does not upload binary media).
      2. Step 2 (`m1`): send work log (including `⚙ send_image ✔` + any `⚠️` skipped-image lines) + `Completed ✔️` as a silent `sendRichMessage` (clears the draft).
      3. Step 3 (`m2`): build media block (`InputRichBlockPhoto` for 1 image, `InputRichBlockCollage` for ≥2 images) + `mdToBlocks(this.tail)`. Send as notifying `sendRichMessage` (`multipart/form-data`). *(Works identically when `this.tail` is empty — `m2` is then just the photo/collage rich message!)*
         - If `m2`'s text chunks into multiple pieces (`> RICH_CAP` / `> 480` blocks), the media block prepends to chunk `0`, and chunks `1..N` send as ordinary JSON `sendRichMessage`s.
         - **Wire 400 safety net:** If chunk `0` fails with `TgError(400)` while carrying media, catch it, post a standalone `⚠️ Image upload rejected by Telegram: <description>` message (silent), and re-deliver `m2`'s text blocks without media so the user never loses the answer.
    - **Without staged images:** 100% identical to today (`m1` + `m2` if `tail.trim()`, or single `m1` if tool-only with empty `tail`).
  - **`level === "minimal"`, clean end:**
    - Single persistent `sendRichMessage`: `[...narrationBlocks, ...(mediaBlock ? [mediaBlock] : []), ...tailBlocks, Completed ✔️]` (same wire-400 media strip safety net).

### 3. Inbound Compressed Photo Flow (`src/telegram-client.ts`, `src/router.ts`, `src/session-bridge.ts`, `src/wiring.ts`)
- **`TelegramClient` (`src/telegram-client.ts`):**
  - Extend `TgMessage` with `photo?: TgPhotoSize[]` and `caption?: string`.
  - Add `getFile(fileId: string): Promise<TgFile>` (`call("getFile", { file_id: fileId })`).
  - Add `downloadFile(filePath: string): Promise<Uint8Array>` (`GET https://api.telegram.org/file/bot${this.token}/${filePath}`, non-2xx → `TgError`, fetch reject → `TgNetworkError`).
  - Extend `sendRichMessage` (and `Out.sendRich`) with optional `attachments?: { name: string; bytes: Uint8Array; filename: string; mimeType: string }[]`: when non-empty, sends `multipart/form-data` (`FormData` with JSON-stringified `rich_message` / `reply_to_message` / `reply_markup`, scalar `chat_id` / `disable_notification`, and `Blob` parts); when empty/omitted, keeps today's exact `application/json` request untouched.
- **`route()` (`src/router.ts`):**
  - Check `msg.from?.is_bot` before inspecting content (`ignore`).
  - If `msg.photo && msg.photo.length > 0`:
    - Unpaired (`ownerId === undefined`): if `(msg.caption ?? "").trim()` is `/start` or `/start@...` → `pair`; otherwise → `notAuthorized`.
    - Non-owner (`fromId !== ownerId`) → `notAuthorized`.
    - Owner: pick the last (largest) `PhotoSize` (`msg.photo[msg.photo.length - 1]`), take `const caption = msg.caption?.trim()` as literal prompt text *(builder call — see below)*, and emit `{ kind: "photoPrompt", chatId, messageId: msg.message_id, fileId: best.file_id, ...(caption ? { caption } : {}) }`.
- **`index.ts` & `SessionBridge` (`photoPrompt`):**
  - In `index.ts` `handleUpdate`: `if (action.kind === "prompt" || action.kind === "photoPrompt") { await bridge.dispatch(action); return; }`.
  - In `SessionBridge.handle("photoPrompt")`:
    1. **Manual compaction gate:** If `this.compactState` is active, reply `"🗜 Compaction already in progress — resend your prompt after it finishes"`, re-raise the compact draft, and return (same as text `prompt`).
    2. **Download & save to temp file *before* spawning the early draft** (so a failed `getFile`/`downloadFile` surfaces via `dispatch`'s `⚠️` error handler without leaving an orphaned heartbeat draft):
       - `const file = await inFiles.downloadPhoto(action.fileId)` (`getFile` → `downloadFile`).
       - Save to `<tmpdir>/pi-tg/photo-<chatId>-<messageId>.jpg` (directory created with mode `0o700`, file written with mode `0o600`; actual extension/MIME inferred from bytes with `.jpg` / `image/jpeg` fallback).
    3. **Dispatch immediately to Pi:**
       - Call `this.deps.onPromptAccepted?.()` (raises the early spinner draft if idle).
       - Build prompt text: `action.caption ? `${action.caption}\n\n[Attached image: ${savedPath}]` : `[Attached image: ${savedPath}]``.
       - Build image attachment: `{ type: "image", data: base64, mimeType }`.
       - Call `pi.sendPrompt(text, busy ? "steer" : "now", [imagePart])`.
       - **Literal caption handling *(builder call)*:** In `wiring.ts`, when `images?.length` is non-empty, pass `expandPromptTemplates: false` to `pi.sendUserMessage([{ type: "text", text }, ...images], ...)`. In Pi's live `AgentSession.prompt()`, `expandPromptTemplates: true` on a `/`-prefixed caption (e.g. `"/login layout is broken"` or `"/tg:..."`) would either execute an extension command without starting a run (dropping the image and orphaning the early spinner draft), throw `_throwIfExtensionCommand` when steering, or replace the entire prompt with a template body and wipe out `[Attached image: <path>]`. Plain text-only prompts keep `expandPromptTemplates: true` unchanged.
       - If `busy`, send `"⚡️ Message queued"`.

---

## What Is Left to the Builder
- Exact TypeBox / JSON Schema helper construction in `index.ts` for `pi_tg_send_image`'s parameters (verified compatible with Pi's `registerTool` without adding runtime dependencies).
- Exact byte-level header parser layout in `src/images.ts` for PNG (`IHDR`), GIF (`6..10`), WebP (`VP8 ` / `VP8L` / `VP8X`), and JPEG (`SOF0`–`SOF15` marker scan).
- Temp-file naming/cleanup details (OS temp dir `pi-tg/`, injectable in tests via `BridgeDeps` so unit tests never touch real network or leak temp dirs).
- Caption formatting detail inside `collage` vs single `photo` blocks (informed by Task 0's live client check).
- Test file organization across unit tests (`images.test.ts`, `telegram-client.test.ts`, `router.test.ts`, `bridge-core.test.ts` / `bridge-images.test.ts`, `mirror-images.test.ts`, `wiring.test.ts`) and `index-smoke.test.ts`.
