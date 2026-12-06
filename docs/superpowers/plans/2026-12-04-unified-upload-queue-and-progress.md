# Unified Prompt Delivery, Mid-Steer File Flushing & Live Upload Progress Draft Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unify prompt dispatch and `Mirror.finalizeChain` ordering so Pi always executes incoming prompts immediately while Telegram delivers staged files (`m3`), mid-steer segments, live byte-progress upload drafts, and `m2`/`m1` reply threads in strict chronological order.

**Architecture:** `buildMultipartStream` emits chunk-level `UploadProgressEvent`s and `sendDocument`/`sendMediaGroup` accept `reply_parameters` (`{ message_id, allow_sending_without_reply: true }`), plumbed through `Out.sendFileBatch`. `Mirror` gains a throttled (`streamEditMs`) + heartbeated (`draftHeartbeatMs`) ephemeral upload progress draft (`2`-line single-file / `3`-line multi-file), returns the last sent chunk's `message_id` from `sendPersistent` so `deliverFiles` always replies to `m2` (fallback `m1`), and flushes pre-steer `stagedFiles` onto `finalizeChain` inside `moveDraftToBottom()`. `SessionBridge` removes `isFinalizing()` from `pendingPrompts` gating so prompts arriving during `m3` start immediately in Pi (`"now"`) while still acknowledging with `⚡️ Message queued` and re-raising the active upload draft.

**Tech Stack:** TypeScript (strict, erasable Node ≥ 22.19 type-stripping), `node:test`, `node:assert/strict`, Node `ReadableStream.from` + Undici `fetch(..., { duplex: "half" })`, Telegram Bot API (`sendDocument`, `sendMediaGroup`, `sendRichMessageDraft`).

**Spec:** `docs/superpowers/specs/2026-12-04-unified-upload-queue-and-progress-design.md`

## Global Constraints

- Node ≥ 22.19; zero new npm dependencies; `src/**` and `tests/**` must remain 100% Pi-package-free (`tests/boundary.test.ts` enforced).
- Always run terminal/test commands with an explicit `30–60 s` timeout (`AGENTS.md`), and never run unscoped searches into `node_modules/`.
- Upload progress bar uses `10` slots: `￭` (`\uFFED`) filled, `･` (`\uFF65`) empty, wrapped in inline `code` (`[ ￭￭￭･･･････ ]`), with both `uploaded / total` numbers formatted in the unit of `totalBytes` (`>= 1024 * 1024` → `MB` `1` decimal; `>= 1024` → `KB` `1` decimal; `< 1024` → `B` integer).
- Single-file upload card (`totalFiles === 1`, `2` lines):
  `📤 Sending ${filename}\n[ ￭￭￭･･･････ ] ${fmtUploaded} / ${fmtTotal} ${unit}`
- Multi-file upload card (`totalFiles > 1`, `3` lines):
  `📤 Sending ${currentFileNumber} of ${totalFiles} files\n[ ￭￭￭･･･････ ] ${fmtUploaded} / ${fmtTotal} ${unit}\nCurrent: ${filename} (${formatBytes(fileSize)})`
- Upload progress drafts always send `canStop = false`, throttle updates to `cfg.streamEditMs` (`1500 ms` default), and refresh on `cfg.draftHeartbeatMs` (`17000 ms` default).
- Outbound file batches (`sendDocument` and `sendMediaGroup`) always include `reply_parameters: JSON.stringify({ message_id: replyToId, allow_sending_without_reply: true })` whenever `replyToId !== undefined`.
- Regular no-file mid-run steers (`stagedFiles.length === 0 && finalizingCount === 0`) keep `moveDraftToBottom()`'s existing fast path unchanged.

## Review Focus

1. **Final-byte ghost upload draft race:** Once the final batch yields its last byte (`isLastBatch && batchBytesSent >= currentBatchTotalBytes`) or `deliverFiles` finishes, no delayed throttle timer or `onProgress` tick may fire a trailing `sendDraft` that leaves a ghost `📤 Sending…` card below the delivered file (Task 2).
2. **429 retry mid-stream byte double-counting:** When Telegram returns `429` after streaming part of a batch, `callMultipartStream` re-runs `build()` from byte `0`; `batchBytesSent` must reset to `0` per attempt so progress never exceeds `100%` (Task 1).
3. **Mid-batch `FileAccessError` shrinking `2 → 1` files:** When one of two staged files fails mid-upload with `FileAccessError` and is spliced out, `deliverFiles` must dynamically shrink `totalFiles` (`2 → 1`) and `totalBytes`, transitioning cleanly from the `3`-line multi-file card to the `2`-line single-file card without `2 of 1 files` or byte overflow (Task 2).
4. **Multi-chunk `m2` (`> RICH_CAP` or `400` plain fallback) reply target:** When `m2` splits into multiple chunks (either rich chunks or plain-text fallback chunks after a `400`), `sendPersistent` must return the **last** sent chunk's `message_id` so `m3` replies to the bottom-most message of the answer (Task 2).
5. **Back-to-back `2`-prompt burst while `pi.isIdle() && isFinalizing()`:** When Prompt `B` and Prompt `C` arrive `20 ms` apart during an active `m3` upload, `B` dispatches `"now"` immediately (arming `startingRun`) while `C` holds in `pendingPrompts` until `B`'s `onAgentStart()` and then steers (`"steer"`), without calling `sendPrompt("now")` twice (`Agent is already processing`) and while calling `onQueuedAckSent` after both `⚡️ Message queued` sends so the upload draft stays visible (Task 4).

---

## File Structure

- `src/files.ts` — Pure `UploadProgressEvent` type and `formatUploadProgressParts()` math/unit/bar formatter (no `rich-blocks.ts` dependency).
- `src/telegram-client.ts` — Chunk-level `onProgress` emission in `buildMultipartStream` (reset per attempt) and `reply_parameters` field serialization in `sendDocument` / `sendMediaGroup`.
- `src/session-bridge.ts` — `Out.sendFileBatch` options extension (`replyToId`, `onProgress`), `BridgeDeps.onQueuedAckSent`, removal of `isFinalizing()` from `pendingPrompts` hold in `submitOrQueuePrompt` / `drain`, immediate `"now"` dispatch + `⚡️ Message queued` + `onQueuedAckSent` during `isFinalizing()`.
- `src/wiring.ts` — Forward `replyToId` and `onProgress` through `ClientLike` and `makeOut().sendFileBatch`.
- `src/mirror.ts` — `uploadProgressBlocks()`, upload draft throttling/heartbeat/ghost-guard/`reRaiseUploadDraft()` in `deliverFiles`, `sendPersistent` returning `Promise<number | undefined>` for `replyToId` (`m2 ?? m1`), and `moveDraftToBottom()` serialized file flushing onto `finalizeChain`.
- `index.ts` — Wire `onQueuedAckSent: () => safeCall(() => currentMirror?.reRaiseUploadDraft())` (and after early `/stop` media clear) and remove obsolete `whenFinalized` bridge wiring if unused.
- `docs/development.md` — Update architecture notes for `m3` upload progress drafts, `reply_parameters`, mid-steer file flushing, and immediate dispatch during `m3`.
- `tests/fake-pi.ts`, `tests/files.test.ts`, `tests/telegram-client.test.ts`, `tests/wiring.test.ts`, `tests/mirror-files.test.ts`, `tests/mirror-queued.test.ts`, `tests/bridge-queue.test.ts`, `tests/index-smoke.test.ts` — Unit & integration coverage for each task.

---

### Task 1: Multipart Upload Byte-Progress, Pure Bar Formatter & `reply_parameters` Transport

**Files:**
- Modify: `src/files.ts:49-78`
- Modify: `src/telegram-client.ts:79-166` and `src/telegram-client.ts:741-759`
- Modify: `src/session-bridge.ts:163`
- Modify: `src/wiring.ts:61-65` and `src/wiring.ts:100-113`
- Modify: `tests/fake-pi.ts:117` and `tests/fake-pi.ts:169-178`
- Test: `tests/files.test.ts`, `tests/telegram-client.test.ts`, `tests/wiring.test.ts`

**Interfaces:**
- Consumes: `OutFile`, `formatBytes` (`src/files.ts`).
- Produces:
  - `src/files.ts`:
    ```ts
    export interface UploadProgressEvent {
      fileIndex: number;
      filename: string;
      fileSize: number;
      batchBytesSent: number;
    }

    export interface UploadProgressParts {
      headerLine: string;      // e.g. "📤 Sending video_clip.mp4" or "📤 Sending 2 of 10 files"
      bar: string;             // e.g. "[ ￭￭￭･･･････ ]"
      sizePair: string;        // e.g. "1.2 / 5.5 MB"
      currentLine?: string;    // omitted when totalFiles === 1; "Current: video_clip.mp4 (5.5 MB)" when totalFiles > 1
    }

    export function formatUploadProgressParts(input: {
      currentFileNumber: number;
      totalFiles: number;
      uploadedBytes: number;
      totalBytes: number;
      filename: string;
      fileSize: number;
    }): UploadProgressParts;
    ```
  - `src/telegram-client.ts`:
    - `buildMultipartStream(files: OutFile[], fields: Record<string, string>, fieldNames: string[], maxFileBytes?: number, onProgress?: (ev: UploadProgressEvent) => void)`
    - `sendDocument(chatId: number, file: OutFile, opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void }): Promise<TgSentMessage>`
    - `sendMediaGroup(chatId: number, files: OutFile[], opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void }): Promise<TgSentMessage[]>`
  - `src/session-bridge.ts` (`Out.sendFileBatch`) & `src/wiring.ts` (`ClientLike`, `makeOut`):
    - `opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void }`
  - `tests/fake-pi.ts` (`FakeOut`):
    - Preserve `opts` (`replyToId`, `disableNotification`, `maxFileBytes`, `onProgress`) on `FakeOutCall` and add optional `onSendFileBatch?: (chatId: number, batch: OutFile[], opts?: Parameters<Out["sendFileBatch"]>[2]) => Promise<void> | void` hook on `FakeOut` so `Mirror` tests can drive `opts?.onProgress(...)` deterministically.

- [ ] **Step 1: Write failing unit tests in `tests/files.test.ts`, `tests/telegram-client.test.ts`, and `tests/wiring.test.ts`**

Add tests covering:
1. `tests/files.test.ts` — `formatUploadProgressParts`:
   - Single file (`totalFiles: 1`, `uploadedBytes: 1.2 * 1024 * 1024`, `totalBytes: 5.5 * 1024 * 1024`, `filename: "video_clip.mp4"`, `fileSize: 5.5 * 1024 * 1024`):
     - `headerLine === "📤 Sending video_clip.mp4"`
     - `bar === "[ ￭￭････････ ]"` (`Math.round((1.2 / 5.5) * 10) === 2`)
     - `sizePair === "1.2 / 5.5 MB"`
     - `currentLine === undefined`
   - Multi-file (`currentFileNumber: 2`, `totalFiles: 10`, `uploadedBytes: 12.4 * 1024 * 1024`, `totalBytes: 44.4 * 1024 * 1024`, `filename: "video_clip.mp4"`, `fileSize: 5.5 * 1024 * 1024`):
     - `headerLine === "📤 Sending 2 of 10 files"`
     - `bar === "[ ￭￭￭･･･････ ]"` (`Math.round((12.4 / 44.4) * 10) === 3`)
     - `sizePair === "12.4 / 44.4 MB"`
     - `currentLine === "Current: video_clip.mp4 (5.5 MB)"`
   - Shared-unit scaling & clamping: `totalBytes = 512 * 1024`, `uploadedBytes = 500` → `sizePair === "0.5 / 512.0 KB"` (both in `KB`); `totalBytes = 800`, `uploadedBytes = 900` (clamped) → `bar === "[ ￭￭￭￭￭￭￭￭￭￭ ]"`, `sizePair === "800 / 800 B"`.
2. `tests/telegram-client.test.ts`:
   - `buildMultipartStream` with a `200 KB` file (multiple `64 KB` read chunks) and a `10 KB` file emits `onProgress` at `batchBytesSent === 0` before file `0`, increments per chunk up to `200 * 1024`, emits `fileIndex: 1` starting at `batchBytesSent === 200 * 1024`, and finishes at `210 * 1024`.
   - **Review Focus #2 (429 retry reset):** `sendDocument` with a mocked `fetch` that drains the request `body` and returns `429` (`retry_after: 0`) on attempt 1, then `200` on attempt 2: verify `onProgress` resets `batchBytesSent` back to `0` at the start of attempt 2 rather than accumulating past `file.size`.
   - `sendDocument` and `sendMediaGroup` with `replyToId: 777` serialize multipart field `reply_parameters` as `{"message_id":777,"allow_sending_without_reply":true}`, and omit `reply_parameters` when `replyToId` is `undefined`.
3. `tests/wiring.test.ts`:
   - `makeOut().sendFileBatch(7, batch, { replyToId: 321, onProgress })` forwards `replyToId: 321` and `onProgress` to `client.sendDocument` (1 file) and `client.sendMediaGroup` (2+ files).

- [ ] **Step 2: Run tests to verify they fail**

Run (timeout `30 s`):
`node --test tests/files.test.ts tests/telegram-client.test.ts tests/wiring.test.ts`
Expected: FAIL (`formatUploadProgressParts` missing, `onProgress` / `reply_parameters` not passed).

- [ ] **Step 3: Implement `UploadProgressEvent`, `formatUploadProgressParts`, stream progress, and `reply_parameters` plumbing**

- In `src/files.ts`: add `UploadProgressEvent`, `UploadProgressParts`, and `formatUploadProgressParts(...)`. Clamp `clampedUploaded = Math.min(totalBytes, Math.max(0, uploadedBytes))` and `clampedFileNum = Math.min(totalFiles, Math.max(1, currentFileNumber))`.
- In `src/telegram-client.ts`:
  - Add `onProgress?: (ev: UploadProgressEvent) => void` to `buildMultipartStream`. Inside the `async function*` generator body, declare `let batchBytesSent = 0;`, iterate `for (let i = 0; i < prepared.length; i++)`, call `onProgress?.({ fileIndex: i, filename: fp.file.filename, fileSize: fp.size, batchBytesSent })` before `createReadStream`, and after `yield chunk` increment `batchBytesSent += chunk.length` and call `onProgress?.(...)`.
  - In `sendDocument` and `sendMediaGroup`, accept `replyToId?: number` and `onProgress?: (ev: UploadProgressEvent) => void`. When `opts?.replyToId !== undefined`, set `fields.reply_parameters = JSON.stringify({ message_id: opts.replyToId, allow_sending_without_reply: true })`. Pass `opts?.onProgress` to `buildMultipartStream`.
- In `src/session-bridge.ts`, `src/wiring.ts`, and `tests/fake-pi.ts`: extend `sendFileBatch` / `ClientLike` / `FakeOut` options with `replyToId?: number` and `onProgress?: (ev: UploadProgressEvent) => void`, forward them in `makeOut`, and invoke `await this.onSendFileBatch?.(chatId, batch, opts)` inside `FakeOut.sendFileBatch` before returning message IDs.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run (timeout `45 s`):
`npx tsc --noEmit; if ($LASTEXITCODE -eq 0) { node --test tests/files.test.ts tests/telegram-client.test.ts tests/wiring.test.ts tests/boundary.test.ts }`
Expected: PASS (exit code `0`).

- [ ] **Step 5: Commit**

```powershell
git add src/files.ts src/telegram-client.ts src/session-bridge.ts src/wiring.ts tests/fake-pi.ts tests/files.test.ts tests/telegram-client.test.ts tests/wiring.test.ts
git commit -m "feat(files): plumb multipart byte progress, bar formatter, and reply_parameters"
```

---

### Task 2: Live Upload Progress Draft & Always-Reply-to-`m2`/`m1` in `Mirror`

**Files:**
- Modify: `src/mirror.ts:547-552`, `src/mirror.ts:1176-1292`, and `src/mirror.ts:1333-1368`
- Test: `tests/mirror-files.test.ts`

**Interfaces:**
- Consumes: `UploadProgressEvent`, `formatUploadProgressParts`, `formatBytes` (`src/files.ts`), `Out.sendFileBatch` (`replyToId`, `onProgress`) from Task 1.
- Produces:
  - `export function uploadProgressBlocks(input: Parameters<typeof formatUploadProgressParts>[0]): TgBlock[]` in `src/mirror.ts` (single `{ type: "paragraph", text: [...] }` block with `{ type: "code", text: parts.bar }` and `\n` line breaks so `blocksToPlainText` matches the exact `2`-line or `3`-line spec text).
  - `Mirror.reRaiseUploadDraft(): void` — public method; if an upload draft is currently active, immediately sends the latest upload progress blocks (`canStop = false`, `keepOnStop = true`) and resets the upload heartbeat/throttle timers.
  - `private deliverOnce(...): Promise<number | undefined>` & `private sendPersistent(...): Promise<number | undefined>` — returns the `message_id` of the **last** sent chunk (`out.sendRich` or `out.send` fallback).
  - `private deliverFiles(chatId: number, files: OutFile[], opts?: { silent?: boolean; replyToId?: number; reuseDraftId?: number }): Promise<void>`.

- [ ] **Step 1: Write failing tests in `tests/mirror-files.test.ts`**

Add tests covering:
1. **Single-file `2`-line upload progress draft:** `1` staged file (`video_clip.mp4`, `5.5 MB`), `streamEditMs: 1500` — before `sendFileBatch` resolves, initial `t = 0` upload draft renders:
   `"📤 Sending video_clip.mp4\n[ ･･････････ ] 0.0 / 5.5 MB"` (`canStop === false`);
   emitting `onProgress` at `1.2 MB` inside `streamEditMs` holds until `h.advance(1500)`, then sends:
   `"📤 Sending video_clip.mp4\n[ ￭￭････････ ] 1.2 / 5.5 MB"` (no `Current:` line).
2. **Multi-file `3`-line upload progress draft & throttling + `17 s` heartbeat + multi-batch continuity:**
   - `12` staged files (`10` in batch 1 + `2` in batch 2) with `streamEditMs: 1500, draftHeartbeatMs: 17000`:
   - `20` rapid `onProgress` events within `100 ms` coalesce into `1` throttled `sendDraft` after `1500 ms` showing `"📤 Sending 2 of 12 files\n[ … ] …\nCurrent: …"`.
   - Stalling `sendFileBatch` for `17000 ms` without progress fires a heartbeat `sendDraft` keeping the draft alive.
   - Batch 2 (`files 11..12`) immediately sends a `t = 0` upload draft starting at `completedFiles = 10` (`"📤 Sending 11 of 12 files"`).
3. **Review Focus #1 (Final-byte ghost upload draft guard & all-failed cleanup):** When `onProgress` reports `batchBytesSent === currentBatchTotalBytes` on the final batch, no new throttle `sendDraft` is scheduled; advancing fake time (`h.advance(30_000)`) after `deliverFiles` finishes emits `0` additional `sendDraft` calls. Likewise, when `sendFileBatch` fails with `400` so `0` files deliver, the trailing `⚠️` `out.send` lands strictly **after** the last `sendDraft` (clearing it) with `0` subsequent `sendDraft` calls.
4. **Review Focus #3 (`FileAccessError` `2 → 1` dynamic recount):** Stage `bad.bin` (`4 MB`) and `good.bin` (`6 MB`); attempt 0 throws `new FileAccessError(bad.path, "bad.bin", "file not found")` after an initial progress event; attempt 1 streams `good.bin` at `3 MB` — verify attempt 1's upload draft dynamically switches from `3` lines (`of 2 files`) to the `2`-line single-file card `"📤 Sending good.bin\n[ ￭￭￭￭￭･････ ] 3.0 / 6.0 MB"`.
5. **`reRaiseUploadDraft()`:** While `sendFileBatch` is in flight, calling `m.reRaiseUploadDraft()` immediately emits a fresh `sendDraft` with the current progress blocks even inside the `streamEditMs` window; calling `m.reRaiseUploadDraft()` when no upload is active is a no-op.
6. **Always Reply to `m2` (fallback `m1`) + Review Focus #4 (Multi-chunk `m2`):**
   - `full` clean turn with `m1` (`id = 100`) and `m2` (`id = 101`) → `sendFileBatch` receives `opts.replyToId === 101`.
   - **Review Focus #4:** `full` clean turn where `m2` exceeds `32_000` chars (splits into `2` `sendRich` chunks `id = 101, 102`) AND a separate case where `sendRich` throws `400` so `deliverOnce` falls back to `2` plain `out.send` chunks (`id = 103, 104`) → `sendFileBatch` receives `opts.replyToId === 102` and `104` respectively (the last chunk).
   - Tool-only `full` clean turn (`tail === ""`, only `m1` sent at `id = 100`) and `minimal` turn with text (`id = 100`) → `sendFileBatch` receives `opts.replyToId === 100`.
   - `minimal` turn with empty `blocks` (only a staged file, `0` text messages sent) → `opts.replyToId === undefined`, and `deliverFiles` reuses the run's live `snap.draftId`.

- [ ] **Step 2: Run `tests/mirror-files.test.ts` to verify the new tests fail**

Run (timeout `30 s`):
`node --test tests/mirror-files.test.ts`
Expected: FAIL (`reRaiseUploadDraft` missing, no upload progress `sendDraft` calls, `replyToId` undefined).

- [ ] **Step 3: Implement upload progress draft lifecycle, `reRaiseUploadDraft()`, and `replyToId` in `src/mirror.ts`**

1. **`deliverOnce` & `sendPersistent` (`src/mirror.ts:1333-1368`):**
   - Track `let lastId: number | undefined;` across `out.sendRich(...)` chunks and `out.send(...)` plain-fallback chunks; return `lastId` from both `deliverOnce` and `sendPersistent`.
2. **`deliverFinalizedRun` (`src/mirror.ts:1176-1220`):**
   - `full` clean branch: capture `const m1Id = await this.sendPersistent(...);`, `let m2Id: number | undefined; if (snap.tail.trim()) m2Id = await this.sendPersistent(...);`, and call `await this.deliverFiles(chatId, snap.files, { replyToId: m2Id ?? m1Id });`.
   - `minimal` / fallback branch: `let msgId: number | undefined; if (blocks.length > 0) msgId = await this.sendPersistent(...);` and `if (snap.files.length > 0) await this.deliverFiles(chatId, snap.files, { replyToId: msgId, reuseDraftId: blocks.length === 0 ? snap.draftId : undefined });`.
3. **`deliverFiles` & isolated upload draft state (`src/mirror.ts:1234-1291`):**
   - Keep upload draft timers/state isolated from the run draft's `nextDraftAt`/`pending`/`inflight` so a waiting Run 2 draft spawns immediately at `t = 0` when `deliverFiles` finishes:
     - When `batches.length > 0 && this.deps.cfg.level !== "mute"`, pick `uploadDraftId = (opts?.reuseDraftId && opts.reuseDraftId !== 0) ? opts.reuseDraftId : (this.stableDraftId || (this.stableDraftId = this.newDraftId()))`.
     - Compute remaining `totalFiles` and `totalBytes` dynamically from `completedFiles + current.length + sum(batches.slice(b + 1).length)` and `completedBytes + sum(current sizes) + sum(future batch sizes)` so any `FileAccessError` splice automatically shrinks both totals on retry!
     - At the start of each batch attempt (`current.length > 0`), set current progress state to `{ fileIndex: 0, filename: current[0]!.filename, fileSize: current[0]!.size, batchBytesSent: 0 }` and immediately send the `t = 0` upload draft (`canStop = false`, `keepOnStop = true`), arming the `draftHeartbeatMs` keepalive timer.
     - On `onProgress(ev)`: update latest upload progress state; if `isLastBatch && ev.batchBytesSent >= currentBatchBytes`, do **not** schedule a new throttle send (leave only the `17 s` heartbeat armed while awaiting HTTP response — Review Focus #1). Otherwise send immediately if `now >= uploadNextDraftAt` (and nothing in flight) or arm `uploadDraftTimer` for `uploadNextDraftAt - now`.
     - If `out.sendDraft` returns `false` (dead stream), rotate `this.stableDraftId = this.newDraftId(); uploadDraftId = this.stableDraftId;`.
     - Support `opts?.silent === true`: when `silent` is `true`, pass `disableNotification: true` on **every** `sendFileBatch` and **every** `excluded` `⚠️` `out.send` (zero pings). Forward `replyToId: opts?.replyToId` to `out.sendFileBatch`.
     - Clear upload throttle + heartbeat timers and await any in-flight upload draft send at the end of each batch attempt and in `deliverFiles`'s `finally` (clearing active upload draft state before `deliverFinalizedRun`'s `finally` spawns any held run draft).
   - Implement `reRaiseUploadDraft(): void`: if upload draft state is active (`chatId`, `uploadDraftId`, `latestBlocks`), cancel any pending throttle timer and trigger an immediate upload draft send.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run (timeout `45 s`):
`npx tsc --noEmit; if ($LASTEXITCODE -eq 0) { node --test tests/mirror-files.test.ts tests/mirror.test.ts }`
Expected: PASS (all existing + new `mirror-files` and `mirror` tests green).

- [ ] **Step 5: Commit**

```powershell
git add src/mirror.ts tests/mirror-files.test.ts
git commit -m "feat(mirror): add live upload progress draft and m2/m1 reply threading"
```

---

### Task 3: Mid-Steer File Flushing onto `finalizeChain` in `Mirror.moveDraftToBottom`

**Files:**
- Modify: `src/mirror.ts:1453-1488`
- Modify: `tests/mirror-files.test.ts:277-290`
- Test: `tests/mirror-queued.test.ts`

**Interfaces:**
- Consumes: `Mirror.sendPersistent` (`Promise<number | undefined>`) and `Mirror.deliverFiles(chatId, files, { silent, replyToId })` from Task 2.
- Produces: Updated `Mirror.moveDraftToBottom(): Promise<void>` — fast path unchanged when `stagedFiles.length === 0 && finalizingCount === 0`; serialized `finalizeChain` flush (`[segment → silent deliverFiles replying to segment]`) when `stagedFiles.length > 0 || finalizingCount > 0`.

- [ ] **Step 1: Write failing tests in `tests/mirror-queued.test.ts` and update `tests/mirror-files.test.ts:277`**

1. Update `tests/mirror-files.test.ts:277` (`"moveDraftToBottom mid-run: staged files flush immediately behind the queued segment (silent, replying to segment)"`):
   - Verify that after `await m.moveDraftToBottom()`, `filesCalls(h).length === 1` **before** `driveConfirm` runs, with `opts.disableNotification === true` and `opts.replyToId === segmentMessageId`, and `driveConfirm` does **not** re-send the already-flushed file (`filesCalls(h).length` stays `1`, while post-steer `m2` notifies because post-steer `snap.files` is empty).
2. Add tests to `tests/mirror-queued.test.ts`:
   - **Slow mid-steer upload vs fast steered turn (`44 MB` scenario):**
     - Seed a working run, call `m.stageFile(...)`, gate `h.out.sendFileBatch` on a promise `uploadGate`, and deliver a steered user message `m.onAssistantStart(userMsg("what time is it?"))` (do not await `moveDraftToBottom` externally — `onAssistantStart` fires `void this.moveDraftToBottom()`, matching real Pi event delivery!).
     - Immediately drive the steered continuation to completion (`m.onAssistantStart(textMsg(""))`, `m.onAssistantUpdate(textMsg("It is 3:00 PM."))`, `const endP = m.onAssistantEnd(textMsg("It is 3:00 PM.", { stopReason: "stop" }))`) **while `uploadGate` is still held**.
     - Assert that while `uploadGate` is held: Segment 1 (`⚡️ Processing queued message…`) was sent, `sendFileBatch` is in flight (`silent: true`, `replyToId === segmentMsgId`), and **neither** a post-steer run spinner draft **nor** `"It is 3:00 PM."` (`m2`) has been sent yet (`m.isFinalizing() === true`).
     - Release `uploadGate` and `await endP`: assert strict chat call order is `[Segment 1 (sendRich)] → [Upload 1 (sendFileBatch, replyToId = Segment 1)] → [Steered m1] → [Steered m2 ("It is 3:00 PM.", disableNotification: false)]`.
   - **Long steered turn outliving mid-steer upload:**
     - Same setup, except after `m.onAssistantStart(userMsg("keep working"))` + `m.onAssistantUpdate(textMsg("thinking hard"))`, release `uploadGate` while the steered turn is still in `phase === "work"`.
     - Assert that as soon as `uploadGate` resolves, `startRunDraft()` spawns the steered turn's live draft **below** `Upload 1` carrying `"thinking hard"`.
   - **No-file steer regression check:** When `stagedFiles` is empty and `finalizingCount === 0`, `moveDraftToBottom()` does not touch `finalizingCount` (`m.isFinalizing() === false`) and keeps existing immediate segment + spinner behavior.

- [ ] **Step 2: Run tests to verify they fail**

Run (timeout `30 s`):
`node --test tests/mirror-queued.test.ts tests/mirror-files.test.ts`
Expected: FAIL (mid-steer `sendFileBatch` does not run during `moveDraftToBottom`, fast steered `m2` lands ahead of `Upload 1`).

- [ ] **Step 3: Implement serialized mid-steer file flushing in `Mirror.moveDraftToBottom` (`src/mirror.ts:1453-1488`)**

In `Mirror.moveDraftToBottom()`:
- Check `if (this.phase !== "work" || this.endKind !== undefined) return;`.
- `const hasFiles = this.stagedFiles.length > 0;`
- `const chainBusy = this.finalizingCount > 0;`
- If `!hasFiles && !chainBusy`: run the exact existing fast path unchanged.
- Otherwise (`hasFiles || chainBusy`):
  - If `!this.hasLiveDraft() && !hasFiles` return.
  - `const chatId = this.deps.getChatId(); if (chatId === undefined) return;`
  - Synchronously snapshot `const segment = this.hasLiveDraft() ? this.content({ kind: "queued" }) : [];` and `const files = this.stagedFiles.map((s) => s.file);`.
  - Synchronously reset pre-steer live state: `this.log = []; this.tail = ""; this.stagedFiles = []; this.draftId = 0; this.pending.clear(); this.forceNext = true; this.stopHeartbeat(); this.clearErrorSettle();`
  - Cancel `this.drainTimer` (if set) and capture `const prevInflight = this.inflight;`.
  - Increment `this.finalizingCount++` synchronously (so any immediate post-steer `onAssistantUpdate` holds its spinner draft via `ensureDraft()`!).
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

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run (timeout `45 s`):
`npx tsc --noEmit; if ($LASTEXITCODE -eq 0) { node --test tests/mirror-queued.test.ts tests/mirror-files.test.ts }`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/mirror.ts tests/mirror-queued.test.ts tests/mirror-files.test.ts
git commit -m "feat(mirror): flush pre-steer staged files onto finalizeChain"
```

---

### Task 4: Immediate Pi Dispatch During `m3`, Upload Draft Re-Raise Wiring & Architecture Docs

**Files:**
- Modify: `src/session-bridge.ts:214-228`, `src/session-bridge.ts:573-703`, and `src/session-bridge.ts:1120-1154`
- Modify: `index.ts:220-233` and `index.ts:410-413`
- Modify: `docs/development.md:40-74` and `docs/development.md:98-116`
- Test: `tests/bridge-queue.test.ts`, `tests/index-smoke.test.ts`

**Interfaces:**
- Consumes: `Mirror.reRaiseUploadDraft()` and `Mirror.isFinalizing()` from Tasks 2–3.
- Produces:
  - `BridgeDeps` (`src/session-bridge.ts`):
    - Keep `isFinalizing?: () => boolean` (polled in `submitOrQueuePrompt` Branch 3 to decide whether an idle `"now"` dispatch also sends `⚡️ Message queued` + `onQueuedAckSent()`).
    - Add `onQueuedAckSent?: () => void` — called immediately after plain control sends (`⚡️ Message queued`, idle `/stop` notice, `/stop` `⏹️ Stopping…`) that could dismiss an active ephemeral upload draft in Telegram.
    - Remove obsolete `whenFinalized?: () => Promise<void>` from `BridgeDeps` and `index.ts` (since `SessionBridge.drain()` no longer parks prompts behind `isFinalizing()`).

- [ ] **Step 1: Update & add failing tests in `tests/bridge-queue.test.ts` and `tests/index-smoke.test.ts`**

1. In `tests/bridge-queue.test.ts`:
   - **Prompt `B` arriving while `pi.isIdle() && isFinalizing()`:**
     - Assert `B` dispatches `"now"` **immediately** (`s.pi.sentPrompts.length === 1`, `deliverAs === "now"`, `s.accepted() === 1`, `queuedCount(bridge) === 0`) *before* `releaseFinalize()`, sends `"⚡️ Message queued"`, and invokes `onQueuedAckSent` once **after** `out.send("⚡️ Message queued")` resolves.
   - **Idle prompt when `!isFinalizing()`:** dispatches `"now"` immediately with **no** `"⚡️ Message queued"` send and `onQueuedAckSent` count `0`.
   - **Review Focus #5 (Rapid `B, C, D` burst while `pi.isIdle() && isFinalizing()`):**
     - Dispatch `B`, `C`, `D` back-to-back while `isFinalizing() === true` (and `pi.isIdle() === true`, pre-`agent_start`):
     - Assert `B` dispatches `"now"` immediately (`sentPrompts` has only `["B"]`, `startingRun === true`), while `C` and `D` hold in `pendingPrompts` (`queuedCount === 2`, zero duplicate `"now"` calls!).
     - Fire `s.pi.opts.busy = true; bridge.onAgentStart();` **while `isFinalizing()` is still `true`** — assert `C` and `D` steer immediately in exact order (`["B", "C", "D"]`, `["now", "steer", "steer"]`), and `onQueuedAckSent` fired `3` times (once per `"⚡️ Message queued"`).
   - **Re-anchor pure `pendingPrompts` mechanics tests (`mediaBatchPrompt` through queue, `/stop` clearing queued prompts, `dispose()` cancelling drain, sync `onAgentStart` in drain, sync `sendPrompt` throw in drain, B6 compaction in drain, `hasPendingPrompts()`)** to enter `pendingPrompts` via the real `startingRun` preflight gap (dispatch `A` to open `startingRun`, push `B`/`C` into `pendingPrompts`, and release `startingRun` via `bridge.onAgentSettled()` or `bridge.onAgentStart()` as appropriate).
   - **`/stop` during `isFinalizing()`:**
     - When `pi.isIdle() && !startingRun && isFinalizing()`, `/stop` replies `"Nothing to stop — session is idle."` and invokes `onQueuedAckSent()` so the active upload draft re-appears.
     - When `B` was just dispatched during `isFinalizing()` (`startingRun === true`), `/stop` aborts `B`'s preflight (`"⏹️ Stopping…"` + `abortOnStart`) and invokes `onQueuedAckSent()` so Run 1's in-flight upload draft re-appears.
2. In `tests/index-smoke.test.ts`:
   - Add an end-to-end wired test (`index.ts` + `Mirror` + `SessionBridge`): Run 1 finishes with a staged file gated in `sendDocument`/`sendFileBatch` (`📤 Sending…` upload draft live); user sends Prompt 2 from Telegram while the upload is gated; verify Pi receives Prompt 2 (`"now"`) immediately, `"⚡️ Message queued"` is sent, `sendDraft` immediately re-raises the `📤 Sending…` card below `"⚡️ Message queued"`, and Prompt 2's output only lands **after** Run 1's `sendDocument` resolves (with Run 1's `sendDocument` carrying `reply_parameters` pointing to Run 1's `m2`).

- [ ] **Step 2: Run tests to verify they fail**

Run (timeout `30 s`):
`node --test tests/bridge-queue.test.ts tests/index-smoke.test.ts`
Expected: FAIL (`SessionBridge` still holds `B` in `pendingPrompts` while `isFinalizing()`, `onQueuedAckSent` not wired).

- [ ] **Step 3: Implement immediate dispatch + `onQueuedAckSent` in `src/session-bridge.ts`, `index.ts`, and update `docs/development.md`**

1. **`src/session-bridge.ts`:**
   - Replace `whenFinalized?: () => Promise<void>` on `BridgeDeps` with `onQueuedAckSent?: () => void`.
   - In `submitOrQueuePrompt`:
     - Branch 1 (`!pi.isIdle() && !this.startingRun && this.pendingPrompts.length === 0`): `onPromptAccepted()`, `pi.sendPrompt(text, "steer", withOpts())`, `await out.send(chatId, "⚡️ Message queued")`, `this.deps.onQueuedAckSent?.()`, `return`.
     - Branch 2 (`this.startingRun || this.pendingPrompts.length > 0`): push to `this.pendingPrompts`, `this.kickDrain()`, `await out.send(chatId, "⚡️ Message queued")`, `this.deps.onQueuedAckSent?.()`, `return`.
     - Branch 3 (idle, no `startingRun`, empty `pendingPrompts`): capture `const finalizing = this.deps.isFinalizing?.() ?? false;`, then `this.markStartingRun()`, `this.deps.onPromptAccepted?.()`, `pi.sendPrompt(text, "now", withOpts())`; if `finalizing`, `await out.send(chatId, "⚡️ Message queued")` and `this.deps.onQueuedAckSent?.()`.
   - In `drain()`: remove old step 3 (`if (this.deps.isFinalizing?.() && this.deps.whenFinalized) ...`) and update doc comments on `waitForRunStart`, `hasPendingPrompts`, and `submitOrQueuePrompt` to reflect preflight-gap queueing.
   - In `case "stop":` (`src/session-bridge.ts:1120-1154`) and `rejectCompactingPrompt` (`src/session-bridge.ts:550-564`): call `this.deps.onQueuedAckSent?.()` after `"⏹️ Cleared queued message(s)."`, `"Nothing to stop — session is idle."`, `"⏹️ Stopping…"`, and the B6 rejection notice.
2. **`index.ts`:**
   - Wire `onQueuedAckSent: () => safeCall(() => currentMirror?.reRaiseUploadDraft())` on `deps` (removing `whenFinalized` from `deps`), and call `safeCall(() => currentMirror?.reRaiseUploadDraft())` after `await out.send(action.chatId, "⏹️ Cleared queued message(s).")` at `index.ts:411`.
3. **`docs/development.md`:**
   - Update `Live draft & finalization (m1 → m2 → m3)`, `Attachments & coalescing` (*Outbound*), and the module table entries for `src/files.ts`, `src/session-bridge.ts`, and `src/mirror.ts` to document the `2`-line / `3`-line `m3` upload progress draft, `reply_parameters` (`m2` fallback `m1`), mid-steer file flushing on `finalizeChain`, and immediate prompt execution during `m3`.

- [ ] **Step 4: Run the full verification suite**

Run (timeout `60 s`):
`npx tsc --noEmit; if ($LASTEXITCODE -eq 0) { npm test }`
Expected: `tsc --noEmit` exits `0` and all test suites pass (`0` failures, `tests/boundary.test.ts` green).

- [ ] **Step 5: Commit**

```powershell
git add docs/superpowers/specs/2026-12-04-unified-upload-queue-and-progress-design.md docs/superpowers/plans/2026-12-04-unified-upload-queue-and-progress.md src/session-bridge.ts index.ts docs/development.md tests/bridge-queue.test.ts tests/index-smoke.test.ts
git commit -m "feat(bridge): dispatch prompts immediately during m3 and re-raise upload draft"
```
