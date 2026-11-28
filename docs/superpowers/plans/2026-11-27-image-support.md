# Bidirectional Image & File Attachment Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add inbound compressed photo support (`Telegram → Pi`) and an outbound unmodified file attachment tool `pi_tg_send_file` (`Pi → Telegram`) to `pi-tg`.

**Architecture:** A new Pi-free module `src/files.ts` owns cross-platform temp directory creation, 12-byte image MIME sniffing, inbound photo persistence, and outbound local file validation/staging. `TelegramClient` gains `getFile`/`downloadFile` plus `multipart/form-data` `sendDocument`/`sendMediaGroup`, wired through `Out.sendFiles` and `TelegramPi.sendPrompt(..., images)`. Inbound `message.photo` updates route to `photoPrompt` in `SessionBridge` (literal caption, `expandPromptTemplates: false`); outbound `pi_tg_send_file` calls stage files on `Mirror` (`⚠️` warnings in `m1` for skipped files, unmodified `Document` attachments sent as `m3` after `m1 + m2`), gated dynamically via `pi.setActiveTools()` on `cfg.ownerId !== undefined && cfg.level !== "mute"`.

**Tech Stack:** TypeScript (Node ≥ 22.19, native type-stripping, `node:test`, built-in `FormData` & `Blob`), `@earendil-works/pi-coding-agent` extension API (`index.ts` only).

**Spec:** `docs/superpowers/specs/2026-11-27-image-support-design.md`

## Global Constraints

- **Node & dependencies:** Node `>=22.19.0`; **zero** new npm runtime dependencies in `package.json`.
- **Module boundary (`tests/boundary.test.ts`):** Only `index.ts` may import `@earendil-works/pi-coding-agent`; `src/**/*.ts` and `tests/**/*.ts` must never reference it.
- **Terminal timeouts (`AGENTS.md`):** Always pass a timeout (e.g. 30–60 s) on shell/test/typecheck commands; never scan `node_modules/`.
- **Tool name & frontmatter (exact):** `name: "pi_tg_send_file"`, `label: "Send File to Telegram"`, `description: "Attach one or more local files (screenshots, images, archives, reports) to send to the user in Telegram."`, `promptSnippet: "Send local files or screenshots to the user in Telegram"`, `promptGuidelines: ["When the user asks to receive or view generated files, images, or screenshots, call pi_tg_send_file with their local paths."]`, `parameters: { type: "object", properties: { paths: { type: "array", items: { type: "string" }, minItems: 1, description: "Local file paths (absolute or relative to cwd)." } }, required: ["paths"] }`.
- **Tool visibility gate:** Active iff `cfg.ownerId !== undefined && cfg.level !== "mute"`.
- **LLM neutrality:** `pi_tg_send_file.execute()` always returns `isError: false` (`content: [{ type: "text", text: "Queued for Telegram delivery." }]`) — skipped/invalid files log `⚠️ <displayPath>: <reason>` in `m1` instead of failing the LLM call.
- **File size config:** `cfg.maxFileBytes` default `50 * 1024 * 1024` (`52_428_800`), clamped to `[1_048_576, 2_097_152_000]` (`1 MB .. 2,000 MB`).
- **Literal photo captions:** Inbound photo prompts always pass `expandPromptTemplates: false` to `pi.sendUserMessage` and never route captions through `/` command parsing.

## Review Focus

1. **11 staged files (`10 + 1` batch remainder):** Telegram's `sendMediaGroup` requires `2..10` items and `400`s on a 1-item array; `Out.sendFiles` with 11 files must send batch 1 (`10` items, silent) via `sendMediaGroup` and batch 2 (`1` item, notifying) via `sendDocument`, recording all 11 `message_id`s in `sentMessageIds`. *(Tested in Task 2)*
2. **Directory path passed to `pi_tg_send_file` (e.g. `"./screenshots"`):** `stageLocalFile` must catch `!stat.isFile()` cleanly (`reason: "not a regular file"`) without throwing `EISDIR`, so sibling valid paths in the same call still stage. *(Tested in Task 1)*
3. **Tool-only run with staged files and empty `tail`:** When the assistant calls `pi_tg_send_file` and finishes with empty text (`tail === ""`), `Mirror.finalize()` must still emit `m1` (silent work log + `Completed ✔️`) followed by `m3` (notifying attachments), never dropping `m3`. *(Tested in Task 4)*
4. **Inbound photo when `getFile` omits `file_path` or download fails:** `SessionBridge` must fail *before* calling `onPromptAccepted()`, surfacing a `⚠️` message with zero `sendDraft` calls (no orphaned spinner draft). *(Tested in Task 3)*
5. **Duplicate file paths staged in one run (`["shot.png", "./shot.png"]` or two calls):** `Mirror.stageFile` must deduplicate by resolved path within a run so the user receives one attachment instead of duplicates. *(Tested in Task 4)*

---

### Task 1: File Helpers & `maxFileBytes` Config

**Files:**
- Create: `src/files.ts`
- Modify: `src/config.ts:27-92,158-177`
- Test: `tests/files.test.ts` (create), `tests/config.test.ts`

**Interfaces:**
- Consumes: Node `node:fs`, `node:os`, `node:path`
- Produces:
  - `src/config.ts`: `TelegramConfig.maxFileBytes: number` (default `50 * 1024 * 1024`)
  - `src/files.ts`:
    ```ts
    export interface OutFile {
      bytes: Uint8Array;
      filename: string;
      mimeType?: string;
    }
    export type StageFileResult =
      | { ok: true; file: OutFile; resolvedPath: string }
      | { ok: false; displayPath: string; reason: string };
    export function sniffImageMime(bytes: Uint8Array): { mimeType: string; ext: string };
    export function ensureTempDir(opts?: { tmpRoot?: string; fallbackRoot?: string }): string;
    export function saveInboundPhoto(dir: string, chatId: number, messageId: number, bytes: Uint8Array): { path: string; mimeType: string; base64: string };
    export function stageLocalFile(rawPath: string, cwd: string, maxFileBytes: number): StageFileResult;
    ```

- [x] **Step 1: Write failing tests in `tests/files.test.ts` and `tests/config.test.ts`**

Add tests in `tests/config.test.ts` asserting `DEFAULTS.maxFileBytes === 50 * 1024 * 1024` and `sanitize({ maxFileBytes: 100 })` falls back to default while `sanitize({ maxFileBytes: 200 * 1024 * 1024 }).maxFileBytes === 200 * 1024 * 1024`.

Create `tests/files.test.ts` with tests covering:
- `sniffImageMime`: JPEG (`FF D8 FF`), PNG (`89 50 4E 47 0D 0A 1A 0A`), GIF (`GIF89a`), WebP (`RIFF....WEBP`), and unknown bytes defaulting to `{ mimeType: "image/jpeg", ext: "jpg" }`.
- `ensureTempDir`: creates unique directory under `tmpRoot`; when `tmpRoot` is an unwritable/non-existent parent (e.g. a file path instead of a dir), falls back to `fallbackRoot` and creates `tmp-xxxxxx`.
- `saveInboundPhoto`: writes `photo-<chatId>-<messageId>.<ext>` and returns `{ path, mimeType, base64 }` matching the input bytes.
- `stageLocalFile`:
  - resolves relative path and leading `@` path (`"@sub/a.png"`) against `cwd`;
  - missing file → `{ ok: false, reason: "file not found" }`;
  - directory path → `{ ok: false, reason: "not a regular file" }` *(Review Focus #2)*;
  - empty `0`-byte file → `{ ok: false, reason: "empty file" }`;
  - file exceeding `maxFileBytes` → `{ ok: false }` with `"exceeds Telegram limit"` in `reason`;
  - valid `.png` / `.pdf` / `.zip` → `{ ok: true, file: { bytes, filename }, resolvedPath }`.

- [x] **Step 2: Run tests to verify they fail**

Run (timeout 30s): `node --test tests/files.test.ts tests/config.test.ts`
Expected: FAIL (`Cannot find module '../src/files.ts'` and missing `maxFileBytes`).

- [x] **Step 3: Implement `maxFileBytes` in `src/config.ts` and `src/files.ts`**

In `src/config.ts`: add `maxFileBytes: number` to `TelegramConfig`, `maxFileBytes: 50 * 1024 * 1024` to `DEFAULTS`, and `maxFileBytes: clampInt(obj.maxFileBytes, DEFAULTS.maxFileBytes, 1024 * 1024, 2000 * 1024 * 1024)` in `sanitize()`.

In `src/files.ts`:
- `ensureTempDir`: try `mkdtempSync(join(opts?.tmpRoot ?? tmpdir(), "pi-tg-"))`; on throw, if `opts?.fallbackRoot` is set, `mkdirSync(opts.fallbackRoot, { recursive: true })` and `mkdtempSync(join(opts.fallbackRoot, "tmp-"))`.
- `saveInboundPhoto`: infer `{ mimeType, ext } = sniffImageMime(bytes)`, write `join(dir, `photo-${chatId}-${messageId}.${ext}`)` with `{ mode: 0o600 }`, return `{ path, mimeType, base64: Buffer.from(bytes).toString("base64") }`.
- `stageLocalFile`: trim `rawPath`, strip a single leading `@`, resolve via `resolve(cwd, cleaned)`, `statSync` + `readFileSync` inside `try/catch` returning the exact `StageFileResult` union above (`displayPath` = cleaned input or `basename`).

- [x] **Step 4: Run tests to verify they pass**

Run (timeout 30s): `npx tsc --noEmit; node --test tests/files.test.ts tests/config.test.ts tests/boundary.test.ts`
Expected: PASS (`# fail 0`).

- [x] **Step 5: Commit**

```bash
git add src/config.ts src/files.ts tests/config.test.ts tests/files.test.ts
git commit -m "feat: add cross-platform temp dir, file staging helpers, and maxFileBytes config"
```

---

### Task 2: Telegram Client File Methods & `Out` / `TelegramPi` Wiring

**Files:**
- Modify: `src/telegram-client.ts:52-63,237-280,398-401`
- Modify: `src/session-bridge.ts:58-65,115-140`
- Modify: `src/wiring.ts:16-18,53-89,154-161`
- Modify: `tests/fake-fetch.ts`, `tests/fake-pi.ts`
- Test: `tests/telegram-client.test.ts`, `tests/wiring.test.ts`

**Interfaces:**
- Consumes: `OutFile` from `src/files.ts`
- Produces:
  - `src/telegram-client.ts`:
    ```ts
    export interface TgPhotoSize { file_id: string; file_unique_id: string; width: number; height: number; file_size?: number; }
    export interface TgFile { file_id: string; file_unique_id?: string; file_size?: number; file_path?: string; }
    // TgMessage gains: photo?: TgPhotoSize[]; caption?: string;
    getFile(fileId: string): Promise<TgFile>;
    downloadFile(filePath: string): Promise<Uint8Array>;
    sendDocument(chatId: number, file: OutFile, opts?: { disableNotification?: boolean }): Promise<TgSentMessage>;
    sendMediaGroup(chatId: number, files: OutFile[], opts?: { disableNotification?: boolean }): Promise<TgSentMessage[]>;
    ```
  - `src/session-bridge.ts`:
    ```ts
    export interface PiImageInput { type: "image"; data: string; mimeType: string; }
    // TelegramPi.sendPrompt(text: string, deliverAs: "now" | "steer", images?: PiImageInput[]): void;
    // Out.sendFiles(chatId: number, files: OutFile[], opts?: { disableNotification?: boolean }): Promise<number[]>;
    ```
  - `src/wiring.ts`:
    - `PiLike.sendUserMessage(content: string | ({ type: "text"; text: string } | PiImageInput)[], opts?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void;`
    - `ClientLike` gains optional `sendDocument?` and `sendMediaGroup?` (optional so existing `ClientLike` test literals in `tests/wiring.test.ts` stay valid).

- [x] **Step 1: Write failing tests in `tests/telegram-client.test.ts` and `tests/wiring.test.ts`**

Update `tests/fake-fetch.ts` so `ScriptedResponse` supports optional `rawBytes?: Uint8Array` with `arrayBuffer: async () => r.rawBytes!.buffer.slice(r.rawBytes!.byteOffset, r.rawBytes!.byteOffset + r.rawBytes!.byteLength)`.

In `tests/telegram-client.test.ts`, add tests for:
- `getFile("f1")` POSTs `{ file_id: "f1" }` and returns `{ file_id: "f1", file_path: "photos/file_0.jpg" }`.
- `downloadFile("photos/file_0.jpg")` GETs `https://api.telegram.org/file/botTOKEN/photos/file_0.jpg` and returns the exact `Uint8Array`; HTTP 404 throws `TgError("downloadFile", 404, ...)`; fetch rejection throws `TgNetworkError("downloadFile", ...)`.
- `sendDocument` sends `FormData` (`init.body instanceof FormData`, no JSON `content-type` header) with `chat_id`, `document` (`File`/`Blob` named `file.filename`), and `disable_notification: "true"` when set; retries once on `429` with a fresh `FormData`.
- `sendMediaGroup` sends `FormData` with JSON `media: [{ type: "document", media: "attach://f0" }, { type: "document", media: "attach://f1" }]` plus parts `f0`, `f1`.

In `tests/wiring.test.ts`, add tests for:
- `makeOut.sendFiles`:
  - `1` file → calls `client.sendDocument`, records `[id]` in `state.sentIds()`, persists once.
  - `3` files → calls `client.sendMediaGroup` once, records all 3 ids in `state.sentIds()`, persists once.
  - `11` files → calls `sendMediaGroup(10, { disableNotification: true })` then `sendDocument(1, { disableNotification: false })`, records all 11 ids in `state.sentIds()` *(Review Focus #1)*.
- `makeTelegramPi.sendPrompt`:
  - without `images` → passes plain string `"hi"` and `{ expandPromptTemplates: true }` (existing behavior preserved);
  - with `images: [{ type: "image", data: "abc", mimeType: "image/jpeg" }]` (`"now"` and `"steer"`) → passes `[{ type: "text", text: "hi" }, { type: "image", data: "abc", mimeType: "image/jpeg" }]` and `expandPromptTemplates: false` (plus `deliverAs: "steer"` on steer).

- [x] **Step 2: Run tests to verify they fail**

Run (timeout 30s): `node --test tests/telegram-client.test.ts tests/wiring.test.ts`
Expected: FAIL (missing methods on `TelegramClient` and `Out`).

- [x] **Step 3: Implement client methods, `makeOut.sendFiles`, `makeTelegramPi.sendPrompt`, and `FakeOut` / `FakePi` updates**

In `src/telegram-client.ts`:
- Add a private `callMultipart(method: string, buildForm: () => FormData): Promise<unknown>` sharing `call`'s JSON response + `429` retry loop (`MAX_429_RETRIES`), calling `buildForm()` fresh per attempt with `{ method: "POST", body: buildForm() }` (no manual `content-type` header).
- Implement `getFile`, `downloadFile`, `sendDocument`, and `sendMediaGroup` (constructing `new Blob([Uint8Array.from(file.bytes)], { type: file.mimeType ?? "application/octet-stream" })` appended with `form.append(field, blob, file.filename)`).

In `src/session-bridge.ts`, `src/wiring.ts`, and `tests/fake-pi.ts`:
- Update `Out`, `TelegramPi`, `makeOut`, `makeTelegramPi`, `FakeOut` (add `sendFiles` + `files?: OutFile[]` on `FakeOutCall` with `sendFilesFailsWith?: Error`), and `FakePi` (`sentPrompts: { text: string; deliverAs: "now" | "steer"; images?: PiImageInput[] }[]`).

- [x] **Step 4: Run tests to verify they pass**

Run (timeout 30s): `npx tsc --noEmit; node --test tests/telegram-client.test.ts tests/wiring.test.ts tests/boundary.test.ts`
Expected: PASS (`# fail 0`).

- [x] **Step 5: Commit**

```bash
git add src/telegram-client.ts src/session-bridge.ts src/wiring.ts tests/fake-fetch.ts tests/fake-pi.ts tests/telegram-client.test.ts tests/wiring.test.ts
git commit -m "feat: add Telegram file upload/download methods and Out.sendFiles / image prompt wiring"
```

---

### Task 3: Inbound Compressed Photo Routing & `SessionBridge` Dispatch

**Files:**
- Modify: `src/router.ts:43-57,165-185`
- Modify: `src/session-bridge.ts:141-171,612-647`
- Test: `tests/router.test.ts`, `tests/bridge-photos.test.ts` (create)

**Interfaces:**
- Consumes: `TgPhotoSize` (`src/telegram-client.ts`), `PiImageInput` (`src/session-bridge.ts`)
- Produces:
  - `src/router.ts`: `TgAction` union variant `{ kind: "photoPrompt"; chatId: number; messageId: number; fileId: string; caption?: string }`
  - `src/session-bridge.ts`: `BridgeDeps.downloadPhoto?: (fileId: string, chatId: number, messageId: number) => Promise<{ path: string; mimeType: string; base64: string }>`

- [x] **Step 1: Write failing tests in `tests/router.test.ts` and `tests/bridge-photos.test.ts`**

In `tests/router.test.ts`, add tests covering:
- Owner sends `photo` with 3 `PhotoSize` entries + caption `"/status bar overlaps"` → `{ kind: "photoPrompt", chatId, messageId, fileId: <last PhotoSize.file_id>, caption: "/status bar overlaps" }` (never routed as `/status` command, never routed to `plainAnswer` / `isDialogMessage`).
- Owner sends `photo` with no caption (or whitespace caption) → `{ kind: "photoPrompt", chatId, messageId, fileId }` (`caption` omitted).
- Unpaired user sends `photo` with caption `"/start"` → `{ kind: "pair", chatId, fromId }`; without `"/start"` → `{ kind: "notAuthorized", chatId, fromId }`.
- Non-owner sends `photo` → `{ kind: "notAuthorized", chatId, fromId }`; bot sender (`is_bot: true`) sends `photo` → `{ kind: "ignore" }`.

Create `tests/bridge-photos.test.ts` covering:
- Idle session, photo **with** caption `"Fix button"` → downloads photo, fires `onPromptAccepted` *after* download resolves, calls `pi.sendPrompt("Fix button\n\n[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]", "now", [{ type: "image", data: "<b64>", mimeType: "image/jpeg" }])`, no `"⚡️ Message queued"` sent.
- Idle session, photo **without** caption → calls `pi.sendPrompt("[Attached image: /tmp/pi-tg-x/photo-7-11.jpg]", "now", [imagePart])`.
- Busy session (`busy: true`) → calls `pi.sendPrompt(..., "steer", [imagePart])` and sends `"⚡️ Message queued"`.
- Text-only model (`model: { id: "qwen", name: "Qwen", provider: "local", reasoning: false }`) → still dispatches `pi.sendPrompt` with both path text and `imagePart`.
- Manual compaction in progress → replies `"🗜 Compaction already in progress — resend your prompt after it finishes"`, does **not** call `downloadPhoto` or `pi.sendPrompt`.
- `downloadPhoto` rejects (e.g. missing `file_path` / network error) → `onPromptAccepted` is **not** called (`0` draft calls), `pi.sendPrompt` is not called, and `⚠️ <error>` is sent to Telegram *(Review Focus #4)*.

- [x] **Step 2: Run tests to verify they fail**

Run (timeout 30s): `node --test tests/router.test.ts tests/bridge-photos.test.ts`
Expected: FAIL (`route` returns `{ kind: "ignore" }` on photos; `photoPrompt` unhandled in `SessionBridge`).

- [x] **Step 3: Implement `photoPrompt` in `src/router.ts` and `src/session-bridge.ts`**

In `src/router.ts`:
- Add `{ kind: "photoPrompt"; chatId: number; messageId: number; fileId: string; caption?: string }` to `TgAction`.
- Check `if (msg.from?.is_bot) return { kind: "ignore" };` before inspecting `msg.photo` / `rawText`.
- Before `rawText`, if `msg.photo && msg.photo.length > 0`:
  - `if (ownerId === undefined)`: check `(msg.caption ?? "").trim()` for `"/start"` / `"/start@..."` → `pair`, else `notAuthorized`.
  - `if (fromId !== ownerId)` → `notAuthorized`.
  - Pick `const best = msg.photo[msg.photo.length - 1]!`, `const caption = msg.caption?.trim()`, return `{ kind: "photoPrompt", chatId, messageId: msg.message_id, fileId: best.file_id, ...(caption ? { caption } : {}) }`.

In `src/session-bridge.ts`:
- Add `downloadPhoto` to `BridgeDeps`.
- Add `case "photoPrompt"` in `SessionBridge.handle`: run the `this.compactState` gate (identical to `case "prompt"`), require `this.deps.downloadPhoto`, await `downloadPhoto(action.fileId, action.chatId, action.messageId)`, call `this.deps.onPromptAccepted?.()`, build `text` (`action.caption ? `${action.caption}\n\n[Attached image: ${dl.path}]` : `[Attached image: ${dl.path}]``), dispatch `pi.sendPrompt(text, busy ? "steer" : "now", [{ type: "image", data: dl.base64, mimeType: dl.mimeType }])`, and if `busy` send `"⚡️ Message queued"`.

- [x] **Step 4: Run tests to verify they pass**

Run (timeout 30s): `npx tsc --noEmit; node --test tests/router.test.ts tests/bridge-photos.test.ts tests/boundary.test.ts`
Expected: PASS (`# fail 0`).

- [x] **Step 5: Commit**

```bash
git add src/router.ts src/session-bridge.ts tests/router.test.ts tests/bridge-photos.test.ts
git commit -m "feat: route and dispatch inbound compressed Telegram photos to Pi"
```

---

### Task 4: Outbound File Staging, `m1` Warnings & `m1 + m2 + m3` Finalization in `Mirror`

**Files:**
- Modify: `src/mirror.ts:96-110,234-242,291-295,541-587,658-683,1001-1100,1162-1222,1259-1292`
- Test: `tests/mirror-files.test.ts` (create)

**Interfaces:**
- Consumes: `OutFile` (`src/files.ts`), `Out.sendFiles` (`src/session-bridge.ts`)
- Produces on `Mirror` (`src/mirror.ts`):
  ```ts
  stageFile(file: OutFile, key: string): void;
  warnFileSkipped(displayPath: string, reason: string): void;
  ```

- [x] **Step 1: Write failing tests in `tests/mirror-files.test.ts`**

Create `tests/mirror-files.test.ts` (using `makeMirrorDeps` from `./mirror-helpers.ts`) covering:
- **Clean end (`full`) with 2 staged files + answer text:** sends `m1` (`sendRich`, `disableNotification: true`) → `m2` (`sendRich` answer, `disableNotification: true`) → `m3` (`sendFiles` with 2 files, `disableNotification: false`).
- **Clean end (`full`) with staged file and empty `tail` (tool-only turn):** sends `m1` (`sendRich`, `disableNotification: true`, includes `Completed ✔️`) → `m3` (`sendFiles`, `disableNotification: false`) *(Review Focus #3)*.
- **Deduplication within a run:** calling `stageFile(f, "/proj/a.png")` twice in one run sends `[f]` (length 1), while a subsequent new run (`onAgentStart`) resets and can send `/proj/a.png` again *(Review Focus #5)*.
- **Skipped-file warning (`warnFileSkipped`):** appends `⚠️ huge.zip: exceeds Telegram limit (60 MB > 50 MB)` into `m1` (`full` level); valid sibling files still deliver in `m3`.
- **`minimal` level:** `warnFileSkipped` is filtered out of the single text message (`blocksForLevel`), while valid `stagedFiles` still deliver after the minimal message (minimal text `disableNotification: true`, `sendFiles` `disableNotification: false`).
- **Lifecycle:**
  - `endKind === "stop"` (aborted run) or terminal `"error"` → `stagedFiles` are NOT sent and are cleared at `finalize()`.
  - Provider auto-retry carryover (`endKind === "error"` followed by `onAgentStart` before settle) → `stagedFiles` survive into the retried turn and send on clean end.
  - `pauseForDialog()` / `moveDraftToBottom()` mid-run → `stagedFiles` survive and send at final `finalize()`.
- **Wire `400` on `sendFiles`:** `m1` and `m2` remain delivered, `sendFiles` does not retry on `400`, and `Mirror` sends plain `⚠️ File attachment rejected by Telegram: <description>` (`parseMode: null`).

- [x] **Step 2: Run test to verify it fails**

Run (timeout 30s): `node --test tests/mirror-files.test.ts`
Expected: FAIL (`stageFile` / `warnFileSkipped` not defined on `Mirror`).

- [x] **Step 3: Implement `stageFile`, `warnFileSkipped`, `fileWarning` log block, and `m3` delivery in `src/mirror.ts`**

In `src/mirror.ts`:
- Add `{ type: "fileWarning"; text: string }` to `LogBlock`; in `mirrorBlocks`, render it as `{ type: "paragraph", text: `⚠️ ${b.text}` }`. (`blocksForLevel` keeps `minimal` as `b.type === "narration"` only.)
- Add `private stagedFiles: { file: OutFile; key: string }[] = []`.
- `stageFile(file: OutFile, key: string): void`: if `this.deps.cfg.level === "mute"` return; if `this.stagedFiles.some((s) => s.key === key)` return; `this.stagedFiles.push({ file, key })`.
- `warnFileSkipped(displayPath: string, reason: string): void`: if `this.deps.cfg.level === "mute"` return; `this.log.push({ type: "fileWarning", text: `${displayPath}: ${reason}` })`; if `this.phase === "work"` `this.requestUpdate()`.
- Clear `this.stagedFiles = []` in `onAgentStart` (inside the `else if (this.phase !== "work" || this.draftId === 0)` reset branch — preserving carryover on retry and early-draft takeover), in `onPromptAccepted`, and in `finalize()`'s `finally` (`rearmForQueuedContinuation` calls `onAgentStart` with `phase === "finalized"`, which clears it automatically; `pauseForDialog` and `moveDraftToBottom` leave `this.stagedFiles` untouched).
- Add `private async sendFilesPersistent(chatId: number, files: OutFile[], opts?: { disableNotification?: boolean }): Promise<void>`: up to `PERSIST_ATTEMPTS` with `RETRY_BACKOFF_MS` + `429` `retryAfter` (same loop as `sendPersistent`); on `TgError` with `code === 400`, send `⚠️ File attachment rejected by Telegram: ${err.description}` via `this.deps.out.send(chatId, ..., { parseMode: null })` and return without rethrowing.
- In `finalize()`:
  - Capture `const files = this.endKind === "clean" ? this.stagedFiles.map((s) => s.file) : [];`
  - For `this.endKind === "clean" && this.deps.cfg.level === "full" && (this.tail.trim() !== "" || files.length > 0)`:
    1. If `this.draftId`, await `this.runDraftOnce(this.draftId, this.draftContent(bottom), false)`.
    2. Await `this.sendPersistent(chatId, mirrorBlocks(this.log, { bottom, tokens: this.runTokens() }), { disableNotification: true })`.
    3. If `this.tail.trim()`, await `this.sendPersistent(chatId, mdToBlocks(this.tail), { disableNotification: files.length > 0 })`.
    4. If `files.length > 0`, await `this.sendFilesPersistent(chatId, files, { disableNotification: false })`.
    5. Return.
  - In the single-message branch below (`minimal` or clean tool-only with 0 files): pass `disableNotification: this.endKind === "stop" || files.length > 0`, then if `files.length > 0` await `this.sendFilesPersistent(chatId, files, { disableNotification: false })`.

- [x] **Step 4: Run tests to verify they pass**

Run (timeout 30s): `npx tsc --noEmit; node --test tests/mirror-*.test.ts tests/boundary.test.ts`
Expected: PASS (`# fail 0`).

- [x] **Step 5: Commit**

```bash
git add src/mirror.ts tests/mirror-files.test.ts
git commit -m "feat: stage outbound files on Mirror with m1 warnings and post-m2 attachment delivery"
```

---

### Task 5: `index.ts` Glue (`pi_tg_send_file` Tool, Visibility Gate, Inbound Photo Download, Smoke & Docs)

**Files:**
- Modify: `index.ts:103-115,180-198,317-325,621-690`
- Modify: `docs/development.md`, `README.md`
- Test: `tests/index-smoke.test.ts`

**Interfaces:**
- Consumes: `ensureTempDir`, `saveInboundPhoto`, `stageLocalFile` (`src/files.ts`), `Mirror.stageFile` / `Mirror.warnFileSkipped` (`src/mirror.ts`), `BridgeDeps.downloadPhoto` (`src/session-bridge.ts`)
- Produces: Registered `pi_tg_send_file` tool on `ExtensionAPI`, `syncToolVisibility()` lifecycle sync, live inbound/outbound wiring in `index.ts`.

- [x] **Step 1: Write failing end-to-end smoke tests in `tests/index-smoke.test.ts`**

Extend the fake `pi` harness in `tests/index-smoke.test.ts` to capture:
- `registeredTools` (`registerTool`),
- `activeTools` (`getActiveTools` / `setActiveTools`, starting with `["read", "bash", "edit", "write", "pi_tg_send_file"]` as Pi's runtime does after `registerTool`),
- rich `sendUserMessage` payloads (`content` array + `opts`).

Add 3 end-to-end tests at the bottom of `tests/index-smoke.test.ts`:
1. **`smoke: pi_tg_send_file visibility tracks paired && level !== mute`:**
   - Paired + `full` at `session_start` → `"pi_tg_send_file"` is in `activeTools`.
   - Owner sends `/level_mute` → `"pi_tg_send_file"` is removed from `activeTools`.
   - Owner sends `/level_minimal` → `"pi_tg_send_file"` is re-added to `activeTools`.
   - `/tg:unpair` → `"pi_tg_send_file"` is removed from `activeTools`.
2. **`smoke: inbound compressed photo downloads, writes temp file, and dispatches literal [TextContent, ImageContent]`:**
   - `getUpdates` delivers a `message.photo` with caption `"/login broken"`; fake `fetch` serves `getFile` (`photos/file_0.jpg`) and `GET /file/bot.../photos/file_0.jpg` (valid JPEG header bytes `0xff, 0xd8, 0xff, 0xd9`).
   - Asserts `sendUserMessage` received `[{ type: "text", text: "/login broken\n\n[Attached image: <path>]" }, { type: "image", data: ..., mimeType: "image/jpeg" }]` with `{ expandPromptTemplates: false }`, and `<path>` exists on disk with matching bytes.
3. **`smoke: pi_tg_send_file stages valid files into m3 and logs ⚠️ skipped files in m1`:**
   - Create one valid file (`shot.png`) and reference one missing file (`missing.png`) in a `pi_tg_send_file.execute(...)` call during an agent run.
   - Asserts `execute` resolved `isError` falsy (`"Queued for Telegram delivery."`), wire received `m1` (`sendRichMessage` containing `⚠️ missing.png: file not found`), `m2` (`sendRichMessage` answer), and `m3` (`sendDocument` `FormData` carrying `shot.png`), and `m3`'s `message_id` was persisted in `pi-tg.json` `sentMessageIds`.

- [x] **Step 2: Run smoke test to verify it fails**

Run (timeout 30s): `node --test tests/index-smoke.test.ts`
Expected: FAIL (`pi_tg_send_file` not registered; `photoPrompt` not dispatched in `index.ts`).

- [x] **Step 3: Implement `index.ts` wiring and update `docs/development.md` + `README.md`**

In `index.ts`:
- Lazily allocate `let tempDir: string | undefined; const getTempDir = () => (tempDir ??= ensureTempDir({ fallbackRoot: CFG.agentDir }));`.
- Implement `syncToolVisibility()`:
  ```ts
  const SEND_FILE_TOOL = "pi_tg_send_file";
  const syncToolVisibility = (): void => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const want = cfg.ownerId !== undefined && cfg.level !== "mute";
    const cur = pi.getActiveTools();
    const has = cur.includes(SEND_FILE_TOOL);
    if (want && !has) pi.setActiveTools([...cur, SEND_FILE_TOOL]);
    else if (!want && has) pi.setActiveTools(cur.filter((n) => n !== SEND_FILE_TOOL));
  };
  ```
  *(Note: `typeof pi.getActiveTools === "function"` keeps minimal test stubs like `tests/index-reload.test.ts` working untouched.)*
- Call `syncToolVisibility()` inside `persist()` and right after `cfg = loadConfig(CFG)` in `session_start`.
- Register `pi_tg_send_file` via `pi.registerTool?.({ ... })` using the exact frontmatter and parameter schema from **Global Constraints** (cast the plain JSON Schema object `as unknown as Parameters<ExtensionAPI["registerTool"]>[0]["parameters"]` so `tsc --noEmit` satisfies TypeBox's `TSchema` brand with zero `typebox` import):
  - In `execute(_toolCallId, params, _signal, _onUpdate, toolCtx)`: resolve `cwd` from `toolCtx?.cwd || sessionCtx?.cwd || cmdCtx?.cwd || process.cwd()`, iterate `(params as { paths?: unknown }).paths` (array of strings), run `stageLocalFile(p, cwd, cfg.maxFileBytes)`, call `currentMirror?.stageFile(r.file, r.resolvedPath)` or `currentMirror?.warnFileSkipped(r.displayPath, r.reason)`, and return `{ content: [{ type: "text", text: "Queued for Telegram delivery." }], details: {} }`.
- In `startPolling()` `deps`: wire `downloadPhoto: async (fileId, chatId, messageId) => { const f = await client!.getFile(fileId); if (!f.file_path) throw new Error("Telegram did not return a file_path (file may exceed the 20 MB bot download limit)"); const bytes = await client!.downloadFile(f.file_path); return saveInboundPhoto(getTempDir(), chatId, messageId, bytes); }`.
- In `handleUpdate()`: change `if (action.kind === "prompt")` to `if (action.kind === "prompt" || action.kind === "photoPrompt")`.

Update `docs/development.md` (add `src/files.ts` row to module table) and `README.md` (document sending compressed photos to Pi and receiving lossless screenshots/files via `pi_tg_send_file`).

- [x] **Step 4: Run full verification suite**

Run (timeout 60s): `npx tsc --noEmit; node --test`
Expected: `tsc` exits 0 with no output; `node --test` passes all test files (`# fail 0`), including `tests/boundary.test.ts`, `tests/index-reload.test.ts`, and `tests/index-smoke.test.ts`.

- [x] **Step 5: Commit**

```bash
git add index.ts docs/development.md README.md tests/index-smoke.test.ts
git commit -m "feat: wire pi_tg_send_file tool, visibility gate, inbound photos, and docs (#15)"
```
