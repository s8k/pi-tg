// Inbound media coalescing: the per-chat 1.5 s rolling window that merges a
// multi-file upload — an album (media_group_id), an overflow group (items
// 11..20, which Telegram sends as a second group), and any trailing solo
// item — into ONE prompt. A standalone single attachment (no open batch, no
// media_group_id) flushes at 0 ms so single-file sends stay instant.
//
// Pi-free: no pi-coding-agent imports (enforced by tests/boundary.test.ts).
// Timers are injected so tests are deterministic; index.ts wires real
// (unref'd) setTimeout/clearTimeout.
import type { InboundMediaKind } from "./files.ts";
import { debugLog } from "./debug-log.ts";

/** The rolling coalescing window, measured from the LAST received item. */
export const MEDIA_COALESCE_MS = 1_500;

/** One inbound media attachment as extracted from a Telegram message. */
export interface InboundMediaItem {
  messageId: number;
  fileId: string;
  mediaKind: InboundMediaKind;
  /** Present for albums and overflow groups; absent for standalone singles. */
  mediaGroupId?: string;
  filename?: string;
  mimeType?: string;
  fileSize?: number;
  /** The trimmed caption of the carrying message (absent when empty). */
  caption?: string;
}

/** A coalesced batch ready to become one prompt. */
export interface InboundMediaBatch {
  chatId: number;
  /** In arrival order. */
  items: InboundMediaItem[];
  /** Merged non-empty captions joined with "\n\n" (absent when none). */
  caption?: string;
}

export interface InboundMediaCollectorDeps {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /**
   * Invoked with a coalesced batch. May return a promise — flushChat()
   * awaits it so index.ts can land the batch BEFORE dispatching a
   * follow-up text message (chronological order).
   */
  onFlush(batch: InboundMediaBatch): Promise<void> | void;
  /** Test hook; defaults to MEDIA_COALESCE_MS. */
  coalesceMs?: number;
}

interface PendingBatch {
  items: InboundMediaItem[];
  timer: unknown;
}

export class InboundMediaCollector {
  private pending = new Map<number, PendingBatch>();
  private disposed = false;
  private coalesceMs: number;
  private deps: InboundMediaCollectorDeps;

  constructor(deps: InboundMediaCollectorDeps) {
    this.deps = deps;
    this.coalesceMs = deps.coalesceMs ?? MEDIA_COALESCE_MS;
  }

  /**
   * Record one inbound media item.
   * - No open batch AND no mediaGroupId → standalone single: flush at 0 ms.
   *   Returns the onFlush promise so the caller (index.ts) can await the
   *   dispatch and keep a follow-up message from overtaking the file.
   * - Otherwise (album, overflow group, or a solo item arriving while a
   *   batch is open) → append and (re)arm the rolling 1.5 s timer. Returns
   *   undefined so the caller does NOT block pollLoop — items 2..N must be
   *   read while the window is open.
   */
  push(chatId: number, item: InboundMediaItem): Promise<void> | void {
    debugLog("collector.push", { chatId, kind: item.mediaKind, groupId: item.mediaGroupId, disposed: this.disposed, openBatch: this.pending.has(chatId) });
    if (this.disposed) return;
    const existing = this.pending.get(chatId);
    if (!existing && !item.mediaGroupId) {
      const batch: InboundMediaBatch = {
        chatId,
        items: [item],
        ...(item.caption ? { caption: item.caption } : {}),
      };
      const result = this.deps.onFlush(batch);
      // The caller may invoke push() without awaiting the returned promise
      // (a fire-and-forget caller in the polling loop). Detach the internal
      // .catch(() => {}) guard so a rejecting onFlush can never surface as an
      // unhandled rejection — errors are already isolated inside
      // bridge.dispatch, matching the flushChat() timer path.
      if (result && typeof (result as Promise<void>).then === "function")
        return Promise.resolve(result as Promise<void>).catch(() => {});
      return result;
    }
    if (existing) {
      existing.items.push(item);
    } else {
      this.pending.set(chatId, { items: [item], timer: undefined });
    }
    const entry = this.pending.get(chatId)!;
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    entry.timer = this.deps.setTimer(() => {
      void this.flushChat(chatId).catch(() => {}); // best effort on timer expiry
    }, this.coalesceMs);
  }

  /**
   * Flush the open batch for chatId (timer expiry or a follow-up
   * non-media message). Cancels the timer, merges non-empty captions in
   * arrival order, invokes onFlush, and resolves to whether a batch was
   * flushed. Awaiting the resolution is how index.ts guarantees the batch
   * lands before the follow-up message.
   */
  flushChat(chatId: number): Promise<boolean> {
    const entry = this.pending.get(chatId);
    debugLog("collector.flush", { chatId, found: entry !== undefined, items: entry?.items.length ?? 0 });
    if (!entry) return Promise.resolve(false);
    this.pending.delete(chatId);
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    const captions = entry.items
      .map((i) => i.caption)
      .filter((c): c is string => c !== undefined && c.trim() !== "");
    const caption = captions.length > 0 ? captions.join("\n\n") : undefined;
    const batch: InboundMediaBatch = {
      chatId,
      items: entry.items,
      ...(caption !== undefined ? { caption } : {}),
    };
    const result = this.deps.onFlush(batch);
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).then(() => true);
    }
    return Promise.resolve(true);
  }

  /**
   * Drop every open batch WITHOUT flushing and WITHOUT disposing the
   * collector — the collector stays usable after it (e.g. /tg:unpair: the
   * owner is out, but re-pairing must accept new attachments). Returns the
   * number of batches dropped.
   */
  clearAll(): number {
    let dropped = 0;
    for (const [chatId, entry] of this.pending) {
      if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
      this.pending.delete(chatId);
      dropped++;
    }
    return dropped;
  }

  /** Drop the open batch WITHOUT flushing (e.g. /stop while idle). True iff a batch was dropped. */
  clearChat(chatId: number): boolean {
    const entry = this.pending.get(chatId);
    if (!entry) return false;
    this.pending.delete(chatId);
    if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    return true;
  }

  hasPending(chatId: number): boolean {
    return this.pending.has(chatId);
  }

  /** Cancel every open timer and drop all pending batches (session teardown / re-poll). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer !== undefined) this.deps.clearTimer(entry.timer);
    }
    this.pending.clear();
  }
}
