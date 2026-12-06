import type { TgUpdate, TgMessage, TgDocument, TgVideo, TgAudio, TgVoice, TgAnimation, TgSticker } from "./telegram-client.ts";
import { blocksToPlainText } from "./rich-blocks.ts";
import type { InboundMediaItem } from "./inbound-media.ts";

/** Compact callback_data builders — every value ≤ 64 bytes (Telegram limit). */
export const CB = {
  STOP: "stop",
  UPLOAD_CANCEL: "uc",
  session: (i: number) => `s:${i}`,
  model: (i: number) => `m:${i}`,
  thinking: (i: number) => `t:${i}`,
  /** One-shot confirmations: an optional nonce ties the tap to its exact
    * question (the bridge stamps + disables it; repeat/foreign taps die). */
  kill: (yes: boolean, nonce?: string) => (yes ? "k:1" : "k:0") + (nonce ? `:${nonce}` : ""),
  clear: (doIt: boolean, nonce?: string) => (doIt ? "c:1" : "c:0") + (nonce ? `:${nonce}` : ""),
  /** Mirrored TUI dialogs: da:<dialogId>:<optionIndex> / dc:<dialogId> — always ≤ 64 bytes. */
  dialogAnswer: (d: number, i: number) => `da:${d}:${i}`,
  dialogCancel: (d: number) => `dc:${d}`,
} as const;

export type TgAction =
  | { kind: "ignore" }
  | { kind: "notAuthorized"; chatId: number; fromId: number }
  | { kind: "pair"; chatId: number; fromId: number }
  | { kind: "start"; chatId: number }
  | { kind: "help"; chatId: number }
  | { kind: "new"; chatId: number }
  | { kind: "sessions"; chatId: number }
  | { kind: "sessionActivate"; chatId: number; index: number }
  | { kind: "modelList"; chatId: number }
  | { kind: "modelSet"; chatId: number; index: number }
  | { kind: "thinkingList"; chatId: number }
  | { kind: "thinkingSet"; chatId: number; index: number }
  | { kind: "status"; chatId: number }
  | { kind: "stop"; chatId: number; draftId?: number } // draftId set for the native Stop (stopped_message_generation): the stopped draft's id
  | { kind: "uploadCancel"; chatId: number }
  | { kind: "level_mute"; chatId: number }
  | { kind: "level_minimal"; chatId: number }
  | { kind: "level_full"; chatId: number }
  | { kind: "compact"; chatId: number; instructions?: string }
  | { kind: "reload"; chatId: number }
  | { kind: "nameSet"; chatId: number; name: string }
  | { kind: "killAsk"; chatId: number }
  | { kind: "kill"; chatId: number; yes: boolean; nonce?: string }
  | { kind: "clear"; chatId: number; doIt: boolean; nonce?: string }
  | { kind: "prompt"; chatId: number; text: string }
  /** One inbound media attachment (any kind) — routed to the media collector, never command-parsed. */
  | { kind: "mediaPrompt"; chatId: number; item: InboundMediaItem }
  /** A coalesced multi-file batch (from InboundMediaCollector) → one literal prompt. */
  | { kind: "mediaBatchPrompt"; chatId: number; items: InboundMediaItem[]; caption?: string }
  | { kind: "dialogAnswer"; chatId: number; dialogId: number; index: number }
  | { kind: "dialogCancel"; chatId: number; dialogId: number }
  | { kind: "dialogText"; chatId: number; replyToMessageId: number; text: string }
  | { kind: "dialogPlain"; chatId: number; dialogId: number; text: string }
  /** Inline picker: a session command was chosen (chosen_inline_result). */
  | { kind: "cmdRun"; chatId: number; nonce: string }
  /** Inline picker: a session command was typed directly (`@bot /name args`). */
  | { kind: "cmdSend"; chatId: number; name: string; args: string }
  /** `/import <path>` built-in → switch to the JSONL session at path. */
  | { kind: "importSet"; chatId: number; path: string }
  /** A terminal-only built-in was chosen/typed — reply with the explanation. */
  | { kind: "cmdTerminal"; chatId: number; name: string }
  | { kind: "unknown"; chatId: number; text: string };

/**
 * Command text. The name starts with a letter/digit/underscore and may
 * continue with letters, digits, underscores, HYPHENS and colons — skill
 * names are directory names (requesting-code-review), built-ins use
 * hyphens (scoped-models), and colon names cover skills (skill:name) and
 * extension sub-commands (tg:pair). The first character is restricted so
 * `-foo`/`:bar` can never be a command name.
 */
const CMD_RE = /^\/([a-zA-Z0-9_][a-zA-Z0-9_:.-]*)(?:@[a-zA-Z0-9_]+)?\s*(.*)$/;
/**
 * `@<botusername> /cmd args` → `/cmd args`. The ⌨️ entry button (switch_
 * inline_query_current_chat) inserts the bot's username into the input field,
 * so text the user sends from inline mode arrives with the prefix — the
 * `^/`-anchored command regex must not see it as plain text.
 */
function stripBotMention(text: string, botUsername: string | undefined): string {
  if (!botUsername) return text;
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`^@${escaped}\\s+`, "i"), "");
}

/**
 * Pure: one Telegram update + pairing state → one typed action.
 * - unpaired: only /start gets through (auto-pairs the first account)
 * - paired: only ownerId; bots, edits, non-text → ignore
 * - unknown command names and stale buttons → ignore/unknown (never crash)
 */
export function route(
  update: TgUpdate,
  ownerId: number | undefined,
  opts?: {
    isDialogMessage?: (messageId: number) => boolean;
    /** Plain-message fallback: returns a dialog id when `text` is a valid plain answer for a pending text-answer dialog (numbered select / input / editor). */
    plainAnswer?: (text: string) => number | undefined;
    /**
     * Session-command fallback (inline picker): consulted for command names
     * the TG switch doesn't know, before falling to `unknown`. Returns the
     * mapped action (modelList/cmdSend/cmdTerminal/importSet/nameSet/…)
     * or undefined (→ unknown). Existing TG commands never reach it.
     */
    sessionCommand?: (name: string, rest: string, chatId: number) => TgAction | undefined;
    /**
     * The bot's own username (getMe). Text starting with `@<username>` +
     * whitespace — exactly what the ⌨️ inline entry button inserts into the
     * input field — has the prefix stripped so it routes as a command.
     */
    botUsername?: string;
    /**
     * The owner's learned chat id — chosen_inline_result carries NO chat_id
     * (Bot API fact), so the cmdRun it produces can only be answered there.
     * Undefined → chosen_inline_result is ignored (the command does not run).
     */
    ownerChatId?: number;
  },
): TgAction {
  // The rich draft's native Stop button (Bot API 10.2). Reuses the existing
  // `stop` action: the bridge aborts the turn and mirrors a ⏹️ message.
  const stopped = update.stopped_message_generation;
  if (stopped) {
    const draftId = Number(stopped.draft_id); // arrives as a string (spike 2026-08-31)
    return { kind: "stop", chatId: stopped.chat.id, ...(draftId > 0 ? { draftId } : {}) };
  }

  // Inline picker Flow A: the user tapped an inline-query result — Telegram
  // auto-sent the card and now asks the bot to execute the command. Owner
  // only; chat comes from the learned ownerChatId (the update has none).
  const chosen = update.chosen_inline_result;
  if (chosen) {
    if (ownerId === undefined || chosen.from.id !== ownerId) return { kind: "ignore" };
    const chatId = opts?.ownerChatId;
    if (chatId === undefined) return { kind: "ignore" };
    const m = /^c([a-z0-9]{1,32})$/.exec(chosen.result_id);
    if (!m) return { kind: "ignore" };
    return { kind: "cmdRun", chatId, nonce: m[1] };
  }

  const cb = update.callback_query;
  if (cb) {
    const chatId = cb.message?.chat.id ?? -1;
    if (ownerId === undefined || cb.from.id !== ownerId) {
      return { kind: "notAuthorized", chatId, fromId: cb.from.id };
    }
    const d = cb.data ?? "";
    if (d === CB.STOP) return { kind: "stop", chatId };
    if (d === CB.UPLOAD_CANCEL) return { kind: "uploadCancel", chatId };
    if (d.startsWith("s:")) return { kind: "sessionActivate", chatId, index: Number(d.slice(2)) };
    if (d.startsWith("m:")) return { kind: "modelSet", chatId, index: Number(d.slice(2)) };
    if (d.startsWith("t:")) return { kind: "thinkingSet", chatId, index: Number(d.slice(2)) };
    const killM = /^k:([01])(?::(\w+))?$/.exec(d);
    if (killM) return { kind: "kill", chatId, yes: killM[1] === "1", ...(killM[2] ? { nonce: killM[2] } : {}) };
    const clearM = /^c:([01])(?::(\w+))?$/.exec(d);
    if (clearM) return { kind: "clear", chatId, doIt: clearM[1] === "1", ...(clearM[2] ? { nonce: clearM[2] } : {}) };
    if (d.startsWith("da:")) {
      const [ds, is] = d.slice(3).split(":");
      const dialogId = Number(ds);
      const index = Number(is);
      if (Number.isInteger(dialogId) && dialogId > 0 && Number.isInteger(index) && index >= 0)
        return { kind: "dialogAnswer", chatId, dialogId, index };
      return { kind: "ignore" };
    }
    if (d.startsWith("dc:")) {
      const dialogId = Number(d.slice(3));
      if (Number.isInteger(dialogId) && dialogId > 0) return { kind: "dialogCancel", chatId, dialogId };
      return { kind: "ignore" };
    }
    return { kind: "ignore" };
  }

  const msg = update.message;
  if (!msg) return { kind: "ignore" }; // edited_message, etc.
  if (msg.from?.is_bot) return { kind: "ignore" };
  // Inbound media (photo / document / video / audio / voice / animation / sticker):
  // a media item is a MEDIA prompt — its caption is a LITERAL prompt, never
  // routed through / command parsing, isDialogMessage/plainAnswer, or the
  // unpaired pair path beyond the /start check. The largest PhotoSize wins.
  const item = extractMediaItem(msg);
  if (item) {
    const chatId = msg.chat.id;
    const fromId = msg.from?.id ?? -1;
    if (ownerId === undefined) {
      const t = msg.caption?.trim();
      if (t === "/start" || t?.startsWith("/start@")) return { kind: "pair", chatId, fromId };
      return { kind: "notAuthorized", chatId, fromId };
    }
    if (fromId !== ownerId) return { kind: "notAuthorized", chatId, fromId };
    return { kind: "mediaPrompt", chatId, item };
  }
  // R9 (live 2026-10-08): an incoming rich message (e.g. forwarded) carries
  // `rich_message` blocks and NO `text` — project to plain text so it routes
  // like text instead of being silently ignored. `text` wins if both present.
  const rawText = msg.text ?? (msg.rich_message ? blocksToPlainText(msg.rich_message.blocks) : undefined);
  if (!rawText) return { kind: "ignore" }; // non-text, empty
  const chatId = msg.chat.id;
  const fromId = msg.from?.id ?? -1;

  if (ownerId === undefined) {
    const t = rawText.trim();
    if (t === "/start" || t.startsWith("/start@")) return { kind: "pair", chatId, fromId };
    return { kind: "notAuthorized", chatId, fromId };
  }
  if (fromId !== ownerId) return { kind: "notAuthorized", chatId, fromId };

  const text = stripBotMention(rawText.trim(), opts?.botUsername);
  // A reply to a pending dialog message is the dialog's text answer — even when
  // it looks like a command (the owner is answering, not commanding).
  const replyTo = msg.reply_to_message?.message_id;
  if (replyTo !== undefined && opts?.isDialogMessage?.(replyTo))
    return { kind: "dialogText", chatId, replyToMessageId: replyTo, text };
  // Plain-message fallback (no reply-to): a plain message while a text-answer
  // dialog is active answers that dialog — the owner may have skipped the
  // reply gesture or replied to the pause segment above the dialog
  // (live bug, 2026-09-27).
  const plainDlg = opts?.plainAnswer?.(text);
  if (plainDlg !== undefined) return { kind: "dialogPlain", chatId, dialogId: plainDlg, text };
  const cmd = CMD_RE.exec(text);
  if (cmd) {
    const rest = cmd[2].trim();
    switch (cmd[1]) {
      case "start": return { kind: "start", chatId };
      case "help": return { kind: "help", chatId };
      case "new": return { kind: "new", chatId };
      case "sessions": return { kind: "sessions", chatId };
      case "models": return { kind: "modelList", chatId };
      case "thinking": return { kind: "thinkingList", chatId };
      case "status": return { kind: "status", chatId };
      case "stop": return { kind: "stop", chatId };
      case "level_mute": return { kind: "level_mute", chatId };
      case "level_minimal": return { kind: "level_minimal", chatId };
      case "level_full": return { kind: "level_full", chatId };
      case "compact": return { kind: "compact", chatId, ...(rest ? { instructions: rest } : {}) };
      case "reload": return { kind: "reload", chatId };
      case "name": return { kind: "nameSet", chatId, name: rest };
      case "kill": return { kind: "killAsk", chatId };
      default:
        // Inline picker: a name from the live session-command table (built-in
        // mapped onto a TG action, resource → cmdSend, terminal-only →
        // cmdTerminal). Not in the table → the old unknown behavior.
        return opts?.sessionCommand?.(cmd[1], rest, chatId) ?? { kind: "unknown", chatId, text };
    }
  }
  return { kind: "prompt", chatId, text };
}

/**
 * Extract the single inbound media item from a message, if any. Field
 * priority: photo → animation → document → video → audio → voice → sticker.
 * Telegram sends BOTH `animation` and `document` on GIFs — the order above
 * guarantees exactly ONE item per message (the more specific `animation`
 * wins). The caption is trimmed; whitespace-only captions are omitted.
 */
function extractMediaItem(msg: TgMessage): InboundMediaItem | undefined {
  const caption = msg.caption?.trim();
  const base = {
    messageId: msg.message_id,
    ...(msg.media_group_id !== undefined ? { mediaGroupId: msg.media_group_id } : {}),
    ...(caption ? { caption } : {}),
  };
  if (msg.photo && msg.photo.length > 0) {
    // the largest PhotoSize is the highest resolution (Telegram lists small → large)
    const largest = msg.photo.reduce((best, p) =>
      p.width * p.height > best.width * best.height ? p : best,
    );
    return { ...base, fileId: largest.file_id, mediaKind: "photo" };
  }
  const fromNamed = (m: TgDocument | TgVideo | TgAudio | TgAnimation): Omit<InboundMediaItem, "mediaKind"> => ({
    ...base,
    fileId: m.file_id,
    ...(m.file_name !== undefined ? { filename: m.file_name } : {}),
    ...(m.mime_type !== undefined ? { mimeType: m.mime_type } : {}),
    ...(m.file_size !== undefined ? { fileSize: m.file_size } : {}),
  });
  if (msg.animation) return { ...fromNamed(msg.animation), mediaKind: "animation" };
  if (msg.document) return { ...fromNamed(msg.document), mediaKind: "document" };
  if (msg.video) return { ...fromNamed(msg.video), mediaKind: "video" };
  if (msg.audio) return { ...fromNamed(msg.audio), mediaKind: "audio" };
  if (msg.voice) {
    const v: TgVoice = msg.voice;
    return {
      ...base,
      fileId: v.file_id,
      ...(v.mime_type !== undefined ? { mimeType: v.mime_type } : {}),
      ...(v.file_size !== undefined ? { fileSize: v.file_size } : {}),
      mediaKind: "voice",
    };
  }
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
  return undefined;
}
