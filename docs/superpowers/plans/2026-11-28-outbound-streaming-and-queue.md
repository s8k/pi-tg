# Outbound Streaming Delivery & Bridge-Side Prompt Queue

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` (or `subagent-driven-development`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Decisions recorded:**
- **Branch:** stay on the current branch (`feat/image-support`) — no new branch/worktree.
- **Exact one-ping rule for `m3`:** `m1` is silent; `m2` is silent when files were staged; the last attempted file batch is sent with `disableNotification: false` (earlier batches `true`). Track `notified: boolean` (true iff a batch with `disableNotification: false` **actually succeeded**). Excluded-file `⚠️` lines are sent with `disableNotification: notified || i < excluded.length - 1` — silent whenever a batch already notified (and for all but the final `⚠️` line when no batch notified), guaranteeing **exact 1 notification** across all success, partial-exclusion, and total-failure paths.
- **This document is spec/plan only** — no implementation starts until the user approves the plan.

**Goal:** Rework outbound `pi_tg_send_file` delivery to stream file bodies from disk with flat memory (`ReadableStream.from` async generator), pack batches by size (`≤ 10` files, `≤ 30 MB` cumulative; `> 30 MB` sent alone), isolate unreadable/changed files per-file with `⚠️` lines instead of aborting healthy files, show an `upload_document` chat-action heartbeat during `m3`, and serialize prompts arriving while a run is finalizing via an event-driven bridge queue (`isFinalizing()` + `agent_start` handoff) so finalization (`m1`/`m2`/`m3`) never interleaves with a new run.

**Architecture:**
- **`src/files.ts` (stat-only staging, MIME map & pure batch packing):** `OutFile` becomes `{ path, filename, size, mimeType? }` (drops `bytes`). `stageLocalFile` validates via `statSync` + `accessSync(R_OK)` (catches `chmod 000` without `readFileSync`) and attaches `mimeFor(filename)`. Also exports `GROUP_MAX_FILES = 10`, `GROUP_MAX_BYTES = 30 * 1024 * 1024`, and `preflightAndGroupFiles(files, maxFileBytes)` which refreshes sizes via `statSync` + `accessSync(R_OK)`, excludes missing/unreadable/empty/over-`maxFileBytes` files up front, and packs cumulative `≤ 30 MB` / `≤ 10`-file batches.
- **`src/telegram-client.ts` (generator-streamed multipart, `FileAccessError`, `sendChatAction`):** *(Empirical note: Node/Undici's `FormData` + `fs.openAsBlob` still buffers ~63 MB in `ArrayBuffer`s on a 40 MB upload, so `ReadableStream` + `duplex: "half"` is required for flat memory.)* Pre-encodes each part header into a `Uint8Array` once per attempt so `Content-Length` sums the **exact** `Uint8Array` buffers yielded + refreshed `stat.size`. Streams parts via `ReadableStream.from(async function* ())` (`node:stream/web`) with bounded `createReadStream(path, { start: 0, end: size - 1 })`, `finally { s.destroy() }` (no leaked Windows FDs on 400/abort/cancel), short-read detection, and direct `FileAccessError(path, filename, reason)` attribution unwrapped before `TgNetworkError`. Adds `sendChatAction(chatId, "upload_document")` (added to `NO_429_RETRY`).
- **`src/wiring.ts` (thin stateless `Out` adapter, matching `sendRich`):** Keeps `makeOut` free of timers, retries, and `fs` calls. Replaces `Out.sendFiles` with `Out.sendFileBatch(chatId, batch, opts): Promise<number[]>` (`1` → `sendDocument`, `2..10` → `sendMediaGroup`, recording `state.addSent` + `persist()` immediately per batch) and optional `Out.sendChatAction`. Also makes `makeTelegramPi.waitForIdle` resolve cleanly when `!c.waitForIdle && c.isIdle()` so plain `sessionCtx` never throws `"no active Pi context"`.
- **`src/mirror.ts` (immutable finalize snapshot, `whenFinalized()`, per-batch retry/exclusion, heartbeat & 1-ping invariant):** Snapshots `{ log, tail, endKind, endError, tokens, files, draftId }` synchronously at `finalize()` entry, exposes `isFinalizing(): boolean` and **`whenFinalized(): Promise<void>`** (backed by `this.finalizeChain` — resolved strictly when in-flight `finalize()` work finishes, **never** overwritten or prematurely resolved by `onAgentStart()`, unlike run-scoped `whenSettled()`), holds any TUI-initiated run's draft spawn (and `pauseForDialog()`) until `whenFinalized()` clears, runs `sendChatAction("upload_document")` immediately at `m3` start + every `4_000 ms`, retries batches using `Mirror`'s existing fake-timer `this.sleep()` + `RETRY_BACKOFF_MS`, rebuilds a batch in-place on mid-stream `FileAccessError`, and emits `⚠️ <filename>: <reason>` lines with exact 1-ping accounting.
- **`src/session-bridge.ts` & `index.ts` (event-driven prompt queue):** Checks `!pi.isIdle()` first (if Pi is already busy and the bridge queue is empty, steers immediately as today); gates idle prompts when `isFinalizing() || startingRun || pendingPrompts.length > 0`. Pushes to `pendingPrompts` and kicks the single-flight drain **synchronously before** `await out.send("⚡️ Message queued")`. While `pi.isIdle() && isFinalizing()`, the drain awaits `Promise.race([deps.whenFinalized(), waitForRunStart()])`: if `m3` finishes first, `B` dispatches as `"now"` and `C, D, …` flush as `"steer"` on `agent_start`; if a concurrent TUI prompt starts Run 2 while `m3` is still uploading, `agent_start` wakes the drain immediately and steers `B, C, D` straight into Run 2 without hanging on Run 2's settlement. Cleans up queued prompts on `/stop` and bridge disposal (`/new`, switch, `/reload`, `session_shutdown`).

**Spec:** `docs/superpowers/specs/2026-11-27-image-support-design.md` and this document. Predecessor plan: `docs/superpowers/plans/2026-11-27-image-support.md`.

**Tech Stack:** TypeScript (Node ≥ 22.19, native type-stripping, `node:test`, `node:stream/web` `ReadableStream.from` + `fetch`), `@earendil-works/pi-coding-agent` extension API (`index.ts` only).

---

## Global Constraints

- **Node & dependencies:** Node `>=22.19.0`; **zero** new npm runtime dependencies. Only `index.ts` may import `@earendil-works/pi-coding-agent` (`tests/boundary.test.ts` enforces).
- **Tool name & registration:** `pi_tg_send_file` unchanged (`name`, `label: "Pi-Tg: Send File to Telegram"`, `description`, `promptSnippet`, `promptGuidelines`, `parameters`). Tool registration and visibility gate unchanged.
- **File size config:** `cfg.maxFileBytes` default `50 * 1024 * 1024`, clamped to `[1_048_576, 2_097_152_000]` — validated both at stage time (`stageLocalFile`) and at pre-flight (`preflightAndGroupFiles`, catching post-stage file growth before streaming).
- **Grouping:** `GROUP_MAX_FILES = 10` and `GROUP_MAX_BYTES = 30 * 1024 * 1024` — fixed constants in `src/files.ts`. Files `> 30 MB` always send alone via `sendDocument`. Cumulative bytes `≤ 30 MB` and count `≤ 10` pack together (`15 MB + 15 MB = 30 MB` fits in one group; `30 MB + 1 B` splits).
- **Retry discipline:** Per-batch in `Mirror`: 3 attempts (`PERSIST_ATTEMPTS`), `1 s / 2 s / 4 s` backoff (`RETRY_BACKOFF_MS`) via `Mirror`'s injectable timer `sleep()`, honoring `429` `retryAfter`; `TelegramClient` internal `429` retry (`MAX_429_RETRIES = 3`) applies to persistent calls; `NO_429_RETRY = new Set(["sendRichMessageDraft", "sendChatAction"])`. `400` is never retried.
- **No renames of inbound photo APIs:** `downloadPhoto`, `saveInboundPhoto`, `photoPrompt`, `photo-<chatId>-<messageId>.<ext>`, and existing test filenames stay unchanged.
- **No detached sends:** `m3` stays inside `finalize()` settlement (`whenSettled()`).
- **Terminal commands (`AGENTS.md`):** Always pass a timeout; scope searches to the repo; never scan `node_modules/`. Use `./node_modules/.bin/tsc --noEmit` for typechecking.

## Review Focus

1. **Zero outbound full-file buffering:** Neither `stageLocalFile` nor `sendDocument`/`sendMediaGroup` calls `readFileSync` (`src/files.ts` and `src/telegram-client.ts` have zero `readFileSync` occurrences). `tests/fake-fetch.ts` drains `ReadableStream` request bodies so stream pull + mid-stream `fs` errors are exercised end-to-end.
2. **Buffer-derived `Content-Length` & FD safety:** `Content-Length` is computed from the exact pre-encoded `Uint8Array` part headers + bounded `{ start: 0, end: size - 1 }` file sizes; short reads throw `FileAccessError(..., "file changed during upload")`; `finally { s.destroy() }` closes the file descriptor on cancel/400/error.
3. **Header-safe filenames & permissions:** Escape `"`, `\r`, `\n` and percent-encode non-ASCII bytes in `Content-Disposition` filenames (never raw UTF-8 or unescaped quotes in headers). Check `accessSync(path, constants.R_OK)` alongside `statSync` so `chmod 000` files fail cleanly with `"unreadable file"`.
4. **Exact per-file exclusion (`path`-keyed):** Two staged files in different directories can share `filename` (`a/out.png`, `b/out.png`). `FileAccessError` carries `filePath` + `filename` + `reason`, unwrapped before `TgNetworkError`, so mid-stream exclusion drops only `err.filePath` and loops while `currentBatch.length > 0` (surviving ≥2 disappeared files in one batch).
5. **Race-free queue & concurrent-TUI-prompt safety:** Push to `pendingPrompts` and `kickDrain()` **synchronously before** `await out.send("⚡️ Message queued")`; wire the queue to **`deps.whenFinalized()`** (`Mirror.finalizeChain`), **never** `whenSettled()` (`settledPromise` gets swapped to Run 2's promise on `onAgentStart()`, which would hang the drain until a concurrent TUI run finished!). Race `Promise.race([whenFinalized(), waitForRunStart()])` while `pi.isIdle() && isFinalizing()` so a concurrent TUI prompt wakes the drain on `agent_start` and steers `B` into Run 2 immediately while `Mirror` holds Run 2's draft behind `isFinalizing()`.
6. **Exact 1-ping invariant:** Track `notified` (true only when a notifying batch *succeeds*). Emit `⚠️ <filename>: <reason>` with `disableNotification: notified || i < excluded.length - 1` so partial failures (Batch 1 silent ok + Batch 2 failed) and multi-file total failures (`0` batches ok, `3` excluded) both produce **exact 1 ping**.
7. **Queue cleanup on `/stop` & teardown:** `/stop` while idle with queued bridge prompts clears `pendingPrompts` and confirms cancellation; `bridge.dispose()` on session switch / `/new` / `/reload` / `session_shutdown` cancels pending drains so stale generations never inject prompts.

---

## Detailed Design

### 1. Stat-Only Staging, MIME Map & Batch Packing (`src/files.ts`)

```ts
export interface OutFile {
  path: string;       // resolved absolute path
  filename: string;   // basename for multipart + display
  size: number;       // bytes from statSync (refreshed at pre-flight)
  mimeType?: string;  // from mimeFor(filename); undefined for unknown extensions
}

export interface ExcludedFile {
  path: string;
  filename: string;
  reason: string;
}

export const GROUP_MAX_FILES = 10;
export const GROUP_MAX_BYTES = 30 * 1024 * 1024; // 30 MB cumulative cap
```

- **`stageLocalFile(rawPath, cwd, maxFileBytes)`:**
  - Strips leading `@`, resolves against `cwd`, checks `statSync(resolvedPath)` (`ENOENT` → `"file not found"`, other → `"unreadable file"`), `!stat.isFile()` → `"not a regular file"`, `accessSync(resolvedPath, constants.R_OK)` (throw → `"unreadable file"`), `stat.size === 0` → `"empty file"`, `stat.size > maxFileBytes` → `"exceeds Telegram limit (... > ...)"`.
  - Returns `{ ok: true, file: { path: resolvedPath, filename, size: stat.size, mimeType: mimeFor(filename) }, resolvedPath }`.
- **`mimeFor(filename: string): string | undefined`:**
  - Lowercased `extname(filename)` lookup covering `.png`, `.jpg`/`.jpeg`, `.gif`, `.webp`, `.heic`, `.heif`, `.pdf`, `.txt`/`.log`, `.md`, `.json`, `.xml`, `.html`/`.htm`, `.csv`, `.yaml`/`.yml`, `.toml`, `.zip`, `.gz`, `.tar`, `.7z`, `.rar`, `.mp4`, `.mov`, `.webm` (plus `.svg` → `image/svg+xml`). Unknown → `undefined`.
- **`preflightAndGroupFiles(files: OutFile[], maxFileBytes: number): { batches: OutFile[][]; excluded: ExcludedFile[] }`:**
  - Re-validates each `file.path` (`statSync` + `accessSync(R_OK)` + `isFile()` + `size > 0` + `size <= maxFileBytes`), pushing failures to `excluded` and updating surviving files with fresh `size: stat.size`.
  - Packs surviving files in order:
    - `file.size > GROUP_MAX_BYTES` → flushes any open batch, emits `[file]` alone.
    - Else if `cur.length >= GROUP_MAX_FILES || curBytes + file.size > GROUP_MAX_BYTES` → flushes `cur`, starts `[file]`.
    - Else appends `file` to `cur`.

### 2. Streaming Multipart, `FileAccessError` & `sendChatAction` (`src/telegram-client.ts`)

```ts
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
```

- **Filename header encoding (`encodeMultipartFilename(name: string): string`):**
  - Replaces `"` → `%22`, `\r` → `%0D`, `\n` → `%0A`, and percent-encodes any non-ASCII code units (`> 0x7e` or `< 0x20`) via `encodeURIComponent` so headers are 100% ASCII-safe (matching WHATWG `FormData` escaping; if non-ASCII was present, also appends `; filename*=UTF-8''<rfc5987>`).
- **Pre-flight & stream builder (`buildMultipartStream`):**
  - Pre-flights every file part (`statSync` + `accessSync(R_OK)` + `isFile()` + `size > 0`) **before** starting the HTTP call; throws `FileAccessError` immediately on failure.
  - Generates fresh boundary `----pi-tg-${randomUUID()}` per attempt.
  - Encodes each part's header string to `headerBytes: Uint8Array` once:
    - Text/JSON field (`chat_id`, `disable_notification`, `media`): `--<boundary>\r\nContent-Disposition: form-data; name="<name>"\r\n[Content-Type: application/json\r\n]\r\n` + `valueBytes` (`TextEncoder().encode(value)`).
    - File field (`document` or `f<i>`): `--<boundary>\r\nContent-Disposition: form-data; name="<field>"; filename="<encoded>"\r\nContent-Type: <mimeType ?? "application/octet-stream">\r\n\r\n` + streamed file (`stat.size` bytes).
    - Closing trailer: `--<boundary>--\r\n`.
  - `contentLength = parts.reduce((n, p) => n + p.headerBytes.byteLength + p.bodyByteLength + 2, closingBytes.byteLength)`.
  - `body = ReadableStream.from(async function* () { ... })` (`import { ReadableStream } from "node:stream/web"`): yields `headerBytes`, streams file via `createReadStream(path, { start: 0, end: size - 1 })` inside `try / catch / finally { s.destroy() }`, verifies `remaining === 0` at EOF (short read → `FileAccessError(path, filename, "file changed during upload")`), yields `\r\n`, and finishes with `closingBytes`.
- **`callMultipartStream`:**
  - Passes `{ method: "POST", headers: { "content-type": ..., "content-length": String(contentLength) }, body: body as unknown as BodyInit, duplex: "half" } as RequestInit` to `this.fetchImpl`.
  - In `catch (err)`: if `err instanceof FileAccessError` throw `err`; if `err instanceof Error && err.cause instanceof FileAccessError` throw `err.cause`; otherwise throw `new TgNetworkError(method, err)`.
- **`sendChatAction(chatId: number, action: "upload_document"): Promise<boolean>`:**
  - Calls `this.call("sendChatAction", { chat_id: chatId, action }) as Promise<boolean>`.
  - Add `"sendChatAction"` to `NO_429_RETRY` (`new Set(["sendRichMessageDraft", "sendChatAction"])`).

### 3. Stateless `Out` Batch Transport & `waitForIdle` Safety (`src/wiring.ts`, `src/session-bridge.ts`)

- **`ClientLike` (`src/wiring.ts`):** gains optional `sendChatAction?(chatId: number, action: "upload_document"): Promise<boolean>`.
- **`Out` (`src/session-bridge.ts`):**
  - Replace `sendFiles` with `sendFileBatch(chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean }): Promise<number[]>`:
    - `batch.length === 1` → `[await client.sendDocument(chatId, batch[0]!, opts)]`
    - `batch.length >= 2` → `await client.sendMediaGroup(chatId, batch, opts)`
    - Records `state.addSent(m.message_id)` and `await persist()` immediately on batch success.
  - Add optional `sendChatAction?(chatId: number, action: "upload_document"): Promise<boolean>` (degrades to `async () => false` when `client.sendChatAction` is absent).
- **`makeTelegramPi.waitForIdle` (`src/wiring.ts`):**
  - If `c.waitForIdle` exists, `await c.waitForIdle()`; else if `c.isIdle()`, return immediately (so `wrapWaitForIdle` still awaits `mirror.whenSettled()` without throwing `"no active Pi context"` when `cmdCtx` is unset); else throw `"no active Pi context"`.

### 4. Mirror Snapshot, Per-Batch Exclusion, Heartbeat & 1-Ping Accounting (`src/mirror.ts`)

- **Snapshot, `isFinalizing()` & `whenFinalized()`:**
  - `isFinalizing(): boolean` returns `this.finalizingCount > 0`.
  - `whenFinalized(): Promise<void>` returns `this.finalizeChain` — resolved strictly when all in-flight `finalize()` chains complete (**distinct** from `whenSettled()`: `onAgentStart()` replaces `settledPromise` per run, whereas `finalizeChain` tracks only wire finalization so a concurrent TUI `onAgentStart()` never swaps it out from under a waiter).
  - In `finalize()`: after the mute/no-chat early checks, capture immutable `{ log: [...this.log], tail: this.tail, endKind: this.endKind, endError: this.endError, tokens: this.runTokens(), files: this.endKind === "clean" ? this.stagedFiles.map((s) => s.file) : [], draftId: this.draftId }`, clear `this.stagedFiles = []` and `this.draftId = 0`, increment `this.finalizingCount++`, and chain the persistent sends onto `this.finalizeChain`.
  - In `finally`: stop `m3` chat-action heartbeat (if any), decrement `this.finalizingCount--` **before** calling `settle?.()` (and before `finalizeChain`'s promise settles), then if a new run already entered `phase === "work"` while finalizing (e.g. from a TUI prompt), trigger `this.startRunDraft()` so its held draft spawns cleanly below `m3`. (In `ensureDraft()`, return `false` while `this.finalizingCount > 0`; in `pauseForDialog()`, if `this.finalizingCount > 0` `await this.whenFinalized()` first so a Run-2 dialog also lands below Run-1's `m3`.)
- **`deliverFiles(chatId: number, staged: OutFile[])` (`m3` inside `Mirror`):**
  1. Run `const { batches, excluded } = preflightAndGroupFiles(staged, this.deps.cfg.maxFileBytes)`.
  2. Track `let notified = false`.
  3. If `batches.length > 0`, start `upload_document` heartbeat: fire `void out.sendChatAction?.(chatId, "upload_document")?.catch(() => {})` **immediately at `t = 0`**, and re-arm every `4_000 ms` via `this.deps.setTimer` until `finally` clears it.
  4. For each batch `bIdx` (`0 .. batches.length - 1`):
     - `let current = batches[bIdx]!.slice()`; `const isLast = bIdx === batches.length - 1`; `const disableNotification = !isLast`.
     - Loop while `current.length > 0`:
       - Attempt up to `PERSIST_ATTEMPTS` (`3`) with `RETRY_BACKOFF_MS` (`[1000, 2000, 4000]`) + `429` `retryAfter` via `this.sleep()`:
         - On success: if `!disableNotification` set `notified = true`; break inner loop.
         - On `FileAccessError`: `excluded.push({ path: err.filePath, filename: err.filename, reason: err.reason })`; `current = current.filter((f) => f.path !== err.filePath)`; restart attempt counter (`attempt = 0`) for the surviving files in `current` without sleeping.
         - On `TgError` with `code === 400`: for each `f` in `current`, `excluded.push({ path: f.path, filename: f.filename, reason: `rejected by Telegram: ${err.description}` })`; `current = []`; break.
         - On exhausted connectivity/429 attempts: for each `f` in `current`, `excluded.push({ path: f.path, filename: f.filename, reason: `failed to send — ${errMsg}` })`; `current = []`; break.
  5. Stop `upload_document` heartbeat in `finally`.
  6. Emit `excluded` warnings in order: for `i = 0 .. excluded.length - 1`, `await out.send(chatId, `⚠️ ${excluded[i]!.filename}: ${excluded[i]!.reason}`, { parseMode: null, disableNotification: notified || i < excluded.length - 1 })`.

### 5. Event-Driven Bridge Prompt Queue (`src/session-bridge.ts`, `index.ts`)

- **`BridgeDeps` additions:**
  - `isFinalizing?: () => boolean` (`() => currentMirror?.isFinalizing() ?? false`)
  - `whenFinalized?: () => Promise<void>` (`() => currentMirror?.whenFinalized() ?? Promise.resolve()` — **never** `whenSettled()`, which `onAgentStart()` replaces with the next run's settlement promise!)
- **Queue state on `SessionBridge`:**
  - `private pendingPrompts: { chatId: number; text: string; images?: PiImageInput[] }[] = []`
  - `private drainRunning = false`
  - `private startingRun = false` (true between `pi.sendPrompt(..., "now")` and `onAgentStart` / `onAgentSettled` / 2 s preflight fallback timer)
  - `private agentStartWaiters: (() => void)[] = []`
  - `private disposed = false`
- **Lifecycle hooks on `SessionBridge` (wired in `index.ts`):**
  - `onAgentStart(): void` — clears `startingRun = false`, clears fallback timer, resolves all `agentStartWaiters`.
  - `onAgentSettled(): void` — clears `startingRun = false`, clears fallback timer, resolves all `agentStartWaiters` (in case `sendPrompt` failed preflight before `agent_start`).
  - `dispose(): void` — sets `disposed = true`, clears `pendingPrompts = []`, clears fallback timer, resolves `agentStartWaiters` (called when `startPolling()` replaces `bridge` and on `session_shutdown`).
- **Dispatch rule (shared helper `submitOrQueuePrompt(chatId, text, images?)` used by both `case "prompt"` and `case "photoPrompt"` after `downloadPhoto`):**
  1. If `!pi.isIdle() && !this.startingRun && this.pendingPrompts.length === 0` (Pi is already busy — e.g. a concurrent TUI run started while `m3` is still uploading — and no earlier bridge prompts are waiting ahead of this one):
     - `this.deps.onPromptAccepted?.()` (no-op on active work phase).
     - `pi.sendPrompt(text, "steer", images)`.
     - `await out.send(chatId, "⚡️ Message queued")`.
     - Return.
  2. If `(pi.isIdle() && this.deps.isFinalizing?.()) || this.startingRun || this.pendingPrompts.length > 0`:
     - **Synchronously** `this.pendingPrompts.push({ chatId, text, ...(images ? { images } : {}) })` and `this.kickDrain()` **before** any `await`.
     - `await out.send(chatId, "⚡️ Message queued")`.
     - Return (no `onPromptAccepted`).
  3. Idle & ready:
     - Arm `this.markStartingRun()` (`startingRun = true` + 2 s fallback release timer).
     - `this.deps.onPromptAccepted?.()`.
     - `pi.sendPrompt(text, "now", images)`.
- **Single-flight `kickDrain()`:**
  - If `this.drainRunning || this.disposed` return; `this.drainRunning = true`.
  - Inside `try / finally { this.drainRunning = false }`:
    - Loop while `this.pendingPrompts.length > 0 && !this.disposed`:
      1. If `this.startingRun`: `await this.waitForRunStart()`; `if (this.disposed) return; continue;`.
      2. If `!pi.isIdle()` (checked **before** `isFinalizing()` so a concurrent TUI run steers immediately instead of waiting for `m3`!): shift all current `pendingPrompts` synchronously and call `pi.sendPrompt(p.text, "steer", p.images)` for each in order; continue.
      3. If `this.deps.isFinalizing?.()` (here `pi.isIdle()` is true): `await Promise.race([this.deps.whenFinalized?.() ?? Promise.resolve(), this.waitForRunStart()])`; `if (this.disposed) return; continue;`.
         - *Normal path:* `whenFinalized()` resolves as soon as `m3` completes → next iteration hits step 4 and starts Run 2 as `"now"`.
         - *Concurrent TUI prompt during `m3`:* TUI fires `onAgentStart()` → `waitForRunStart()` wins the race immediately → next iteration hits step 2 (`!pi.isIdle()`) and steers `B` straight into the TUI run (while `Mirror` keeps holding Run 2's draft until `whenFinalized()` finishes!). Even if the TUI run ended instantaneously, re-entering step 3 awaits `whenFinalized()` (`finalizeChain`), never Run 2's `settledPromise`.
      4. Idle & not finalizing: shift first item `first`, arm `this.markStartingRun()`, call `this.deps.onPromptAccepted?.()`, call `pi.sendPrompt(first.text, "now", first.images)`, and if `this.pendingPrompts.length > 0` `await this.waitForRunStart()` before looping to steer the rest!
- **`case "stop"` integration (`src/session-bridge.ts`):**
  - When `pi.isIdle()` is true **and** `this.pendingPrompts.length > 0`: clear `const n = this.pendingPrompts.splice(0).length`, reply `"⏹️ Cleared queued message(s)."`, and return instead of `"Nothing to stop — session is idle."`.

---

## Tasks (TDD — failing test first in each step)

- [ ] **Task 1 — `src/files.ts`: stat-only `OutFile`, `accessSync(R_OK)`, `mimeFor`, and `preflightAndGroupFiles`**
  - **Red:** Update `tests/files.test.ts`:
    - `stageLocalFile` returns `{ path, filename, size, mimeType? }` without reading file bytes; catches missing (`"file not found"`), directory (`"not a regular file"`), `0`-byte (`"empty file"`), `chmod 000` where supported (`"unreadable file"`), and `> maxFileBytes`.
    - `mimeFor` maps known extensions case-insensitively and returns `undefined` for unknown extensions.
    - `preflightAndGroupFiles`: 10 files ≤ 30 MB → 1 batch; 10 files > 30 MB → cumulative ≤ 30 MB split; `15 MB + 15 MB` → 1 batch; single `35 MB` file → 1-file batch alone (never merged with neighbors); `> 10` small files → batches of `10 + remainder`; missing / truncated-to-0 / post-stage growth `> maxFileBytes` → moved to `excluded` with refreshed sizes used for surviving files.
  - **Green:** Update `OutFile` and `stageLocalFile` in `src/files.ts` (drop `readFileSync`), implement `mimeFor`, `GROUP_MAX_FILES`, `GROUP_MAX_BYTES`, and `preflightAndGroupFiles`. *(Temporarily adapt downstream `OutFile` test helpers or land type adapters cleanly if needed; verify `files.test.ts` directly.)*
  - **Verify:** `node --test tests/files.test.ts` and `node --test tests/boundary.test.ts`.

- [ ] **Task 2 — `src/telegram-client.ts` & `tests/fake-fetch.ts`: `ReadableStream.from` multipart, `FileAccessError`, `sendChatAction`**
  - **Red:** Update `tests/fake-fetch.ts` to drain `ReadableStream` request bodies into `capturedBodyBytes?: Uint8Array`. In `tests/telegram-client.test.ts`, add failing tests for:
    - Pre-flight missing/directory/`0`-byte file throws `FileAccessError(filePath, filename, reason)` with `0` `fetch` calls.
    - Mid-stream read error or short read (file truncated mid-stream) rejects with `FileAccessError` naming that exact `filePath` and closes the stream FD.
    - `sendDocument` and `sendMediaGroup` (`attach://f0`, `attach://f1`) emit `duplex: "half"`, `Content-Type: multipart/form-data; boundary=...`, and `Content-Length` strictly equal to `capturedBodyBytes.byteLength`.
    - Filenames containing `"`, spaces, and UTF-8 (`café "1".png`) produce ASCII-only headers and exact `Content-Length`.
    - `sendChatAction(7, "upload_document")` POSTs `{ chat_id: 7, action: "upload_document" }` and **does not** retry on `429` (`NO_429_RETRY`).
  - **Green:** Implement `FileAccessError`, `encodeMultipartFilename`, `buildMultipartStream` (`ReadableStream.from` async generator with `finally { s.destroy() }`), `callMultipartStream`, and `sendChatAction` in `src/telegram-client.ts`.
  - **Verify:** `node --test tests/telegram-client.test.ts`.

- [ ] **Task 3 — `src/wiring.ts`, `src/session-bridge.ts`, `src/mirror.ts` & `tests/fake-pi.ts`: `Out.sendFileBatch`, `sendChatAction` seam, per-batch exclusion, heartbeat & 1-ping `m3`**
  - **Red:** Update `tests/wiring.test.ts` and `tests/mirror-files.test.ts`:
    - `wiring.test.ts`: `makeOut.sendFileBatch` (`1` → `sendDocument`, `2..10` → `sendMediaGroup`, records `sentIds` + `persist()` per batch); `makeOut.sendChatAction` passthrough & no-op fallback when absent on `ClientLike`; `makeTelegramPi.waitForIdle` resolves when `cmdCtx` is absent and `sessionCtx.isIdle()` is true.
    - `mirror-files.test.ts`:
      - Size/count batching end-to-end through `Mirror` (`11` files → `10` silent + `1` notifying; `> 30 MB` sent alone);
      - Pre-flight exclusion & mid-stream `FileAccessError` exclusion (even when 2 files in one batch fail mid-stream, remaining healthy files still send);
      - `400` never retried (`rejected by Telegram: <desc>`); exhausted 3-attempt network failure recorded per file (`failed to send — <desc>`) using fake timers (`h.advance(7000)` in `0 ms`);
      - **1-ping matrix:** (a) Batch 1 silent ok + Batch 2 ok + 1 excluded → `⚠️` is silent (`1` ping total); (b) Batch 1 silent ok + Batch 2 fails → `⚠️` notifies (`1` ping total); (c) 3 files all fail → first two `⚠️` silent, third `⚠️` notifies (`1` ping total);
      - `sendChatAction("upload_document")` fires immediately at `t = 0` on `m3` start, repeats every `4_000 ms`, swallows errors, and stops in `finally`;
      - `isFinalizing()` is `true` across `m1`, `m2`, and `m3` (and holds a concurrent TUI-started run's draft until `finalize()` finishes), flipping `false` before `whenFinalized()` and `whenSettled()` resolve, and `whenFinalized()` stays bound to Run 1's `finalizeChain` even after a concurrent `onAgentStart()` swaps `whenSettled()`.
  - **Green:** Implement `Out.sendFileBatch` + `Out.sendChatAction` in `src/session-bridge.ts`, `src/wiring.ts`, and `tests/fake-pi.ts`; implement `RunSnapshot`, `isFinalizing()`, `whenFinalized()`, `deliverFiles`, `upload_document` heartbeat, and 1-ping `⚠️` emission in `src/mirror.ts`.
  - **Verify:** `./node_modules/.bin/tsc --noEmit` and `node --test tests/wiring.test.ts tests/mirror-*.test.ts`.

- [ ] **Task 4 — `src/session-bridge.ts`: event-driven bridge prompt queue (`tests/bridge-queue.test.ts`)**
  - **Red:** Create `tests/bridge-queue.test.ts` covering:
    - Prompt `B` arriving while `isFinalizing()` is `true` (even during `m1`/`m2` or while `"⚡️ Message queued"` HTTP send is slow): pushes synchronously before `await out.send`, sends `"⚡️ Message queued"`, does **not** call `onPromptAccepted` while finalizing, and awaits `deps.whenFinalized()` (works with `cmdCtx` unset!).
    - Burst `B, C, D` arriving while finalizing: once `whenFinalized()` resolves, `B` dispatches with `"now"` (`onPromptAccepted` called once), `C` and `D` hold until `bridge.onAgentStart()` fires and then dispatch in exact order with `"steer"`.
    - **Concurrent TUI prompt during `m3`:** `B` is queued while `isFinalizing()` is `true`; TUI starts Run 2 (`pi.isIdle() → false`, `bridge.onAgentStart()` fires while `isFinalizing()` is STILL `true`) → `B` immediately dispatches as `"steer"` into Run 2 without hanging on Run 2's settlement or waiting for `m3`.
    - Prompt `E` arriving in the pre-`agent_start` gap (`startingRun === true`, `isIdle()` still `true`) queues behind `B` and steers on `onAgentStart()` instead of starting a duplicate `"now"` run.
    - Photo prompts preserve `images` (`expandPromptTemplates: false`) through the queue; failed `downloadPhoto` still aborts before the queue gate.
    - `/stop` while idle with queued prompts clears the queue; `bridge.dispose()` cancels pending drains without dispatching.
  - **Green:** Implement `submitOrQueuePrompt`, `kickDrain`, `onAgentStart`, `onAgentSettled`, `dispose`, and `/stop` queue clearing in `src/session-bridge.ts`.
  - **Verify:** `./node_modules/.bin/tsc --noEmit` and `node --test tests/bridge-*.test.ts`.

- [ ] **Task 5 — `index.ts` & `tests/index-smoke.test.ts`: wire queue & lifecycle seams + full verification**
  - **Red:** Update `tests/index-smoke.test.ts`:
    - Adapt `scriptedWire` + smoke test #18 (`pi_tg_send_file stages valid files into m3...`) to read the streamed multipart body (`await new Response(init.body).text()` / bytes) instead of `init.body instanceof FormData`.
    - Add a smoke test proving a Telegram prompt sent while `m3` (`sendDocument`) is in flight replies `"⚡️ Message queued"`, emits `sendChatAction("upload_document")`, lets `m3` finish first, and only then dispatches the queued prompt + spawns the new run's draft.
  - **Green:** In `index.ts`:
    - Call `bridge?.dispose()` before replacing `bridge` in `startPolling()` and inside `session_shutdown`.
    - Pass `isFinalizing: () => currentMirror?.isFinalizing() ?? false` and `whenFinalized: () => currentMirror?.whenFinalized() ?? Promise.resolve()` in `BridgeDeps`.
    - Forward `bridge?.onAgentStart()` in `pi.on("agent_start")` and `bridge?.onAgentSettled()` in `pi.on("agent_settled")`.
  - **Verify:** `./node_modules/.bin/tsc --noEmit`, `node --test tests/boundary.test.ts`, and full suite `node --test`.

---

## Sequencing Contract & Final Verification

### Exact Finalize → Settle → Queue Drain Sequence

1. `finalize()` captures immutable `RunSnapshot`, clears `this.stagedFiles` & `this.draftId`, sets `isFinalizing() → true`, and chains wire sends onto `this.finalizeChain` (`whenFinalized()`).
2. `m1` (silent) → `m2` (silent when `files.length > 0`).
3. `m3` starts: `sendChatAction("upload_document")` fires at `t = 0` and every `4_000 ms`; batches send sequentially (`1` → `sendDocument`, `2..10` → `sendMediaGroup`; last batch `disableNotification: false`, sets `notified = true` iff it succeeds).
4. Excluded files emit `⚠️ <filename>: <reason>` (`disableNotification: notified || i < excluded.length - 1`).
5. `m3` `finally` stops the `upload_document` timer.
6. `finalize()` `finally` decrements `finalizingCount` (`isFinalizing() → false`), calls `settle?.()`, spawns any held TUI run draft, and resolves `this.finalizeChain` (`whenFinalized()`).
7. `whenFinalized()` resolves → `SessionBridge` drain wakes (if not already woken earlier by a concurrent TUI `onAgentStart()` to steer!), shifts `B` (`startingRun = true`, `onPromptAccepted()`, `sendPrompt(B, "now")`), waits for `onAgentStart()`, and flushes `C, D, …` via `sendPrompt(..., "steer")`.

### Final Verification Checklist

- `./node_modules/.bin/tsc --noEmit` — clean (0 errors)
- `node --test tests/boundary.test.ts` — pass
- `node --test` — full test suite green (`# fail 0`), including all smoke tests in `tests/index-smoke.test.ts`
- Check `src/files.ts` and `src/telegram-client.ts` have **zero** `readFileSync` calls, and `OutFile` has **zero** `bytes` fields across `src/` and `tests/`
