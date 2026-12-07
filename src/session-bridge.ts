import type { TgAction } from "./router.ts";
import { CB } from "./router.ts";
import type { OutputLevel, TelegramConfig } from "./config.ts";
import type { TelegramState, SessionListItem } from "./state.ts";
import type { PiModel, PiThinkingLevel } from "./thinking.ts";
import { supportedThinkingLevels } from "./thinking.ts";
import { pairWelcomeBlocks, notAuthorizedBlocks } from "./onboarding.ts";
import { escapeHtml } from "./markdown.ts";
import { mdToBlocks, type TgBlock, type TgRichText } from "./rich-blocks.ts";
import { formatGpuLines, type GpuStats } from "./gpu.ts";
import { formatSysLine, type SysStats } from "./sys.ts";
import { COMPACT_CANCELLED_MSG } from "./compact.ts";
import { AUTO_COMPACT_STATUS, AUTO_COMPACT_DONE_TEXT, fmtTokens, fmtUsd } from "./mirror.ts";
import { mergeCommands, dispatchFor, actionForDecision, PICKER_BUTTON } from "./pi-commands.ts";
import { debugLog } from "./debug-log.ts";
import { BOT_COMMANDS } from "./bot-commands.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { OutFile, SavedAttachment, UploadProgressEvent } from "./files.ts";
import type { InboundMediaItem } from "./inbound-media.ts";

/** An image part of a user prompt (text + images sent together to Pi). */
export interface PiImageInput {
  type: "image";
  data: string; // base64
  mimeType: string;
}

/**
 * The running pi-tg version (package.json next to this module), for the
 * /help header stamp: after `npm update` + `/reload` the stamp shows the
 * NEW version only if the reload actually re-imported the extension code —
 * it is the user-visible proof of which generation is live.
 */
export const PI_TG_VERSION: string | undefined = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined; // versionless install — the header simply omits the stamp
  }
})();

export interface PiModelInfo {
  model: PiModel;
  thinkingLevel?: PiThinkingLevel;
}

export interface PiContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface PiSessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: number; // epoch ms (converted from pi’s Date by the adapter)
  modified: number; // epoch ms
  messageCount: number;
  firstMessage: string;
}

/** Structural view of the pi extension context — implemented by index.ts only. */
export interface TelegramPi {
  cwd: string;
  isIdle(): boolean;
  abort(): void;
  /**
   * Send a user prompt to pi. `opts.images` rides along as image parts
   * (content array); `opts.expandPromptTemplates: false` forces a LITERAL
   * prompt (never expanded as a command/template) — required for captions
   * and attachment-line prompts, which may start with `/`. Omitted →
   * templates expand (plain text prompts).
   */
  sendPrompt(text: string, deliverAs: "now" | "steer", opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean }): void;
  newSession(): void; // triggers instance replacement
  switchSession(path: string): void; // triggers instance replacement
  waitForIdle(): Promise<void>;
  compact(onDone: (ok: boolean, detail?: string) => void, instructions?: string): void; // instructions → pi's customInstructions (inline picker /compact <text>)
  /**
   * Hot-reload pi's extensions/skills/prompts/themes/context files (pi's
   * ctx.reload()). Fire-and-forget: pi replaces the extension runtime, so this
   * call is terminal — onDone(true) means the reload resolved; the old
   * instance stamps its ack with ✔️ (the confirmation — the replacement posts
   * nothing); onDone(false, detail) means the old instance is still alive and
   * must tell the user what failed.
   */
  reload(onDone: (ok: boolean, detail?: string) => void): void;
  getSessionName(): string | undefined;
  setSessionName(name: string): void;
  currentModel(): PiModel | undefined;
  currentThinking(): PiThinkingLevel | undefined;
  scopedModels(): PiModelInfo[]; // [] = unscoped
  allModels(): PiModel[];
  setModel(modelId: string): Promise<boolean>; // pi.setModel is async and takes a Model object
  setThinkingLevel(level: PiThinkingLevel): void;
  contextUsage(): PiContextUsage | undefined;
  messageCount(): number;
  /** The session's cumulative usage (tokens over assistant messages; cost over all cost-bearing branch entries). */
  sessionUsage(): { input: number; output: number; cost: number };
  listSessions(): Promise<PiSessionInfo[]>;
  currentSessionPath(): string;
  notifyUi(text: string, level?: "info" | "warning" | "error"): void;
  /**
   * Close the pairing modal once pairing completes. No-op in non-TUI modes
   * (where /tg:pair fell back to a plain notify) or when no modal is open.
   */
  closeQr(): void;
  shutdown(): void;
  /** Live resource commands (pi.getCommands) — inline command picker. */
  getCommands(): { name: string; description: string; source: "extension" | "prompt" | "skill" }[];
  /** Run a session command by name (idle only — the bridge checks first). */
  runCommand(name: string, args: string): void;
}

/**
 * Structural view of the dialog host (src/ui-dialogs.ts) — keeps the bridge
 * pi-free & testable. Absent when mirrorDialogs is off.
 */
export interface DialogsPort {
  /** Telegram side answered a pending dialog. false = stale (already answered / unknown id). */
  tgAnswer(dialogId: number, input: { kind: "option"; index: number } | { kind: "text"; text: string } | { kind: "cancel" }): boolean;
  /** The dialog id for a pending dialog's Telegram message (reply routing), or undefined. */
  dialogIdForMessage(messageId: number): number | undefined;
}

/** Telegram send primitives (implemented by index.ts over TelegramClient). */
export interface Out {
  send(
    chatId: number,
    text: string,
    opts?: { parseMode?: "HTML" | null; replyToId?: number; replyMarkup?: unknown; disableNotification?: boolean }
  ): Promise<number | undefined>;
  edit(
    chatId: number,
    messageId: number,
    text: string,
    opts?: { parseMode?: "HTML" | null; replyMarkup?: unknown }
  ): Promise<boolean>; // false = text unchanged (not an error)
  delete(chatId: number, messageId: number): Promise<void>; // idempotent
  /** Blocks-tier rich message (Bot API 10.2+); records the sent id; returns it. `disableNotification` suppresses the notification sound (persistent sends only — drafts cannot). */
  sendRich(
    chatId: number,
    blocks: TgBlock[],
    opts?: { disableNotification?: boolean; replyToId?: number; replyMarkup?: unknown }
  ): Promise<number | undefined>;
  /** Edits a rich message in place (editMessageText's rich_message parameter). false = unchanged (not an error). Omitting replyMarkup REMOVES the existing keyboard (stamps use this to disable dialog buttons). */
  editRich(chatId: number, messageId: number, blocks: TgBlock[], opts?: { replyMarkup?: unknown }): Promise<boolean>;
  /** Ephemeral draft (blocks-tier; `thinking` blocks are allowed here — never in persistent sends). The same draftId refreshes in place. keepOnStop keeps the draft when Stop is pressed. */
  sendDraft(chatId: number, draftId: number, blocks: TgBlock[], canStop?: boolean, keepOnStop?: boolean): Promise<boolean>;
  /**
   * Outbound attachments — ONE batch (1 file → sendDocument; 2..10 →
   * sendMediaGroup). Records the sent message_ids in state and persists
   * once (per batch call); returns the ids in send order. The mirror owns
   * the batching/exclusion — this is transport, not policy. When maxFileBytes
   * is provided the transport re-checks the cap per attempt (a file that grew
   * past it since preflight throws FileAccessError — never streams it).
   */
  sendFileBatch(chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean; maxFileBytes?: number; replyToId?: number; onProgress?: (ev: UploadProgressEvent) => void; signal?: AbortSignal }): Promise<number[]>;
  /** Short-lived chat-action heartbeat ("upload_document") — a no-op when unsupported. */
  sendChatAction?(chatId: number, action: "upload_document"): Promise<boolean>;
}

export interface BridgeDeps {
  pi: TelegramPi;
  out: Out;
  state: TelegramState;
  cfg: TelegramConfig;
  botUsername: string | undefined;
  persist: () => Promise<void>; // save cfg (offset/sentIds/pendingAction/ownerId)
  sleep: (ms: number) => Promise<void>;
  /** GPU probe for /status; bounded by its own short timeout; undefined = unavailable. */
  probeGpu: () => Promise<GpuStats[] | undefined>;
  probeSys: () => SysStats | null;
  /** The session cwd's git branch (`` when undetermined → line omitted). */
  probeBranch: (cwd: string) => Promise<string | undefined>;
  /**
   * T6 early draft: called synchronously when the owner's prompt is
   * dispatched, BEFORE pi's agent_start — the run's draft (spinner) appears
   * immediately. index.ts wires it to the current mirror; optional (tests
   * that don't exercise the early draft leave it unset).
   */
  onPromptAccepted?: () => void;
  /**
   * Inbound media download (ANY kind): pre-checks the 20 MB getFile cap,
   * resolves the file_id via getFile + downloadFile, and persists the bytes
   * (src/files.ts saveInboundAttachment). index.ts wires it to the Telegram
   * client. Optional — a batch with no downloader reports a ⚠️ message.
   */
  downloadAttachment?(item: InboundMediaItem, chatId: number): Promise<SavedAttachment>;
  /**
   * The user pressed the native Stop on the RUN'S draft (stopped_message_
   * generation's draft_id): the mirror arms its can_stop=false reset packet
   * so the next send to the (suppressed) draft id renders again. index.ts
   * wires it to the current mirror; optional (tests leave it unset).
   */
  onDraftStopped?: (draftId: number) => void;
  /**
   * The bridge aborted the run while its preflight was still in flight (before
   * pi's agent_start): index.ts wires it to the current mirror — the mirror
   * retires the T6 early draft (heartbeat + settlement promise) so no spinner
   * leaks and waitForIdle/stampAfterIdle resolve. Called regardless of
   * whether the stop came from the native button (which also fires
   * onDraftStopped) — the early draft is over either way. Optional (tests
   * leave it unset).
   */
  onPreflightAbort?: () => void;
  /** Dialog mirroring host (absent when mirrorDialogs is off or tests don't exercise it). */
  dialogs?: DialogsPort;
  /**
   * True while the previous run's finalize (m1→m2→m3) is in flight. Polled in
   * submitOrQueuePrompt's idle branch: an idle "now" dispatch during m3 goes
   * out immediately (pi is idle — the run starts at once; the mirror's
   * finalizeChain is what serializes the Telegram output) BUT still acks with
   * ⚡️ Message queued and fires onQueuedAckSent — the plain ack send dismissed
   * the ephemeral upload progress draft. Wired by index.ts to the current
   * mirror; absent in tests that don't exercise it.
   */
  isFinalizing?: () => boolean;
  /**
   * Called immediately after a plain control send (⚡️ Message queued, the
   * idle /stop notice, ⏹️ Stopping…, the B6 rejection) that could have
   * dismissed an active ephemeral upload progress draft in Telegram — the
   * mirror re-raises it below the control message. Wired by index.ts to
   * currentMirror.reRaiseUploadDraft(); a no-op when no upload is active.
   */
  onQueuedAckSent?: () => void;
  /**
   * Cancel an in-flight m3 file upload (inline ⏹ Cancel button or /stop while
   * Pi is idle). Returns true if an active upload was aborted, false otherwise.
   */
  onCancelUpload?: () => boolean;
}

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

/** The status card's always-on level suffix (and the ack emoji scale). */
const LEVEL_BADGES: Record<OutputLevel, string> = {
  mute: "🔇 mute",
  minimal: "🔉 minimal",
  full: "🔊 full",
};

const helpPara = (text: TgRichText): TgBlock => ({ type: "paragraph", text });

/**
 * The /help card as rich blocks — each line a paragraph, the command names
 * bold entities. SINGLE SOURCE OF TRUTH: the command lines are a verbatim
 * projection of the bot menu (BOT_COMMANDS) — same commands, order and
 * descriptions — so the menu and the card can never drift (the /help entry
 * included: its menu description carries the picker-button line).
 */
/**
 * Footer of the /help card when the bot has NO inline mode (getMe says so):
 * the ⌨️ picker button is omitted and this line explains the lost feature
 * and where to turn it back on.
 */
export const INLINE_MODE_OFF_FOOTER: TgBlock = {
  type: "paragraph",
  text: "⚠️ Inline mode is disabled — the session commands picker (in /help) is unavailable. Enable it: @BotFather → /mybots → Bot Settings → API Services → Inline mode.",
};

/**
 * The TUI-side twin of the footer — deliberately EVENT-DRIVEN (2026-10-11):
 * fired only at pairing completion and by /tg:config, never on startup or
 * /reload (the /help footer is the standing signal). One constant so the
 * two events can't drift.
 */
export const INLINE_MODE_OFF_WARNING =
  "pi-tg: INLINE MODE IS DISABLED for this bot — the session commands picker (in /help) will be unavailable. Enable it: @BotFather → /mybots → Bot Settings → API Services → Inline mode. Restart Pi or /reload afterwards.";

/**
 * `inlineModeEnabled: false` appends INLINE_MODE_OFF_FOOTER (the caller also
 * omits the ⌨️ picker button — the button and the footer move together).
 */
export function helpBlocks(opts?: { inlineModeEnabled?: boolean }): TgBlock[] {
  const cmd = (c: string, desc: string): TgBlock => helpPara([{ type: "bold", text: c }, ` — ${desc}`]);
  const parts: TgBlock[] = [
    helpPara([
      { type: "bold", text: "pi-tg" },
      `${PI_TG_VERSION ? ` v${PI_TG_VERSION}` : ""} — drive this Pi session from Telegram`,
    ]),
  ];
  for (const { command, description } of BOT_COMMANDS) parts.push(cmd(`/${command}`, description));
  if (opts?.inlineModeEnabled === false) {
    parts.push({ type: "divider" }); // separate the command list from the warning
    parts.push(INLINE_MODE_OFF_FOOTER);
  }
  return parts;
}

// ── compact draft (Telegram Bot API 10.2 rich message drafts) ──
// The in-progress state of /compact is an EPHEMERAL draft — it never touches
// the message history and is replaced by the stamped persistent result (the
// send itself also clears the draft, so no explicit delete is needed).
// Draft ids live in their own namespace: the mirror uses 1.., compact starts
// at 1_000_000.
const COMPACT_DRAFT_ID_BASE = 1_000_000;
export const COMPACT_DRAFT: TgBlock[] = [{ type: "thinking", text: "🗜 Compacting context…" }];
/** Lane-1 auto-compact draft content: the C1 status, wrapped in the ephemeral thinking block. */
const AUTO_COMPACT_DRAFT: TgBlock[] = [{ type: "thinking", text: AUTO_COMPACT_STATUS }];

/** The in-progress state of a TG-initiated /compact (see case "compact"). */
interface CompactState {
  chatId: number;
  /** 0 until the draft send succeeds (then it is heartbeat-kept alive). */
  draftId: number;
  /** Set by the Stop button — the session_before_compact hook bails on it. */
  stopRequested: boolean;
  /** Aborted by the Stop button — the hook's summarization LLM call watches it. */
  controller: AbortController;
}

export class SessionBridge {
  private deps: BridgeDeps;
  /**
   * One-shot confirmation questions (clear/kill): nonce → the question's
   * message id + blocks. A tap stamps the question IN PLACE (the edit removes
   * the keyboard — a Bot API fact, live-verified), so the buttons die with it
   * and repeat/foreign taps (same batch, old question) are silently ignored.
   */
  private oneShotSeq = 0;
  private oneShot = new Map<string, { chatId: number; messageId: number; blocks: TgBlock[] }>();
  /**
   * Inline-picker nonce table: nonce → the chosen command's NAME. The nonce
   * is minted by index.ts in the answerInlineQuery results (result_id
   * "c<nonce>") and looked up on cmdRun (chosen_inline_result tap). Only the
   * name is stored: the LIVE session table decides behavior at dispatch
   * time (a command removed before the tap gets the unknown-command reply).
   * Bounded (Map insertion order: the oldest evicts — evicted nonces are a
   * silent no-op).
   */
  private pendingRuns = new Map<string, string>();
  private static readonly PENDING_RUNS_CAP = 32;

  /** index.ts (answerInlineQuery): remember a result that may be chosen. */
  registerRun(nonce: string, name: string): void {
    this.pendingRuns.set(nonce, name);
    while (this.pendingRuns.size > SessionBridge.PENDING_RUNS_CAP) {
      const oldest = this.pendingRuns.keys().next().value;
      if (oldest === undefined) return;
      this.pendingRuns.delete(oldest);
    }
  }

  /** Persistent lookup — the entry stays (re-taps execute; unknown/evicted nonces → undefined). */
  lookupRun(nonce: string): string | undefined {
    return this.pendingRuns.get(nonce);
  }
  /** True while a MANUAL compaction is in flight — index.ts uses this so
   *  /stop's idle media-batch clear never swallows the compaction stop. */
  isCompacting(): boolean {
    return this.compactState !== undefined;
  }
  /** True while prompts are queued behind the run-start preflight gap (or an
   *  active queue) — the /stop path must forward to the bridge, never
   *  early-return the clear. */
  hasPendingPrompts(): boolean {
    return this.pendingPrompts.length > 0;
  }
  /** True between pi.sendPrompt(..., "now") and onAgentStart / onAgentSettled /
   *  the 2 s preflight fallback — the preflight window. A /stop in this window
   *  must reach the bridge (it retires the T6 draft and aborts the run). */
  isPreflightInFlight(): boolean {
    return this.startingRun;
  }
  private compactState: CompactState | undefined;
  private compactDraftSeq = 0;
  private compactHbTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
  }

  // ── event-driven prompt queue ──
  // A prompt arriving while the mirror is finalizing (or a run is starting)
  // is queued, not dispatched — the finalize must deliver before the next run
  // starts. The queue pushes synchronously (before any await) so a drain can
  // never race an enqueue; the drain is single-flight and resolves solely via
  // the run-start lifecycle/timers, never on a stale run's settlement.
  private pendingPrompts: { chatId: number; text: string; images?: PiImageInput[]; expandPromptTemplates?: boolean }[] = [];
  private drainRunning = false;
  /** True between pi.sendPrompt(..., "now") and onAgentStart / onAgentSettled / the 2 s preflight fallback. */
  private startingRun = false;
  /** True while a run WE started is still in flight (set by onAgentStart, cleared by the settle that matches it, or dispose). Distinguishes Run 1's wrap-up settle from a later run's run-start gap. */
  private agentRunning = false;
  /** Set by /stop in the preflight window: when the run finally starts (agent_start), abort it immediately — pi.abort() before agent_start is a complete no-op (AgentSession.abort() only sets the abort flag once the run exists). Cleared by markStartingRun/onAgentStart/onAgentSettled/dispose. */
  private abortOnStart = false;
  /** Expiry for abortOnStart: the flag is only valid for the preflight window — if the run never starts (preflight failure: no agent_start, no agent_settled), the flag must die with the window or it would abort the NEXT unrelated run (a TUI prompt, a /skill). Unref'd. */
  private abortOnStartTimer: ReturnType<typeof setTimeout> | undefined;
  /** Chats whose stop ack (⏹️ Stopping… → ✔️) is still in flight. Telegram can
   *  deliver a burst of stopped_message_generation events (field report
   *  2026-12-07: 7 in 35 ms); while one is pending, further stops for the same
   *  chat are coalesced instead of each sending their own ack. Cleared when the
   *  stamp lands (or the send fails — the guard must never leak). */
  private stopAckPending = new Set<number>();
  /** Resolved by onAgentStart/onAgentSettled/dispose/the fallback timer — wakes a drain waiting for the run to start. */
  private agentStartWaiters: (() => void)[] = [];
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  /**
   * Called by the NEW instance (index.ts, before polling) so a stale bridge
   * never dispatches: cancels the queue, the fallback timer and any pending
   * drain (the drain re-checks disposed at each step).
   */
  dispose(): void {
    this.disposed = true;
    this.pendingPrompts = [];
    this.clearStartingRunTimer();
    this.startingRun = false;
    this.agentRunning = false;
    this.abortOnStart = false;
    this.clearAbortOnStartTimer();
    const waiters = this.agentStartWaiters;
    this.agentStartWaiters = [];
    for (const w of waiters) w();
  }

  /**
   * The run started (index.ts, agent_start): unblocks the drain — the run now
   * owns the queue. Also fires from onAgentSettled when no run we started is
   * still in flight (a preflight failure before agent_start must not leave a
   * drain hanging).
   */
  onAgentStart(): void {
    // A run we launched is now in flight: its settle (or dispose) is what
    // clears this flag. A later stale settle must NOT touch startingRun.
    this.agentRunning = true;
    if (this.abortOnStart) {
      // The user asked to stop THIS run — abort it the moment it starts
      // (a pi.abort() during preflight was a no-op: the abort flag only
      // exists once the run exists).
      this.abortOnStart = false;
      this.deps.pi.abort();
    }
    this.clearAbortOnStartTimer(); // the flag is consumed or expired — either way the timer is done
    this.releaseStartingRun();
  }

  onAgentSettled(): void {
    this.abortOnStart = false; // a run settled — there is nothing left to abort
    this.clearAbortOnStartTimer();
    if (this.agentRunning) {
      // The settle belongs to the run we started — Run 1's wrap-up, not Run 2's
      // run-start gap (Run 2 may still be under async preflight: pi flipped
      // neither isIdle nor the event stream yet). Clear the flag and leave
      // startingRun alone — releasing it here would dispatch the pending
      // prompt into a still-starting run ("Agent is already processing").
      this.agentRunning = false;
      return;
    }
    this.releaseStartingRun();
  }

  private releaseStartingRun(): void {
    this.startingRun = false;
    this.clearStartingRunTimer();
    const waiters = this.agentStartWaiters;
    this.agentStartWaiters = [];
    for (const w of waiters) w();
  }

  private clearStartingRunTimer(): void {
    if (this.startTimer !== undefined) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
  }

  /** Clear the abortOnStart expiry (idempotent). */
  private clearAbortOnStartTimer(): void {
    if (this.abortOnStartTimer !== undefined) {
      clearTimeout(this.abortOnStartTimer);
      this.abortOnStartTimer = undefined;
    }
  }

  /**
   * Arm the abortOnStart expiry: the flag is only valid while the run's
   * preflight can still start it (the same 2 s window as the startingRun
   * fallback). If the preflight FAILED (no agent_start, no agent_settled),
   * the flag must not outlive the window — it would abort the NEXT unrelated
   * run (a TUI prompt, a /skill command). Unref'd so it never holds the
   * process open.
   */
  private armAbortOnStartExpiry(): void {
    this.clearAbortOnStartTimer();
    const t = setTimeout(() => {
      this.abortOnStart = false;
      this.abortOnStartTimer = undefined;
    }, 2000);
    t.unref?.();
    this.abortOnStartTimer = t;
  }

  /**
   * Arm the "a run is starting" gap: the run may not start (preflight failure)
   * — after 2 s the gap is released so the queue can proceed with the next
   * prompt. Unref'd so it never holds the process open.
   */
  private markStartingRun(): void {
    this.startingRun = true;
    this.abortOnStart = false;
    this.clearAbortOnStartTimer();
    this.clearStartingRunTimer();
    const t = setTimeout(() => {
      this.startingRun = false;
      this.clearStartingRunTimer();
      const waiters = this.agentStartWaiters;
      this.agentStartWaiters = [];
      for (const w of waiters) w();
    }, 2000);
    t.unref?.();
    this.startTimer = t;
  }

  /**
   * A run-start wait, with a cancel handle. Always queues a waiter — the
   * drain holds the queue here until a run actually starts (agent_start /
   * settle / dispose / the 2 s fallback timer); a fast-resolve here would
   * spin the drain forever. `cancel()` removes the waiter once it fired (a
   * leaked waiter would fire stale waiters on the next agent_start).
   */
  private waitForRunStart(): { promise: Promise<void>; cancel: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    const cancel = (): void => {
      const idx = this.agentStartWaiters.indexOf(resolve);
      if (idx >= 0) this.agentStartWaiters.splice(idx, 1);
    };
    this.agentStartWaiters.push(resolve);
    return { promise, cancel };
  }

  /**
   * B6: reject a prompt while a MANUAL compaction is in flight — pi's
   * prompt() throws in that window ("Cannot submit a prompt while compaction
   * is in progress") and isIdle() is still true there, so without this gate
   * the prompt would be silently lost (the rejection is invisible to
   * extensions: the ExtensionAPI sendUserMessage discards the promise) and
   * the early draft would orphan forever (its heartbeat keeps re-sending it
   * past the ~30 s draft expiry). Sends the notice + re-raises the same compact
   * draft (a plain send dismisses it) so the caller can bail.
   * NOTE: in-run AUTO-compaction must NOT be gated — pi's guard is
   * manual-only, and a prompt there is steer-queued and delivered after the
   * compact (see spec C-section note).
   */
  private async rejectCompactingPrompt(chatId: number): Promise<void> {
    const { out } = this.deps;
    await out.send(
      chatId,
      "🗜 Compaction already in progress — resend your prompt after it finishes"
    );
    // A plain send dismisses the pending rich draft (Bot API behavior —
    // field report: the "Compacting context…" draft vanished until the next
    // heartbeat tick). Re-raise the SAME draft immediately so it comes back
    // right after the rejection. Re-read the state: compact may have finished
    // during the awaited send (then there is no draft to restore).
    const c = this.compactState;
    if (c && c.draftId !== 0)
      void out.sendDraft(c.chatId, c.draftId, COMPACT_DRAFT, true, true).catch(() => {});
    // …and the same for an active m3 upload progress draft (best effort — a
    // no-op when no upload is live).
    this.deps.onQueuedAckSent?.();
  }

  /**
   * The shared dispatch rule: busy → steer now; starting/queued → queue
   * (sync push + drain kick, then the queued ack); idle & ready → start the
   * run with "now" — EVEN while the previous run's finalize (m3) is in
   * flight (pi is idle — the run starts at once and the mirror's
   * finalizeChain serializes the Telegram output; the dispatch still acks
   * with ⚡️ Message queued and re-raises the upload draft via
   * onQueuedAckSent).
   * The queued branch deliberately does NOT call onPromptAccepted — the T6
   * early draft belongs to the run that actually starts (the mirror spawns it
   * from the real agent_start).
   */
  private async submitOrQueuePrompt(
    chatId: number,
    text: string,
    opts?: { images?: PiImageInput[]; expandPromptTemplates?: boolean },
  ): Promise<void> {
    // B6: a manual compaction may have STARTED since the caller's own gate
    // ran — never submit into that window. The check itself runs SYNCHRONOUSLY
    // so the queued push in branch 2 stays synchronous (the "queued
    // synchronously" contract — the push must precede any await) — the
    // B6 send happens only in the compacting case (see rejectCompactingPrompt).
    if (this.compactState) {
      await this.rejectCompactingPrompt(chatId);
      return;
    }
    const { pi, out } = this.deps;
    const withOpts = (): { images?: PiImageInput[]; expandPromptTemplates?: boolean } => ({
      ...(opts?.images ? { images: opts.images } : {}),
      ...(opts?.expandPromptTemplates !== undefined ? { expandPromptTemplates: opts.expandPromptTemplates } : {}),
    });
    // 1. Pi is already busy, no run is starting, no earlier prompts queued.
    if (!pi.isIdle() && !this.startingRun && this.pendingPrompts.length === 0) {
      this.deps.onPromptAccepted?.();
      pi.sendPrompt(text, "steer", withOpts());
      await out.send(chatId, "⚡️ Message queued");
      this.deps.onQueuedAckSent?.();
      return;
    }
    // 2. A run is starting (preflight gap) or earlier prompts are queued →
    // queue (push + drain kick BEFORE any await).
    if (this.startingRun || this.pendingPrompts.length > 0) {
      this.pendingPrompts.push({ chatId, text, ...(opts?.images ? { images: opts.images } : {}), ...(opts?.expandPromptTemplates !== undefined ? { expandPromptTemplates: opts.expandPromptTemplates } : {}) });
      this.kickDrain();
      await out.send(chatId, "⚡️ Message queued");
      this.deps.onQueuedAckSent?.();
      return;
    }
    // 3. Idle & ready — dispatch immediately. Even while the previous run's
    // finalize (m3) is in flight: pi is idle (m3 is Telegram-side delivery,
    // not pi work), so Run 2 starts at once — the mirror's finalizeChain is
    // what keeps the OUTPUTS in order. The ack + re-raise still go out — the
    // ⚡️ send dismissed the live upload progress draft.
    const finalizing = this.deps.isFinalizing?.() ?? false;
    this.markStartingRun();
    this.deps.onPromptAccepted?.();
    pi.sendPrompt(text, "now", withOpts());
    if (finalizing) {
      await out.send(chatId, "⚡️ Message queued");
      this.deps.onQueuedAckSent?.();
    }
  }

  /** Single-flight drain (fire and forget). */
  private kickDrain(): void {
    if (this.drainRunning || this.disposed) return;
    this.drainRunning = true;
    void this.drain().catch(() => {});
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        if (this.disposed || this.pendingPrompts.length === 0) return;
        // 1. A run is starting — the queue holds until agent_start fires.
        if (this.startingRun) {
          const { promise, cancel } = this.waitForRunStart();
          try {
            await promise;
          } finally {
            cancel();
          }
          if (this.disposed) return;
          continue;
        }
        // 2. A run is in flight (concurrent TUI prompt, or the dispatched
        // prompt's run started) — steer everything queued into it.
        if (!this.deps.pi.isIdle()) {
          const queued = this.pendingPrompts.splice(0);
          for (const p of queued)
            this.deps.pi.sendPrompt(p.text, "steer", {
              ...(p.images ? { images: p.images } : {}),
              ...(p.expandPromptTemplates !== undefined ? { expandPromptTemplates: p.expandPromptTemplates } : {}),
            });
          continue;
        }
        // 3. Idle & ready — dispatch the first one with "now" (even while a
        // finalize is in flight — pi is idle, so the run starts at once; the
        // mirror's finalizeChain keeps the outputs in order).
        // B6: a manual compaction is in flight (pi.isIdle() === true while
        // the compaction runs) — reject every queued prompt with the same
        // notice the direct prompt path uses, re-raise the compact draft
        // (a plain send dismisses it), and exit — the queue is empty.
        if (this.compactState) {
          const compact = this.compactState;
          for (const p of this.pendingPrompts.splice(0)) {
            this.deps.pi.notifyUi("pi-tg: queued prompt rejected — compaction is in progress", "error");
            await this.deps.out
              .send(p.chatId, "🗜 Compaction already in progress — resend your prompt after it finishes")
              .catch(() => {});
            this.deps.onQueuedAckSent?.(); // the plain notice dismissed any upload draft — re-raise
          }
          if (compact.draftId !== 0)
            void this.deps.out.sendDraft(compact.chatId, compact.draftId, COMPACT_DRAFT, true, true).catch(() => {});
          return;
        }
        const first = this.pendingPrompts.shift()!;
        this.markStartingRun();
        this.deps.onPromptAccepted?.();
        try {
          this.deps.pi.sendPrompt(first.text, "now", {
            ...(first.images ? { images: first.images } : {}),
            ...(first.expandPromptTemplates !== undefined ? { expandPromptTemplates: first.expandPromptTemplates } : {}),
          });
        } catch (err) {
          // The prompt did not start (pi rejected it synchronously — stale
          // context, invalid delivery). Release the run-start gap so the
          // queue is not held for 2 s by a phantom run, report the loss,
          // and re-loop so the remaining prompts keep draining (the
          // failed prompt was already shifted off the queue, so the
          // loop is bounded by the queue length).
          this.releaseStartingRun();
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.pi.notifyUi(`pi-tg: ${msg}`, "error");
          await this.deps.out.send(first.chatId, `⚠️ ${escapeHtml(msg)}`).catch(() => {});
          this.deps.onQueuedAckSent?.(); // the ⚠️ send dismissed any upload draft — re-raise
          continue;
        }
      }
    } finally {
      this.drainRunning = false;
    }
  }

  /**
   * For the `session_before_compact` hook (index.ts): the pending
   * TG-initiated manual compaction, or undefined when the compaction was not
   * started by Telegram (TUI /compact, auto-compaction) — in which case the
   * hook leaves pi's default compaction untouched.
   */
  manualCompact(): { stopRequested: boolean; controller: AbortController } | undefined {
    const c = this.compactState;
    return c ? { stopRequested: c.stopRequested, controller: c.controller } : undefined;
  }

  /**
   * Finalize a /compact: clear state + heartbeat, STAMP the draft with the
   * final state, then persist the stamped result — the persistent send also
   * CLEARS the ephemeral draft ("stamp and save": the result becomes a normal
   * message in the history, the draft is gone). Plain text: the failure
   * detail is an error message and may contain HTML characters (a 400 here
   * would lose the result notice entirely). A Stop cancellation (A3) stamps
   * the Stop ack instead: ⏹️ Stopping… → ⏹️ Stopping… ✔️ →
   * ⚠️ Compaction cancelled.
   */
  private async finishCompact(ok: boolean, detail?: string): Promise<void> {
    const c = this.compactState;
    if (!c) return;
    this.compactState = undefined;
    this.clearCompactHeartbeat();
    const cancelled = !ok && detail === COMPACT_CANCELLED_MSG;
    const text = ok
      ? `🗜 Context compacted ✔️${detail ? ` ${detail}` : ""}`
      : cancelled
        ? "⚠️ Compaction cancelled"
        : `⚠️ Compaction Failed${detail ? `: ${detail}` : "."}`;
    const { out } = this.deps;
    if (c.draftId !== 0) {
      // The stamped state lands in the draft FIRST — the user sees the draft
      // morph into the result before the persistent message replaces it.
      const stamp = mdToBlocks(cancelled ? "⏹️ Stopping… ✔️" : text);
      await out.sendDraft(c.chatId, c.draftId, stamp, false /* no Stop button — it is over */).catch(() => {});
    }
    // A failed send must not become an unhandled rejection.
    await out.send(c.chatId, text, { parseMode: null }).catch(() => {});
  }

  /** Re-send the compact draft every cfg.draftHeartbeatMs (Bot API drafts expire after ~30 s). */
  private armCompactHeartbeat(): void {
    this.clearCompactHeartbeat();
    const tick = (): void => {
      this.compactHbTimer = undefined;
      const c = this.compactState;
      if (!c || c.draftId === 0) return; // finished or the draft never went up
      void this.deps.out.sendDraft(c.chatId, c.draftId, COMPACT_DRAFT, true, true).catch(() => {});
      this.armCompactHeartbeat();
    };
    const t = setTimeout(tick, this.deps.cfg.draftHeartbeatMs);
    t.unref?.();
    this.compactHbTimer = t;
  }

  private clearCompactHeartbeat(): void {
    if (this.compactHbTimer !== undefined) {
      clearTimeout(this.compactHbTimer);
      this.compactHbTimer = undefined;
    }
  }

  // ── lane-1 auto-compact (T6: pi auto-compacts with NO live run draft) ──
  // The result events (session_compact / session_compact_failed) are routed
  // here by index.ts when the mirror had no live draft. Deliberately
  // SEPARATE from CompactState: a /stop during an auto-compact must hit the
  // plain idle branch (A2) — there is no bot-side controller that could
  // cancel pi's auto-compaction, so a ⏹️ Stopping… state would be a lie.
  private autoCompactState: { chatId: number; draftId: number } | undefined;
  private autoCompactHbTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Lane-1 auto-compact started (index.ts, session_before_compact auto with
   * no live mirror draft): raise the standalone ephemeral draft. No Stop
   * button — nothing bot-side can cancel pi's auto-compaction.
   */
  autoCompactStart(chatId: number): void {
    if (this.autoCompactState) return; // one at a time
    // The draft id is OURS (client-chosen) — claim it optimistically: a
    // session_compact that arrives before the first send lands must still
    // stamp it. If the send never lands, the stamp's sendDraft just fails
    // (caught) and the persistent send still goes out.
    const draftId = COMPACT_DRAFT_ID_BASE + ++this.compactDraftSeq;
    const state: { chatId: number; draftId: number } = { chatId, draftId };
    this.autoCompactState = state;
    void this.deps.out
      .sendDraft(chatId, draftId, AUTO_COMPACT_DRAFT, false /* no Stop button */, true /* keepOnStop */)
      .then((up) => {
        if (this.autoCompactState !== state) return; // finished / superseded meanwhile
        if (up) this.armAutoCompactHeartbeat(); // landed: the draft expires after ~30 s — keep it alive
      })
      .catch(() => {});
  }

  /**
   * Lane-1 auto-compact finished (index.ts, session_compact /
   * session_compact_failed auto): stamp the draft with the result, then
   * persist it (the send also clears the draft). Plain text: the failure is
   * pi's pre-formatted error message (already ⚠-prefixed — verbatim, no
   * double prefix) and may contain HTML characters.
   */
  /**
   * Resolves after the stamp draft AND the persistent send are on the wire
   * — callers that must land AFTER the persistent message (it clears every
   * ephemeral draft in the chat) await it (index.ts: the lane-1 spinner
   * respawn).
   */
  async autoCompactFinish(ok: boolean, detail?: string): Promise<void> {
    const s = this.autoCompactState;
    if (!s) return; // no lane-1 compaction in flight (duplicate / raced event)
    this.autoCompactState = undefined;
    this.clearAutoCompactHeartbeat();
    const text = ok
      ? `${AUTO_COMPACT_DONE_TEXT}${detail ? ` ${detail}` : ""}`
      : `⚠️ ${detail ?? "compaction failed"}`;
    if (s.draftId !== 0) {
      await this.deps.out.sendDraft(s.chatId, s.draftId, mdToBlocks(text), false).catch(() => {});
    }
    await this.deps.out.send(s.chatId, text, { parseMode: null }).catch(() => {});
  }

  /** Re-send the lane-1 draft every cfg.draftHeartbeatMs (drafts expire after ~30 s). */
  private armAutoCompactHeartbeat(): void {
    this.clearAutoCompactHeartbeat();
    const tick = (): void => {
      this.autoCompactHbTimer = undefined;
      const s = this.autoCompactState;
      if (!s || s.draftId === 0) return;
      void this.deps.out.sendDraft(s.chatId, s.draftId, AUTO_COMPACT_DRAFT, false, true).catch(() => {});
      this.armAutoCompactHeartbeat();
    };
    const t = setTimeout(tick, this.deps.cfg.draftHeartbeatMs);
    t.unref?.();
    this.autoCompactHbTimer = t;
  }

  private clearAutoCompactHeartbeat(): void {
    if (this.autoCompactHbTimer !== undefined) {
      clearTimeout(this.autoCompactHbTimer);
      this.autoCompactHbTimer = undefined;
    }
  }

  /** Top-level entry: never throws; failures become a ⚠ message + TUI notice.
   * A disposed bridge (session replacement / shutdown) never dispatches. */
  async dispatch(action: TgAction): Promise<void> {
    debugLog("bridge.dispatch", { kind: action.kind, disposed: this.disposed });
    if (this.disposed) return;
    if (action.kind === "ignore") return;
    try {
      await this.handle(action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.pi.notifyUi(`pi-tg: ${msg}`, "error");
      const chatId = "chatId" in action ? (action as { chatId: number }).chatId : undefined;
      if (chatId !== undefined) {
        try {
          await this.deps.out.send(chatId, `⚠️ ${escapeHtml(msg)}`);
          this.deps.onQueuedAckSent?.(); // the ⚠️ send dismissed any upload draft — re-raise
        } catch {
          /* best effort */
        }
      }
    }
  }

  /** Called by the REPLACEMENT instance on session_start (design §8). */
  async onSessionReplaced(chatId: number): Promise<void> {
    const { cfg, out } = this.deps;
    const pa = cfg.pendingAction;
    if (!pa) return;
    cfg.pendingAction = undefined;
    await this.deps.persist();
    if (pa.chatId !== chatId) return;
    // A7: the /new ack ("🔄 Creating new session…") is edit-stamped with ✔️
    // BEFORE the new session's card — chronological in the history.
    if (pa.type === "new" && pa.ackMsgId !== undefined) {
      await out.edit(chatId, pa.ackMsgId, "🔄 Creating new session… ✔️").catch(() => {}); // message gone → best effort
    }
    // A /reload keeps the same session and is not session-related — nothing
    // new posted, no clear question (design B: the old instance's ✔️ stamp is
    // the reload's confirmation). /new and session switches post the card.
    if (pa.type !== "reload") {
      await out.sendRich(chatId, await this.statusBlocks());
      if (cfg.askClearOnSwitch) {
        const nonce = `c${++this.oneShotSeq}`;
        const blocks: TgBlock[] = [{ type: "paragraph", text: "Clear chat history?" }];
        const id = await out.sendRich(chatId, blocks, {
          replyMarkup: {
            inline_keyboard: [[{ text: "🧹 Clear", callback_data: CB.clear(true, nonce) }, { text: "Keep", callback_data: CB.clear(false, nonce) }]],
          },
        });
        if (id !== undefined) this.oneShot.set(nonce, { chatId, messageId: id, blocks });
      }
    }
  }

  /** Best-effort in-place stamp: a deleted/uneditable message is silently
   *  ignored; a failed edit must not become an unhandled rejection. */
  private stamp(chatId: number, messageId: number, text: string): void {
    void this.deps.out.edit(chatId, messageId, text).catch(() => { /* message gone */ });
  }

  /** Stamp a message once the (aborted) turn has actually ended; a failed wait
   *  (context gone, e.g. a concurrent reload) is silently ignored. */
  private async stampAfterIdle(chatId: number, messageId: number, text: string): Promise<void> {
    try {
      await this.deps.pi.waitForIdle();
    } catch {
      return;
    }
    this.stamp(chatId, messageId, text);
  }

  private async statusBlocks(): Promise<TgBlock[]> {
    const { pi, cfg } = this.deps;
    const model = pi.currentModel();
    const usage = pi.contextUsage();
    const name = pi.getSessionName() ?? "Untitled session";
    const tokens = pi.sessionUsage();
    const blocks: TgBlock[] = [
      // entity data — the session name / cwd are NEVER parsed or escaped
      { type: "paragraph", text: ["📌 ", name, ` — ${pi.isIdle() ? "idle" : "busy"} · ${LEVEL_BADGES[cfg.level]}`] },
      { type: "paragraph", text: ["📁 dir: ", { type: "code", text: pi.cwd }] },
    ];
    // The cwd's git branch — directly UNDER the dir line; undetermined
    // (no git, not a repo, timeout) → the line is omitted. Bounded by the
    // probe's own short timeout; never throws.
    const branch = await this.deps.probeBranch(pi.cwd);
    if (branch) blocks.push({ type: "paragraph", text: `🌿 branch: ${branch}` });
    blocks.push(
      { type: "paragraph", text: `🤖 model: ${model?.name ?? "n/a"} · 🧠 thinking: ${pi.currentThinking() ?? "default"}` },
      { type: "paragraph", text: `📖 context: ${usage?.percent != null ? `${Math.round(usage.percent)}%` : "n/a"}${usage?.tokens != null ? ` (${usage.tokens}/${usage.contextWindow})` : ""}` },
      // The session's cumulative tokens (same ` ↑<in> ↓<out>` display the
      // mirror's bottom line uses) sit ABOVE the messages line. ALWAYS shown
      // — `↑0 ↓0` proves the wiring is live.
      { type: "paragraph", text: `🪙 tokens: ↑${fmtTokens(tokens.input)} ↓${fmtTokens(tokens.output)}` },
      // The session's cost — shown ONLY when something was actually spent
      // (local models report cost 0 → the card is unchanged for them).
      // (spread operands don't get the array's contextual type — annotate,
      // or `type` widens to `string` and fails TgBlock's literal union)
      ...(tokens.cost > 0 ? ([{ type: "paragraph", text: `💲 cost: ${fmtUsd(tokens.cost)}` }] as TgBlock[]) : []),
      { type: "paragraph", text: `📨 messages: ${pi.messageCount()}` },
    );
    // Bounded by the probe's own short timeout; unavailable → lines omitted.
    const gpus = await this.deps.probeGpu();
    if (gpus) for (const line of formatGpuLines(gpus)) blocks.push({ type: "paragraph", text: line });
    // CPU + RAM (checked on each card render; never throws → nulls → omitted).
    const sysLine = formatSysLine(this.deps.probeSys());
    if (sysLine) blocks.push({ type: "paragraph", text: sysLine });
    return blocks;
  }

  /**
   * Inline mode availability (getMe().supports_inline_queries, learned on
   * every poller start — /reload re-learns it). false → the /help card omits
   * the ⌨️ button and carries the footer explaining why.
   */
  private inlineModeEnabled = true;
  setInlineModeEnabled(enabled: boolean): void {
    this.inlineModeEnabled = enabled;
  }

  /** The /help card: picker button iff inline mode is enabled; footer otherwise. */
  private async sendHelp(chatId: number): Promise<void> {
    const { out } = this.deps;
    await out.sendRich(chatId, helpBlocks({ inlineModeEnabled: this.inlineModeEnabled }), {
      replyMarkup: this.inlineModeEnabled ? PICKER_BUTTON : undefined,
    });
  }

  private async sendCardAndHelp(chatId: number): Promise<void> {
    // the picker button lives on the help card only (removed from the status
    // card 2026-10-11)
    await this.deps.out.sendRich(chatId, await this.statusBlocks());
    await this.sendHelp(chatId);
  }

  private async handle(action: TgAction): Promise<void> {
    const { out, pi, cfg } = this.deps;
    switch (action.kind) {
      case "notAuthorized":
        await out.sendRich(action.chatId, notAuthorizedBlocks(cfg.ownerId !== undefined));
        return;
      case "pair": {
        cfg.ownerId = action.fromId;
        cfg.ownerChatId = action.chatId; // the /start chat is the owner's chat — persist it
        await this.deps.persist();
        // The pairing QR has done its job — close the TUI modal (no-op in
        // non-TUI modes, where /tg:pair fell back to a plain notify).
        this.deps.pi.closeQr();
        await out.sendRich(action.chatId, pairWelcomeBlocks(this.deps.botUsername, action.fromId));
        await this.sendCardAndHelp(action.chatId);
        // Event-driven (2026-10-11): pairing completion is when "one thing
        // left in BotFather" makes sense — the Telegram side already shows
        // the /help footer; the TUI side gets the one-time nudge here.
        if (!this.inlineModeEnabled) this.deps.pi.notifyUi(INLINE_MODE_OFF_WARNING, "warning");
        return;
      }
      case "start":
        await this.sendCardAndHelp(action.chatId);
        return;
      case "help":
        await this.sendHelp(action.chatId);
        return;
      case "unknown":
        await out.send(action.chatId, `Unknown command ${escapeHtml(action.text)} — see /help`);
        return;
      case "prompt": {
        // B6: reject a text prompt while a MANUAL compaction is in flight.
        // pi's prompt() throws in that window ("Cannot submit a prompt while
        // compaction is in progress") and isIdle() is still true there —
        // without this gate the prompt would be silently lost (the rejection
        // is invisible to extensions: the ExtensionAPI sendUserMessage
        // discards the promise) and the early draft would orphan forever
        // (its heartbeat keeps re-sending it past the ~30 s draft expiry).
        // NOTE: in-run AUTO-compaction must NOT be gated — pi's guard is
        // manual-only, and a prompt there is steer-queued and delivered
        // after the compact (see spec C-section note).
        if (this.compactState) {
          await this.rejectCompactingPrompt(action.chatId);
          return;
        }
        await this.submitOrQueuePrompt(action.chatId, action.text);
        return;
      }
      case "mediaBatchPrompt": {
        debugLog("bridge.mediaBatch.start", { items: action.items.map((i) => ({ kind: i.mediaKind, name: i.filename, size: i.fileSize })), disposed: this.disposed, compacting: this.compactState !== undefined });
        // B6: identical gate to the text path — never download or prompt
        // while a MANUAL compaction is in flight.
        if (this.compactState) {
          await this.rejectCompactingPrompt(action.chatId);
          return;
        }
        if (!this.deps.downloadAttachment) {
          await out.send(action.chatId, "⚠️ File handling unavailable — no downloader is wired.");
          return;
        }
        // Download each file in arrival order with PER-FILE failure isolation:
        // one oversized/broken file gets a ⚠️ warning and never sinks the
        // rest of the batch. Warnings are plain text (parseMode: null) — the
        // message carries file names / error text that must not be HTML-parsed.
        const saved: { att: SavedAttachment }[] = [];
        for (const item of action.items) {
          // The bridge may be disposed mid-download (/new, /reload, /tg:config,
          // session_shutdown) — never download the remaining files, and never
          // prompt into a generation that is gone.
          if (this.disposed) return;
          // A manual compaction may have STARTED while the previous file was
          // downloading (pi.isIdle() stays true during manual compaction) —
          // stop downloading early and let the post-loop B6 gate reject the
          // batch (the prompt must never reach pi's compaction guard).
          if (this.compactState) break;
          try {
            const att = await this.deps.downloadAttachment(item, action.chatId);
            saved.push({ att });
          } catch (err) {
            // The bridge may be disposed WHILE the download rejects (after
            // the await settled but before this catch runs) — a torn-down
            // generation must never post the warning or mutate anything.
            if (this.disposed) return;
            const msg = err instanceof Error ? err.message : String(err);
            const label = item.filename ?? item.mediaKind;
            await out.send(action.chatId, `⚠️ ${label}: ${msg}`, { parseMode: null }).catch(() => {});
            this.deps.onQueuedAckSent?.(); // the ⚠️ send dismissed any upload draft — re-raise
          }
        }
        // Re-check the disposed flag after the whole download loop: the last
        // await may have landed after teardown.
        if (this.disposed) return;
        // Re-check the B6 guard: manual compaction may have started during the
        // downloads (10–15 files can take several seconds). The post-loop gate
        // sends the B6 notice and bails instead of submitting into pi's
        // compaction guard — which would throw inside fire-and-forget
        // sendUserMessage and silently lose the whole batch.
        if (this.compactState) {
          await this.rejectCompactingPrompt(action.chatId);
          return;
        }
        debugLog("bridge.mediaBatch.downloads", { saved: saved.length, of: action.items.length });
        if (saved.length === 0) return; // everything failed — no prompt, no spinner
        // Attachment lines in arrival order; only magic-byte-verified raster
        // images (isImage) become inline image parts — everything else is a
        // path the agent reads with its file tools.
        const lines = saved.map(({ att }) => `[Attached ${att.isImage ? "image" : "file"}: ${att.path}]`);
        const images: PiImageInput[] = saved
          .filter(({ att }) => att.isImage && att.base64 !== undefined && att.mimeType !== undefined)
          .map(({ att }) => ({ type: "image", data: att.base64!, mimeType: att.mimeType! }));
        const text = action.caption ? `${action.caption}\n\n${lines.join("\n")}` : lines.join("\n");
        // LITERAL: the caption (and attachment lines) may start with `/` —
        // never expand as a command/template.
        await this.submitOrQueuePrompt(action.chatId, text, {
          ...(images.length > 0 ? { images } : {}),
          expandPromptTemplates: false,
        });
        return;
      }
      case "status":
        await out.sendRich(action.chatId, await this.statusBlocks()); // no picker button — it lives on the /help card only
        return;
      case "uploadCancel": {
        if (this.deps.onCancelUpload?.()) {
          await out.send(action.chatId, "⏹️ Upload cancelled.");
        }
        return;
      }
      case "stop": {
        const compacting = this.compactState;
        if (compacting) {
          // Stop the IN-PROGRESS MANUAL COMPACTION (a compaction runs with
          // isIdle() === true, so this must come before the idle check):
          // flag it (the hook bails before/inside the LLM call) and abort the
          // compaction's own LLM call; also abort any not-yet-ended run so the
          // pre-compaction settle can't swallow the request.
          compacting.stopRequested = true;
          compacting.controller.abort();
          pi.abort();
          if (compacting.draftId !== 0)
            void out
              .sendDraft(compacting.chatId, compacting.draftId, mdToBlocks("⏹️ Stopping…"), false /* the draft is about to be stamped (finishCompact) */)
              .catch(() => {});
          return; // the final "⚠️ Compaction cancelled" comes via finishCompact
        }
        if (action.draftId === undefined && this.deps.onCancelUpload?.()) {
          await out.send(action.chatId, "⏹️ Upload cancelled.");
          return;
        }
        if (pi.isIdle() && !this.startingRun && this.pendingPrompts.length > 0) {
          this.pendingPrompts = [];
          await out.send(action.chatId, "⏹️ Cleared queued message(s).");
          this.deps.onQueuedAckSent?.(); // the plain send may have dismissed the upload draft
          return;
        }
        if (pi.isIdle() && !this.startingRun) {
          await out.send(action.chatId, "Nothing to stop — session is idle.");
          this.deps.onQueuedAckSent?.(); // e.g. during m3 — bring the 📤 draft back
          return;
        }
        // Coalesce a burst of stop events (see stopAckPending): a stop whose
        // ack is still in flight changes nothing — the abort is already on its
        // way and the stamp will land.
        if (this.stopAckPending.has(action.chatId)) return;
        this.stopAckPending.add(action.chatId);
        // A run is active or starting (preflight in flight — pi.isIdle() is
        // still true while the prompt is under async preflight): abort it.
        // Queued prompts must not launch a new run after the aborted one
        // settles — discard the queue.
        this.pendingPrompts = [];
        if (action.draftId !== undefined) this.deps.onDraftStopped?.(action.draftId); // the run's draft id is suppressed until the mirror's can_stop=false reset packet
        if (pi.isIdle()) {
          // PREFLIGHT in flight: pi.abort() is a complete no-op —
          // AgentSession.abort() only sets the abort flag once the run exists
          // (inside the try in _startRun), and _startRun would reset the flag
          // anyway. The run will start and run unless we abort it from
          // onAgentStart. Also retire the T6 early draft (with or without the
          // native button — the draft is over either way): stop its heartbeat
          // and settle its promise so waitForIdle/stampAfterIdle resolve and no
          // spinner leaks; release the run-start gap so a second /stop (or the
          // drain) is a clean no-op.
          this.abortOnStart = true;
          this.armAbortOnStartExpiry(); // preflight failure → no agent_start → the flag must not outlive the window
          this.releaseStartingRun();
          this.deps.onPreflightAbort?.();
        } else {
          pi.abort();
        }
        let stopMsg: number | undefined;
        try {
          stopMsg = await out.send(action.chatId, "⏹️ Stopping…");
        } catch (err) {
          this.stopAckPending.delete(action.chatId); // no ack in flight — a later stop must not be blocked forever
          throw err; // the top-level handler turns it into a ⚠ message
        }
        this.deps.onQueuedAckSent?.(); // the plain send may have dismissed the upload draft (Run 1's m3)
        if (stopMsg === undefined) {
          this.stopAckPending.delete(action.chatId);
          return;
        }
        void this.stampAfterIdle(action.chatId, stopMsg, "⏹️ Stopping… ✔️") // waits for the aborted turn to end
          .finally(() => { this.stopAckPending.delete(action.chatId); });
        return;
      }
      case "level_mute":
        cfg.level = "mute";
        await this.deps.persist();
        await out.send(action.chatId, "🔇 Level: mute — no agent output (commands still work).");
        return;
      case "level_minimal":
        cfg.level = "minimal";
        await this.deps.persist();
        await out.send(action.chatId, "🔉 Level: minimal — visible text only (no tools, no thinking).");
        return;
      case "level_full":
        cfg.level = "full";
        await this.deps.persist();
        await out.send(action.chatId, "🔊 Level: full — tool log + final answer (default).");
        return;
      case "compact": {
        if (this.compactState) {
          await out.send(action.chatId, "🗜 Compaction already in progress — use the Stop button to abort");
          return;
        }
        const controller = new AbortController();
        this.compactState = { chatId: action.chatId, draftId: 0, stopRequested: false, controller };
        const onDone = (ok: boolean, detail?: string): void => {
          void this.finishCompact(ok, detail); // stamp the draft, then persist (the state guards re-entry)
        };
        const fail = (err: unknown): void => onDone(false, err instanceof Error ? err.message : String(err));
        const busy = !pi.isIdle();
        if (busy) {
          // FIRST: abort the in-flight run so its persistent error lands before our draft.
          try {
            pi.compact(onDone, action.instructions);
            await pi.waitForIdle(); // wrapped in index.ts: also waits for the mirror to finish flushing the aborted run
          } catch (err) {
            fail(err); // e.g. no live pi context — the state must be finalized either way
            return;
          }
          if (!this.compactState) return; // fast path: onDone already stamped (or a Stop landed)
        }
        // The in-progress state: an ephemeral draft (never a message) with the
        // Stop button — pressing it aborts the compaction's LLM call (the
        // session_before_compact hook watches this.compactState's controller).
        let draftUp = false;
        if (!this.compactState.stopRequested) {
          const draftId = COMPACT_DRAFT_ID_BASE + ++this.compactDraftSeq;
          draftUp = await out
            .sendDraft(action.chatId, draftId, COMPACT_DRAFT, true /* canStop */, true /* keepOnStop — the bot persists it as the stamped result */)
            .catch(() => false);
          if (!this.compactState) return; // onDone raced past the draft send
          if (draftUp) {
            this.compactState.draftId = draftId;
            this.armCompactHeartbeat(); // the draft expires after ~30 s — keep it alive during the LLM call
          }
        }
        if (!busy) {
          try {
            pi.compact(onDone, action.instructions);
          } catch (err) {
            fail(err);
          }
        }
        return;
      }
      case "cmdRun": {
        // The nonce was minted in answerInlineQuery; unknown/evicted → no-op.
        const name = this.lookupRun(action.nonce);
        if (name === undefined) return;
        await this.runSessionCommand(action.chatId, name, "");
        return;
      }
      case "cmdSend":
        // Typed @bot /name args — the user's own message is the echo; no ack.
        await this.runSessionCommand(action.chatId, action.name, action.args);
        return;
      case "cmdTerminal":
        await out.send(action.chatId, `🖥 /${action.name} is a terminal-only command — run it in the Pi TUI.`, { parseMode: null });
        return;
      case "importSet": {
        // /import <path>: import (switch to) an existing session file — the
        // same rules as the session list (idle only; instance replacement).
        if (!action.path) {
          await out.send(action.chatId, "Usage: /import <path-to-session.jsonl>");
          return;
        }
        if (action.path === pi.currentSessionPath()) {
          await out.send(action.chatId, "Already active.");
          return;
        }
        if (!pi.isIdle()) {
          await out.send(action.chatId, "Agent is busy — send /stop first.");
          return;
        }
        await this.doSwitch(action.chatId, action.path);
        return;
      }
      case "new": {
        const ackMsg = await out.send(action.chatId, "🔄 Creating new session…");
        // The ack message's id rides with the pending action: the REPLACEMENT
        // instance (onSessionReplaced) edit-stamps it with ✔️ before the card.
        cfg.pendingAction = {
          type: "new",
          chatId: action.chatId,
          ...(ackMsg !== undefined ? { ackMsgId: ackMsg } : {}),
        };
        await this.deps.persist(); // awaited BEFORE newSession — the replacement instance reads it
        pi.newSession();
        return;
      }
      case "reload":
        if (!pi.isIdle()) {
          await out.send(action.chatId, "Agent is busy — send /stop first.");
          return;
        }
        cfg.pendingAction = { type: "reload", chatId: action.chatId };
        await this.deps.persist(); // the replacement instance reads it on session_start
        const reloadingMsg = await out.send(action.chatId, "🔄 Reloading extensions…");
        pi.reload((ok, detail) => {
          if (ok) {
            // Confirmed: stamp the original message with ✔️ (best effort)
            if (reloadingMsg !== undefined) this.stamp(action.chatId, reloadingMsg, "🔄 Reloading extensions… ✔️");
            return;
          }
          // Failure: the old instance is still alive — a failed send must not
          // become an unhandled rejection
          void out.send(
            action.chatId,
            `⚠️ Reload failed${detail ? `: ${detail}` : ""} (bot keeps running — check the TUI)`,
            { parseMode: null }
          ).catch(() => { /* best effort */ });
        });
        return;
      case "sessions":
        await this.handleSessions(action.chatId);
        return;
      case "sessionActivate":
        await this.handleSessionActivate(action);
        return;
      case "modelList":
        await this.handleModelList(action.chatId);
        return;
      case "modelSet":
        await this.handleModelSet(action);
        return;
      case "thinkingList":
        await this.handleThinkingList(action.chatId);
        return;
      case "thinkingSet":
        await this.handleThinkingSet(action);
        return;
      case "nameSet":
        if (!action.name) {
          await out.send(action.chatId, "Usage: /name <text>");
          return;
        }
        pi.setSessionName(action.name);
        await out.sendRich(action.chatId, [
          { type: "paragraph", text: ["📌 Renamed to ", { type: "bold", text: action.name }, "."] },
        ]);
        return;
      case "killAsk": {
        const nonce = `k${++this.oneShotSeq}`;
        const blocks: TgBlock[] = [{ type: "paragraph", text: "⚠️ This terminates the Pi process — the bot goes silent until Pi restarts. Sure?" }];
        const id = await out.sendRich(action.chatId, blocks, {
          replyMarkup: {
            inline_keyboard: [[{ text: "☠ Yes, kill", callback_data: CB.kill(true, nonce) }, { text: "No", callback_data: CB.kill(false, nonce) }]],
          },
        });
        if (id !== undefined) this.oneShot.set(nonce, { chatId: action.chatId, messageId: id, blocks });
        return;
      }
      case "kill": {
        if (!action.nonce) return; // a callback without a nonce is inert
        const p = this.consumeOneShot(action.nonce);
        if (!p) return; // stale tap — the question is already stamped
        if (!action.yes) {
          await this.stampOneShot(p, "✅ Kept running — Pi is still alive.");
          return;
        }
        await this.stampOneShot(p, "☠ Shutting down…");
        await out.send(action.chatId, "👋 Shutting down pi… (bot goes silent)");
        pi.shutdown();
        return;
      }
      case "clear":
        await this.handleClear(action);
        return;
      case "dialogAnswer":
        // Stale taps (unknown/answered id) are silent: the stamp edit already
        // removed the keyboard, so this is a same-batch double tap at worst.
        this.deps.dialogs?.tgAnswer(action.dialogId, { kind: "option", index: action.index });
        return;
      case "dialogCancel":
        this.deps.dialogs?.tgAnswer(action.dialogId, { kind: "cancel" });
        return;
      case "dialogText": {
        const id = this.deps.dialogs?.dialogIdForMessage(action.replyToMessageId);
        if (id !== undefined) this.deps.dialogs?.tgAnswer(id, { kind: "text", text: action.text });
        return;
      }
      case "dialogPlain":
        // Plain-message fallback (no reply-to): the router already matched the
        // text against a pending text-answer dialog — deliver as its answer.
        this.deps.dialogs?.tgAnswer(action.dialogId, { kind: "text", text: action.text });
        return;
    }
  }

  /**
   * Executes a session command by name (inline picker taps + typed
   * `@bot /name args`), dispatching on the LIVE session command table:
   * mapped built-ins reuse the existing TG flows, resource commands go
   * through pi's prompt() (extension commands execute; templates/skills
   * expand), terminal-only built-ins get the 🖥 explanation. Unknown names
   * are NEVER dispatched (safety: only the live table's names are legal).
   */
  private async runSessionCommand(chatId: number, name: string, rest: string): Promise<void> {
    const { out, pi } = this.deps;
    const table = mergeCommands(pi.getCommands());
    const d = dispatchFor(name, rest, table);
    if (!d) {
      await out.send(chatId, `⚠️ Unknown command /${name} — it may have been removed.`, { parseMode: null });
      return;
    }
    if (d.type === "terminal") {
      await out.send(chatId, `🖥 /${d.name} is a terminal-only command — run it in the Pi TUI.`, { parseMode: null });
      return;
    }
    if (d.type === "action") {
      // Reuse the existing flow (status card, model picker, kill question…).
      await this.handle(actionForDecision(d, chatId)!);
      return;
    }
    // Resource command — same guards as a text prompt (B6): a manual
    // compaction in flight swallows prompts, and a busy agent is refused
    // (the tap has nowhere to queue — plain steer-queueing is for text).
    if (this.compactState) {
      await out.send(chatId, "🗜 Compaction already in progress — try again after it finishes");
      return;
    }
    if (!pi.isIdle()) {
      await out.send(chatId, "⚡️ Agent is busy — send /stop first, then retry.");
      return;
    }
    // A resource command (skill/template) starts its OWN run — it is not the
    // run the user asked to stop: reset abortOnStart or onAgentStart would
    // abort this command's run the moment it starts.
    this.abortOnStart = false;
    this.clearAbortOnStartTimer();
    try {
      pi.runCommand(d.name, d.args);
    } catch (err) {
      await out.send(chatId, `⚠️ /${name}: ${err instanceof Error ? err.message : String(err)}`, { parseMode: null });
    }
  }

  private async handleSessions(chatId: number): Promise<void> {
    const { out, pi, cfg, state } = this.deps;
    const infos = await pi.listSessions();
    const sorted = [...infos].sort((a, b) => b.modified - a.modified).slice(0, cfg.maxSessionList);
    const items: SessionListItem[] = sorted.map((s) => ({
      path: s.path,
      id: s.id,
      name: s.name,
      firstMessage: s.firstMessage,
      modified: s.modified,
      messageCount: s.messageCount,
    }));
    state.setSessionList(items);
    if (items.length === 0) {
      await out.send(chatId, "No sessions for this project yet.");
      return;
    }
    const current = pi.currentSessionPath();
    const keyboard = items.map((it, i) => {
      const raw = it.name ?? (it.firstMessage ? it.firstMessage.slice(0, 40) : it.id.slice(0, 8));
      const star = it.path === current ? "★ " : "";
      return [{ text: `${star}${escapeHtml(raw)} — ${it.messageCount} msgs, ${timeAgo(it.modified)}`, callback_data: CB.session(i) }];
    });
    await out.send(chatId, `Sessions for this project (newest first) — tap to switch:`, {
      replyMarkup: { inline_keyboard: keyboard },
    });
  }

  private async handleSessionActivate(action: Extract<TgAction, { kind: "sessionActivate" }>): Promise<void> {
    const { out, pi, state } = this.deps;
    const item = state.sessionAt(action.index);
    if (!item) {
      await out.send(action.chatId, "⚠️ List expired — send /sessions again.");
      return;
    }
    if (item.path === pi.currentSessionPath()) {
      await out.send(action.chatId, "Already active.");
      return;
    }
    if (pi.isIdle()) {
      await this.doSwitch(action.chatId, item.path);
      return;
    }
    // A switch cannot wait for the current turn to end (a mid-run session
    // replacement would destroy the in-flight mirror draft): plain refusal —
    // the user must /stop first.
    await out.send(action.chatId, "Agent is busy — send /stop first.");
  }

  private async doSwitch(chatId: number, path: string): Promise<void> {
    const { cfg, out, pi } = this.deps;
    cfg.pendingAction = { type: "activate", chatId, path };
    await this.deps.persist();
    await out.send(chatId, "🔄 Switching session…");
    pi.switchSession(path); // instance replacement; onSessionReplaced posts card + clear question
  }

  private async handleModelList(chatId: number): Promise<void> {
    const { out, pi, state } = this.deps;
    const scoped = pi.scopedModels();
    const models = scoped.length > 0 ? scoped.map((s) => s.model) : pi.allModels();
    if (models.length === 0) {
      await out.send(chatId, "No models available.");
      return;
    }
    state.setModelList(models.map((m) => m.id));
    const current = pi.currentModel()?.id;
    const keyboard = models.map((m, i) => [{ text: `${m.id === current ? "★ " : ""}${escapeHtml(m.name)}`, callback_data: CB.model(i) }]);
    await out.send(chatId, "Model:", { replyMarkup: { inline_keyboard: keyboard } });
  }

  private async handleModelSet(action: Extract<TgAction, { kind: "modelSet" }>): Promise<void> {
    const { out, pi, state } = this.deps;
    const id = state.modelAt(action.index);
    if (!id) {
      await out.send(action.chatId, "⚠️ List expired — send /models again.");
      return;
    }
    if (!(await pi.setModel(id))) {
      await out.send(action.chatId, `⚠️ Unknown model: ${escapeHtml(id)}`);
      return;
    }
    const now = pi.currentModel();
    await out.send(action.chatId, `✓ Model set to ${escapeHtml(now?.name ?? id)}.`);
  }

  private async handleThinkingList(chatId: number): Promise<void> {
    const { out, pi, state } = this.deps;
    const model = pi.currentModel();
    if (!model) {
      await out.send(chatId, "No model selected.");
      return;
    }
    const levels = supportedThinkingLevels(model);
    state.setThinkingList(levels);
    const current = pi.currentThinking();
    const keyboard = levels.map((l, i) => [{ text: `${l === current ? "★ " : ""}${l}`, callback_data: CB.thinking(i) }]);
    await out.send(chatId, `Thinking level for ${escapeHtml(model.name)}:`, { replyMarkup: { inline_keyboard: keyboard } });
  }

  private async handleThinkingSet(action: Extract<TgAction, { kind: "thinkingSet" }>): Promise<void> {
    const { out, pi, state } = this.deps;
    const level = state.thinkingAt(action.index);
    if (!level) {
      await out.send(action.chatId, "⚠️ List expired — send /thinking again.");
      return;
    }
    pi.setThinkingLevel(level);
    await out.send(action.chatId, `✓ Thinking: ${level}.`);
  }

  /** Consume the tap's one-shot question (stale nonce → silent ignore). */
  private consumeOneShot(nonce: string | undefined): { chatId: number; messageId: number; blocks: TgBlock[] } | undefined {
    if (!nonce) return undefined;
    const p = this.oneShot.get(nonce);
    if (!p) return undefined; // stale: already answered, or a newer question replaced it
    this.oneShot.delete(nonce);
    return p;
  }

  /** Stamp the question in place: original blocks + a status line, NO keyboard —
    * the edit removes it (Bot API: editMessageText without reply_markup drops
    * the inline keyboard), so the stamped message can never be tapped again. */
  private async stampOneShot(p: { chatId: number; messageId: number; blocks: TgBlock[] }, line: string): Promise<void> {
    await this.deps.out.editRich(p.chatId, p.messageId, [...p.blocks, { type: "paragraph", text: line }]).catch(() => {});
  }

  private async handleClear(action: Extract<TgAction, { kind: "clear" }>): Promise<void> {
    const { out, state, sleep } = this.deps;
    if (!action.nonce) return; // a callback without a nonce is inert
    const p = this.consumeOneShot(action.nonce);
    if (!p) return; // stale tap — the question is already stamped
    if (!action.doIt) {
      await this.stampOneShot(p, "✅ Kept — chat history stays.");
      return;
    }
    const ids = state.drainSent();
    if (ids.length === 0) {
      await this.stampOneShot(p, "✅ Nothing to clear.");
      return;
    }
    await this.stampOneShot(p, "🧹 Clearing…");
    await out.send(action.chatId, `🧹 Clearing ${ids.length} messages…`);
    let cleared = 0;
    for (const id of ids) {
      try {
        await out.delete(action.chatId, id);
        cleared++;
      } catch {
        /* already gone */
      }
      await sleep(50); // stay under Telegram rate limits
    }
    await out.send(action.chatId, `✓ Cleared ${cleared}/${ids.length} bot messages. Your own messages stay — Telegram doesn't let a bot delete them.`);
  }
}
