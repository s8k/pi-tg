# Design: Bidirectional Image & File Attachment Support (Pilot)

Date: 2026-11-27 · Issue: [#15](https://github.com/s8k/pi-tg/issues/15) · Branch: `feat/image-support`

## Intent & Why

Users driving a local Pi Coding Agent session from Telegram need a visual feedback and file-handoff loop without walking back to their computer:

1. **Receive screenshots & files from Pi (`Pi → Telegram`):** Ask the agent to update a web UI, run a script, or generate a report/chart, and receive the **exact, unmodified** files (lossless screenshots, assets, archives, reports) in Telegram to inspect before approving a commit/push.
2. **Send photos to Pi (`Telegram → Pi`, pilot):** Send a compressed photo from phone/desktop Telegram either for **vision analysis** (e.g., UI bug screenshot) or as a **usable local file** (e.g., *"add this image to the landing page"*), matching how images work in Pi locally.

---

## Scope: Goals, Non-Goals, and Anti-Goals

### Goals (Pilot v1)
- **Inbound single compressed photos (`message.photo`):** Download Telegram's highest-resolution `PhotoSize`, save it to a guaranteed-writable per-process temp directory, and immediately dispatch a user prompt to Pi carrying **both** the local file path in text and base64 `ImageContent` — whether or not the photo has a caption, and whether or not the active model supports vision.
- **Literal photo captions:** Treat `message.caption` strictly as literal prompt text — never execute `/` slash commands or expand prompt templates (`expandPromptTemplates: false` when `images` are attached).
- **Outbound unmodified file attachments (`pi_tg_send_file`):** Register a concise extension tool that stages local files (screenshots, images, or any other file) during a run and delivers them unmodified as Telegram `Document` attachments after `m1` and `m2` (`m1` work log → `m2` rich answer → `m3` `sendDocument` / `sendMediaGroup` of `InputMediaDocument`).
- **Zero footprint when inactive:** Gate `pi_tg_send_file` visibility on `cfg.ownerId !== undefined && cfg.level !== "mute"` via `pi.setActiveTools()`, so unpaired sessions and `/level_mute` expose zero extra tools or system-prompt lines, while paired active sessions keep a stable KV-cache prompt prefix across TUI and Telegram turns.
- **LLM-neutral limit handling:** If the agent stages a file that cannot be sent to Telegram (missing, directory, empty, unreadable, or over `cfg.maxFileBytes`), **do not fail or alter the LLM's output** — print a `⚠️` warning line in `m1` (the work log) and skip sending only the offending file.

### Non-Goals (Deferred Post-Pilot)
- **Inbound `message.document` attachments:** Attaching arbitrary inbound Telegram document files to the prompt is deferred to post-pilot.
- **Inbound multi-photo albums (`message.media_group_id`):** Coalescing multi-update Telegram albums on inbound is deferred to post-pilot.
- **Auto-mirroring `ToolResultMessage` images:** `mirror.ts` will *not* auto-upload `ImageContent` from `read` or MCP tool results.
- **Markdown `![alt](path)` extraction:** Assistant markdown text is not scanned for local file paths to upload.

### Anti-Goals
- **Never re-compress agent output:** Never degrade crisp UI/code screenshots into lossy JPEGs or fail tall full-page screenshots on `sendPhoto`'s 10,000 px / 20:1 limits.
- **Never steer or derail the LLM over Telegram constraints:** `pi_tg_send_file` is a delivery side-channel. Telegram upload limits or network errors must never return tool errors that make the model rewrite its answer.
- **Never spam Telegram with internal agent reads:** Calling `read("icon.png")` for the model's own inspection must never send files to the user's phone.
- **Never lose the text answer (`m2`) because of attachments:** `m2` delivers before `m3`; if an attachment upload fails on the wire, `m2` is already safely delivered.
- **Never violate the repo's module boundary (`tests/boundary.test.ts`):** Only `index.ts` may import `@earendil-works/pi-coding-agent`; `src/**` and `tests/**` remain 100% Pi-package-free with zero new npm runtime dependencies.

---

## Constraints & Live API Facts

### Pi Coding Agent (verified against live `earendil-works/pi`)
1. **`pi.sendUserMessage(content, options)`:** Accepts `string | (TextContent | ImageContent)[]` with `{ deliverAs?: "steer" | "followUp", expandPromptTemplates?: boolean }`. `expandPromptTemplates` defaults to `false` in Pi; keeping `false` when `images` are attached guarantees `/`-prefixed captions never run extension commands or expand templates over `[Attached image: <path>]`. Pi auto-resizes `ImageContent` per the active model's limits (including queued `"steer"` messages), and `pi-ai` substitutes a safe placeholder per request when `!model.input.includes("image")` while keeping `ImageContent` in session history across model switches.
2. **Assistant output:** `AssistantMessage.content` only contains `text | thinking | toolCall` — never `ImageContent`.
3. **Tool visibility & system prompt:** `ToolDefinition` supports `promptSnippet` (`<tools>`) and `promptGuidelines` (`<rules>`). Calling `pi.setActiveTools(names)` synchronously activates/deactivates an extension's tool in `agent.state.tools` and rebuilds `<tools>` / `<rules>` via transcript delta `SystemMessage`s without rewriting `SystemMessage[0]`.

### Telegram Bot API (verified against live `core.telegram.org/bots/api`)
1. **Outbound `sendDocument` & `sendMediaGroup` (`InputMediaDocument`):**
   - Delivers unmodified bytes and preserves original filenames for **any** file type (`.png`, `.jpg`, `.webp`, `.svg`, `.pdf`, `.html`, `.zip`, etc.), with **no pixel dimension or aspect-ratio limits**.
   - `sendDocument` handles 1 file; `sendMediaGroup` groups `2..10` `InputMediaDocument` items per album (using `multipart/form-data` with `attach://f0`..`attach://fN`, built via Node ≥ 22 `FormData` + `Blob`).
2. **File-size limits & lifted environments:**
   - Standard `api.telegram.org` Bot API caps `sendDocument` uploads at **50 MB** (`52_428_800` bytes) and `getFile` downloads at **20 MB** (Telegram-compressed `message.photo` files are always transcoded to JPEG `photos/file_<N>.jpg` at ~100–500 KB).
   - Self-hosted Local Bot API servers lift Bot API upload limits up to **2,000 MB** (and future Bot API updates may raise cloud limits). `maxFileBytes` is therefore a configurable `TelegramConfig` field (default `50 * 1024 * 1024`, clampable `1 MB .. 2,000 MB`), backed by wire-level `400` handling.

---

## Approaches Considered

### Outbound Trigger & Format
1. **Unified `pi_tg_send_file` sending unmodified `Document` attachments after `m1 + m2` *(Chosen)*:** Preserves exact bytes and filenames (sharp PNG text, full-page >10,000 px web screenshots, SVGs, PDFs, archives), lifts the limit from 10 MB to 50 MB, keeps `m1` and `m2` JSON rich-message pipelines completely untouched, and covers both images and general files with one tool. *(Trade-off: renders in Telegram as compact file cards with thumbnails that open lossless full-screen on tap, rather than compressed inline photo collages.)*
2. **Compressed `sendPhoto` / `InputRichBlockPhoto` inside `m2` *(Rejected)*:** Lossy JPEG recompression blurs UI/code screenshots, fails on full-page screenshots (`> 10,000 px` / `> 20:1`), caps at 10 MB, only supports raster photos, and entangles binary uploads with `m2` rich-block chunking.
3. **Auto-mirror `ToolResultMessage` `ImageContent` *(Rejected)*:** Spams Telegram whenever the agent `read()`s project icons internally and misses `bash`/CLI-generated files completely.

### Outbound Staging vs. Mid-Run Upload
1. **Stage during run, flush at `Mirror.finalize()` as `m1` → `m2` → `m3` *(Chosen)*:** Live draft streams uninterrupted; multiple `pi_tg_send_file` calls across turns coalesce into `m3` at the end of the run.
2. **Immediate upload inside `execute()` + draft segmentation *(Rejected)*:** Splits the work log into fragmented segments whenever the model calls the tool more than once in a run.

---

## Detailed Design

### 1. Tool Registration & Visibility Gate (`index.ts`)
- **Tool definition:**
  ```ts
  name: "pi_tg_send_file",
  label: "Send File to Telegram",
  description:
    "Attach one or more local files (screenshots, images, archives, reports) to send to the user in Telegram.",
  promptSnippet: "Send local files or screenshots to the user in Telegram",
  promptGuidelines: [
    "When the user asks to receive or view generated files, images, or screenshots, call pi_tg_send_file with their local paths.",
  ],
  parameters: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        description: "Local file paths (absolute or relative to cwd).",
      },
    },
    required: ["paths"],
  }
  ```
- **Visibility gate (`cfg.ownerId !== undefined && cfg.level !== "mute"`):**
  - `syncToolVisibility()` checks `pi.getActiveTools?.()` and calls `pi.setActiveTools?.(...)` only when `pi_tg_send_file`'s presence differs from `want`.
  - Called on `session_start` and inside `persist()` (which covers `pair`, `/tg:unpair`, `/tg:config` token swaps, and `/level_mute` / `/level_minimal` / `/level_full`).

### 2. Cross-Platform Temp Dir & File Staging (`src/files.ts`, `src/config.ts`)
- **`TelegramConfig.maxFileBytes` (`src/config.ts`):** Default `50 * 1024 * 1024` (50 MB), sanitized via `clampInt(..., 1 * 1024 * 1024, 2000 * 1024 * 1024)`.
- **Guaranteed-writable temp directory (`ensureTempDir` in `src/files.ts`):**
  - Creates a unique per-process `0o700` directory lazily via `mkdtempSync(join(tmpdir(), "pi-tg-"))` (avoids multi-user `/tmp/pi-tg` permission collisions on Linux/macOS and works natively on Windows `AppData\Local\Temp`).
  - If `tmpdir()` throws (e.g. read-only `/tmp` in a container), falls back to `mkdtempSync(join(agentDir, "tmp-"))` inside Pi's writable config dir.
- **Magic-byte MIME sniffer (`sniffImageMime`):** Inspects the first 12 bytes for JPEG, PNG, WebP, and GIF headers; defaults to `{ mimeType: "image/jpeg", ext: "jpg" }` (Telegram always transcodes `message.photo` to JPEG).
- **Local file staging (`stageLocalFile`):**
  - Strips optional leading `@`, resolves against session `cwd`.
  - Validates: exists & readable, `stat.isFile()` (`!isDirectory()`), `size > 0`, and `size <= cfg.maxFileBytes`.
  - Returns `{ ok: true, file: { bytes, filename }, resolvedPath }` or `{ ok: false, displayPath, reason }`.

### 3. Outbound Staging, `m1` Warnings & Finalization (`src/mirror.ts`)
- **LLM-neutral execution:** `pi_tg_send_file.execute()` always resolves `isError: false` (`[{ type: "text", text: "Queued for Telegram delivery." }]`). Valid files call `currentMirror.stageFile(file, resolvedPath)` (deduped by `resolvedPath` in call order); invalid/oversized files call `currentMirror.warnFileSkipped(displayPath, reason)`.
- **`m1` warnings:** `LogBlock` gains `{ type: "fileWarning"; text: string }`, rendered in the live draft and `m1` (`full` level) as `⚠️ <displayPath>: <reason>`.
- **Lifecycle of `stagedFiles`:**
  - Carried over on provider auto-retry (`onAgentStart` when `phase === "work" && endKind === "error"`) and preserved across mid-run `pauseForDialog()` / `moveDraftToBottom()` segments.
  - Cleared on fresh runs (`onAgentStart` non-carryover, `onPromptAccepted`, `rearmForQueuedContinuation`) and in `finalize()`'s `finally`; dropped on `/stop` or terminal provider errors (`endKind !== "clean"`).
- **Finalization (`Mirror.finalize()`, clean end):**
  - **`level === "full"`:**
    1. Completed draft preview (if `this.draftId` and `tail.trim() || stagedFiles.length > 0`).
    2. `m1`: work log + `Completed ✔️` (`disableNotification: Boolean(tail.trim() || stagedFiles.length > 0)`).
    3. `m2` (when `tail.trim()`): rich answer (`sendRichMessage`, `disableNotification: stagedFiles.length > 0`).
    4. `m3` (when `stagedFiles.length > 0`): `Out.sendFiles(chatId, files, { disableNotification: false })` — sends slices of up to 10 (`1` file → `sendDocument`, `2..10` files → `sendMediaGroup` of `InputMediaDocument`; earlier slices silent, final slice notifies; all `message_id`s recorded in `state.addSent` + persisted). With 3-attempt 429/network backoff; on `TgError(400)`, catches and posts a plain `⚠️ File attachment rejected by Telegram: <description>` message so `m2` is preserved.
  - **`level === "minimal"`:**
    - Single persistent `sendRichMessage` (`disableNotification: stagedFiles.length > 0`), followed by `m3` (`Out.sendFiles`, notifying) when `stagedFiles.length > 0`.

### 4. Inbound Compressed Photo Flow (`src/telegram-client.ts`, `src/router.ts`, `src/session-bridge.ts`, `src/wiring.ts`)
- **`TelegramClient`:**
  - Extend `TgMessage` with `photo?: TgPhotoSize[]` and `caption?: string`.
  - Add `getFile(fileId)` and `downloadFile(filePath)` (`GET https://api.telegram.org/file/bot<token>/<filePath>`).
  - Add `sendDocument` and `sendMediaGroup` via `multipart/form-data` (`FormData` + `Blob`, reusing the client's 429 retry discipline).
- **`route()`:**
  - Ignore `msg.from?.is_bot` first.
  - When `msg.photo?.length`: unpaired `/start` caption → `pair`; unpaired other or non-owner → `notAuthorized`; owner → largest `PhotoSize` (`msg.photo[msg.photo.length - 1]`) + trimmed literal `msg.caption` → `{ kind: "photoPrompt", chatId, messageId: msg.message_id, fileId, ...(caption ? { caption } : {}) }`. Never routes photo captions to `/` commands or dialog answers.
- **`SessionBridge` (`photoPrompt`) & `wiring.ts`:**
  - Manual compaction gate (same as text `prompt`).
  - Download `getFile` + `downloadFile` and write `<tempDir>/photo-<chatId>-<messageId>.<ext>` (`0o600`) **before** calling `onPromptAccepted?.()` (so a failed download surfaces `⚠️` without leaving an orphaned spinner draft).
  - Prompt text: `caption ? `${caption}\n\n[Attached image: ${savedPath}]` : `[Attached image: ${savedPath}]``.
  - `pi.sendPrompt(text, busy ? "steer" : "now", [{ type: "image", data: base64, mimeType }])` → `wiring.ts` calls `pi.sendUserMessage([{ type: "text", text }, ...images], { ...(steer ? { deliverAs: "steer" } : {}), expandPromptTemplates: false })`.
  - If `busy`, send `"⚡️ Message queued"`.

---

## What Is Left to the Builder
- Exact multipart helper layout inside `src/telegram-client.ts` (`FormData` factory per retry attempt).
- Exact human-readable byte formatting in `stageLocalFile` warning strings (e.g. `52.4 MB > 50 MB`).
- Injectable `downloadPhoto` / temp-dir hooks in `BridgeDeps` so unit tests stay fast, deterministic, and offline.
- Test file organization across unit tests and `tests/index-smoke.test.ts`.
