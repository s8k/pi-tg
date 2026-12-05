# Design: Unified Prompt Delivery, Mid-Steer File Flushing & Live Upload Progress Draft

**Date:** 2026-12-04  
**Branch:** `feat/image-support` (extends [2026-11-27-image-support-design.md](2026-11-27-image-support-design.md) and [2026-12-01-inbound-documents-and-grouping-design.md](2026-12-01-inbound-documents-and-grouping-design.md))

---

## Intent & Why

Live testing of outbound file attachments (`pi_tg_send_file`) exposed two UX pain points when a user sends a follow-up prompt around a large file upload (e.g. a 44.4 MB `.mp4`):

1. **Inconsistent prompt timing & out-of-order chat delivery:**
   - If Prompt 2 arrives *while Turn 1 is still running* (even after `pi_tg_send_file` already staged the file), Prompt 2 steers into Pi immediately, `moveDraftToBottom()` posts `⚡️ Processing queued message…` without flushing Turn 1's staged files, and Prompt 2's final answer lands in Telegram **above** Turn 1's file.
   - If Prompt 2 arrives half a second later *while Turn 1's file is uploading (`m3`)*, `SessionBridge` holds Prompt 2 in `pendingPrompts` until the entire 44 MB upload finishes — forcing Pi to sit completely idle for ~45–60 s before even starting Prompt 2.
2. **No visible upload progress in chat during `m3`:**
   - Sending `m1` (work log) and `m2` (final answer) clears the run's ephemeral draft. While large attachments stream in `m3`, the bottom of the chat sits silent with no file count, byte progress, or current filename.

Unifying prompt dispatch with `Mirror.finalizeChain` gives one consistent experience across both moments: **Pi always starts processing new prompts immediately**, **`Mirror.finalizeChain` always delivers Telegram messages and attachments in strict chronological order**, and **a live rich upload draft shows real-time file/byte progress until each upload batch lands**.

---

## Goals, Non-Goals & Anti-Goals

### Goals
- **Unified immediate Pi execution + chronological Telegram output:**
  - Mid-run follow-up prompts (`!pi.isIdle()`) continue to steer into Pi immediately (`⚡️ Message queued`). If the pre-steer segment already staged files via `pi_tg_send_file` (or an earlier `finalizeChain` step is still in flight), `moveDraftToBottom()` snapshots those staged files alongside the `⚡️ Processing queued message…` segment and chains `[segment → file uploads]` onto `Mirror.finalizeChain` (`finalizingCount > 0`), holding the post-steer turn's draft and final output behind the upload.
  - Post-run follow-up prompts arriving while `m1`/`m2`/`m3` is still delivering (`pi.isIdle() && isFinalizing()`) acknowledge with `⚡️ Message queued` and **start running in Pi immediately (`"now"`)** rather than stalling in `SessionBridge`, while `Mirror.finalizeChain` holds Run 2's draft and final output until Run 1's upload finishes (spawning Run 2's accumulated live draft immediately below the uploaded files if Run 2 is still working, or delivering Run 2's completed snapshot right after if Run 2 already finished).
- **Live rich upload progress draft (`sendRichMessageDraft`) during `deliverFiles`:**
  - Whenever `Mirror.deliverFiles` uploads staged attachments (either at turn-end `m3` or at a mid-run steer split), display an ephemeral rich draft (`canStop: false`) at the bottom of the chat:
    - **Multiple files (`totalFiles > 1`):**
      ```text
      📤 Sending 2 of 10 files
      [ ￭￭￭･･･････ ] 12.4 / 44.4 MB
      Current: video_clip.mp4 (5.5 MB)
      ```
    - **Single file (`totalFiles === 1`):**
      ```text
      📤 Sending video_clip.mp4
      [ ￭￭￭･･･････ ] 1.2 / 5.5 MB
      ```
  - Paced by `cfg.streamEditMs` (`1.5 s`) and kept alive by `cfg.draftHeartbeatMs` (`17 s`), driven by real chunk-yield byte progress from `buildMultipartStream`.
  - Automatically cleared by Telegram when the persistent `sendDocument` / `sendMediaGroup` (or trailing `⚠️` exclusion notice) lands; re-raised automatically between multi-batch uploads and whenever a plain control send (such as `⚡️ Message queued`) dismisses the ephemeral draft mid-upload.
- **Always reply to `m2` (fallback `m1`) on uploaded files (`reply_parameters`):**
  - Every file batch (`sendDocument` / `sendMediaGroup`) includes `reply_parameters: { message_id, allow_sending_without_reply: true }` pointing to that turn's preceding persistent bot message:
    - **Normal / steered `full` turn with an answer:** replies to **`m2`** (its last sent chunk `message_id` when multi-chunk).
    - **Mid-run steer flush (`moveDraftToBottom`) or tool-only `full` / `minimal` turn with no `m2`:** replies to **`m1`** (the `Completed ✔️`, single `minimal` message, or Segment 1's `⚡️ Processing queued message…` card; omitted only in the degenerate `minimal` case where neither `m1` nor `m2` sent any message).
  - Always set `allow_sending_without_reply: true` so a deleted message never fails an upload with `400`.
- **Zero change to regular no-file steering:**
  - When no files are staged and `finalizingCount === 0`, `moveDraftToBottom()` keeps its existing immediate path with no upload draft or extra latency.

### Non-Goals
- Copying staged files into `tempDir` at snapshot time (copying 50 MB–2 GB files would block or double disk usage; `buildMultipartStream` already detects concurrent truncation/deletion via `FileAccessError` and isolates per-file `⚠️` warnings).
- Making in-flight `m3` HTTP uploads cancellable via a Stop button on the upload draft (`canStop` is `false` on upload drafts).

### Anti-Goals
- **Never block Pi's LLM/tool execution waiting for slow Telegram `m3` uploads.**
- **Never let a steered or subsequent turn's draft/answer leapfrog an earlier turn's committed file upload in Telegram.**
- **Never call `sendRichMessageDraft` unthrottled per 64 KB stream chunk** (always throttle to `streamEditMs`).
- **Never leave a stale/orphan `📤 Sending…` draft on screen after `deliverFiles` finishes** (guard against late in-flight draft sends or timers firing after the final batch lands).
- **Never violate `tests/boundary.test.ts`** (`src/**` and `tests/**` stay 100% Pi-package-free with zero new npm dependencies).

---

## Constraints & Live API Facts

1. **Telegram Bot API (`core.telegram.org/bots/api`):**
   - Any persistent message sent to a chat (`sendMessage`, `sendRichMessage`, `sendDocument`, `sendMediaGroup`) immediately clears any active ephemeral draft (`sendRichMessageDraft`) in that chat.
   - Re-sending `sendRichMessageDraft` with the same (non-stopped) `draft_id` after a persistent message creates a fresh ephemeral draft at the **bottom** of the chat (below `m2` if `m2` was posted, or below `m1` / the `⚡️ Processing queued message…` segment when no `m2` was posted).
   - Ephemeral drafts auto-expire ~30 s after the last `sendRichMessageDraft` call unless refreshed (`draftHeartbeatMs = 17_000`).
   - Both `sendDocument` and `sendMediaGroup` accept a JSON-serialized `reply_parameters` multipart field (`{ message_id, allow_sending_without_reply: true }`). Sending `reply_parameters` unconditionally at `t = 0 s` guarantees the file links back to `m2`/`m1` even if the user sends a new message mid-upload while a large file is already streaming.
2. **Pi Coding Agent (`earendil-works/pi`):**
   - `AgentSession.prompt()` runs async input/auth preflight before flipping `isStreaming = true` and emitting `agent_start`. Calling `sendUserMessage` twice during that ~10–100 ms preflight window throws `Error: Agent is already processing.` inside `agent.runWithLifecycle()`. Therefore `SessionBridge` **must keep** its `startingRun` preflight handoff (`waitForRunStart`), while **removing** `isFinalizing()` from `pendingPrompts` gating.
3. **Node ≥ 22.19 `ReadableStream.from` + Undici `fetch(..., { duplex: "half" })`:**
   - `buildMultipartStream` yields 64 KB chunks from `fs.createReadStream` under backpressure from Undici's HTTP upload stream, allowing chunk-level byte progress callbacks with flat memory.

---

## Approaches Considered

1. **Unified `Mirror.finalizeChain` Serialization + Immediate Pi Dispatch + Throttled Upload Draft *(Chosen)***
   - `SessionBridge` dispatches prompts to Pi immediately (`"steer"` when `!pi.isIdle()`, `"now"` when `pi.isIdle()` — even if `Mirror.isFinalizing()` is `true`, still sending `⚡️ Message queued` when `isFinalizing()` is `true` so the user gets immediate acknowledgment). Only the ~10–100 ms `startingRun` preflight gap queues briefly until `agent_start`.
   - `Mirror.moveDraftToBottom()` flushes pre-steer `stagedFiles` onto `finalizeChain` alongside the `⚡️ Processing queued message…` segment whenever files were staged (or `finalizingCount > 0`).
   - `buildMultipartStream` → `Out.sendFileBatch` reports byte progress to `Mirror.deliverFiles`, which renders and throttles the 3-line `📤 Sending…` rich draft.
   - *Why chosen:* Zero wasted LLM wait time during large uploads, strict chronological chat order in both mid-run steer and mid-upload prompt scenarios, and clear live visual progress.
2. **Strict Extension-Level FIFO Queue for All Busy + Uploading States *(Rejected)***
   - Holds every message sent during a run or upload in `SessionBridge.pendingPrompts` until `pi.isIdle() && !isFinalizing()`.
   - *Why rejected:* Eliminates mid-run steering for normal coding turns and forces Pi to sit completely idle during 45–60 s file uploads.
3. **Fire-and-Forget Parallel Background Upload Lane Without `finalizeChain` Hold *(Rejected)***
   - Uploads files in detached promises without holding subsequent turns' Telegram messages.
   - *Why rejected:* Fast follow-up answers (`"what time is it?"`) still land above slow earlier file uploads, breaking chronological association in chat.

---

## Detailed Design

### 1. Upload Byte-Progress Plumbing (`src/telegram-client.ts`, `src/wiring.ts`, `src/session-bridge.ts`)

- Define `UploadProgressEvent` in `src/files.ts` (shared pure types):
  ```ts
  export interface UploadProgressEvent {
    /** 0-based index of the file currently streaming within the batch. */
    fileIndex: number;
    /** Display filename of the file currently streaming. */
    filename: string;
    /** Refreshed byte size of the file currently streaming. */
    fileSize: number;
    /** Total file payload bytes yielded so far in THIS batch attempt (excludes multipart headers). */
    batchBytesSent: number;
  }
  ```
- **`buildMultipartStream(files, fields, fieldNames, maxFileBytes?, onProgress?)` (`src/telegram-client.ts`):**
  - Inside the async generator, maintain `let batchBytesSent = 0;` (reset to `0` on each `build()` call so 429 retries cleanly restart batch progress from `0`).
  - Before reading file `i`, emit `onProgress?.({ fileIndex: i, filename: fp.file.filename, fileSize: fp.size, batchBytesSent })`.
  - After `yield chunk` inside `for await (const chunk of s)`, update `batchBytesSent += chunk.length` and emit `onProgress?.({ fileIndex: i, filename: fp.file.filename, fileSize: fp.size, batchBytesSent })`.
- **`TelegramClient.sendDocument` & `sendMediaGroup` (`src/telegram-client.ts`), `ClientLike` & `makeOut` (`src/wiring.ts`), `Out.sendFileBatch` (`src/session-bridge.ts`):**
  - Thread optional `onProgress?: (ev: UploadProgressEvent) => void` and `replyToId?: number` in `opts` through `Out.sendFileBatch(chatId, batch, opts)` down to `sendDocument` / `sendMediaGroup` → `buildMultipartStream`.
  - When `opts?.replyToId !== undefined`, include `reply_parameters: JSON.stringify({ message_id: opts.replyToId, allow_sending_without_reply: true })` in multipart `fields`.

### 2. Upload Progress Formatting & Draft Lifecycle (`src/mirror.ts`, `src/files.ts`)

- **Formatting helper (`formatUploadProgressBlocks` in `src/mirror.ts` or `src/files.ts`):**
  - **When `totalFiles === 1` (2-line compact card):**
    ```text
    📤 Sending video_clip.mp4
    [ ￭￭￭･･･････ ] 1.2 / 5.5 MB
    ```
    - **Line 1:** `📤 Sending ${ev.filename}`
    - **Line 2:** progress bar + `${fmtUploaded} / ${fmtTotal} ${unit}` (no `Current:` line).
  - **When `totalFiles > 1` (3-line multi-file card):**
    ```text
    📤 Sending 2 of 10 files
    [ ￭￭￭･･･････ ] 12.4 / 44.4 MB
    Current: video_clip.mp4 (5.5 MB)
    ```
    - **Line 1:** `📤 Sending ${currentFileNumber} of ${totalFiles} files` (`1`-based `currentFileNumber = completedFiles + ev.fileIndex + 1`, clamped to `1..totalFiles`).
    - **Line 2:** progress bar + `${fmtUploaded} / ${fmtTotal} ${unit}`.
    - **Line 3:** `Current: ${ev.filename} (${formatBytes(ev.fileSize)})`.
  - **Shared progress bar & unit scaling:**
    - 10-slot progress bar using `￭` (`\uFFED`) for filled slots and `･` (`\uFF65`) for remaining slots (`filled = totalBytes > 0 ? Math.min(10, Math.max(0, Math.round((uploadedBytes / totalBytes) * 10))) : 0`), wrapped in inline `code` (`[ ￭￭￭･･･････ ]`) followed by ` ${fmtUploaded} / ${fmtTotal} ${unit}`:
    - Unit chosen from `totalBytes` so both numbers share one unit:
      - `totalBytes >= 1024 * 1024` → `MB` with `1` decimal place (`(bytes / (1024 * 1024)).toFixed(1)`, e.g. `12.4 / 44.4 MB`).
      - `totalBytes >= 1024` → `KB` with `1` decimal place (e.g. `120.5 / 512.0 KB`).
      - `totalBytes < 1024` → `B` integer (e.g. `120 / 800 B`).
- **Upload draft lifecycle inside `Mirror.deliverFiles(chatId, files, opts?: { silent?: boolean; reuseDraftId?: number })`:**
  - After `preflightAndGroupFiles`, if `batches.length === 0`, skip the upload draft and proceed straight to `excluded` `⚠️` sends.
  - Choose `uploadDraftId`: if `opts?.reuseDraftId` is non-zero (the rare `minimal` case where neither `m1` nor `m2` sent a persistent message before `m3`, so the run's draft is still live on screen), reuse it; otherwise use `this.stableDraftId || (this.stableDraftId = this.newDraftId())` so the ephemeral draft spawns right below `m2` (if `m2` was posted) or right below `m1` / the steer segment (otherwise).
  - Track aggregate state across batches:
    - `totalFiles`: sum of files across remaining batches (`completedFiles + current.length + futureBatchesFiles`). If a `FileAccessError` excludes a file mid-batch, `totalFiles` and `totalBytes` shrink to reflect surviving files, and `attempt` restarts with `batchBytesSent = 0`.
    - `totalBytes`: `completedBytes + sum(current & future batch file sizes)`.
    - `uploadedBytes`: `Math.min(totalBytes, completedBytes + batchBytesSent)`.
  - **Pacing & ghost-draft prevention:**
    - Send initial `0`-byte upload draft (`canStop: false`) at the start of each batch (`t = 0`, before `sendFileBatch` starts streaming), so multi-batch uploads immediately re-raise the draft below the previous batch.
    - Throttle subsequent `onProgress` updates to `cfg.streamEditMs` (`1.5 s`, single in-flight `uploadDraftInflight`, latest state wins), plus a `cfg.draftHeartbeatMs` (`17 s`) keepalive timer so slow uploads never expire at ~30 s.
    - **Stop scheduling new progress sends once the final batch yields its last byte (`isLastBatch && batchBytesSent >= currentBatchTotalBytes`):** at that point all bytes are handed to `fetch` and Telegram is about to commit the message (which automatically clears the draft). Only the `17 s` heartbeat stays armed while awaiting the HTTP response.
    - When `sendFileBatch` settles (and in `deliverFiles`'s `finally`), cancel the upload-draft throttle & heartbeat timers immediately and await any in-flight `uploadDraftInflight` before moving on.
    - **All-batches-failed cleanup:** If every file in the final batch failed (e.g. network/400/mid-stream `FileAccessError` leaving `0` delivered messages in that batch), the trailing `⚠️ <filename>: <reason>` `out.send` message automatically clears the ephemeral upload draft.
  - **Re-raising after mid-upload control messages (`Mirror.reRaiseUploadDraft()`):**
    - Expose `reRaiseUploadDraft(): void` on `Mirror`. If an upload draft is currently active (`this.uploadDraftActive`), force an immediate re-send of the current upload progress blocks so a plain `out.send` (such as `⚡️ Message queued` or B6 compaction rejection) doesn't hide the progress bar until the next tick.

### 3. Mid-Steer File Flushing (`Mirror.moveDraftToBottom` in `src/mirror.ts`)

- Update `moveDraftToBottom()` when a steered user message arrives mid-run (`phase === "work" && endKind === undefined`):
  1. Check `const hasFiles = this.stagedFiles.length > 0;` and `const chainBusy = this.finalizingCount > 0;`.
  2. **Fast path (`!hasFiles && !chainBusy`):** Keep the exact existing behavior unchanged (`if (!this.hasLiveDraft()) return;`, `movingDraft = true`, settle `drainTimer`/`inflight`, `sendPersistent(chatId, segment, { disableNotification: true })`, `movingDraft = false`, `requestUpdate()`).
  3. **Serialized path (`hasFiles || chainBusy`):**
     - If `!this.hasLiveDraft() && !hasFiles`, return (nothing to segment or upload).
     - Synchronously snapshot:
       - `const hadLiveDraft = this.hasLiveDraft();`
       - `const segment = hadLiveDraft ? this.content({ kind: "queued" }) : [];`
       - `const files = this.stagedFiles.map((s) => s.file);`
     - Synchronously reset pre-steer live state for the steered continuation:
       - `this.log = []; this.tail = ""; this.stagedFiles = []; this.draftId = 0; this.pending.clear(); this.forceNext = true; this.stopHeartbeat(); this.clearErrorSettle();`
       - Cancel `this.drainTimer` and capture `const prevInflight = this.inflight;`.
     - Increment `this.finalizingCount++` (holding the steered continuation's new draft via `ensureDraft()` until the segment + its files finish!).
     - Chain onto `this.finalizeChain`:
       ```ts
       const chain = this.finalizeChain.then(async () => {
         try {
           if (prevInflight) await prevInflight;
           let segmentMsgId: number | undefined;
           if (segment.length > 0) {
             segmentMsgId = await this.sendPersistent(chatId, segment, { disableNotification: true }).catch(() => undefined);
           }
           if (files.length > 0) {
             await this.deliverFiles(chatId, files, { silent: true, replyToId: segmentMsgId });
           }
         } finally {
           this.finalizingCount--;
           if (this.phase === "work") this.startRunDraft();
         }
       });
       this.finalizeChain = chain.catch(() => {});
       await chain;
       ```
     - Note `silent: true` on mid-steer `deliverFiles`: every batch and any `⚠️` exclusion notice uses `disableNotification: true` so the user's phone isn't buzzed mid-run before the steered continuation's final answer lands.

### 4. Immediate Dispatch During Uploads (`SessionBridge` in `src/session-bridge.ts` & `index.ts`)

- In `SessionBridge.submitOrQueuePrompt`:
  1. **Branch 1 (`!pi.isIdle() && !this.startingRun && this.pendingPrompts.length === 0`):** Unchanged (`onPromptAccepted()`, `pi.sendPrompt(text, "steer", withOpts())`, `await out.send(chatId, "⚡️ Message queued")`, then `this.deps.onQueuedAckSent?.()` to re-raise any active upload draft).
  2. **Branch 2 (`this.startingRun || this.pendingPrompts.length > 0`):** Only the ~10–100 ms preflight window queues in `pendingPrompts` (`isFinalizing()` is **removed** from this condition and from `drain()`!). Sends `⚡️ Message queued` + `this.deps.onQueuedAckSent?.()`.
  3. **Branch 3 (`pi.isIdle()` and not `startingRun` and `pendingPrompts.length === 0`):**
     - Check `const uploading = this.deps.isFinalizing?.() ?? false;` *before* dispatching.
     - Dispatch **immediately** to Pi: `this.markStartingRun(); this.deps.onPromptAccepted?.(); pi.sendPrompt(text, "now", withOpts());` (note `onPromptAccepted()` sets `phase = "work"`, `draftId = 0`, and `ensureDraft()` holds the spinner draft automatically while `finalizingCount > 0`!).
     - If `uploading` was `true`: send `await out.send(chatId, "⚡️ Message queued")` followed by `this.deps.onQueuedAckSent?.()` (wired in `index.ts` to `currentMirror?.reRaiseUploadDraft()`), giving the user the exact same `⚡️ Message queued` confirmation + uninterrupted `📤 Sending…` progress bar as Branch 1 while Pi works in parallel!

### 5. Reply Threading — Always Reply to `m2` (Fallback `m1`) (`src/mirror.ts`)

- **Zero router/bridge `messageId` or activity-counter plumbing needed:** Anchors strictly and statelessly to `Mirror`'s own preceding persistent message for that turn/segment.
- **`Mirror.sendPersistent` return value:**
  - Update `sendPersistent` to return `Promise<number | undefined>` — the `message_id` of the last sent chunk (already returned by `out.sendRich` / `out.send`).
- **Passing `replyToId` into `deliverFiles(chatId, files, opts?: { silent?: boolean; reuseDraftId?: number; replyToId?: number })`:**
  - **`full` clean turn (`deliverFinalizedRun`):** `m1Id = await sendPersistent(...)`; if `snap.tail.trim()`, `m2Id = await sendPersistent(...)`; pass `replyToId: m2Id ?? m1Id` into `deliverFiles`.
  - **`minimal` / empty-tail clean turn (`deliverFinalizedRun`):** if `blocks.length > 0`, `msgId = await sendPersistent(...)`; pass `replyToId: msgId` into `deliverFiles` (undefined if `blocks.length === 0`, in which case no preceding bot message exists).
  - **Mid-steer flush (`moveDraftToBottom`):** capture `segmentMsgId = await sendPersistent(...)` and pass `replyToId: segmentMsgId` into `deliverFiles`.
  - Inside `deliverFiles`, forward `replyToId: opts?.replyToId` on **every batch** `sendFileBatch` call (serialized in `TelegramClient` as `reply_parameters: JSON.stringify({ message_id: replyToId, allow_sending_without_reply: true })`).

---

## Verification Plan

- **`tests/telegram-client.test.ts` & `tests/wiring.test.ts`:**
  - Verify `buildMultipartStream` invokes `onProgress` at file start (`0` bytes) and per chunk (`batchBytesSent` reaching exact file size sum), resets cleanly across 429 retries, and threads through `sendDocument`, `sendMediaGroup`, and `makeOut().sendFileBatch`.
- **`tests/mirror-files.test.ts`:**
  - Verify both upload progress draft formats: 2-line single-file (`📤 Sending video_clip.mp4` + `[ ￭￭￭･･･････ ] 1.2 / 5.5 MB`) and 3-line multi-file (`📤 Sending 2 of 10 files` + `[ ￭￭￭･･･････ ] 12.4 / 44.4 MB` + `Current: video_clip.mp4 (5.5 MB)`), `streamEditMs` throttling across many chunks, `17 s` heartbeat keepalive on stalled uploads, multi-batch continuity (`1..10` then `11..12`), `FileAccessError` mid-batch total adjustment (including `2 → 1` file transition), `reRaiseUploadDraft()` after a plain send, and zero trailing/ghost `sendDraft` calls after the final batch lands.
- **`tests/mirror-queued.test.ts`:**
  - Verify mid-run steer after `stageFile` flushes `[Segment 1 + ⚡️ Processing queued message… → Upload 1 (silent)]` onto `finalizeChain` **before** Prompt 2's completed `m1 + m2` (even when Prompt 2 finishes in 1 ms while Upload 1 takes 5 s!).
  - Verify long-running Prompt 2 arriving during Upload 1 spawns Prompt 2's accumulated live draft immediately below Upload 1 once Upload 1 finishes.
  - Verify regular no-file steers stay unchanged.
  - Verify `replyToId` (Always Reply to `m2`, fallback `m1`): (1) `full` turn with `m2` → every file batch gets `replyToId: m2_last_chunk_id` (`allow_sending_without_reply: true`), (2) tool-only `full` turn with empty `m2` or `minimal` turn with text → gets `replyToId: m1_id`, (3) `minimal` turn with empty `blocks` → `replyToId: undefined`, (4) mid-steer flush after `stageFile` → gets `replyToId: segment_m1_id`.
- **`tests/bridge-queue.test.ts` & `tests/index-smoke.test.ts`:**
  - Update queue tests to verify that a prompt arriving while `pi.isIdle() && isFinalizing()` dispatches `"now"` to Pi **immediately** (without waiting for `m3`), replies `⚡️ Message queued`, re-raises the upload progress draft, and still delivers `[Run 1 m3] → [Run 2 m1/m2/m3]` in strict order via `Mirror.finalizeChain`.
  - Verify `startingRun` preflight queueing (`batch` + `text` in same poll batch) and `/stop` behavior remain intact.
- **Docs (`docs/development.md`):**
  - Update architecture notes on `m3` upload progress drafts and `moveDraftToBottom` file flushing.
