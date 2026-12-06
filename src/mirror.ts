/**
 * Single-draft LLM mirroring on top of the rich draft (Bot API 10.2).
 *
 * One richMessageDraft carries the whole run: a chronological work log
 * (narration, tool calls with params collapsed and errors visible, user
 * prompts, provider errors), the in-flight message text (the tail), and a
 * bottom line. While working the <tg-thinking> spinner sits below the tail.
 * The clean end is a three-step split: the draft gets the COMPLETED STATE
 * (spinner out, `Completed ✔️` at the end of the work, NO divider, then the
 * answer — the final composed message is visible in the draft), then
 * message 1 persists as the work log + `Completed ✔️` (the answer is CUT —
 * this send also finalizes the draft: per the Bot API any message sent to the
 * chat instantly clears the ephemeral draft, and sendRichMessage has no
 * draft_id), and the answer is sent as message 2 — its own regular
 * richMessage. End state: the tool log is the previous message, the answer
 * the new one. Error ends stay single messages (the `⚠️ error: …` block at
 * the end of the work, the partial answer + `⚠ incomplete` — no `⚠ Error`
 * marker, no divider). An error end does NOT finalize at agent_end: pi
 * auto-retries retryable provider errors (429/5xx/…) after 2 s/4 s/8 s
 * backoffs, and recovery compactions can run — all inside the prompt's
 * continuation loop, all BEFORE agent_settled (verified in pi 0.84.4/0.85.0
 * dist: settled fires in the finally of _runAgentPrompt, after the whole
 * loop). While the stream is open the draft stays alive (heartbeat) with
 * the ⚠️ line, a full-width `---` divider, and the <tg-thinking> spinner
 * below it (pi is still working). When agent_settled arrives with the run
 * still a live error end, the error log is persisted immediately — the
 * stream cannot continue anymore. If a retry's agent_start comes first, it
 * CARRIES OVER the un-persisted work log (the user's successful tool calls
 * are not wiped from the draft; the continued run's final message carries
 * the whole story). The grace timer (cfg `errorSettleMs`, 5 s default) is
 * the backstop only: it persists the log if agent_settled is lost. Each
 * error end re-arms it.
 *
 * (2026-09-04 regression fix: a 502 mid-run used to wipe the live draft —
 * onAgentStart cleared the log unconditionally, so the retried run's first
 * (re-executed, failing) call became the only visible block.)
 *
 * A tool-carrying message commits its text to the log at message_end (the
 * tail clears — the text keeps its place); a stop/length message with no tool
 * calls confirms the run (the tail becomes the answer under the marker).
 * (2026-09-03 flow revision: the old two-draft log/slot design collapsed
 * into one message.)
 *
 * Queued (steer/follow-up) messages, 2026-10-12: delivered MID-run (the
 * draft is working) → the pre-queue work is segmented as a persistent
 * message and the draft re-spawned at the BOTTOM of the chat
 * (moveDraftToBottom). Delivered AFTER the confirming message (the segment
 * is already finalized — phase "finalized") → pi STILL injects the message
 * inside the same agent run (agent-loop polls getSteeringMessages after the
 * turn; agent_end fires only after the continuation — NO new agent_start
 * comes), so the mirror RE-ARMS as a fresh run segment (the user branch of
 * onAssistantStart → rearmForQueuedContinuation): fresh log, fresh usage,
 * fresh draft below the segment's final messages. Without the re-arm the
 * continuation is invisible in Telegram (no draft, no final message) while
 * the TUI shows it working (field report 2026-10-12).
 *
 * Draft sending is paced and self-limiting (Bot API allows ~1 msg/s per chat
 * and a 429 must never cascade into a request flood):
 *  - at most ONE draft call in flight; later updates
 *    coalesce into a single follow-up with the latest content;
 *  - the success cooldown (streamEditMs) is shared by all senders (stream
 *    updates, tool events, heartbeat) — no bursts in the same second;
 *  - failure cooldown honors the 429 retry_after (streamEditMs otherwise;
 *    a long quiet window for 400s, which cannot heal without new content);
 *  - notifications are state-change only: first failure, one re-note per 5
 *    min while failing, one recovery note.
 *
 * Mute level = fully silent: no drafts, no final messages.
 * Minimal = visible text only: the draft streams narration + answer (no tool
 * or thinking lines), and a clean end finalizes as ONE persistent message
 * instead of the m1/m2 split (see finalize).
 */
import type { Out } from "./session-bridge.ts";
import type { TelegramState } from "./state.ts";
import type { OutputLevel, TelegramConfig } from "./config.ts";
import { RICH_CAP, DRAFT_TAIL_CAP, escapeHtml, toolArgsJson, extractWhy, chunkText, type ToolState } from "./markdown.ts";
import { mdToBlocks, foldBlocks, tailBlocks, chunkBlocks, blocksToPlainText, blocksLen, blockCount, type TgBlock, type TgRichText } from "./rich-blocks.ts";
import { TgError, FileAccessError } from "./telegram-client.ts";
import { preflightAndGroupFiles, formatUploadProgressParts, type ExcludedFile, type UploadProgressEvent } from "./files.ts";
import type { OutFile } from "./files.ts";

export interface MirrorMessage {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  /** The message's token usage (pi's Usage, projected — input/output only). */
  usage?: { input?: number; output?: number };
}


// ─────────────────────────── Work log model (single draft) ───────────────────────────

/**
 * One committed, chronological block of the work log (message 1). Each block
 * renders on its own lines; the blocks builder separates blocks structurally.
 */
export type LogBlock =
  | { type: "narration"; text: string } // a demoted message's visible text, verbatim markdown
  | {
      type: "tool";
      id: string; // toolCallId — tool_execution_* events stamp these by id
      name: string;
      argsJson: string;
      why?: string;
      state: ToolState;
      errorText?: string;
    }
  | { type: "prompt"; text: string } // user follow-ups while running (ui_prompt)
  | { type: "agentError"; text: string } // provider/API failures, in the order they happened
  | { type: "fileWarning"; text: string }; // a skipped outbound attachment (staged file that failed validation)

/** The bottom line of the mirror message (its LAST block). */
export type BottomLine =
  | { kind: "thinking"; word: string } // working: <tg-thinking>word…</tg-thinking>
  | { kind: "compact"; status: string } // auto-compact in flight (lane 2): <tg-thinking>status</tg-thinking>
  | { kind: "done" } // clean end: Completed ✔️
  | { kind: "error"; text: string; thinking?: boolean; word?: string } // error end: ⚠️ error: <text> (text pre-escaped; "" → no line); thinking → stream still open (pi may retry): `---` divider + spinner below the ⚠️ line
  | { kind: "aborted" } // stop end: ⚠️ Request was aborted
  | { kind: "paused" } // dialog segment (pauseForDialog): '⏸️ Paused — answer the dialog below'
  | { kind: "queued" }; // queued-message segment (moveDraftToBottom): '⚡️ Processing queued message…'

/**
 * Render the single mirror message: committed blocks + the in-flight tail
 * (the current message's text) + the bottom line, each separated by one
 * blank line. Layout by bottom kind:
 *  - thinking / compact (while working): [blocks] [tail] [blank line]
 *    <tg-thinking>… ↑<in> ↓<out></tg-thinking> — the spinner (or the
 *    auto-compact status) stays LAST, below the; the run's token usage sits
 *    INSIDE the tag (the rich renderer treats the tag as its own line —
 *    text after the closing tag wraps to the next line, observed live — so
 *    inside is the only same-line placement), below
 *    streaming text; whenever there is any text above it (blocks and/or the
 *    tail), an extra blank line (an NBSP paragraph — a bare `---` right
 *    above the spinner was tried and rejected: it collides with the
 *    <details> handle under tool blocks; the error-end divider below works
 *    because the ⚠️ line sits between the blocks and the line) separates
 *    the two (nothing above the spinner → no blank line).
 *  - error with thinking (error end, stream still open — pi may auto-retry):
 *    [blocks] [tail] [⚠️ line] [---] <tg-thinking>…</tg-thinking> — the
 *    full-width `---` divider separates the ⚠️ line from the spinner (pi is
 *    still working). LIVE-DRAFT ONLY: the finalized message drops the
 *    divider and the spinner (see the error bullet below). (No ⚠️ line — no
 *    errorMessage — → the classic NBSP gap like plain thinking.)
 *  - done (clean end, finalized): [blocks] [Completed ✔️] [tail]
 *    — the marker sits at the end of the work (after the tool blocks), then
 *    the answer. NO divider: the answer is split into its own message anyway,
 *    so the log part needs no horizontal line.
 *  - error / aborted (finalized end states, D3/D4): [blocks]
 *    [tail (+ ⚠ incomplete)] [⚠️ line] — the ⚠️ line is the BOTTOM line
 *    (LAST), never a log-area block: `⚠️ error: <msg>` for error ends,
 *    `⚠️ Request was aborted` for stop ends. The PERSISTENT error message
 *    ends with a `---` when it has content beyond the bare ⚠️ line (the
 *    aborted bottom never gets one). (On a pi retry the carried error
 *    becomes a log block — see Mirror.onAgentStart — and it keeps a `---`
 *    AFTER it whenever content follows, so the retry-window divider does
 *    not vanish when the retry's first block lands.)
 * The SAME builder renders live drafts and the final persistent send, so
 * the finalize transition cannot drift from what the draft showed.
 */
/**
 * Human-readable token count for the usage display: raw below 1k, one-decimal
 * k/m above (trailing .0 dropped) — `567`, `12.5k`, `1.5m`.
 */
export function fmtTokens(n: number): string {
  const f = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(1));
  if (n < 1_000) return String(n);
  if (n < 999_500) return `${f(Math.round((n / 1_000) * 10) / 10)}k`;
  return `${f(Math.round((n / 1_000_000) * 10) / 10)}m`;
}

/**
 * USD amount for the session card's cost line (adaptive precision — the
 * line is only shown for cost > 0, so this never renders a misleading
 * $0.00 for a visible line): `$1.23` ≥ $1, `$0.452` ≥ $0.01, `$0.0045` below.
 */
export function fmtUsd(n: number): string {
  return n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(4)}`;
}

/**
 * The detail of a compact success string, shared by the manual and auto
 * lanes: `105,414 → 32,876 tokens` (before + after) or `105,414 tokens`
 * (before only — the auto lane falls back to this when the post-compact
 * count cannot be derived). `undefined` = no usable before count → the
 * string carries no detail at all.
 */
export function compactTokenDetail(before?: number, after?: number): string | undefined {
  if (typeof before !== "number" || !Number.isFinite(before)) return undefined;
  const b = before.toLocaleString("en-US");
  return typeof after === "number" && Number.isFinite(after)
    ? `${b} → ${after.toLocaleString("en-US")} tokens`
    : `${b} tokens`;
}

/** The run's usage suffix for a bottom line — ` ↑<in> ↓<out>` — or "" until the first usage arrives. */
function tokensSuffix(t?: { input: number; output: number }): string {
  const i = t?.input ?? 0;
  const o = t?.output ?? 0;
  return i > 0 || o > 0 ? ` ↑${fmtTokens(i)} ↓${fmtTokens(o)}` : "";
}

/**
 * One tool log block → blocks: [💭 why] + the call + [pre error].
 * ALWAYS collapsed details(⚙ name state → pre json) — in both the live
 * draft and the finalized persistent send (the 2026-10-08 uncollapsed
 * draft experiment was reverted 2026-10-11).
 */
function toolBlocks(b: Extract<LogBlock, { type: "tool" }>): TgBlock[] {
  const out: TgBlock[] = [];
  if (b.why) out.push({ type: "paragraph", text: [`💭 `, { type: "italic", text: `"${b.why}"` }] });
  out.push({
    type: "details",
    summary: `⚙ ${b.name} ${b.state}`,
    blocks: [{ type: "pre", text: b.argsJson, language: "json" }],
    is_open: false,
  });
  if (b.state === "✖" && b.errorText) out.push({ type: "pre", text: b.errorText });
  return out;
}

/**
 * The blocks-tier mirror builder: committed log blocks + the in-flight tail
 * + the bottom line, in one layout. The SAME array feeds live drafts (the
 * `thinking` block stays — it is draft-only) and persistent sends (the
 * caller strips `thinking` + the NBSP gap before sending).
 */
export function mirrorBlocks(log: LogBlock[], opts: { tail?: string; bottom: BottomLine; tokens?: { input: number; output: number }; heal?: boolean }): TgBlock[] {
  // heal (drafts only): md4x closes half-typed emphasis/fence constructs in
  // the in-flight text; persistent sends keep them literal (never "completed")
  const heal = opts.heal ?? false;
  const suffix = tokensSuffix(opts.tokens);
  const tail = opts.tail && opts.tail.trim() ? mdToBlocks(opts.tail, { heal }) : [];
  const bottom = opts.bottom;
  const parts: TgBlock[] = [];
  const bottomText = bottomLineText(bottom);
  log.forEach((b, i) => {
    if (b.type === "tool") parts.push(...toolBlocks(b));
    // narration is LLM text → full markdown conversion (plan spec: "narration →
    // mdToBlocks(text)"). prompt/agentError are short bot strings → raw paragraph.
    else if (b.type === "narration") parts.push(...mdToBlocks(b.text, { heal }));
    else if (b.type === "fileWarning") parts.push({ type: "paragraph", text: `⚠️ ${b.text}` });
    else parts.push({ type: "paragraph", text: b.type === "agentError" ? `⚠️ error: ${b.text}` : b.text });
    if (b.type === "agentError" && (i < log.length - 1 || tail.length > 0 || bottomText !== "")) parts.push({ type: "divider" });
  });
  const para = (text: string): TgBlock => ({ type: "paragraph", text });
  if (bottom.kind === "done") {
    parts.push(para(`Completed ✔️${suffix}`));
    parts.push(...tail);
    return parts;
  }
  parts.push(...tail);
  if (bottom.kind === "error" && bottom.thinking) {
    if (bottomText) parts.push(para(bottomText));
    if (parts.length > 0) parts.push(bottomText ? { type: "divider" } : para("\u00a0"));
    parts.push({ type: "thinking", text: `${bottom.word ?? "Working"}…${suffix}` });
    return parts;
  }
  if (bottom.kind === "thinking" || bottom.kind === "compact") {
    if (parts.length > 0 && parts[parts.length - 1]?.type !== "divider") parts.push(para("\u00a0"));
    const label = bottom.kind === "thinking" ? `${bottom.word}…` : bottom.status;
    parts.push({ type: "thinking", text: `${label}${suffix}` });
    return parts;
  }
  if (bottomText) parts.push(para(bottomText));
  if (bottom.kind === "error" && bottomText && parts.length > 1) parts.push({ type: "divider" });
  return parts;
}

/**
 * The m3 upload progress draft's blocks: ONE paragraph — the header line, a
 * newline, the 10-slot bar as inline `code`, the shared-unit size pair, and
 * (multi-file only) the Current: line. blocksToPlainText renders exactly the
 * 2-line / 3-line spec text the tests assert.
 */
export function uploadProgressBlocks(input: Parameters<typeof formatUploadProgressParts>[0]): TgBlock[] {
  const parts = formatUploadProgressParts(input);
  const text: TgRichText = [parts.headerLine, "\n", { type: "code", text: parts.bar }, ` ${parts.sizePair}`];
  if (parts.currentLine !== undefined) text.push("\n", parts.currentLine);
  return [{ type: "paragraph", text }];
}

export function bottomLineText(bottom: BottomLine): string {
  switch (bottom.kind) {
    case "thinking":
      return `<tg-thinking>${bottom.word}…</tg-thinking>`;
    case "compact":
      return `<tg-thinking>${bottom.status}</tg-thinking>`;
    case "done":
      return "Completed ✔️";
    case "error":
      return bottom.text ? `⚠️ error: ${bottom.text}` : ""; // no message → no line
    case "aborted":
      return "⚠️ Request was aborted";
    case "paused":
      return "⏸️ Paused — answer the dialog below"; // the dialog-segment's bottom line (the dialog message follows)
    case "queued":
      return "⚡️ Processing queued message…"; // the queued-message segment's bottom line (the fresh draft follows, below it)
  }
}

/**
 * The level's render filter over the work log: `full` → all blocks (the SAME
 * array — no copy); `minimal` → visible text only (narration blocks, the TUI
 * white text; tool / prompt / agentError lines are dropped); `mute` → nothing
 * (the pipeline is gated before rendering — this is the defensive total).
 */
export function blocksForLevel(level: OutputLevel, blocks: LogBlock[]): LogBlock[] {
  if (level === "full") return blocks;
  if (level === "minimal") return blocks.filter((b) => b.type === "narration");
  return [];
}

/**
 * Display text of a `tool_execution_end` result: a string passes through,
 * an `AgentToolResult` contributes its text parts (images skipped), anything
 * else is empty (the ✖ block then shows just the ✖ stamp).
 */
export function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  const c = (result as { content?: unknown } | null | undefined)?.content;
  if (Array.isArray(c))
    return c
      .filter(
        (p): p is { type: string; text: string } =>
          typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string",
      )
      .map((p) => p.text)
      .join("\n");
  return "";
}

export function assistantText(msg: MirrorMessage): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .map((p) => (typeof p === "object" && p !== null && "text" in p ? String((p as { text: unknown }).text) : ""))
      .join("");
  return "";
}

/** Random verbs for the working spinner — a new one at most every
 *  THINKING_WORD_MIN_INTERVAL_MS, so the label doesn't flicker. */
export const THINKING_WORDS = [
  // Classic & contemplative
  "Pondering",
  "Deliberating",
  "Contemplating",
  "Ruminating",
  "Discerning",
  "Envisioning",
  "Distilling",
  "Synthesizing",
  "Weaving",
  "Sculpting",
  "Harmonizing",
  "Awakening",
  "Unfolding",
  "Manifesting",
  "Illuminating",
  "Adapting",
  "Focusing",
  "Absorbing",
  "Evolving",
  "Shaping",
  // Sci-fi & latent-space AI
  "Grokking",
  "Deepdreaming",
  "Superposing",
  "Entangling",
  "Annealing",
  "Crystallizing",
  "Coalescing",
  "Resonating",
  "Materializing",
  "Mentating",
  "Subliming",
  "Transcending",
  "Eigenfolding",
  "Neuroweaving",
  "Mindforging",
  "Thoughtcasting",
  "Phaseshifting",
  "Aetherizing",
  "Holoforging",
  "Starforging",
  // Arcane & alchemical magic
  "Transmuting",
  "Conjuring",
  "Divining",
  "Channeling",
  "Incanting",
  "Auguring",
  "Scrying",
  "Alchemizing",
  "Spellweaving",
  "Runecasting",
  "Enchanting",
  "Thaumaturging",
  "Communing",
  "Concocting",
  "Soothsaying",
  "Summoning",
  // Retro-future mainframe
  "Cogitating",
  "Cerebrating",
  "Positronizing",
  "Reticulating",
  "Energizing",
  "Recombobulating",
  "Transducing",
  "Chronosynching",
  "Frobnicating",
];

/** The thinking word changes at most once per this many ms (no label flicker). */
export const THINKING_WORD_MIN_INTERVAL_MS = 5000;
/** The live draft's bottom line while a pi auto-compact is in flight (C1). */
export const AUTO_COMPACT_STATUS = "🗜 Auto-compacting…";
/** The stamped log line a successful auto-compact appends (C2, without the detail). */
export const AUTO_COMPACT_DONE_TEXT = "🗜 Context auto-compacted ✔️";

/** A 400 means this content is unparseable — quiet long cooldown; the same content cannot heal. */
/**
 * Run-draft ids are random integers in 1 .. RUN_DRAFT_ID_MAX - 1. The ceiling
 * keeps the run's draft lane clear of the compact-draft lane (the bridge's
 * COMPACT_DRAFT_ID_BASE = 1_000_000 + seq) — a live compact stream may share
 * the chat with the run's draft, so the ranges must never overlap.
 */
const RUN_DRAFT_ID_MAX = 1_000_000;
const DRAFT_400_COOLDOWN_MS = 60_000;
/** While a draft keeps failing, re-notify at most this often (dead channel ≠ silent one). */
const DRAFT_FAIL_RENOTIFY_MS = 300_000;
/** A ✖ block's error text is capped this long AFTER HTML escaping (the <pre> stays readable). */
const TOOL_ERROR_TEXT_CAP = 400;
/** Persistent sends (the final m1/m2) retry up to 3 times with this backoff. */
const RETRY_BACKOFF_MS = [1000, 2000, 4000];
const PERSIST_ATTEMPTS = 3;

/** Cap a raw error text so its HTML-escaped rendering stays within `cap` chars (+1 for the "…"). */
function capText(raw: string, cap: number): string {
  // the blocks tier renders pre text verbatim — the cap is a plain length cap
  // (the HTML-rung escape-budget loop retired with the markdown/html tiers)
  return raw.length <= cap ? raw : raw.slice(0, cap) + "…";
}

export interface MirrorDeps {
  out: Out;
  state: TelegramState;
  cfg: TelegramConfig;
  getChatId(): number | undefined;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /**
   * Surfaced on draft failure state changes only: first failure (error), a
   * periodic "still failing" note while it persists, and recovery (info).
   */
  notify?: (msg: string, level?: "info" | "warning" | "error") => void;
}

/** The immutable per-run delivery snapshot — captured synchronously at
 * the start of deliverFinalizedRun's run, replaced never (fields are read,
 * never mutated). */
interface RunSnapshot {
  log: LogBlock[];
  tail: string;
  endKind: "clean" | "stop" | "error" | undefined;
  endError: string | undefined;
  tokens: { input: number; output: number };
  files: OutFile[];
  draftId: number;
  bottom: BottomLine;
  level: OutputLevel;
}

/** A content part of an assistant message (text | thinking | toolCall). */
interface ContentPart {
  type: string;
  text?: string;
  thinking?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: unknown;
}

function partsOf(msg: MirrorMessage): ContentPart[] {
  const c = msg.content;
  if (typeof c === "string") return c ? [{ type: "text", text: c }] : [];
  if (Array.isArray(c)) return c as ContentPart[];
  return [];
}

export class Mirror {
  private deps: MirrorDeps;
  // run identity & lifecycle
  private runSeq = 0;
  private phase: "work" | "finalized" = "finalized"; // one-way switch
  // the single draft's content: work log + in-flight tail + bottom line
  private log: LogBlock[] = [];
  private draftId = 0; // the run's live draft stream id (0 = no live draft)
  /**
   * The chat's current draft stream id — STABLE across runs (clients do not
   * reliably follow a fresh per-run id — the live-verified regression that
   * killed the per-run-id design, ids 1..7), but NOT a hardcoded constant:
   * a random id is chosen on first spawn (0 = not chosen yet), i.e. fresh on
   * every plugin load — so /reload alone escapes a stuck id. Why not reuse
   * one constant id forever: a draft id the user STOPPED is silently
   * filtered server-side (the API still returns success — wire-log verified
   * 2026-10; a can_stop=false "reset packet" does NOT clear it — field
   * tested), and the state survives reloads/restarts. The only recovery is a
   * new id, so onDraftStopped / a false return rotate stableDraftId (the
   * API-recommended "generate a new unique id per stopped_message_
   * generation").
   */
  private stableDraftId = 0;
  /** A brand-new draft stream id (see stableDraftId). */
  private newDraftId(): number {
    return Math.floor(Math.random() * RUN_DRAFT_ID_MAX) + 1; // 1 .. RUN_DRAFT_ID_MAX - 1
  }
  /** The in-flight message's text — rendered between the log and the spinner. */
  private tail = "";
  /**
   * Outbound files staged by the pi_tg_send_file tool during THIS run (deduped
   * by resolved path, in call order). Sent as m3 at finalize (clean end only);
   * cleared at onAgentStart (fresh runs), onPromptAccepted and finalize's
   * finally; preserved across provider auto-retry carryover and mid-run
   * dialog/queued segments.
   */
  private stagedFiles: { file: OutFile; key: string }[] = [];
  private endKind: "clean" | "stop" | "error" | undefined;
  /**
   * The HTML-escaped errorMessage of the run's error end — its bottom line
   * (D3). NOT a log block: on a pi retry (onAgentStart carryover) it moves
   * into the log as an agentError block, so the retried run's final message
   * carries the whole story.
   */
  private endError: string | undefined;
  /** Lane-2 auto-compact in flight (C1): the bottom line is the status. */
  private autoCompacting = false;
  // Token usage of the CURRENT run (the user's "request"): the committed
  // messages' usage (doneUsage) plus the in-flight message's latest usage
  // (liveUsage). Rendered on the bottom line as ` ↑<in> ↓<out>` (spinner and
  // `Completed ✔️`). Accumulates across pi's auto-retries (a retry carries
  // the run over); reset when a NEW run starts.
  private doneUsage = { input: 0, output: 0 };
  private liveUsage = { input: 0, output: 0 };

  private resetRunUsage(): void {
    this.doneUsage = { input: 0, output: 0 };
    this.liveUsage = { input: 0, output: 0 };
  }

  /** The run's total usage so far (committed + in-flight). */
  private runTokens(): { input: number; output: number } {
    return {
      input: this.doneUsage.input + this.liveUsage.input,
      output: this.doneUsage.output + this.liveUsage.output,
    };
  }
  // pacing
  private nextDraftAt = 0; // earliest time a new draft attempt is allowed (throttle + failure cooldown)
  private forceNext = false; // one-shot: the first send of a new message breaks through the window
  private pending = new Map<number, { content: TgBlock[]; canStop: boolean; run: number }>();
  private inflight: Promise<void> | undefined;
  private drainTimer: unknown;
  // heartbeat
  private hbTimer: unknown;
  // error settle: an error-ended run's log is NOT persisted immediately — pi's
  // auto-retry (2 s backoff) may still be in flight and will CARRY OVER the
  // log (see onAgentStart). This timer is the fallback: if no continuation
  // starts within cfg.errorSettleMs, the log is persisted as the "⚠️ error"
  // message. Armed at every error end, cancelled on carryover / finalization.
  private errorSettleTimer: unknown;
  // thinking word rotation
  private thinkingWord = THINKING_WORDS[0];
  private thinkingWordAt = 0;
  // failure notifications (state-change only)
  private draftFailStreak = 0;
  private draftLastFailNotifyAt = 0;
  // queued-message draft move (moveDraftToBottom)
  /** User messages seen in the current run — the FIRST is the run's own prompt, every LATER one is queued (steer/follow-up) input pi is delivering now. */
  private userMsgsSeen = 0;
  /** A draft move is in flight: the draft pipeline is HELD (no spawn, no send) until the segment send completes, so a stream event cannot re-spawn the draft in its original position before the segment clears it. */
  private movingDraft = false;
  /** agent_settled arrived while the mirror was already finalized — the whole stream is over. A queued-continuation re-arm must then NOT spawn a draft (nothing left to mirror — a stray spinner would heartbeat forever). Reset at every new run (onAgentStart / onPromptAccepted). */
  private streamEndedWhileFinalized = false;
  // settlement: resolves when the current run's finalization (all persistent
  // sends) has fully completed — or when a NEW run starts (a waiter on the
  // old promise must never hang the bridge behind a stale run)
  private settledPromise: Promise<void> | undefined;
  private settledResolve: (() => void) | undefined;
  // Finalization (m1→m2→m3) — STABLE across runs: whenSettled() is re-bound
  // per run by onAgentStart (so waiters never hang on a stale run), but a
  // concurrent new run's draft may only spawn once the in-flight finalize
  // has fully delivered (and isFinalizing() flips false). The chain is
  // resolved strictly when the last queued finalize chain completes.
  private finalizeChain: Promise<void> = Promise.resolve();
  private finalizingCount = 0;
  /** m3's "upload_document" heartbeat (t=0, then every 4s while m3 is in flight). */
  private uploadHeartbeatTimer: unknown;
  // ── m3 upload progress draft (📤 Sending …) — isolated from the run
  // draft's nextDraftAt/pending/inflight pacing so a waiting Run 2 draft
  // spawns immediately at t=0 when deliverFiles finishes.
  private uploadActive = false;
  private uploadDraftChat: number | undefined;
  private uploadDraftId = 0;
  private uploadNextDraftAt = 0; // earliest time the next throttled progress send may go out
  private uploadThrottleTimer: unknown;
  private uploadKeepAliveTimer: unknown; // cfg.draftHeartbeatMs — slow uploads never expire
  private uploadInflight: Promise<void> | undefined;
  private uploadLatest: TgBlock[] | undefined; // latest progress blocks (latest state wins)
  private uploadPending = false; // a tick arrived while a send was in flight — drain after it
  private uploadForce = false; // send past the throttle window (t=0 / re-raise)

  constructor(deps: MirrorDeps) {
    this.deps = deps;
  }

  /**
   * Resolves once the current run has fully settled: its finalization has
   * run to completion, i.e. every persistent send of the finalized message
   * has been delivered (mute level / no chat / already finalized → immediately).
   * Needed because pi's extension runner does NOT await this mirror's
   * fire-and-forget handlers, so `ctx.waitForIdle()` alone resolves before
   * the finalized message has reached Telegram (a /compact draft sent in
   * between would be cleared by it, breaking the abort-error-before-draft
   * ordering).
   */
  whenSettled(): Promise<void> {
    return this.settledPromise ?? Promise.resolve();
  }

  /**
   * Resolves when every in-flight finalize chain completes — the mirror's
   * finalization is the only stream that outlives the run's own settlement.
   * Distinct from whenSettled() (run-scoped, re-bound by onAgentStart): a
   * concurrent run starting mid-finalize must not steal this waiter. It is
   * backed by finalizeChain, which is rebound at the START of each
   * finalize() and resolves in the chain's finally — strictly after the
   * sends and the held-draft spawn, never rejecting.
   */
  whenFinalized(): Promise<void> {
    return this.finalizeChain;
  }

  /** True while a finalize chain is in flight (m1→m2→m3). */
  isFinalizing(): boolean {
    return this.finalizingCount > 0;
  }

  private markSettled(): void {
    this.settledResolve?.();
    this.settledResolve = undefined;
  }

  // ───────────────────────────── run lifecycle ─────────────────────────────

  onAgentStart(): void {
    this.runSeq++;
    // Retry carryover: pi auto-retries retryable provider errors (429/5xx/…) —
    // the continuation's agent_start arrives while the failed run's log is
    // still live (never persisted: error ends skip finalization). CARRY the
    // log over instead of wiping it: the user has been watching those tool
    // calls in the draft, and the continued run's final message must carry
    // the whole story (old blocks → ⚠️ error → retried blocks → marker).
    // The grace timer (armed at the error end) is cancelled — nothing is
    // persisted separately.
    const carryOver = this.phase === "work" && this.endKind === "error";
    this.clearErrorSettle();
    if (carryOver) {
      // The failed run's bottom-line error becomes a LOG block: the retried
      // run's final message must carry the whole story
      // (old blocks → ⚠️ error → new blocks → marker).
      if (this.endError) this.log.push({ type: "agentError", text: `⚠️ error: ${this.endError}` });
    } else if (this.phase !== "work" || this.draftId === 0) {
      // Stale state (a finalized run keeps its old log around) must not leak
      // into the new run. The ONE exception: the live EARLY DRAFT (T6,
      // onPromptAccepted) — no run has ended yet (endKind undefined) and its
      // log holds the auto-compact narration of THIS pending run, already
      // visible in the draft the user has been watching.
      this.log = [];
      this.stagedFiles = [];
      this.resetRunUsage();
    }
    this.tail = "";
    this.endKind = undefined;
    this.endError = undefined;
    this.autoCompacting = false;
    this.nextDraftAt = 0;
    this.forceNext = false;
    this.pending.clear(); // a stale in-flight update from a prior run may settle later; it is gen-guarded
    this.draftFailStreak = 0;
    this.draftLastFailNotifyAt = 0;
    this.userMsgsSeen = 0; // the run's own prompt is its FIRST user message
    this.streamEndedWhileFinalized = false;
    // A new run starts: release any waiter left on the previous run's promise
    // (its finalization, if still in flight, can no longer guarantee the
    // ordering the waiter cares about — a new run already intervened).
    this.markSettled();
    this.settledPromise = new Promise<void>((resolve) => {
      this.settledResolve = resolve;
    });
    this.phase = "work";
    this.startRunDraft();
  }

  /**
   * Spawn the run's draft (spinner) — or no-op when there is nothing to
   * spawn: mute level / not paired yet / a draft is ALREADY live. That last case
   * is the early draft (onPromptAccepted) being taken over by agent_start
   * (same draft id, no second spawn) — or the retry continuation taking over
   * the live error-end draft.
   */
  private startRunDraft(): void {
    if (this.draftId !== 0) return; // a draft is already live (takeover: early draft / retry continuation) — no second send
    if (!this.ensureDraft()) return;
    this.requestUpdate();
  }

  /**
   * Ensure the run's draft exists, spawning it when missing. false = nothing
   * to spawn (no live run / mute level / chat not paired yet). Uses the
   * chat's stableDraftId — chosen (randomly) on first spawn, then stable
   * across runs; a user stop / dead stream rotates it (onDraftStopped /
   * runDraftOnce). See the stableDraftId field for the why.
   */
  private ensureDraft(): boolean {
    if (this.draftId !== 0) return true; // a draft is already live for this run — reuse it
    if (this.finalizingCount > 0) return false; // a finalize is in flight — the draft is held for the finalize-finally
    if (this.phase !== "work") return false;
    if (this.deps.cfg.level === "mute" || this.deps.getChatId() === undefined) return false;
    if (this.stableDraftId === 0) this.stableDraftId = this.newDraftId(); // first spawn of this load: pick a fresh random id
    this.draftId = this.stableDraftId;
    this.armHeartbeat();
    return true;
  }

  /**
   * The user pressed the NATIVE Stop button on the run's draft (the bridge,
   * from the stopped_message_generation update's draft_id): that id is now
   * silently filtered server-side (the API still returns success — wire-log
   * verified 2026-10) and the state survives reloads/restarts; a
   * can_stop=false send does not clear it (field-tested). The ONLY recovery
   * is a new id: rotate stableDraftId (the next spawn streams on the fresh
   * id) and retire the live draft at once (no heartbeat re-sending the dead
   * id) — the run is ending anyway (the bridge aborts it). A foreign id
   * (e.g. a stopped compact draft, 1_000_000 + seq) is a no-op.
   */
  /**
   * The bridge aborted the run while its preflight was still in flight (before
   * pi's agent_start): the T6 early draft is over — nothing will start the run
   * to take the draft over. Retire the live draft, stop its heartbeat, and
   * resolve the pending settlement promise — the bridge's wrapWaitForIdle
   * awaits it (stampAfterIdle), and nothing else would settle it: the run
   * never started, so finalize() will never run and the promise would leak
   * forever. Phase → "finalized" so the next run's onPromptAccepted()
   * performs the full reset instead of early-returning on the stale "work"
   * phase. Idempotent with onDraftStopped (the native stop button rotates the
   * dead id; this only resets the run's state). No-op when there is no live
   * run draft (an early draft that never spawned, or a live run that has
   * started — the abort then goes through the run's own finalization).
   */
  cancelEarlyDraft(): void {
    if (this.phase !== "work") return; // already finalized — nothing to cancel
    this.stopHeartbeat();
    this.draftId = 0;
    // Settle the draft pipeline (same as pauseForDialog / the queued-message
    // move): an update queued behind the throttle window (nextDraftAt) with
    // the drain timer armed would otherwise flush AFTER the cancel —
    // pump() filters only by runSeq, and the draft id is the retired one —
    // reviving the dead draft (or counting a spurious failure + rotating
    // stableDraftId if the id is already gone).
    this.pending.clear();
    if (this.drainTimer !== undefined) {
      this.deps.clearTimer(this.drainTimer);
      this.drainTimer = undefined;
    }
    this.markSettled();
    this.phase = "finalized";
  }

  onDraftStopped(stoppedId: number): void {
    if (stoppedId !== this.draftId && stoppedId !== this.stableDraftId && stoppedId !== this.uploadDraftId) return; // not our stream (e.g. the compact lane)
    this.stableDraftId = this.newDraftId();
    // an upload progress draft on the stopped id is dead server-side too —
    // rotate it whenever it matches (even while settle parks the pump in a
    // retry backoff, so the next attempt raises on the fresh id)
    if (stoppedId === this.uploadDraftId) this.uploadDraftId = this.stableDraftId;
    if (this.draftId === stoppedId) {
      this.draftId = 0;
      this.stopHeartbeat();
    }
  }

  /**
   * The owner chat just became known mid-run (index.ts learn path — e.g. a
   * fresh generation after /reload started a run from a TUI prompt before any
   * owner Telegram message arrived). If the run is live but its draft was
   * never spawned (startRunDraft early-returned on the unknown chat), spawn
   * it NOW with the content accumulated so far. No-op otherwise: no live run,
   * a draft already exists, or the chat is still unknown.
   */
  onChatLearned(): void {
    if (this.phase !== "work") return;
    this.startRunDraft();
  }

  /**
   * The owner's prompt was accepted and dispatched (bridge, BEFORE pi's
   * agent_start): the run's draft (spinner) goes out immediately — the user
   * sees "working" without waiting for the model's first event. A steer into
   * a live run (phase work) is a no-op: that run already owns its draft.
   */
  onPromptAccepted(): void {
    if (this.phase === "work") return; // steer: the live run already owns its draft
    this.log = [];
    this.stagedFiles = [];
    this.resetRunUsage();
    this.tail = "";
    this.endKind = undefined;
    this.endError = undefined;
    this.autoCompacting = false;
    this.nextDraftAt = 0;
    this.forceNext = false;
    this.pending.clear();
    this.clearErrorSettle();
    this.draftFailStreak = 0;
    this.draftLastFailNotifyAt = 0;
    this.userMsgsSeen = 0;
    this.streamEndedWhileFinalized = false;
    // A new run is coming: release waiters left on the previous promise and
    // arm a fresh settlement promise (same contract as onAgentStart).
    this.markSettled();
    this.settledPromise = new Promise<void>((resolve) => {
      this.settledResolve = resolve;
    });
    this.phase = "work";
    this.draftId = 0; // force startRunDraft to spawn a fresh draft id
    this.startRunDraft();
  }

  /**
   * Stage an outbound file for this run (the pi_tg_send_file tool): the file
   * is held in memory and sent as m3 (message 3) at finalize — DEDUPED by
   * resolved path within the run (a second call for the same path is ignored).
   * Mute level never stages: nothing would be visible.
   */
  stageFile(file: OutFile, key: string): void {
    if (this.deps.cfg.level === "mute") return;
    if (this.stagedFiles.some((s) => s.key === key)) return;
    this.stagedFiles.push({ file, key });
  }

  /**
   * Log a skipped outbound attachment (the pi_tg_send_file tool reports
   * invalid/oversized files): the ⚠️ line joins the work log (rendered in the
   * live draft and m1 at full level) and is invisible at minimal — never a
   * tool error, never a send failure.
   */
  warnFileSkipped(displayPath: string, reason: string): void {
    if (this.deps.cfg.level === "mute") return;
    this.log.push({ type: "fileWarning", text: `${displayPath}: ${reason}` });
    if (this.phase === "work") this.requestUpdate();
  }

  // ─────────────────────────── message stream ───────────────────────────

  onAssistantStart(msg: MirrorMessage): void {
    if (msg.role === "user") {
      if (this.phase === "work") {
        // A user message mid-run is QUEUED input (steer/follow-up) pi is
        // delivering now — at the turn boundary (after the previous turn's
        // tool calls finish, before the next LLM call). The run's OWN prompt
        // is the run's FIRST user message (no move: its draft is fresh).
        // Every LATER user message is a queued prompt starting to be
        // processed → move the draft to the bottom of the chat.
        this.userMsgsSeen++;
        if (this.userMsgsSeen > 1)
          void this.moveDraftToBottom().catch((err) =>
            this.deps.notify?.(`queued-message draft move failed: ${String(err)}`, "error"),
          );
      } else {
        // A queued prompt delivered to an ALREADY-FINALIZED run: pi consumes
        // steering/follow-up messages INSIDE the same agent run (agent-loop
        // polls getSteeringMessages after the turn and injects the message
        // with message_start/message_end — NO new agent_start comes;
        // agent_end fires only after the continuation). Without a re-arm
        // the continuation would be invisible in Telegram (no draft, no
        // final message) while the TUI shows it working (field report
        // 2026-10-12).
        this.rearmForQueuedContinuation();
      }
      return;
    }
    if (msg.role !== "assistant" || this.phase !== "work") return;
    this.tail = ""; // a new message's text accumulates from its parts
    this.liveUsage = { input: 0, output: 0 }; // a new message's usage starts over
    // The first send of a new message is not throttled (the throttled-at-t=0
    // case only applies to the very first message right after the draft spawn).
    // A flag, not a nextDraftAt reset: a reset would be stomped by an
    // in-flight draft call completing in the same tick.
    this.forceNext = true;
    // Post-dialog re-spawn: pauseForDialog retired the draft — bring it back
    // NOW, at the moment the model starts a new message, with the spinner.
    // Waiting for the first visible text delta would leave the phone blind on
    // thinking-only / tool-only openings (the user asked: the spinner should
    // appear as soon as the model starts outputting).
    if (this.draftId === 0) this.requestUpdate();
  }

  onAssistantUpdate(msg: MirrorMessage): void {
    if (msg.role !== "assistant" || this.phase !== "work") return;
    const parts = partsOf(msg);
    let text = "";
    for (const p of parts) {
      if (p.type === "text") text += p.text ?? "";
    }
    // toolCall parts are ignored here: they carry no visible text, and the
    // commit at message_end is what moves the text into the log — a toolCall
    // chunk mid-stream must NOT wipe the tail (that was the old flicker).
    this.tail = text;
    // The in-flight message's usage (grows with the stream): the bottom
    // line's ` ↑<in> ↓<out>` refreshes on every change — INCLUDING textless
    // updates (pure thinking streams report tokens without visible text).
    let usageChanged = false;
    const u = msg.usage;
    if (u && (u.input !== this.liveUsage.input || u.output !== this.liveUsage.output)) {
      this.liveUsage = { input: u.input ?? 0, output: u.output ?? 0 };
      usageChanged = true;
    }
    if (text.trim() || usageChanged) this.requestUpdate();
  }

  /**
   * Commits the message to the work log (narration, tool blocks, error block)
   * and — when the message is the final answer — confirms it. The commit
   * runs synchronously (no awaits), so it completes before any
   * tool_execution_* handler of this message can start.
   */
  async onAssistantEnd(msg: MirrorMessage): Promise<void> {
    if (msg.role !== "assistant" || this.phase !== "work") return;
    // Commit this message's FINAL usage to the run's total (the in-flight
    // counter restarts with the next message). A message that died mid-stream
    // contributes its partial usage — the best number we have.
    const u = msg.usage;
    if (u) {
      this.doneUsage = { input: this.doneUsage.input + (u.input ?? 0), output: this.doneUsage.output + (u.output ?? 0) };
      this.liveUsage = { input: 0, output: 0 };
    }
    const parts = partsOf(msg);
    let thinkingSoFar: string[] = [];
    let narration: string[] = [];
    const flush = (): void => {
      const t = narration.join("");
      if (t.trim()) this.log.push({ type: "narration", text: t });
      narration = [];
    };
    let toolCount = 0;
    for (const p of parts) {
      if (p.type === "thinking") {
        if (!p.redacted) thinkingSoFar.push(p.thinking ?? "");
      } else if (p.type === "text") {
        narration.push(p.text ?? "");
      } else if (p.type === "toolCall") {
        toolCount++;
        flush(); // the text before a tool call is its narration
        this.log.push({
          type: "tool",
          id: p.id ?? `t${toolCount}`,
          name: p.name ?? "tool",
          argsJson: toolArgsJson(p.arguments),
          why: extractWhy(thinkingSoFar),
          state: "…",
        });
      }
    }
    const textAll = narration.join("");
    // Confirm = the run's answer is this message: stopReason stop/length AND
    // no tool calls. A "length" stop WITH tool calls does NOT confirm — pi
    // fails those calls ("arguments may be truncated") and the loop
    // continues, so the answer is whatever confirms later.
    if ((msg.stopReason === "stop" || msg.stopReason === "length") && toolCount === 0) {
      this.tail = textAll; // the confirmed answer — under the marker at finalization
      this.endKind = "clean";
      await this.finalize();
      return;
    }
    const endKind =
      msg.stopReason === "aborted"
        ? ("stop" as const)
        : msg.stopReason === "error" || msg.errorMessage
          ? ("error" as const)
          : undefined;
    if (endKind && toolCount === 0) {
      // The run ends with a toolless message: its text is the PARTIAL ANSWER
      // — it stays as the tail (rendered above the end's bottom line at
      // finalization), not a log block, so it is not duplicated. The
      // errorMessage is the bottom line (D3) — never a log block.
      if (msg.errorMessage) this.endError = escapeHtml(msg.errorMessage);
      this.endKind = endKind;
      this.tail = textAll;
    } else {
      // Tool-carrying (any stop reason) or mid-run (toolUse, deferred, …):
      // the text becomes a log block — the tail clears, the text keeps its
      // place at the end of the log. A tool-carrying error end's message is
      // likewise the bottom line, not a log block.
      flush();
      if (msg.errorMessage) this.endError = escapeHtml(msg.errorMessage);
      if (endKind) this.endKind = endKind;
      this.tail = "";
    }
    this.requestUpdate();
  }

  // ───────────────────────────── tool events ─────────────────────────────

  onToolStart(_toolCallId: string, _tool: string, _args: unknown): void {
    // The block was committed (state "…") at message_end; the start event
    // only guards ordering — no visible change, no draft update.
  }

  onToolEnd(toolCallId: string, isError: boolean, result: unknown): void {
    if (this.phase !== "work") return;
    let changed = false;
    for (const b of this.log) {
      if (b.type !== "tool" || b.id !== toolCallId) continue;
      b.state = isError ? "✖" : "✔";
      if (isError) {
        const t = toolResultText(result);
        b.errorText = t ? capText(t, TOOL_ERROR_TEXT_CAP) : undefined;
      }
      changed = true;
      break;
    }
    if (changed) this.requestUpdate();
  }

  onUiPromptStart(title?: string): void {
    if (this.phase !== "work") return;
    this.log.push({ type: "prompt", text: `⚠️ terminal prompt${title ? `: ${escapeHtml(title)}` : ""} — answer there` });
    this.requestUpdate();
  }

  // ─────────────────────── lane-2 auto-compact (C1/C2/C3) ───────────────────────

  /**
   * Lane selection (index.ts, session_before_compact auto): does this mirror
   * currently own a LIVE draft? true → the auto-compact renders INSIDE the
   * run's draft (lane 2); false → the bridge posts a standalone draft
   * (lane 1).
   */
  hasLiveDraft(): boolean {
    return this.phase === "work" && this.draftId !== 0;
  }

  /**
   * pi auto-compaction STARTED (session_before_compact, auto) while the
   * draft is live: the bottom line swaps to the C1 status and the error
   * grace is SUSPENDED — the draft must not persist mid-compact (the
   * overflow-with-retry continuation is still coming). No-op when there is
   * no live draft (lane 1 owns the messaging).
   */
  onAutoCompactStart(): void {
    if (!this.hasLiveDraft()) return;
    this.clearErrorSettle();
    this.autoCompacting = true;
    this.requestUpdate();
  }

  /**
   * pi auto-compaction SUCCEEDED (session_compact, auto): the stamped line
   * joins the work log (the (retried) run's final message carries it), the
   * spinner returns, and the error grace is re-armed if the run is still an
   * error end. No-op when lane 1 owns the messaging.
   */
  onAutoCompactDone(detail?: string): void {
    if (!this.autoCompacting) return;
    this.autoCompacting = false;
    this.log.push({ type: "narration", text: detail ? `${AUTO_COMPACT_DONE_TEXT} ${detail}` : AUTO_COMPACT_DONE_TEXT });
    if (this.endKind === "error") this.armErrorSettle();
    this.requestUpdate();
  }

  /**
   * A LANE-1 auto-compaction ended (index.ts, session_compact /
   * session_compact_failed, bridge lane — no live draft when it started):
   * the bridge owns the compact's messaging (standalone draft + persistent
   * stamp), but if the run is live and its draft is dead (retired by a
   * dialog segment), respawn the spinner NOW — otherwise the phone sits
   * blind from compact-end until the model's next message_start (prefill
   * takes seconds on a local LLM — live report 2026-09-27; the post-dialog
   * respawn is the contract). No log line: the bridge's persistent stamp is
   * the record (no duplication). Must be called AFTER the bridge's
   * persistent send — any message sent to the chat clears the ephemeral
   * draft, so a spinner sent first would be wiped.
   */
  onLane1CompactDone(): void {
    if (this.phase !== "work" || this.draftId !== 0) return;
    this.requestUpdate(); // ensureDraft spawns the spinner draft
  }

  /**
   * pi auto-compaction FAILED (session_compact_failed, auto): the draft
   * reverts to its prior state (spinner / error line). The ⚠️ notification
   * is the caller's job (index.ts — the live draft carries on, C3). The
   * error grace is re-armed if the run is still an error end.
   */
  onAutoCompactFailed(): void {
    if (!this.autoCompacting) return;
    this.autoCompacting = false;
    if (this.endKind === "error") this.armErrorSettle();
    this.requestUpdate();
  }

  // ───────────────────────────── end of run ─────────────────────────────

  async onAgentEnd(_messages: MirrorMessage[]): Promise<void> {
    if (this.phase !== "work") return; // already finalized — one-way switch
    // A run that ended in an error is NOT the end of the STREAM: pi
    // auto-retries retryable provider errors (429/5xx/…) after a backoff and
    // recovery compactions can run — all before agent_settled (which marks
    // the end of the whole stream). Do NOT finalize here: no persistent
    // error message, the draft stays alive (heartbeat) showing ⚠️ line →
    // `---` divider → spinner. Final persistence happens at agent_settled
    // (onAgentSettled); the grace timer (armErrorSettle) is the backstop if
    // settled is lost. An auto-retry that arrives first carries the log
    // over (onAgentStart).
    if (this.endKind === "error") {
      this.armErrorSettle();
      return;
    }
    if (this.endKind === undefined) this.endKind = "stop"; // e.g. the run produced no assistant message
    await this.finalize();
  }

  /**
   * The end of the STREAM (pi's `agent_settled`): the whole prompt stream is
   * over — every auto-retry (including its backoff delays), recovery
   * compaction and queued continuation has completed (verified in pi
   * 0.84.4/0.85.0: it fires in the finally of _runAgentPrompt, after the
   * continuation loop). Clean/stop ends are already finalized (at the
   * confirming message_end / agent_end) — this is a no-op for them. A live
   * error end finalizes NOW: the stream cannot continue anymore, so the
   * error log is the final word (a retry that came first already carried
   * the log over and finalized as its own run — no double-post). The grace
   * timer remains the backstop only: it fires if agent_settled is lost (a
   * pi flush threw before the finally emitted it).
   */
  async onAgentSettled(): Promise<void> {
    if (this.phase !== "work") {
      // The stream ended while the mirror was already finalized (the normal
      // clean/stop end, or a queued continuation that was never re-armed in
      // time) — remember it: a late re-arm must not spawn a stray spinner
      // draft for a stream that is over (it would heartbeat forever).
      this.streamEndedWhileFinalized = true;
      return;
    }
    if (this.endKind === undefined) this.endKind = "stop"; // e.g. the run produced no assistant message
    await this.finalize();
  }

  /**
   * Finalize the run (one-way). The clean end is a three-step split:
   *  1) the draft gets the COMPLETED STATE — [log] Completed ✔️ --- [answer]:
   *     the final composed message is visible in the draft (the spinner is
   *     replaced by the marker + divider, the answer stays where it was
   *     streaming);
   *  2) message 1 — the work log + Completed ✔️ as a regular richMessage; the
   *     answer is CUT from it. This send also finalizes the draft: per the
   *     Bot API any message sent to the chat instantly clears the ephemeral
   *     draft (sendRichMessage has no draft_id — no in-place promotion);
   *  3) message 2 — the final answer, as its own regular richMessage.
   * End state: the tool log is the previous message, the answer is the new
   * one. Stop/error ends stay a single message. Every persistent send gets
   * chunking, the rich → HTML → plain fallback, and 3 attempts with backoff.
   * Levels: mute = fully silent (nothing at all); minimal = the 3-step split
   * never runs — ONE persistent message (filtered blocks + tail + bottom
   * line), same notification rules; full = the 3-step split above.
   */
  /**
   * One run's finalization. Synchronously capture an IMMUTABLE snapshot, then
   * chain the persistent sends onto finalizeChain — the sends run after any
   * earlier run's chain completes (serialized), and the chain resolves in the
   * finally, AFTER the sends and any held draft spawn. Early exits (mute /
   * no chat) resolve the run immediately — this run's waiters settle and
   * finalizeChain is never rebound.
   */
  private async finalize(): Promise<void> {
    if (this.phase === "finalized") return;
    this.phase = "finalized";
    this.stopHeartbeat();
    this.clearErrorSettle(); // a finalization supersedes the pending error persistence
    this.pending.clear(); // no further draft updates follow the run
    // THIS run's own resolver, captured BEFORE the live fields are cleared —
    // the chain's finally must release only our own waiters, never a new
    // run's.
    const settle = this.settledResolve;
    if (this.deps.cfg.level === "mute") { settle?.(); return; }
    const chatId = this.deps.getChatId();
    if (chatId === undefined) { settle?.(); return; }
    // Snapshot — immutable scalars + the log array copy, so work clearing the
    // live fields later (e.g. a new run starting mid-finalize) can never
    // affect delivery.
    const bottom: BottomLine =
      this.endKind === "clean"
        ? { kind: "done" }
        : this.endKind === "error"
          ? { kind: "error", text: this.endError ?? "" }
          : { kind: "aborted" };
    // Outbound attachments: only a CLEAN end delivers them (a stop/error end
    // drops everything staged — the user sees the end message, not the files).
    const files = this.endKind === "clean" ? this.stagedFiles.map((s) => s.file) : [];
    const snapshot: RunSnapshot = {
      log: [...this.log],
      tail: this.tail,
      endKind: this.endKind,
      endError: this.endError,
      tokens: this.runTokens(),
      files,
      draftId: this.draftId,
      bottom,
      level: this.deps.cfg.level,
    };
    this.stagedFiles = [];
    this.draftId = 0;
    this.finalizingCount++;
    // Chain the sends: THIS run's finalization starts when any earlier
    // finalize chain completes.
    const chain = this.finalizeChain.then(() => this.deliverFinalizedRun(chatId, snapshot, settle));
    // whenFinalized() must never hang or reject — the chain resolves in the
    // finally of deliverFinalizedRun; finalize() rethrows so the caller
    // (safe()/armErrorSettle) surfaces the send failure.
    this.finalizeChain = chain.catch(() => {});
    await chain;
  }

  /**
   * The snapshot's sends (m1/m2/m3, full path) or the single persistent
   * message (minimal path). In the finally: decrement finalizingCount,
   * settle this run, spawn any held draft — then the chain resolves — so
   * whenFinalized() fires only once all of it is done.
   */
  private async deliverFinalizedRun(
    chatId: number,
    snap: RunSnapshot,
    settle: (() => void) | undefined,
  ): Promise<void> {
    try {
      const { cfg } = this.deps;
      if (snap.level === "full" && snap.endKind === "clean" && (snap.tail.trim() !== "" || snap.files.length > 0)) {
        // step 1 — the completed state in the draft. Awaited so the client
        // sees it before step 2 replaces the draft. Best effort: runDraftOnce
        // swallows failures (429/400) — the persistent messages still go out.
        if (snap.draftId)
          await this.runDraftOnce(snap.draftId, this.draftContentFrom(snap.bottom, snap), false /* no Stop button — the run is over */);
        // step 2 — m1: the work log + the Completed marker (the answer is cut).
        // SILENT: the notification belongs to the final answer (m2)/attachments (m3) only.
        const m1Id = await this.sendPersistent(chatId, mirrorBlocks(snap.log, { bottom: snap.bottom, tokens: snap.tokens }), { disableNotification: true });
        // step 3 — m2: the final answer, its own message. SILENT when m3
        // notifies (the attachments' notification is the one the user feels).
        let m2Id: number | undefined;
        if (snap.tail.trim())
          m2Id = await this.sendPersistent(chatId, mdToBlocks(snap.tail), { disableNotification: snap.files.length > 0 });
        // step 4 — m3: the staged files — the one send that notifies. Always
        // replies to the turn's preceding persistent message: m2's LAST chunk
        // (fallback m1) — allow_sending_without_reply keeps a deleted anchor
        // from failing the upload.
        if (snap.files.length > 0)
          await this.deliverFiles(chatId, snap.files, { replyToId: m2Id ?? m1Id });
        return;
      }
      // minimal (or a clean end with no answer and no files) = ONE persistent
      // message: filtered blocks + tail + the end's bottom line. Same mechanics
      // and notification rules as full — only the block filter changes by level.
      const log = blocksForLevel(snap.level, snap.log);
      const tail = snap.endKind === "error" && snap.tail.trim() ? `${snap.tail.trimEnd()}\n\n⚠ incomplete` : snap.tail;
      const blocks = mirrorBlocks(log, { tail, bottom: snap.bottom, tokens: snap.tokens }); // full content — chunked, never tail-capped
      let msgId: number | undefined;
      if (blocks.length > 0)
        // D4: a stop end's message is SILENT (no notification) — an error end
        // notifies (the error is the final word the user must see).
        msgId = await this.sendPersistent(chatId, blocks, { disableNotification: snap.endKind === "stop" || snap.files.length > 0 });
      if (snap.files.length > 0)
        await this.deliverFiles(chatId, snap.files, {
          replyToId: msgId,
          // degenerate minimal case: no persistent message went out before m3 —
          // the run's live draft is still on screen; the progress draft reuses it
          ...(blocks.length === 0 ? { reuseDraftId: snap.draftId } : {}),
        });
    } finally {
      this.finalizingCount--;
      settle?.();
      // A new run may have been held (T6 draft) during the finalize — spawn
      // its draft now (it is the only remaining spawn point for that run).
      if (this.phase === "work") this.startRunDraft();
    }
  }

  /**
   * m3 — the staged attachments: the one send that notifies. Batching,
   * exclusion, heartbeat, and 1-ping accounting live here; the send itself
   * is per-batch over deps.out.sendFileBatch (transport). Exclusions are
   * reported as ⚠️ lines — one per file, in order — and the notification
   * rule is exactly-one-ping: a warning is silent whenever anything already
   * notified, or whenever it is NOT the last warning.
   *
   * The per-batch size cap is re-checked per send attempt (buildMultipartStream
   * throws FileAccessError for an overgrown file) — growth between batches or
   * across 429 retries is never streamed.
   */
  private async deliverFiles(
    chatId: number,
    files: OutFile[],
    opts?: { silent?: boolean; replyToId?: number; reuseDraftId?: number },
  ): Promise<void> {
    if (files.length === 0) return;
    const { batches, excluded: preflightExcluded } = preflightAndGroupFiles(files, this.deps.cfg.maxFileBytes);
    const excluded: ExcludedFile[] = [...preflightExcluded];
    let notified = false;
    if (batches.length > 0) this.armUploadHeartbeat(chatId);
    const showProgress = this.deps.cfg.level !== "mute" && this.deps.getChatId() !== undefined;
    let completedFiles = 0;
    let completedBytes = 0;
    if (batches.length > 0 && showProgress) {
      // The ephemeral progress draft spawns right BELOW m2 (stable id — a
      // fresh draft_id re-raises below the last persistent message) — or
      // reuses the run's live draft id in the degenerate no-message case.
      this.uploadActive = true;
      this.uploadDraftChat = chatId;
      this.uploadDraftId =
        opts?.reuseDraftId !== undefined && opts.reuseDraftId !== 0
          ? opts.reuseDraftId
          : this.stableDraftId || (this.stableDraftId = this.newDraftId());
    }
    try {
      for (let b = 0; b < batches.length; b++) {
        const current = [...batches[b]!];
        const isLastBatch = b === batches.length - 1;
        // silent (mid-steer flush): every batch AND every ⚠️ exclusion notice
        // is silent — the user's phone must not buzz mid-run.
        const disableNotification = opts?.silent === true ? true : !isLastBatch;
        let attempt = 0;
        for (;;) {
          if (current.length === 0) break;
          // settleUploadDraft() parked the pump between attempts — re-arm it
          // for THIS attempt (its progress ticks and t=0 raise need it live)
          if (showProgress) this.uploadActive = true;
          // Live GLOBAL totals for the progress draft — recomputed per ATTEMPT
          // ("N of M" counts delivered + remaining files across ALL batches; a
          // FileAccessError splice shrinks M automatically, turning the 3-line
          // multi-file card into the 2-line single-file card).
          let currentBytes = 0;
          for (const f of current) currentBytes += f.size;
          let futureFiles = 0;
          let futureBytes = 0;
          for (let j = b + 1; j < batches.length; j++) {
            futureFiles += batches[j]!.length;
            for (const f of batches[j]!) futureBytes += f.size;
          }
          const totalFiles = completedFiles + current.length + futureFiles;
          const totalBytes = completedBytes + currentBytes + futureBytes;
          if (showProgress && this.uploadActive && current.length > 0) {
            // t=0 progress draft — re-raised below the previous batch/m2 so
            // multi-batch uploads never sit silent between batches.
            const first = current[0]!;
            this.uploadLatest = uploadProgressBlocks({
              currentFileNumber: completedFiles + 1,
              totalFiles,
              uploadedBytes: completedBytes,
              totalBytes,
              filename: first.filename,
              fileSize: first.size,
            });
            await this.raiseUploadDraftNow();
          }
          const onProgress: ((ev: UploadProgressEvent) => void) | undefined =
            showProgress
              ? (ev: UploadProgressEvent): void => {
                  if (!this.uploadActive) return;
                  this.uploadLatest = uploadProgressBlocks({
                    currentFileNumber: completedFiles + ev.fileIndex + 1,
                    totalFiles,
                    uploadedBytes: Math.min(totalBytes, completedBytes + ev.batchBytesSent),
                    totalBytes,
                    filename: ev.filename,
                    fileSize: ev.fileSize,
                  });
                  // Ghost-guard (Review Focus #1): the final batch yielded its
                  // last byte — all bytes are with fetch and Telegram is about
                  // to commit the message (which clears the draft). Schedule no
                  // trailing send; only the keepalive timer stays armed while
                  // the HTTP response is awaited.
                  // PRIMARY signal: the stream's terminal `done` event — exact
                  // even if a file shrank mid-stream (review #9). The byte
                  // comparison stays as a fallback for events from producers
                  // that never emit `done`.
                  if (isLastBatch && (ev.done === true || ev.batchBytesSent >= currentBytes)) {
                    if (this.uploadThrottleTimer !== undefined) {
                      this.deps.clearTimer(this.uploadThrottleTimer);
                      this.uploadThrottleTimer = undefined;
                    }
                    // …and leave NOTHING queued behind the final byte: a
                    // pending/force flag would let the in-flight pump drain
                    // one trailing send after the commit.
                    this.uploadPending = false;
                    this.uploadForce = false;
                    return;
                  }
                  this.scheduleUploadDraft();
                }
              : undefined;
          try {
            await this.deps.out.sendFileBatch(chatId, current, {
              disableNotification,
              maxFileBytes: this.deps.cfg.maxFileBytes,
              ...(opts?.replyToId !== undefined ? { replyToId: opts.replyToId } : {}),
              ...(onProgress !== undefined ? { onProgress } : {}),
            });
            await this.settleUploadDraft(); // per-ATTEMPT settle — no stale timer/send crosses into the next batch
            if (!disableNotification) notified = true;
            completedFiles += current.length;
            completedBytes += currentBytes;
            break;
          } catch (err) {
            await this.settleUploadDraft(); // …and likewise before the retry backoff / survivor retry
            if (err instanceof FileAccessError) {
              const idx = current.findIndex((f) => f.path === err.filePath);
              if (idx >= 0) {
                const [failed] = current.splice(idx, 1);
                excluded.push({ path: failed!.path, filename: failed!.filename, reason: err.reason });
                // fresh retry budget for the survivors — prior transient
                // retries must not shrink their attempts
                attempt = 0;
                // retry the survivors immediately — no sleep
                continue;
              }
            }
            if (err instanceof TgError && err.code === 400) {
              for (const f of current)
                excluded.push({ path: f.path, filename: f.filename, reason: `rejected by Telegram: ${err.description ?? "unknown error"}` });
              break;
            }
            attempt++;
            if (attempt >= PERSIST_ATTEMPTS) {
              const desc = err instanceof Error ? err.message : String(err);
              for (const f of current) excluded.push({ path: f.path, filename: f.filename, reason: `failed to send — ${desc}` });
              break;
            }
            const retryAfter = err instanceof TgError ? err.retryAfter : undefined;
            await this.sleep(Math.max(RETRY_BACKOFF_MS[attempt - 1]!, retryAfter != null ? retryAfter * 1000 : 0));
          }
        }
      }
    } finally {
      this.clearUploadHeartbeat();
      await this.stopUploadDraft();
    }
    for (let i = 0; i < excluded.length; i++) {
      const { filename, reason } = excluded[i]!;
      await this.deps.out.send(chatId, `⚠️ ${filename}: ${reason}`, {
        parseMode: null,
        disableNotification: opts?.silent === true || notified || i < excluded.length - 1,
      });
    }
  }

  // ───────────────── upload progress draft (📤 Sending …) ─────────────────

  /** True while the m3 upload progress draft is live (re-raise target). */
  private uploadDraftLive(): boolean {
    return this.uploadActive && this.uploadDraftChat !== undefined && this.uploadLatest !== undefined;
  }

  /**
   * Re-raise the live upload progress draft IMMEDIATELY (a plain control send
   * — ⚡️ Message queued, a B6 rejection — dismissed the ephemeral draft; this
   * puts the progress bar back below it without waiting for the next tick).
   * No-op when no upload progress draft is active.
   */
  reRaiseUploadDraft(): void {
    if (!this.uploadDraftLive()) return;
    void this.raiseUploadDraftNow();
  }

  /**
   * Raise the progress draft NOW (t=0 of a batch attempt, or a re-raise after
   * a plain control send): clears the pending throttle timer and forces past
   * the window — single-flight, so it queues behind any in-flight send.
   */
  private raiseUploadDraftNow(): Promise<void> {
    if (this.uploadThrottleTimer !== undefined) {
      this.deps.clearTimer(this.uploadThrottleTimer);
      this.uploadThrottleTimer = undefined;
    }
    this.pumpUploadDraft(true);
    const inflight = this.uploadInflight;
    return inflight !== undefined ? inflight : Promise.resolve();
  }

  /**
   * The SINGLE-FLIGHT progress pump ("single in-flight uploadDraftInflight,
   * latest state wins"): at most one sendDraft is in flight at any time — a
   * tick that arrives while a send runs only marks `uploadPending`, and the
   * loop sends the latest blocks exactly once more. When the throttle window
   * has not opened, ONE timer is armed and re-enters the pump on firing.
   * `force` (t=0 / re-raise) bypasses the window.
   */
  private pumpUploadDraft(force = false): void {
    if (force) this.uploadForce = true;
    if (this.uploadInflight !== undefined) {
      this.uploadPending = true; // the in-flight send drains the latest state
      return;
    }
    this.uploadPending = true; // a pump call always requests one send
    let runPromise: Promise<void> | undefined;
    runPromise = (async (): Promise<void> => {
      try {
        // never complete synchronously — uploadInflight is assigned below
        // before the finally-cleanup microtask can run
        await Promise.resolve();
        while (this.uploadActive && (this.uploadPending || this.uploadForce)) {
          const forced = this.uploadForce;
          this.uploadForce = false;
          this.uploadPending = false;
          const delay = this.uploadNextDraftAt - this.deps.now();
          if (delay > 0 && !forced) {
            if (this.uploadThrottleTimer === undefined) this.armUploadThrottle(delay); // the timer re-enters the pump
            break;
          }
          const latest = this.uploadLatest;
          const chatId = this.uploadDraftChat;
          if (latest === undefined || chatId === undefined) break;
          try {
            const up = await this.deps.out.sendDraft(chatId, this.uploadDraftId, latest, false /* canStop — no Stop on an upload */, true /* keepOnStop */);
            if (!up) {
              // The stream is dead — rotate to a fresh id for the rest of the upload.
              this.stableDraftId = this.newDraftId();
              this.uploadDraftId = this.stableDraftId;
            }
          } catch {
            // best effort — the next progress tick retries on the throttle window
          }
          if (!this.uploadActive) break; // settle/teardown parked the pump — re-arm NOTHING
          this.uploadNextDraftAt = this.deps.now() + this.deps.cfg.streamEditMs;
          this.armUploadKeepAlive();
        }
      } finally {
        if (this.uploadInflight === runPromise) this.uploadInflight = undefined;
      }
    })();
    this.uploadInflight = runPromise;
  }

  /** Throttled scheduling: pump now when the window is open, else arm one timer. */
  private scheduleUploadDraft(): void {
    if (!this.uploadDraftLive()) return;
    const delay = this.uploadNextDraftAt - this.deps.now();
    if (delay <= 0) {
      this.pumpUploadDraft();
      return;
    }
    if (this.uploadThrottleTimer !== undefined) return; // one timer — latest state wins
    this.armUploadThrottle(delay);
  }

  /** The one throttle timer — fires the pump when the window opens. */
  private armUploadThrottle(delay: number): void {
    this.uploadThrottleTimer = this.deps.setTimer(() => {
      this.uploadThrottleTimer = undefined;
      if (!this.uploadActive) return;
      this.pumpUploadDraft();
    }, delay);
  }

  /**
   * Per-ATTEMPT settle (spec): when a sendFileBatch attempt settles, a
   * throttle/keepalive timer armed by the attempt's progress must never fire
   * into the NEXT batch or the retry backoff, and no draft send may land
   * after the FINAL batch commits. PARK the pump first (uploadActive false,
   * pending/force cleared) so the awaited in-flight send's loop exit
   * re-arms nothing and launches nothing; the next attempt re-arms.
   */
  private async settleUploadDraft(): Promise<void> {
    this.uploadActive = false;
    this.uploadPending = false;
    this.uploadForce = false;
    if (this.uploadThrottleTimer !== undefined) {
      this.deps.clearTimer(this.uploadThrottleTimer);
      this.uploadThrottleTimer = undefined;
    }
    if (this.uploadKeepAliveTimer !== undefined) {
      this.deps.clearTimer(this.uploadKeepAliveTimer);
      this.uploadKeepAliveTimer = undefined;
    }
    const inflight = this.uploadInflight;
    if (inflight !== undefined) await inflight.catch(() => {});
  }

  /** The ~30 s-expiry keepalive: re-send the progress draft every draftHeartbeatMs. */
  private armUploadKeepAlive(): void {
    if (this.uploadKeepAliveTimer !== undefined) {
      this.deps.clearTimer(this.uploadKeepAliveTimer);
      this.uploadKeepAliveTimer = undefined;
    }
    this.uploadKeepAliveTimer = this.deps.setTimer(() => {
      this.uploadKeepAliveTimer = undefined;
      if (!this.uploadDraftLive()) return;
      this.pumpUploadDraft();
    }, this.deps.cfg.draftHeartbeatMs);
  }

  /** End of deliverFiles: cancel both timers, await any in-flight send, retire the state. */
  private async stopUploadDraft(): Promise<void> {
    this.uploadActive = false; // first — a firing timer must find nothing to send
    this.uploadPending = false;
    this.uploadForce = false;
    this.uploadDraftId = 0; // no stale id left for onDraftStopped to match
    if (this.uploadThrottleTimer !== undefined) {
      this.deps.clearTimer(this.uploadThrottleTimer);
      this.uploadThrottleTimer = undefined;
    }
    if (this.uploadKeepAliveTimer !== undefined) {
      this.deps.clearTimer(this.uploadKeepAliveTimer);
      this.uploadKeepAliveTimer = undefined;
    }
    const inflight = this.uploadInflight;
    if (inflight) await inflight.catch(() => {});
    this.uploadLatest = undefined;
    this.uploadDraftChat = undefined;
  }

  // ───────────────────── upload heartbeat (m3) ─────────────────────

  /** Fire "upload_document" at t=0 and then every 4s while m3 is in flight. */
  private armUploadHeartbeat(chatId: number): void {
    this.clearUploadHeartbeat();
    this.sendUploadChatAction(chatId);
    this.uploadHeartbeatTimer = this.deps.setTimer(() => this.beatUpload(chatId), 4000);
  }

  private beatUpload(chatId: number): void {
    this.sendUploadChatAction(chatId);
    this.uploadHeartbeatTimer = this.deps.setTimer(() => this.beatUpload(chatId), 4000);
  }

  private sendUploadChatAction(chatId: number): void {
    const fn = this.deps.out.sendChatAction;
    if (!fn) return;
    try {
      void Promise.resolve(fn(chatId, "upload_document")).catch(() => {});
    } catch { /* the heartbeat is best-effort */ }
  }

  private clearUploadHeartbeat(): void {
    if (this.uploadHeartbeatTimer !== undefined) {
      this.deps.clearTimer(this.uploadHeartbeatTimer);
      this.uploadHeartbeatTimer = undefined;
    }
  }

  /**
   * One persistent send: fold long fences, chunk at the cap (the single
   * finalized message can exceed the cap; the draft is capped, the final
   * message is not), send as blocks-tier rich messages. On a 400 (the server
   * rejected the blocks — the same content cannot heal), the UNDELIVERED tail
   * (the chunk that 400'd and everything after it) is re-sent as plain text —
   * chunks that already landed are never re-sent (duplication). A 400 that
   * survives the plain rung rethrows without retrying. The `thinking` block is
   * draft-only and never reaches this path (finalization builds with a
   * non-thinking bottom). Returns the LAST sent chunk's message_id (rich
   * chunks OR the plain-fallback chunks) — the m3 reply anchor.
   */
  private async deliverOnce(chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }): Promise<number | undefined> {
    // the silence flag survives the rich → plain fallback chain
    const silence = opts?.disableNotification ? { disableNotification: true } : undefined;
    const { out } = this.deps;
    const folded = foldBlocks(blocks, this.deps.cfg.codeFoldLines);
    const pieces = blocksLen(folded) <= RICH_CAP && blockCount(folded) <= 480 ? [folded] : chunkBlocks(folded, RICH_CAP);
    let lastId: number | undefined;
    let i = 0;
    try {
      for (; i < pieces.length; i++) {
        const id = await out.sendRich(chatId, pieces[i]!, silence);
        if (id !== undefined) lastId = id;
      }
      return lastId;
    } catch (err) {
      if (!(err instanceof TgError && err.code === 400)) throw err;
    }
    // chunks 0..i-1 already landed — re-send ONLY i..end as plain text
    for (const chunk of chunkText(blocksToPlainText(pieces.slice(i).flat()))) {
      const id = await out.send(chatId, chunk, { parseMode: null, ...silence });
      if (id !== undefined) lastId = id;
    }
    return lastId;
  }

  /** Up to PERSIST_ATTEMPTS with 1s/2s/4s backoff, honoring a 429's retry_after.
   * Resolves with the last sent chunk's message_id (undefined when nothing was
   * sent) — the m3 reply anchor (m2 fallback m1). */
  private async sendPersistent(chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }): Promise<number | undefined> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= PERSIST_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        const retryAfter = lastErr instanceof TgError ? lastErr.retryAfter : undefined;
        const delay = Math.max(RETRY_BACKOFF_MS[attempt - 2]!, retryAfter != null ? retryAfter * 1000 : 0);
        await this.sleep(delay);
      }
      try {
        return await this.deliverOnce(chatId, blocks, opts);
      } catch (err) {
        lastErr = err;
        if (err instanceof TgError && err.code === 400) throw err; // all levels failed to parse — retrying is pointless
      }
    }
    throw lastErr;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.deps.setTimer(() => resolve(), ms));
  }

  // ─────────────────────────── content builders ───────────────────────────

  /** The single draft's full content: [log] [tail] [bottom line] — the log filtered by the level. */
  private content(bottom?: BottomLine): TgBlock[] {
    return this.contentFrom(this.log, this.tail, this.runTokens(), bottom, true, this.deps.cfg.level);
  }

  /** content() against an explicit snapshot (a finalize's immutable copy —
   * the live fields may be replaced by a concurrent run). */
  private contentFrom(
    log: LogBlock[],
    tail: string,
    tokens: { input: number; output: number },
    bottom: BottomLine | undefined,
    heal: boolean,
    level: OutputLevel,
  ): TgBlock[] {
    const blocks = blocksForLevel(level, log);
    return mirrorBlocks(blocks, {
      tail,
      bottom: bottom ?? this.currentBottom(),
      tokens,
      heal,
    });
  }

  /** draftContent() against an immutable snapshot (the step-1 completed-state preview). */
  private draftContentFrom(bottom: BottomLine, snap: RunSnapshot): TgBlock[] {
    return tailBlocks(
      foldBlocks(this.contentFrom(snap.log, snap.tail, snap.tokens, bottom, true, snap.level), this.deps.cfg.codeFoldLines),
      DRAFT_TAIL_CAP,
      480,
    );
  }

  /**
   * The live draft's bottom line: while working → the thinking spinner
   * (auto-compact in flight → its C1 status — it also takes precedence over
   * a live error end: the overflow-recovery compact runs while the error
   * end is open, and the draft must show the compact, not the error line);
   * after a run end → that end's bottom line: an error end still shows the
   * ⚠️ line + divider + spinner (the stream may continue — pi auto-retry;
   * agent_settled is what finalizes it), a stop end the final aborted line.
   */
  private currentBottom(): BottomLine {
    if (this.endKind === "clean") return { kind: "done" };
    if (this.autoCompacting) return { kind: "compact", status: AUTO_COMPACT_STATUS };
    if (this.endKind === "error")
      return { kind: "error", text: this.endError ?? "", thinking: true, word: this.thinkingWordNow() };
    if (this.endKind === "stop") return { kind: "aborted" };
    return { kind: "thinking", word: this.thinkingWordNow() };
  }

  /** The draft's content: fold long fences, then cap for the ephemeral window (the draft has a hard size limit). */
  private draftContent(bottom?: BottomLine): TgBlock[] {
    // DRAFT_TAIL_CAP (not RICH_CAP): this message is re-sent every stream tick
    // and the client re-lays it out each time — keep it light (2026-10-08).
    return tailBlocks(foldBlocks(this.content(bottom), this.deps.cfg.codeFoldLines), DRAFT_TAIL_CAP, 480);
  }

  /**
   * Pi is delivering a QUEUED (steer/follow-up) user message — a new queued
   * prompt starts being processed mid-run. The live draft keeps its ORIGINAL
   * position for its lifetime (client-controlled: no position parameter, no
   * stop-draft method — see pauseForDialog), so left alone it would keep
   * streaming above the queued message(s) — waaaay above them after several
   * queued turns. Move it to the bottom with the same mechanics as the
   * post-dialog re-spawn: finalize the pre-queue part of the run as a silent
   * persistent segment (blocks + tail + the "⚡️ Processing queued message…"
   * marker), retire the draft, then re-spawn it — the fresh draft lands BELOW
   * the segment, i.e., at the bottom of the chat (live-verified 2026-09-27).
   *
   * Only a purely working draft moves (endKind undefined) — an error-end
   * draft has retry-carryover semantics and an ended run is owned by
   * finalization. The movingDraft gate holds the draft pipeline for the whole
   * move: the steer arrives at the turn boundary (no stream in flight), but a
   * stream event that fires before the segment send must not re-spawn the
   * draft in its ORIGINAL position and leave it there after the segment.
   */
  async moveDraftToBottom(): Promise<void> {
    if (this.phase !== "work" || this.endKind !== undefined) return;
    // Mid-steer FILE flush (unified upload design): when staged files ride
    // along with the steer, the flush ([segment → SILENT deliverFiles replying
    // to the segment]) serializes onto finalizeChain — a slow upload never
    // holds back the fast steered turn, and the steered answer never lands
    // ahead of the in-flight upload. finalizingCount is bumped SYNCHRONOUSLY
    // so any immediate post-steer draft is held by ensureDraft() until the
    // chain drains.
    const hasFiles = this.stagedFiles.length > 0;
    const chainBusy = this.finalizingCount > 0;
    if (!hasFiles && !chainBusy) {
      // fast path — unchanged: no files, no chain busy
      if (!this.hasLiveDraft()) return;
      const chatId = this.deps.getChatId();
      if (chatId === undefined) return;
      this.movingDraft = true;
      const segment = this.content({ kind: "queued" }); // blocks + tail + marker
      this.log = [];
      this.tail = "";
      this.draftId = 0; // retire — the fresh draft goes out AFTER the segment
      this.pending.clear();
      this.forceNext = true; // the first post-move draft send breaks through the stream window
      this.stopHeartbeat();
      this.clearErrorSettle();
      try {
        // Settle the draft pipeline BEFORE the segment (same as pauseForDialog):
        // an update in flight (or waiting on the drain timer) that would land
        // AFTER the segment revives the draft (same stable id) in its ORIGINAL
        // position.
        if (this.drainTimer !== undefined) {
          this.deps.clearTimer(this.drainTimer);
          this.drainTimer = undefined;
        }
        if (this.inflight) await this.inflight;
        try {
          await this.sendPersistent(chatId, segment, { disableNotification: true }); // this send also clears the draft
        } catch {
          // best effort — the run continues regardless; if the segment failed
          // after all retries the old draft survives (the next update updates
          // it in place until the ~30 s ephemeral expiry)
        }
      } finally {
        this.movingDraft = false;
        this.requestUpdate(); // fresh spinner draft — BELOW the segment (the bottom of the chat)
      }
      return;
    }

    // Mute sends NOTHING (finalize()'s skip) — a level switched mid-run must
    // not post the serialized segment into the muted chat.
    if (this.deps.cfg.level === "mute") return;
    // Accumulated log/tail count as content even WITHOUT a live draft: a steer
    // arriving while an earlier finalize holds finalizingCount > 0 (the draft
    // is held) must still segment the pre-steer work — never wipe it.
    const hasContent = this.hasLiveDraft() || this.log.length > 0 || this.tail !== "";
    if (!hasContent && !hasFiles) return; // nothing to segment, nothing to flush
    const chatId = this.deps.getChatId();
    if (chatId === undefined) return;
    const segment = hasContent ? this.content({ kind: "queued" }) : [];
    const files = this.stagedFiles.map((s) => s.file);
    // synchronous pre-steer reset (the chain sends from the snapshots only)
    this.log = [];
    this.tail = "";
    this.stagedFiles = [];
    this.draftId = 0;
    this.pending.clear();
    this.forceNext = true;
    this.stopHeartbeat();
    this.clearErrorSettle();
    if (this.drainTimer !== undefined) {
      this.deps.clearTimer(this.drainTimer);
      this.drainTimer = undefined;
    }
    const prevInflight = this.inflight;
    this.finalizingCount++; // hold post-steer spinner drafts until the chain drains
    const chain = this.finalizeChain.then(async () => {
      try {
        if (prevInflight) await prevInflight;
        let segmentMsgId: number | undefined;
        if (segment.length > 0) {
          segmentMsgId = await this.sendPersistent(chatId, segment, { disableNotification: true }).catch(() => undefined);
        }
        if (files.length > 0) {
          // SILENT flush — the user's phone must not buzz mid-run; m3 replies
          // to the queued segment so the upload thread stays anchored.
          await this.deliverFiles(chatId, files, { silent: true, replyToId: segmentMsgId });
        }
      } finally {
        this.finalizingCount--;
        if (this.phase === "work") this.startRunDraft(); // fresh spinner — BELOW the segment/upload
      }
    });
    this.finalizeChain = chain.catch(() => {});
    await chain;
  }

  /**
   * Re-arm the mirror for a QUEUED continuation delivered to an already-
   * finalized run (the user branch of onAssistantStart). Synchronous — the
   * continuation's messages can arrive immediately after the steer is
   * delivered (inside the same agent run), while the previous segment's
   * final messages are still in flight (the finalize's sends — m1/m2/m3 — are
   * awaited via the finalize chain). Waiting for the previous settlement here
   * would drop every continuation message that arrives meanwhile: the phase
   * stays "finalized" until the settle resolves (m3's 30–50 MB upload can
   * take tens of seconds) and the events are silently discarded. The pending
   * finalize chain is already chained — the continuation's finalize joins it,
   * so the segment's final messages still land BEFORE the continuation's
   * draft/final messages (chronology is preserved by the finalize chain, not
   * by the re-arm). The spinner spawn IS held until finalizingCount drains —
   * ensureDraft returns false while a finalize is in flight, and the
   * finalize-finally spawns it then — but when Segment 1 already settled the
   * draft spawns immediately. Then
   * re-arms exactly like a new run (onAgentStart with phase "finalized": no
   * retry carry-over — the previous segment is fully finalized; fresh log,
   * fresh usage, fresh draft below the final messages). userMsgsSeen = 1:
   * THIS delivered message is the new segment's own prompt (a LATER queued
   * message in the continuation moves the draft, as usual). Skipped when
   * the stream already ended (agent_settled arrived while finalized — the
   * continuation's content is over; a re-arm would spawn a stray spinner
   * draft that heartbeats forever).
   */
  private rearmForQueuedContinuation(): void {
    if (this.settledPromise === undefined) return; // no run has ever started — nothing to continue
    if (this.phase !== "finalized") return; // a new run intervened meanwhile
    if (this.streamEndedWhileFinalized) return; // the whole stream is over — nothing left to mirror
    this.runSeq++;
    this.clearErrorSettle();
    this.pending.clear();
    this.tail = "";
    this.endKind = undefined;
    this.endError = undefined;
    this.autoCompacting = false;
    this.nextDraftAt = 0;
    this.forceNext = false;
    this.draftFailStreak = 0;
    this.draftLastFailNotifyAt = 0;
    this.userMsgsSeen = 1;
    this.streamEndedWhileFinalized = false;
    this.stagedFiles = [];
    this.log = [];
    this.resetRunUsage();
    this.settledPromise = new Promise<void>((resolve) => {
      this.settledResolve = resolve;
    });
    this.phase = "work";
    // The continuation's prefill spinner — held (ensureDraft returns false)
    // while Segment 1's finalize is in flight, spawned immediately when it
    // already settled. The finalize's finally spawns nothing again (the draft
    // is live by then).
    this.startRunDraft();
  }

  /** Request a single-draft update (latest wins; paced by the shared window). Re-spawns the run's draft when it was retired (dialog pause / queued-message move). */
  private requestUpdate(): void {
    if (this.movingDraft) return; // a segment send is in flight — the fresh draft goes out after it
    if (!this.ensureDraft()) return;
    this.requestDraftUpdate(this.draftId, this.draftContent(), true);
  }

  /**
   * A mirrored TUI dialog is about to be shown (ui-dialogs' show, BEFORE the
   * dialog message is sent): the live WORKING draft is finalized as a silent
   * persistent segment (blocks + tail, no bottom line), the log is
   * SEGMENTED, and the draft is retired. Why: a draft that predates the
   * dialog keeps its original position while it keeps streaming (above the
   * dialog on PC, below on Android — client-controlled, no Bot API lever:
   * there is no position parameter and no stop-draft method). The segment
   * send clears the ephemeral draft (any message sent to the chat clears it —
   * live-verified), so the dialog message lands right after the segment, and
   * the post-answer continuation streams in the re-spawned draft (same
   * stable id 1) BELOW the stamped dialog. The segment is the pre-dialog
   * part of the run's story; the continuation's final message carries only
   * the post-dialog content (no duplication). Only a purely working draft is
   * segmented (endKind undefined) — an error-end draft has retry-carryover
   * semantics that must not be touched.
   *
   * An ALREADY-ENDED run (endKind set) is never segmented — but its final
   * message may still be pending or in flight (a clean/stop end finalizes at
   * the confirming message_end / agent_end; an error end at agent_settled or
   * the grace timer; the one-way `phase` switch flips at the START of
   * finalize, so it cannot signal "in flight"). The dialog must ALWAYS be the
   * last message posted, so the wait blocks until settlement: every persistent
   * send of the finalized message delivered (whenSettled resolves immediately
   * when the run already settled). A new run that starts meanwhile resolves
   * the promise too — the dialog then sits mid-stream, chronologically
   * correct.
   */
  async pauseForDialog(): Promise<void> {
    // A finalize is in flight (m1/m2/m3 running) — the dialog must land below
    // it, and the new run's onAgentStart may have cleared endKind/draftId
    // already, so do NOT branch on them first: wait for the sends to finish.
    if (this.finalizingCount > 0) await this.whenFinalized();
    if (this.endKind !== undefined) {
      await this.whenFinalized(); // finalize in flight? wait for delivery — dialog last
      return;
    }
    if (!this.hasLiveDraft()) return;
    const chatId = this.deps.getChatId();
    if (chatId === undefined) return;
    const segment = this.content({ kind: "paused" }); // blocks + tail, no bottom line
    this.log = [];
    this.tail = "";
    this.draftId = 0; // retire — the next content event re-spawns via requestUpdate
    this.pending.clear();
    this.forceNext = true; // the first post-dialog draft send breaks through the stream window
    this.stopHeartbeat();
    this.clearErrorSettle();
    // Settle the draft pipeline BEFORE the segment: a draft update still in
    // flight (or waiting on the drain timer) that would land AFTER the segment
    // revives the draft (same stable id) in its ORIGINAL position — above the
    // dialog that follows (live bug, 2026-09-27). The agent is blocked on the
    // dialog, so no new mirror events can start another draft send meanwhile.
    if (this.drainTimer !== undefined) {
      this.deps.clearTimer(this.drainTimer);
      this.drainTimer = undefined;
    }
    if (this.inflight) await this.inflight;
    if (segment.length > 0) {
      try {
        await this.sendPersistent(chatId, segment, { disableNotification: true }); // this send also clears the draft
      } catch {
        // best effort — the dialog and the continuation work regardless
      }
    }
  }

  // ─────────────────── pacing (shared by both drafts) ───────────────────

  /**
   * Entry point for every draft sender (stream updates, demotions, tool
   * events, heartbeat). Pacing lives here:
   *  - nothing before `nextDraftAt` (stream throttle / failure cooldown) —
      the update is queued and a drain timer fires the pump when the window
      opens;
   *  - at most one call in flight; later requests only replace the queued
   *    content of the same draft (latest wins, no concurrent retry chains).
   */
  private requestDraftUpdate(draftId: number, content: TgBlock[], canStop: boolean): void {
    if (this.deps.cfg.level === "mute" || this.phase !== "work") return;
    if (this.deps.getChatId() === undefined) return;
    if (this.movingDraft) return; // a segment send is in flight — the fresh draft goes out after it
    this.pending.set(draftId, { content, canStop, run: this.runSeq });
    if (this.deps.now() < this.nextDraftAt && !this.forceNext) {
      this.armDrain();
      return;
    }
    void this.pump();
  }

  private armDrain(): void {
    if (this.drainTimer !== undefined) return;
    const delay = Math.max(0, this.nextDraftAt - this.deps.now());
    this.drainTimer = this.deps.setTimer(() => {
      this.drainTimer = undefined;
      void this.pump();
    }, delay);
  }

  private pump(): Promise<void> {
    if (this.inflight) return this.inflight;
    let self: Promise<void> | undefined;
    const run = (async (): Promise<void> => {
      try {
        for (;;) {
          if (this.deps.now() < this.nextDraftAt && !this.forceNext) {
            this.armDrain(); // the window is closed — the timer resumes the pump
            return;
          }
          for (const [id, e] of [...this.pending.entries()]) {
            if (e.run !== this.runSeq) this.pending.delete(id); // a new run owns the drafts now
          }
          const next = this.pending.entries().next().value as [number, { content: TgBlock[]; canStop: boolean; run: number }] | undefined;
          if (next === undefined) return; // nothing to send — forceNext stays for the real send
          const [draftId, upd] = next;
          this.pending.delete(draftId);
          this.forceNext = false; // consumed by this send
          await this.runDraftOnce(draftId, upd.content, upd.canStop);
        }
      } finally {
        // The body can finish synchronously (the gate branch above has no
        // await) — a direct `this.inflight = undefined` would then run BEFORE
        // the `this.inflight = run` assignment below, and the assignment
        // would leave a settled promise behind: forever truthy, so every later
        // pump() early-returns and the draft pipeline is dead until the run
        // ends. Deferring the clear one microtask fixes the ordering for both
        // the sync and the normal (awaited) completions.
        await Promise.resolve();
        if (self !== undefined && this.inflight === self) this.inflight = undefined;
      }
    })();
    self = run;
    this.inflight = run;
    return run;
  }

  /**
   * One draft send attempt (no phase guard — the pump path is gated by
   * requestDraftUpdate + the pending map, and finalization calls this
   * directly for the completed-state preview, after the one-way switch).
   */
  private async runDraftOnce(draftId: number, content: TgBlock[], canStop: boolean): Promise<void> {
    const { cfg, out } = this.deps;
    const chatId = this.deps.getChatId();
    if (chatId === undefined) return;
    try {
      const up = await out.sendDraft(chatId, draftId, content, canStop, true /* keepOnStop: keep the draft when Stop is pressed */);
      if (!up) {
        // The API says the draft no longer exists: that id's stream is dead.
        // Rotate to a new stream for the next spawn (a dead id is never
        // reused) and retire the live draft — the next content event (or the
        // next run) re-spawns on the fresh id. Count it as a failure (first +
        // periodic notify — a dead channel must not be a silent one).
        if (draftId === this.draftId || draftId === this.stableDraftId) {
          this.stableDraftId = this.newDraftId();
          if (this.draftId === draftId) {
            this.draftId = 0;
            this.stopHeartbeat();
          }
        }
        this.draftFailStreak++;
        const first = this.draftFailStreak === 1;
        const due = this.deps.now() - this.draftLastFailNotifyAt >= DRAFT_FAIL_RENOTIFY_MS;
        if (first || due) {
          this.deps.notify?.(
            first
              ? `draft stream ${draftId} is dead (API: draft no longer exists) — switching to a new stream`
              : `draft updates still failing (${this.draftFailStreak}×)`,
            "error",
          );
          this.draftLastFailNotifyAt = this.deps.now();
        }
        return;
      }
      this.nextDraftAt = this.deps.now() + cfg.streamEditMs;
      if (this.draftFailStreak > 0) {
        this.deps.notify?.(`draft updates recovered after ${this.draftFailStreak} failure(s)`, "info");
        this.draftFailStreak = 0;
      }
    } catch (err) {
      this.draftFailStreak++;
      if (err instanceof TgError && err.code === 400) {
        // Same content will 400 identically: long quiet cooldown (a content change / next turn re-triggers).
        this.nextDraftAt = this.deps.now() + DRAFT_400_COOLDOWN_MS;
      } else {
        // Honor the 429 retry_after the API told us to wait; never retry sooner than the stream throttle.
        const retryAfter = err instanceof TgError ? err.retryAfter : undefined;
        const cooldown = retryAfter != null ? Math.max(retryAfter * 1000, cfg.streamEditMs) : cfg.streamEditMs;
        this.nextDraftAt = this.deps.now() + cooldown;
      }
      const first = this.draftFailStreak === 1;
      const due = this.deps.now() - this.draftLastFailNotifyAt >= DRAFT_FAIL_RENOTIFY_MS;
      if (first || due) {
        this.deps.notify?.(
          first
            ? `draft updates failing: ${String(err)} — retrying`
            : `draft updates still failing (${this.draftFailStreak}×, last: ${String(err)})`,
          "error",
        );
        this.draftLastFailNotifyAt = this.deps.now();
      }
    }
  }

  // ─────────────────────────── heartbeat & spinner ───────────────────────────

  /**
   * Arm the error-settle grace — the BACKSTOP for a lost agent_settled:
   * if the run is still a live error end after cfg.errorSettleMs, persist
   * the error log. (The primary finalize trigger is agent_settled — it
   * arrives ms after agent_end when no retry comes, and after the last
   * retry's attempt when retries did; this timer covers a missing settled.)
   * Idempotent — one timer at a time.
   */
  private armErrorSettle(): void {
    if (this.errorSettleTimer !== undefined) return;
    this.errorSettleTimer = this.deps.setTimer(() => {
      this.errorSettleTimer = undefined;
      if (this.phase === "work" && this.endKind === "error")
        void this.finalize().catch((err) => {
          this.deps.notify?.(`mirror finalize failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        });
    }, this.deps.cfg.errorSettleMs);
  }

  private clearErrorSettle(): void {
    if (this.errorSettleTimer !== undefined) {
      this.deps.clearTimer(this.errorSettleTimer);
      this.errorSettleTimer = undefined;
    }
  }

  private armHeartbeat(): void {
    if (this.hbTimer !== undefined) return;
    this.hbTimer = this.deps.setTimer(() => {
      this.hbTimer = undefined;
      if (this.phase !== "work") return;
      this.requestUpdate(); // keeps the ~30 s draft window alive (word may have rotated)
      this.armHeartbeat();
    }, this.deps.cfg.draftHeartbeatMs);
  }

  private stopHeartbeat(): void {
    if (this.hbTimer !== undefined) this.deps.clearTimer(this.hbTimer);
    this.hbTimer = undefined;
  }

  /** Current spinner word — re-rolls at most every THINKING_WORD_MIN_INTERVAL_MS. */
  private thinkingWordNow(): string {
    const now = this.deps.now();
    if (now - this.thinkingWordAt >= THINKING_WORD_MIN_INTERVAL_MS) {
      this.thinkingWord = THINKING_WORDS[Math.floor(Math.random() * THINKING_WORDS.length)];
      this.thinkingWordAt = now;
    }
    return this.thinkingWord;
  }
}
