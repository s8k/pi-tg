<p align="center">
  <a href="https://github.com/earendil-works/pi"><img alt="Pi" src="docs/images/pi_logo.svg" width="90" align="middle"></a>
  &nbsp;
  <b>+</b>
  &nbsp;
  <a href="https://github.com/DrKLO/Telegram"><img alt="Telegram" src="docs/images/tg_logo.svg" width="94" align="middle"></a>
</p>

<h1 align="center">
  <b>Pi-Tg</b>
</h1>

<p align="center">
  <em>A fast, lightweight, full-featured Telegram extension for Pi Coding Agent</em>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@s8k/pi-tg"><img src="https://img.shields.io/npm/v/@s8k/pi-tg" alt="npm version" /></a>
  <a href="https://github.com/s8k/pi-tg/releases/latest"><img src="https://img.shields.io/github/v/release/s8k/pi-tg" alt="release" /></a>
  <a href="https://github.com/s8k/pi-tg/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@s8k/pi-tg" alt="license" /></a>
</p>

<p align="center">
  <a href="https://github.com/user-attachments/assets/c1478d38-dba6-4c19-a6d1-f7e1947d8186">
    <img src="docs/images/Pi_Coding_Agent-Telegram_Desktop-Telegram_Phone.webp" alt="Demo: Pi Coding Agent &amp; Telegram (Desktop) &amp; Telegram (Phone)" />
  </a>
</p>

Drive your local **Pi Coding Agent** session from your phone — no cloud relay, your code never leaves your machine:

- **Live streaming answers** — rich formatting (tables, collapsible code blocks, tool progress) and a native **Stop** button
- **Images & files both ways** — send photos, documents, or multi-file albums to Pi; receive screenshots, reports, and archives back
- **Session & model control** — switch sessions, models, thinking levels, output verbosity, or compact context remotely
- **Run any Pi command** — searchable picker for skills, prompt templates, MCP, and extensions
- **Terminal dialogs on your phone** — answer confirms, selectors, and text prompts right from the chat

<p align="center">
  <img alt="Pi-Tg architecture: Pi Coding Agent and Pi-Tg run locally on your machine and connect directly via outbound HTTPS long polling to your Telegram Bot and devices — no open ports, no cloud relay" src="docs/images/architecture.svg" />
</p>

## Quick Start

Requires **Node ≥ 22.19** and **Pi ≥ 0.84**.

1. **Create a Telegram bot** *(one-time)*
   - Open **@BotFather** in Telegram → send `/newbot` → pick a name and a username ending in `bot`.
   - Copy the **API Token** (`123456789:AAHr2jn7PgBw…`) — treat it like a password.
   - *(Optional, recommended)* While in **@BotFather**, enable **Inline mode** to unlock the [Pi commands picker](#running-other-pi-commands): `/mybots` → select your bot → *Bot Settings* → *Inline mode* → *Turn On*.

2. **Install the extension**
   ```bash
   pi install npm:@s8k/pi-tg
   ```
   Start `pi` — the extension loads automatically.

   <details>
   <summary>Install from the source instead</summary>

   ```bash
   git clone https://github.com/s8k/pi-tg.git
   cd pi-tg && npm install
   pi -e /path/to/pi-tg/index.ts
   ```

   </details>

3. **Connect & pair**
   - In the Pi terminal, save your Telegram bot API Token: `/tg:config 123456789:AAHr2jn7PgBw…`
   - Open the pairing screen: `/tg:pair`
   - Scan the QR code (or open the link) on your phone and press **Start** (`/start`) in Telegram → ✅ paired. From now on, only your Telegram account is served.

<p align="center">
  <a href="https://github.com/user-attachments/assets/52930e84-aee0-40e0-b69e-c5d8e9eb051e">
    <img src="docs/images/Pairing_Pi_Coding_Agent_To_Telegram.webp" alt="Pairing Pi Coding Agent with Telegram" />
  </a>
</p>

## Features & Guide

### Chatting, Live Drafts & Output Levels

- **Phone + terminal together:** `pi-tg` runs inside your live Pi terminal session. Keep the terminal open while driving from Telegram; close Pi and the bot goes silent.
- **Streaming responses:** Send any text message as a prompt. While the agent works, one **live draft** streams the answer with native tables, code blocks, tool status lines, and a **Stop** button to abort the turn.
- **Output levels:** Choose how much Pi sends to Telegram at any time:
  - `/level_full` *(default)* — tool progress + final answer
  - `/level_minimal` — visible text only (no tool calls or thinking)
  - `/level_mute` — no agent output (bot commands still work)

### Sending & Receiving Images and Files

- **Sending media to Pi:** Send a photo, document (`.pdf`, `.xlsx`, `.docx`, `.json`, `.md`, code, archives, …), video, audio, voice message, or GIF (with or without a caption), or a sticker. Captions are used verbatim as your prompt and are never parsed as `/` commands.
  - **Multi-file uploads:** Send an album — even more than 10 files at once — and `pi-tg` automatically groups them into a single prompt.
  - **Original vs. compressed images:** Standard Telegram photos are re-encoded as lossy JPEGs — send an image as a file/document (*"Send without compression"*) when Pi needs the exact original bytes. Photos, raster-image documents (`JPEG`/`PNG`/`GIF`/`WebP`), and static WebP stickers are passed directly to vision models as well as saved locally for Pi's file tools; animated (`.tgs`) and video (`.webm`) stickers arrive as regular files.
  - **Size limit:** The Telegram Bot API caps bot downloads at **20 MB** per file — larger files are skipped with a `⚠️` warning without blocking the rest of your upload.
- **Receiving files from Pi:** Ask Pi to send you screenshots, generated images, archives, or reports — it sends local files back to your chat as unmodified Telegram **documents** (up to **50 MB** per file — the standard Telegram Bot API upload limit, adjustable via `maxFileBytes`; active whenever paired and not in `mute` mode).

<p align="center">
  <a href="https://github.com/user-attachments/assets/da355a61-7e6a-4c93-894f-33c3536397d5">
    <img src="docs/images/Pi-Tg_Sending_And_Receiving_Images_And_Files.webp" alt="Sending & Receiving Images and Files" />
  </a>
</p>

### Running Other Pi Commands

Run any command in your active session — Pi built-ins, extension commands, prompt templates, and skills — without typing it by hand:

1. Open `/help` and tap **⌨️ Other Pi commands** (or type `@your_bot /` in the chat input).
2. Type to filter the searchable list (tagged `[ext]`, `[tpl]`, `[skill]`) and tap a command to run it immediately.
3. **Passing arguments:** keep typing after the command name (e.g. `/mcp login acme`) and tap the entry.

> **Note:** Requires **Inline mode** enabled once in `@BotFather` (`/mybots` → *Bot Settings* → *Inline mode* → *Turn On*). If you skip it, nothing breaks — the `⌨️` button simply stays hidden on `/help` and all other `pi-tg` features work normally. Terminal-only UI commands (`/tree`, `/login`, …) stay in the terminal and explain why if triggered from Telegram.

### Answering Terminal Prompts on Your Phone

When Pi or another extension asks you something in the terminal, the prompt is mirrored to your Telegram chat at the same time:

- **Selections & confirmations** → inline buttons (plus **✖ Cancel**); lists with more than 20 options become a numbered list you can answer by sending a number.
- **Text inputs** → reply to the message (or simply send a plain message) with your answer.
- **First answer wins:** tap on your phone and the terminal dialog closes automatically; answer on your keyboard and the Telegram message updates to show it was answered in the terminal.

*(Set `"mirrorDialogs": false` in config to disable mirroring; `/level_mute` also suppresses mirrored dialogs.)*

## Commands

### In Telegram

| Command | Action |
|---|---|
| free text | Send a prompt |
| `/start` | Pair the bot; shows a status summary + command list |
| `/status` | Session, dir, git branch, model, thinking, context usage, session tokens & cost (paid models), message count, busy state, GPU temp/util/memory (NVIDIA, if available), CPU & RAM |
| `/stop` | Stop the current turn |
| `/new` | New session (confirm; the old one stays in the list) |
| `/sessions` | List recent sessions (≤ 20) with buttons; tap one to switch (confirm if `askClearOnSwitch`) |
| `/name <text>` | Rename the session |
| `/models` | Model list (current marked) with buttons |
| `/thinking` | Available thinking levels (off → high) with buttons |
| `/level_mute` | Output level: mute — no agent output (commands still work) |
| `/level_minimal` | Output level: minimal — visible text only (no tools, no thinking) |
| `/level_full` | Output level: full — tool log + final answer (default) |
| `/compact` | Compact context (stoppable via Stop; result reported when done) |
| `/reload` | Hot-reload extensions, skills, prompts, themes, context files (idle only; ✔️ stamp + card = success) |
| `/kill` | Confirm → graceful TUI shutdown |
| `/help` | Bot command list + ⌨️ button to browse, search, and run other Pi commands |

### In the Pi Terminal

| Command | Action |
|---|---|
| `/tg:config <bot_token>` | Save bot token and restart poller |
| `/tg:pair` | Show the pairing screen (instructions + link + QR; `Esc`/Cancel to dismiss, auto-closes on pair) |
| `/tg:unpair` | Unpair the phone (the bot ignores messages until a new `/start`) |

All three appear in Pi's `/` completion list (type `/tg` and press `Tab`).

## Configuration

Config file: `~/.pi/agent/pi-tg.json` (created automatically on first `/tg:config`).  
Environment variable `PI_TELEGRAM_BOT_TOKEN` overrides the stored token.

| Field | Default | Meaning |
|---|---|---|
| `botToken` | — | Bot API Token (stored base64-encoded) |
| `ownerId` | — | Telegram user ID allowed to drive the bot |
| `level` | `"full"` | Agent output level: `mute` / `minimal` / `full` (settable from Telegram) |
| `mirrorDialogs` | `true` | Mirror terminal prompts/dialogs to the Telegram chat |
| `askClearOnSwitch` | `true` | Ask to clear Telegram chat messages when switching sessions |
| `maxFileBytes` | `52428800` (50 MB) | Max outbound file size per attachment (1 MB–2000 MB) |
| `codeFoldLines` | `25` | Collapse code blocks longer than N lines into `<details>` (5–500) |
| `maxSessionList` | `20` | Max sessions shown in `/sessions` (5–50) |
| `streamEditMs` | `1500` | Minimum interval (ms) between live-draft updates |
| `draftHeartbeatMs` | `17000` | Live-draft keepalive interval in ms (5000–25000) |
| `errorSettleMs` | `5000` | Grace window (ms) before posting an error-ended turn's log |

## Security

- **Owner-only:** every update from any other user gets a “not authorized” reply and is dropped.
- **Local only:** the bot talks to *your* machine via long polling — no server, no webhook.
- The token lives only in your local config file (or `PI_TELEGRAM_BOT_TOKEN`).
- `/kill` requires an explicit confirm tap.

## Troubleshooting & Known Limitations

- **Bot not responding** — `pi-tg` runs inside the Pi terminal: if Pi is closed, polling stops. Reopen Pi and the bot resumes.
- **Bot is silent right after restarting Pi** — expected; send any message in Telegram and it starts replying again.
- **Wrong user paired / “not authorized”** — run `/tg:unpair` in the Pi terminal, then `/tg:pair` and `/start` again.
- **Telegram rate limits** — handled automatically (429 backoff and retry).
- **Known limitations:**
  - Single owner in a private chat only (no group chats).
  - **Inbound files (Telegram → Pi):** photos, documents, video, audio, voice, GIFs, and stickers up to **20 MB** per file (Telegram Bot API download limit; larger files are skipped with a `⚠️` warning). Other unsupported media types are ignored.
  - **Outbound files (Pi → Telegram):** up to **50 MB** per file by default (Telegram Bot API upload limit; adjustable via `maxFileBytes`).

## Development

Architecture, protocol internals, module boundaries, internal state fields, and test commands are documented in [docs/development.md](docs/development.md).
