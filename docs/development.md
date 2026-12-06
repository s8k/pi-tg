# Development

Contributor and architecture documentation for `pi-tg`. Keep `README.md`
focused on setup, features, and user instructions; put protocol, runtime, and
module internals here.

## Requirements & local setup

- Node ≥ 22.19 (native TypeScript type-stripping for `node --test`; developed on Node 26)
- Pi ≥ 0.84

```bash
git clone https://github.com/s8k/pi-tg.git
cd pi-tg
npm install
pi -e /path/to/pi-tg/index.ts   # load extension directly from source
```

## Tests & type gate

```bash
npx tsc --noEmit                   # strict, erasable-TS type gate
node --test                        # full suite (node:test, .ts run natively)
node --test tests/router.test.ts   # single test file
```

## Architecture overview

<p align="center">
  <img alt="Pi-Tg architecture: Pi Coding Agent and Pi-Tg run locally on your machine and connect directly via outbound HTTPS long polling to your Telegram Bot and devices — no open ports, no cloud relay" src="images/architecture.svg" />
</p>

- `pi-tg` runs in-process inside the live Pi TUI session and polls Telegram via
  Bot API long polling (`getUpdates`); phone and terminal act as co-clients of
  the same `AgentSession`.
- **Internal dispatch (`/tg`):** `/tg:config`, `/tg:pair`, and `/tg:unpair`
  are user-facing TUI slash commands. Bare `/tg` is reserved for internal
  poller → TUI command-context dispatch (`/tg internal …` via
  `pi.sendUserMessage`); typing `/tg` manually in the terminal prints a notice.
- **Live draft & finalization (`m1 → m2 → m3`):**
  - During a turn, one ephemeral rich draft (`sendRichMessageDraft`) streams
    tables, code blocks (fences longer than `codeFoldLines` fold into closed
    `<details>`), tool status lines (`⚙ bash: … ✔`), and a native **Stop**
    button (`stopped_message_generation`).
  - Draft updates are throttled by `streamEditMs` (1.5 s default) and
    heartbeated every `draftHeartbeatMs` (17 s default) to stay inside
    Telegram's ~30 s ephemeral auto-hide window.
  - On clean turn completion in `full` mode, `Mirror` finalizes in order:
    `m1` (silent work log) → `m2` (rich final answer, chunked at block
    boundaries with `(continued)` markers and rich → HTML → plain fallback) →
    `m3` (staged file attachments). Across `m2`, `m3`, and any exclusion
    warnings, exactly one message carries a notification ping. `m3` always
    replies (`reply_parameters`, `allow_sending_without_reply: true`) to `m2`'s
    LAST chunk (fallback `m1`), so the upload threads under the answer.
  - While `m3` uploads, a temporary silent **upload progress message**
    (`📤 Sending …`, `sendRichMessage` → `editRichMessage` → `deleteMessage`)
    appears after `streamEditMs` (1.5 s default, so fast uploads never flicker):
    a 2-line card for a single file (`📤 Sending <file>` / `[￭￭････････] 22% (1.2 / 5.5 MB)`)
    or a 3-line card for multi-file batches (`📤 Sending N of M files` +
    `Current: <file> (<size>)`). Updates are throttled by `streamEditMs` (1.5 s,
    skipping unchanged renders and honoring `429 retry_after`); between
    multi-batch uploads the old card is deleted immediately so the next batch
    spawns below the posted files, and on the final batch it snaps to `100%`
    for `1.5 s` before deleting itself. Mid-steer staged files flush SILENTLY
    onto `finalizeChain` behind the queued segment (replying to it) instead of
    waiting for the turn's finalize.
  - Prompts arriving while `m3` is in flight dispatch IMMEDIATELY (`now` —
    pi is idle, so the run starts at once; the mirror's `finalizeChain` keeps
    the Telegram outputs in order); the `⚡️ Message queued` ack re-raises the
    live upload draft (`onQueuedAckSent` → `Mirror.reRaiseUploadDraft`).
- **Attachments & coalescing:**
  - *Inbound:* `route()` extracts `photo → animation → document → video → audio → voice → sticker`
    into `mediaPrompt` (captions stay literal with `expandPromptTemplates: false`
    and never enter `/` command or dialog routing). `InboundMediaCollector`
    flushes standalone single files at `0 ms` and coalesces albums, `> 10`-file
    overflow groups, and trailing solo attachments within a `1.5 s` rolling
    window per chat. Downloaded files (pre-checked against Telegram's 20 MB
    `getFile` cap) are written to a per-process temp directory (`0600`) with
    sanitized filenames (`photo-<chat>-<msg>.<ext>` or
    `file-<chat>-<msg>-<safeName>`) and injected as `[Attached image: …]` /
    `[Attached file: …]` lines; photos and magic-byte-verified raster image
    documents (`JPEG`/`PNG`/`GIF`/`WebP`) — and static WebP stickers, which
    are magic-byte sniffed like documents — also attach inline `ImageContent`.
    Animated (`.tgs`) and video (`.webm`) stickers are delivered as plain
    files with no `ImageContent`.
  - *Outbound:* `pi_tg_send_file` is dynamically activated via
    `pi.setActiveTools()` iff `ownerId !== undefined && level !== "mute"`.
    Staging is `statSync`-only (zero file bytes buffered in RAM); skipped files
    log `⚠️` lines in `m1` without failing the LLM tool call. At `m3`,
    `preflightAndGroupFiles` re-validates files and packs batches of at most
    `10` files / `30 MB` (`> 30 MB` sent alone, up to `maxFileBytes`), streamed
    from disk via `ReadableStream.from` + `duplex: "half"` with per-file
    `FileAccessError` exclusion and a 4 s `upload_document` chat-action
    heartbeat. Each batch streams with per-attempt byte progress feeding the
    📤 upload progress draft, and always replies to `m2` (fallback `m1`).
- **Dialog mirroring internals:**
  - `installUiProxy` patches `ctx.ui.select`, `ctx.ui.confirm`, `ctx.ui.input`,
    and `ctx.ui.editor` in place on the runner's shared UI context on every
    `session_start`.
  - If a dialog opens mid-stream, the live draft is finalized first as a silent
    persistent segment ending in `⏸️ Paused — answer the dialog below`, then
    re-spawned below the dialog once answered.
  - When Telegram answers first, `select`/`confirm`/`input` dismiss the TUI
    twin via a combined `AbortSignal` (`✔️ <title>: answered: …`); when the
    terminal answers first, the Telegram card is stamped
    `💻 <title>: answered in the terminal`. `ctx.ui.custom` is terminal-only,
    and `ctx.ui.editor` has no programmatic `AbortSignal` in Pi (stays open in
    the TUI until `Esc`, with its late result discarded).

## Module boundary

Only the root `index.ts` may import `@earendil-works/pi-coding-agent`.
Every `src/` module is pi-free and takes injected interfaces
(`TelegramPi`, `Out`, `FetchLike`); `tests/boundary.test.ts` enforces the
rule mechanically.

| Module | Responsibility |
|---|---|
| `src/config.ts` | atomic config load/save (`tmp` + `rename`, token base64-encoded at rest), env token override, sanitize (`maxFileBytes`, id caps) |
| `src/files.ts` | temp dir creation (`ensureTempDir`), magic-byte image sniff (`sniffImageMime`, `sniffRasterImageMime`), inbound persistence (`saveInboundPhoto`, `saveInboundAttachment` mode `0600`), `sanitizeInboundFilename`, `TG_MAX_DOWNLOAD_BYTES` (20 MB), stat-only staging (`stageLocalFile`), MIME map (`mimeFor`), batch packing (`preflightAndGroupFiles` — ≤ 10 files / ≤ 30 MB), upload progress formatting (`formatUploadProgressParts` — 10-slot bar + shared unit) |
| `src/inbound-media.ts` | per-chat 1.5 s rolling coalescer (`InboundMediaCollector`) merging albums, overflow groups, and trailing solo items into one batch; standalone singles flush at 0 ms (pure, injected timers) |
| `src/telegram-client.ts` | Bot API calls, 429 retry, poller loop + offset management, RFC 5987 streamed multipart uploads (`ReadableStream.from` + `duplex: "half"`) with `FileAccessError` and per-attempt byte progress (`UploadProgressEvent`), `reply_parameters` on sends, `sendChatAction` |
| `src/rich-blocks.ts` | blocks tier: `TgBlock`/`TgRichText` types, cost model, `inlineToRichText`, `mdToBlocks`, `tailBlocks`/`chunkBlocks` @32k, `blocksToPlainText` (pure) |
| `src/md4x-mapper.ts` | `md4x` AST → `TgBlock`/`TgRichText` converter (pure) |
| `src/markdown.ts` | `richUnits` block skeleton, `chunkText` plain-rung chunking, work-log helpers (`toolArgsJson` / `extractWhy`) |
| `src/thinking.ts` | `supportedThinkingLevels(model)` — mirror of Pi’s selection logic (pure) |
| `src/bot-commands.ts` | Telegram bot menu (`setMyCommands`) — single source of truth for the bot command list (pure) |
| `src/pi-commands.ts` | session command merging, inline-query filtering, and custom command matching for the `@bot` picker (pure) |
| `src/ui-dialogs.ts` | in-flight mirrored dialogs: render, reply/number routing, first-answer-wins stamps (pure) |
| `src/compact.ts` | stoppable manual compaction for `/compact` — replays Pi’s default summarization with its own abort controller |
| `src/gpu.ts` | NVIDIA GPU temp/util/memory probe for `/status` (never throws, bounded timeout) |
| `src/sys.ts` | CPU & RAM usage sampler (`SysSampler`) for `/status` |
| `src/git.ts` | current `cwd` git branch probe for `/status` (bounded timeout) |
| `src/router.ts` | update → typed action (pure); inbound media extraction (`photo → animation → document → video → audio → voice → sticker`) |
| `src/command-args.ts` | `/tg internal …` encode/parse (pure) |
| `src/session-bridge.ts` | all phone-command logic behind `TelegramPi`; immediate prompt dispatch during `m3` (`isFinalizing` polled only for the queued ack + `onQueuedAckSent` re-raise), preflight-gap prompt queue, `/stop` queue clearing, `dispose()` lifecycle |
| `src/mirror.ts` | Pi events → one blocks draft per turn + `m1 → m2 → m3` finalization, immutable run snapshot, 1-ping notification accounting, upload heartbeat + 📤 progress draft (`reRaiseUploadDraft`), mid-steer file flushing on `finalizeChain` |
| `src/onboarding.ts` | QR rendering, token validation, pairing selector title, pairing texts (pure) |
| `src/state.ts` | per-instance state: offset, sent ids, list caches |
| `src/wiring.ts` | `makeOut` / `makeTelegramPi` adapters and `installUiProxy` (structural Pi mirrors) |

## Bot command menu

The row order of the README’s bot-commands table matches the Telegram `/`
command menu — set via `setMyCommands` on every poller start (self-healing;
single source of truth in `src/bot-commands.ts`). `/start` is handled by the
bot but deliberately not listed in the menu.

## Internal config fields

Fields in `~/.pi/agent/pi-tg.json` that manage state rather than behavior:

| Field | Default | Meaning |
|---|---|---|
| `ownerChatId` | — | owner’s chat id, persisted on first message so the bot can post right after `/reload` (restored on `/reload` only, not on process start — after a restart the bot stays silent until the owner writes) |
| `sentMessageIds` | `[]` | recent sent message ids (dedupe; capped at 500) |
| `lastOffset` | `0` | long-poll offset (survives restarts) |
| `seenUpdateIds` | `[]` | recently handled update ids (replay guard: if the offset ever regresses — crash, 409 twin — Telegram redelivers those updates and they are skipped, not re-processed; capped at 200) |
