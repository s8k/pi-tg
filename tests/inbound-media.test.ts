// InboundMediaCollector: the per-chat 1.5 s rolling coalescer for multi-file
// uploads. Albums (media_group_id), overflow groups (items 11..20) and a
// trailing solo item all merge into ONE batch; a standalone single attachment
// flushes at 0 ms. Deterministic via a fake-timer harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  InboundMediaCollector,
  MEDIA_COALESCE_MS,
  type InboundMediaBatch,
  type InboundMediaItem,
} from "../src/inbound-media.ts";

const item = (n: number, over: Partial<InboundMediaItem> = {}): InboundMediaItem => ({
  messageId: n,
  fileId: `file-${n}`,
  mediaKind: "document",
  ...over,
});

interface Harness {
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Advance the fake clock by ms, firing due timers in order. */
  advance: (ms: number) => void;
}

function makeHarness(): Harness {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        let earliest: { id: number; at: number } | undefined;
        for (const [id, t] of timers) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = { id, at: t.at };
        }
        if (!earliest) break;
        now = earliest.at;
        const t = timers.get(earliest.id)!;
        timers.delete(earliest.id);
        t.fn();
      }
      now = target;
    },
  };
}

test("MEDIA_COALESCE_MS is the 1.5 s rolling window", () => {
  assert.equal(MEDIA_COALESCE_MS, 1_500);
});

test("solo item (no mediaGroupId, no open batch) flushes synchronously at 0 ms", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { caption: "hi" }));
  assert.equal(flushed.length, 1, "onFlush fires synchronously (0 ms delay for standalone singles)");
  assert.deepEqual(flushed[0], { chatId: 7, items: [item(1, { caption: "hi" })], caption: "hi" });
  assert.equal(c.hasPending(7), false);
  h.advance(60_000);
  assert.equal(flushed.length, 1, "no later flush");
});

test("solo item without a caption flushes without a caption key", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1));
  assert.deepEqual(flushed[0], { chatId: 7, items: [item(1)] });
  assert.equal("caption" in (flushed[0] as object), false);
});

test("album (3 items 300 ms apart) holds until 1500 ms after the LAST item, then flushes once, in order, with the caption", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1", caption: "do the thing" }));
  h.advance(300);
  c.push(7, item(2, { mediaGroupId: "g1" }));
  h.advance(300);
  c.push(7, item(3, { mediaGroupId: "g1" }));
  assert.equal(flushed.length, 0, "no flush while the window is open");
  assert.equal(c.hasPending(7), true);
  h.advance(MEDIA_COALESCE_MS - 1);
  assert.equal(flushed.length, 0, "still open 1 ms before the window elapses (rolling: reset per item)");
  h.advance(1);
  assert.equal(flushed.length, 1, "exactly one flush 1500 ms after the last item");
  assert.deepEqual(flushed[0]!.items.map((i) => i.messageId), [1, 2, 3], "arrival order preserved");
  assert.equal(flushed[0]!.caption, "do the thing");
  assert.equal(c.hasPending(7), false);
});

test("> 10 files: 10 (g1) + 4 (g2) + 1 solo merge into ONE flush 1500 ms after item 15 (Review Focus #3)", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  for (let i = 1; i <= 10; i++) c.push(7, item(i, { mediaGroupId: "g1" }));
  h.advance(400);
  for (let i = 11; i <= 14; i++) c.push(7, item(i, { mediaGroupId: "g2" }));
  h.advance(400);
  c.push(7, item(15)); // the trailing solo item (no mediaGroupId) — must merge, never flush ahead
  assert.equal(flushed.length, 0, "the solo item merged into the open batch instead of flushing ahead of items 1–10");
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 1, "one flush for all 15 items");
  assert.equal(flushed[0]!.items.length, 15);
  assert.deepEqual(flushed[0]!.items.map((i) => i.messageId), Array.from({ length: 15 }, (_, i) => i + 1));
});

test("multiple captions merge with \\n\\n in arrival order; whitespace-only captions are omitted", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1", caption: "first" }));
  h.advance(100);
  c.push(7, item(2, { mediaGroupId: "g1", caption: "   " })); // whitespace-only → omitted
  h.advance(100);
  c.push(7, item(3, { mediaGroupId: "g1", caption: "second" }));
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]!.caption, "first\n\nsecond");
});

test("a batch with no captions flushes without a caption key", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 1);
  assert.equal("caption" in (flushed[0] as object), false);
});

test("flushChat while a batch is open: cancels the timer, flushes immediately, returns true; no double-flush", async () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  h.advance(500);
  c.push(7, item(2, { mediaGroupId: "g1" }));
  assert.equal(await c.flushChat(7), true);
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0]!.items.map((i) => i.messageId), [1, 2]);
  h.advance(60_000);
  assert.equal(flushed.length, 1, "the cancelled timer never double-flushes");
  assert.equal(await c.flushChat(7), false, "flushing a chat with no open batch is a no-op (false)");
});

test("clearChat: cancels the timer, drops items WITHOUT flushing; false when nothing is pending", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  assert.equal(c.clearChat(7), false, "nothing pending → false");
  c.push(7, item(1, { mediaGroupId: "g1" }));
  h.advance(500);
  assert.equal(c.clearChat(7), true);
  assert.equal(c.hasPending(7), false);
  h.advance(60_000);
  assert.equal(flushed.length, 0, "the cleared batch never flushes");
});

test("dispose: cancels all timers across all chats, drops pending items, ignores later pushes", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  c.push(9, item(2, { mediaGroupId: "g2" }));
  c.dispose();
  assert.equal(c.hasPending(7), false);
  assert.equal(c.hasPending(9), false);
  h.advance(60_000);
  assert.equal(flushed.length, 0, "all timers cancelled — nothing flushes after dispose");
  c.push(7, item(3)); // a solo push after dispose would normally flush synchronously
  assert.equal(flushed.length, 0, "pushes after dispose are ignored");
});

test("clearAll: drops every open batch across chats WITHOUT disposing the collector", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  c.push(9, item(2, { mediaGroupId: "g2" }));
  assert.equal(c.clearAll(), 2, "both open batches are dropped");
  assert.equal(c.hasPending(7), false);
  assert.equal(c.hasPending(9), false);
  h.advance(60_000);
  assert.equal(flushed.length, 0, "all timers cancelled — nothing flushes");
  // the collector is NOT disposed — re-pairing accepts new attachments
  assert.equal(c.push(7, item(3, { mediaGroupId: "g3" })), undefined);
  assert.equal(c.hasPending(7), true, "a new batch opens after clearAll");
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 1, "the new batch flushes after the window");
  assert.equal(flushed[0]!.items[0]!.messageId, 3);
});

test("coalesceMs override shortens the window", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); }, coalesceMs: 500 });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  h.advance(499);
  assert.equal(flushed.length, 0);
  h.advance(1);
  assert.equal(flushed.length, 1);
});

test("chats are isolated: one chat's batch never affects another", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  c.push(7, item(1, { mediaGroupId: "g1" }));
  c.push(9, item(2)); // solo in a DIFFERENT chat → immediate, does not merge with chat 7
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]!.chatId, 9);
  assert.equal(c.hasPending(7), true, "chat 7's album batch is still open");
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1]!.chatId, 7);
});

test("standalone single: push returns the onFlush promise so the caller can await the dispatch (ordering)", async () => {
  const h = makeHarness();
  let resolveFlush!: () => void;
  let resolved = false;
  const c = new InboundMediaCollector({
    ...h,
    onFlush: () => new Promise<void>((r) => { resolveFlush = () => { resolved = true; r(); }; }),
  });
  const p = c.push(7, item(1));
  assert.ok(p instanceof Promise, "the 0 ms standalone path returns a promise");
  assert.equal(resolved, false, "nothing has happened yet — the promise is in flight");
  resolveFlush(); // deterministic: resolve the dispatch, no timers
  await p;
  assert.equal(resolved, true, "awaiting the returned promise waits for the dispatch to finish");
});

test("album/overflow path: push returns undefined (the caller must not block pollLoop)", () => {
  const h = makeHarness();
  const flushed: InboundMediaBatch[] = [];
  const c = new InboundMediaCollector({ ...h, onFlush: (b) => { flushed.push(b); } });
  assert.equal(c.push(7, item(1, { mediaGroupId: "g1" })), undefined);
  assert.equal(c.push(7, item(2, { mediaGroupId: "g1" })), undefined);
  assert.equal(c.hasPending(7), true);
  // an overflow group (items 11..20 → g2) while g1 is open: undefined + appended
  assert.equal(c.push(7, item(3, { mediaGroupId: "g2" })), undefined);
  assert.equal(flushed.length, 0);
  // a trailing solo item (no mediaGroupId) while g1 is open: undefined + appended
  assert.equal(c.push(7, item(4)), undefined);
  assert.equal(flushed.length, 0);
  // both append to the open batch — one flush for all four items
  h.advance(MEDIA_COALESCE_MS);
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0]!.items.map((i) => i.messageId), [1, 2, 3, 4]);
});

test("push on a rejecting onFlush never produces an unhandled rejection (detached caller)", async () => {
  const h = makeHarness();
  const c = new InboundMediaCollector({
    ...h,
    onFlush: () => Promise.reject(new Error("dispatch died")),
  });
  const p = c.push(7, item(1));
  assert.ok(p instanceof Promise, "the 0 ms standalone path returns a promise");
  await p; // a detached caller must not crash on the rejection
  // and the awaited return value never rejects either
  await assert.doesNotReject(p);
});
