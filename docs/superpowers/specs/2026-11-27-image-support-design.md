# Design: Bidirectional Image & File Attachment Support

Date: 2026-11-27 (updated 2026-11-30) · Issue: [#15](https://github.com/s8k/pi-tg/issues/15) · Branch: `feat/image-support`

## Intent & Why

Users driving a local Pi Coding Agent session from Telegram need a visual feedback and file-handoff loop without walking back to their computer:

1. **Receive screenshots & files from Pi (`Pi → Telegram`):** Ask the agent to update a web UI, run a script, or generate a report/chart, and receive the **exact, unmodified** files (lossless screenshots, assets, archives, reports) in Telegram to inspect before approving a commit/push.
2. **Send photos to Pi (`Telegram → Pi`, pilot):** Send a compressed photo from phone/desktop Telegram either for **vision analysis** (e.g., UI bug screenshot) or as a **usable local file** (e.g., *"add this image to the landing page"*), matching how images work in Pi locally.

---

## Scope: Goals, Non-Goals, and Anti-Goals

### Goals
- **Inbound single compressed photos (`message.photo`):** Download Telegram's highest-resolution `PhotoSize`, save it to a guaranteed-writable per-process temp directory, and immediately dispatch a user prompt to Pi carrying **both** the local file path in text and base64 `ImageContent` — whether or not the photo has a caption, and whether or not the active model supports vision.
- **Literal photo captions:** Treat `message.caption` strictly as literal prompt text — never execute `/` slash commands or expand prompt templates (`expandPromptTemplates: false` when `images` are attached).
- **Outbound unmodified file attachments (`pi_tg_send_file`) with flat-memory streaming:** Register a concise extension tool that stages local files (stat-only, zero file bytes buffered in RAM) during a run and streams them unmodified from disk as Telegram `Document` attachments after `m1` and `m2` (`m1` work log → `m2` rich answer → `m3` `sendDocument` / `sendMediaGroup` of `InputMediaDocument`, packed into `≤ 10`-file / `≤ 30 MB` batches with an `upload_document` chat-action heartbeat).
- **Per-file fault isolation & exact 1-ping notification:** Pre-flight and mid-stream unreadable/deleted/changed files are excluded individually with a `⚠️ <filename>: <reason>` message rather than aborting healthy files in the batch, while preserving **exact 1 notification** per finalized run.
- **Finalize-safe prompt serialization:** Prompts arriving while Pi is idle and a run is finalizing (`m1`/`m2`/`m3` in flight) or starting (`startingRun` before `agent_start`) queue cleanly in `SessionBridge` (`⚡️ Message queued`) and drain via `Mirror.whenFinalized()` (`finalizeChain`, unaffected if a concurrent TUI prompt calls `onAgentStart()`) raced with Pi's `agent_start` event so runs never interleave or hang.
- **Zero footprint when inactive:** Gate `pi_tg_send_file` visibility on `cfg.ownerId !== undefined && cfg.level !== "mute"` via `pi.setActiveTools()`, so unpaired sessions and `/level_mute` expose zero extra tools or system-prompt lines, while paired active sessions keep a stable KV-cache prompt prefix across TUI and Telegram turns.
- **LLM-neutral limit handling:** If the agent stages a file that cannot be sent to Telegram (missing, directory, empty, unreadable, or over `cfg.maxFileBytes`), **do not fail or alter the LLM's output** — print a `⚠️` warning line in `m1` (the work log) and skip sending only the offending file.

### Non-Goals (Deferred Post-Pilot)
- **Inbound `message.document` attachments:** Attaching arbitrary inbound Telegram document files to the prompt is deferred to post-pilot.
- **Inbound multi-photo albums (`message.media_group_id`):** Coalescing multi-update Telegram albums on inbound is deferred to post-pilot.
- **Auto-mirroring `ToolResultMessage` images:** `mirror.ts` will *not* auto-upload `ImageContent` from `read` or MCP tool results.
- **Markdown `![alt](path)` extraction:** Assistant markdown text is not scanned for local file paths to upload.

### Anti-Goals
- **Never buffer large outbound files in RAM:** Outbound uploads stream from disk via `ReadableStream.from` + bounded `fs.createReadStream` rather than reading whole files into memory or Undici `FormData` buffers.
- **Never re-compress agent output:** Never degrade crisp UI/code screenshots into lossy JPEGs or fail tall full-page screenshots on `sendPhoto`'s 10,000 px / 20:1 limits.
- **Never steer or derail the LLM over Telegram constraints:** `pi_tg_send_file` is a delivery side-channel. Telegram upload limits or network errors must never return tool errors that make the model rewrite its answer.
- **Never spam Telegram with internal agent reads:** Calling `read("icon.png")` for the model's own inspection must never send files to the user's phone.
- **Never lose the text answer (`m2`) because of attachments:** `m2` delivers before `m3`; if an attachment upload fails on the wire, `m2` is already safely delivered.
- **Never violate the repo's module boundary (`tests/boundary.test.ts`):** Only `index.ts` may import `@earendil-works/pi-coding-agent`; `src/**` and `tests/**` remain 100% Pi-package-free with zero new npm runtime dependencies.

---

## Constraints & Live API Facts

### Pi Coding Agent (verified against live `earendil-works/pi`)
1. **`pi.sendUserMessage(content, options)`:** Accepts `string | (TextContent | ImageContent)[]` with `{ deliverAs?: "steer" | "followUp", expandPromptTemplates?: boolean }`. `expandPromptTemplates` defaults to `false` in Pi; keeping `false` when `images` are attached guarantees `/`-prefixed captions never run extension commands or expand templates over `[Attached image: <path>]`. Pi auto-resizes `ImageContent` per the active model's limits (including queued `"steer"` messages), and `pi-ai` substitutes a safe placeholder per request when `!model.input.includes("image")` while keeping `ImageContent` in session history across model switches.
2. **Async prompt preflight vs. `agent_start`:** `AgentSession.prompt()` runs async input/auth preflight before flipping `_isAgentRunActive = true` and emitting `agent_start`. Tracking `startingRun` until `agent_start` (or `agent_settled` fallback) allows deterministic `"now"` → `"steer"` queueing without polling timers.
3. **Context liveness (`sessionCtx` vs. `cmdCtx`) & finalize vs. run settlement:** Plain `ExtensionContext` (`sessionCtx`) has no `waitForIdle()` method (`ExtensionCommandContext`-only), and `Mirror.whenSettled()` (`settledPromise`) is run-scoped and swapped by `onAgentStart()` whenever a concurrent TUI prompt begins. Prompt-queue finalization awaits a dedicated `Mirror.whenFinalized()` (`this.finalizeChain`) raced with `waitForRunStart()` rather than `pi.waitForIdle()` or `whenSettled()`.
4. **Tool visibility & system prompt:** `ToolDefinition` supports `promptSnippet` (`<tools>`) and `promptGuidelines` (`<rules>`). Calling `pi.setActiveTools(names)` synchronously activates/deactivates an extension's tool in `agent.state.tools` and rebuilds `<tools>` / `<rules>` via transcript delta `SystemMessage`s without rewriting `SystemMessage[0]`.

### Telegram Bot API & Node Runtime (verified against live `core.telegram.org/bots/api` & Node ≥ 22.19)
1. **Outbound `sendDocument`, `sendMediaGroup` (`InputMediaDocument`) & `sendChatAction`:**
   - Delivers unmodified bytes and preserves original filenames for **any** file type (`.png`, `.jpg`, `.webp`, `.svg`, `.pdf`, `.html`, `.zip`, etc.), with **no pixel dimension or aspect-ratio limits**.
   - `sendDocument` handles 1 file; `sendMediaGroup` groups `2..10` `InputMediaDocument` items (`attach://f0`..`attach://fN`).
   - `sendChatAction(chatId, "upload_document")` displays an upload indicator for up to 5 seconds (exempt from `429` sleep-and-retry via `NO_429_RETRY`).
2. **Streaming multipart in Node ≥ 22.19:**
   - Undici's built-in `FormData` body serializer buffers `Blob`s (including `fs.openAsBlob`) in `ArrayBuffer`s (~63 MB peak delta on a 40 MB upload).
   - Handing `fetch` a `ReadableStream.from(async function* ())` (`node:stream/web`) with `duplex: "half"`, pre-encoded `Uint8Array` part headers, fixed `Content-Length`, and `createReadStream(path, { start: 0, end: size - 1 })` streams in 64 KB chunks with flat memory and automatic FD cleanup in `finally`.
3. **File-size limits & batching:**
   - Standard `api.telegram.org` Bot API caps `sendDocument` uploads at **50 MB** (`52_428_800` bytes) and `getFile` downloads at **20 MB** (Telegram-compressed `message.photo` files are always transcoded to JPEG `photos/file_<N>.jpg` at ~100–500 KB).
   - Self-hosted Local Bot API servers lift Bot API upload limits up to **2,000 MB**. `maxFileBytes` is a configurable `TelegramConfig` field (default `50 MB`, clampable `1 MB .. 2,000 MB`).
   - Outbound grouping uses fixed constants `GROUP_MAX_FILES = 10` and `GROUP_MAX_BYTES = 30 * 1024 * 1024` (cumulative bytes ≤ 30 MB per media group; files > 30 MB always send alone via `sendDocument`) for bounded retry granularity.

---

## Approaches Considered

### Outbound Trigger & Format
1. **Unified `pi_tg_send_file` streaming unmodified `Document` attachments after `m1 + m2` *(Chosen)*:** Preserves exact bytes and filenames (sharp PNG text, full-page >10,000 px web screenshots, SVGs, PDFs, archives), lifts the limit from 10 MB to 50 MB, streams from disk with flat memory, keeps `m1` and `m2` JSON rich-message pipelines untouched, and covers both images and general files with one tool.
2. **Compressed `sendPhoto` / `InputRichBlockPhoto` inside `m2` *(Rejected)*:** Lossy JPEG recompression blurs UI/code screenshots, fails on full-page screenshots (`> 10,000 px` / `> 20:1`), caps at 10 MB, only supports raster photos, and entangles binary uploads with `m2` rich-block chunking.
3. **Auto-mirror `ToolResultMessage` `ImageContent` *(Rejected)*:** Spams Telegram whenever the agent `read()`s project icons internally and misses `bash`/CLI-generated files completely.

### Outbound Delivery Layering & Prompt Serialization
1. **Pure packing in `files.ts` + stateless `Out.sendFileBatch` + snapshot/retry/heartbeat in `Mirror` + event-driven `SessionBridge` queue *(Chosen)*:** Matches `sendRich`'s existing split (`Out` stays a thin 1-batch transport adapter, `Mirror` reuses its fake-timer retry loop and owns the 1-ping invariant + `isFinalizing()` / `whenFinalized()` chain, and `SessionBridge` flushes queued prompts deterministically on `whenFinalized()` / `agent_start` without polling timers).
2. **Batching/retries inside `wiring.ts` + `m3`-only `filesPending()` + 2 s `isIdle()` polling loop *(Rejected)*:** Bloats `wiring.ts` without a fake-timer `sleep` seam, leaves the `m1`/`m2` and TUI-prompt windows open to interleaving, breaks when `cmdCtx` is unset (`pi.waitForIdle()`), and risks 0-ping or multi-ping edge cases on partial/full batch failures.

---

## Detailed Design Summary

1. **Tool Registration & Visibility Gate (`index.ts`):**
   - `pi_tg_send_file` (`label: "Pi-Tg: Send File to Telegram"`, `paths: string[]`), active iff `cfg.ownerId !== undefined && cfg.level !== "mute"` via `pi.setActiveTools()` on `session_start` and `persist()`.
2. **Stat-Only Staging, MIME Map & Batch Packing (`src/files.ts`, `src/config.ts`):**
   - `OutFile`: `{ path, filename, size, mimeType? }` (validated via `statSync` + `accessSync(R_OK)`, `isFile()`, `0 < size <= cfg.maxFileBytes`; `mimeFor(filename)` extension lookup).
   - `preflightAndGroupFiles(files, maxFileBytes)`: re-stats/checks `R_OK` & `maxFileBytes` before upload and packs cumulative `≤ 30 MB` / `≤ 10`-file batches (`> 30 MB` sent alone).
   - `ensureTempDir`: per-process `mkdtempSync(join(tmpdir(), "pi-tg-"))` with `agentDir` fallback; `saveInboundPhoto` writes `photo-<chatId>-<messageId>.<ext>` (`0o600`).
3. **Generator-Streamed Multipart & Chat Action (`src/telegram-client.ts`, `src/wiring.ts`):**
   - `ReadableStream.from(async function* ())` over pre-encoded `Uint8Array` part headers + bounded `createReadStream(path, { start: 0, end: size - 1 })` with `finally { s.destroy() }`, exact `Content-Length`, ASCII-escaped filenames, and per-file `FileAccessError` attribution.
   - `sendChatAction(chatId, "upload_document")` in `NO_429_RETRY`; `Out.sendFileBatch` records `state.addSent` + `persist()` immediately per batch.
4. **Mirror Snapshot, Heartbeat, Exclusion & 1-Ping Accounting (`src/mirror.ts`):**
   - `finalize()` snapshots run state synchronously, exposes `isFinalizing()` across `m1 → m2 → m3` (holding any concurrent TUI run's draft spawn until complete), fires `upload_document` at `t = 0` and every `4_000 ms` during `m3`, rebuilds batches in-place on mid-stream `FileAccessError`, and emits `⚠️ <filename>: <reason>` with `disableNotification: notified || i < excluded.length - 1` (exact 1 ping).
5. **Inbound Photos & Event-Driven Bridge Queue (`src/router.ts`, `src/session-bridge.ts`, `index.ts`):**
   - Inbound `message.photo` routes to `photoPrompt` (literal caption, `expandPromptTemplates: false`, downloaded before queue/draft).
   - Idle prompts arriving while `isFinalizing() || startingRun || pendingPrompts.length > 0` queue synchronously into `pendingPrompts` (`⚡️ Message queued`), awaiting `Promise.race([whenFinalized(), waitForRunStart()])` so normal completion dispatches `B` as `"now"` + `C, D, …` on `agent_start` as `"steer"`, while a concurrent TUI prompt immediately wakes the drain on `agent_start` and steers `B` into the TUI run. Cleared cleanly on `/stop` and bridge disposal.

For task-by-task implementation steps, see:
- Initial bidirectional image/file implementation: `docs/superpowers/plans/2026-11-27-image-support.md`
- Outbound streaming, size-based grouping, exclusion & bridge prompt queue rework: `docs/superpowers/plans/2026-11-28-outbound-streaming-and-queue.md`
