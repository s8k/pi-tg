// Inbound photo dispatch: photos now flow through the SAME mediaBatchPrompt
// pipeline as documents (one item per message, coalesced by the collector in
// index.ts). Hard guarantees: never routed through /command parsing or dialog
// routing, never dispatched before the download resolves, failures surface as
// a ⚠️ message with ZERO spinner drafts or queued acks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionBridge } from "../src/session-bridge.ts";
import { FakeOut, FakePi } from "./fake-pi.ts";
import { makeDeps, lastSend } from "./helpers.ts";
import type { BridgeDeps } from "../src/session-bridge.ts";
import type { SavedAttachment } from "../src/files.ts";
import type { PiModel } from "../src/thinking.ts";
import type { InboundMediaItem } from "../src/inbound-media.ts";

// ── mediaBatchPrompt (inbound photos / documents / multi-file batches) ──

interface MediaSetup {
  pi: FakePi;
  out: FakeOut;
  deps: BridgeDeps;
  onPromptAcceptedCalls: () => number;
  dlCalls: InboundMediaItem[];
}

function mediaSetup(opts: { busy?: boolean; download?: (item: InboundMediaItem, chatId: number) => Promise<SavedAttachment> } = {}): MediaSetup {
  const pi = new FakePi({ busy: opts.busy ?? false });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  const dlCalls: InboundMediaItem[] = [];
  let accepted = 0;
  deps.onPromptAccepted = () => { accepted++; };
  deps.downloadAttachment = (item) => {
    dlCalls.push(item);
    return opts.download
      ? opts.download(item, 42)
      : Promise.resolve({ path: `/tmp/att-${item.messageId}`, isImage: false });
  };
  return { pi, out, deps, onPromptAcceptedCalls: () => accepted, dlCalls };
}

const mediaItem = (n: number, over: Partial<InboundMediaItem> = {}): InboundMediaItem => ({
  messageId: n,
  fileId: `file-${n}`,
  mediaKind: "document",
  ...over,
});

test("mediaBatchPrompt (idle, single photo item): literal caption + image part, no queued ack", async () => {
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: async (item) => {
      assert.equal(item.mediaKind, "photo");
      return { path: "/tmp/pi-tg-x/photo-7-10.jpg", isImage: true, mimeType: "image/jpeg", base64: "QUJD" };
    },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 10, fileId: "file-123", mediaKind: "photo", caption: "Fix button" }],
    caption: "Fix button",
  });
  assert.equal(dlCalls.length, 1, "downloadAttachment receives the photo item");
  assert.equal(onPromptAcceptedCalls(), 1, "T6 early draft hook fires");
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "Fix button\n\n[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]", "the literal caption is the prompt text, never command-parsed");
  assert.equal(p.deliverAs, "now");
  assert.deepEqual(p.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
  assert.equal(p.expandPromptTemplates, false);
  const sends = out.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 0, "no queued-ack send while idle");
});

test("mediaBatchPrompt (idle, static sticker, no caption): [Attached image] + inline image/webp part, expandPromptTemplates false", async () => {
  const { pi, deps, dlCalls } = mediaSetup({
    download: async (item) => {
      assert.equal(item.mediaKind, "sticker", "the sticker item flows through downloadAttachment unchanged");
      return { path: "/tmp/pi-tg-x/file-7-10-attachment.webp", isImage: true, mimeType: "image/webp", base64: "UklGRi" };
    },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 10, fileId: "st1", mediaKind: "sticker", mimeType: "image/webp" }],
  });
  assert.equal(dlCalls.length, 1);
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "[Attached image: /tmp/pi-tg-x/file-7-10-attachment.webp]");
  assert.deepEqual(p.images, [{ type: "image", data: "UklGRi", mimeType: "image/webp" }]);
  assert.equal(p.expandPromptTemplates, false);
});

test("mediaBatchPrompt (idle, animated + video stickers): [Attached file] lines, no images, expandPromptTemplates false", async () => {
  const { pi, deps } = mediaSetup({
    download: async (item) =>
      item.messageId === 1
        ? { path: "/tmp/pi-tg-x/file-7-1-attachment.tgs", isImage: false, mimeType: "application/x-tgsticker" }
        : { path: "/tmp/pi-tg-x/file-7-2-attachment.webm", isImage: false, mimeType: "video/webm" },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [
      { messageId: 1, fileId: "st1", mediaKind: "sticker", mimeType: "application/x-tgsticker" },
      { messageId: 2, fileId: "st2", mediaKind: "sticker", mimeType: "video/webm" },
    ],
  });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "[Attached file: /tmp/pi-tg-x/file-7-1-attachment.tgs]\n[Attached file: /tmp/pi-tg-x/file-7-2-attachment.webm]");
  assert.equal(p.images, undefined, "animated/video stickers never produce image parts");
  assert.equal(p.expandPromptTemplates, false);
});

test("mediaBatchPrompt: filename-less sticker download failure → ⚠️ sticker: <reason> (falls back to mediaKind)", async () => {
  const { pi, out, deps, onPromptAcceptedCalls } = mediaSetup({
    download: async () => { throw new Error("network timeout"); },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 10, fileId: "st1", mediaKind: "sticker", mimeType: "image/webp" }],
  });
  const warns = out.calls.filter((c) => c.kind === "send" && c.text?.startsWith("⚠️"));
  assert.equal(warns.length, 1);
  assert.equal(warns[0]!.text, "⚠️ sticker: network timeout");
  assert.equal(warns[0]!.opts?.parseMode, null);
  assert.equal(pi.sentPrompts.length, 0);
  assert.equal(onPromptAcceptedCalls(), 0);
});

test("mediaBatchPrompt with a text-only model: still dispatches the path text and the image part", async () => {
  const pi = new FakePi({ model: { id: "qwen", name: "Qwen", provider: "local", reasoning: false } as PiModel });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  deps.downloadAttachment = async (item) => ({ path: `/tmp/att-${item.messageId}`, isImage: true, mimeType: "image/jpeg", base64: "QUJD" });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 1, fileId: "f", mediaKind: "photo" }],
    caption: "hi",
  });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "hi\n\n[Attached image: /tmp/att-1]");
  assert.deepEqual(p.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
});

test("mediaBatchPrompt (idle): image + xlsx + caption → one literal prompt, attachment lines in order, images, expandPromptTemplates: false", async () => {
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: async (item) =>
      item.messageId === 1
        ? { path: "/tmp/img.png", isImage: true, mimeType: "image/png", base64: "aW1n" }
        : { path: "/tmp/data.xlsx", isImage: false, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [
      mediaItem(1, { filename: "img.png", mimeType: "image/png" }),
      mediaItem(2, { filename: "data.xlsx" }),
    ],
    caption: "/status check these",
  });
  assert.equal(dlCalls.length, 2, "downloadAttachment is called for every item, in arrival order");
  assert.deepEqual(dlCalls.map((i) => i.messageId), [1, 2]);
  assert.equal(onPromptAcceptedCalls(), 1, "T6 early draft hook fires once for the whole batch");
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "/status check these\n\n[Attached image: /tmp/img.png]\n[Attached file: /tmp/data.xlsx]");
  assert.equal(p.deliverAs, "now");
  assert.deepEqual(p.images, [{ type: "image", data: "aW1n", mimeType: "image/png" }], "only the raster item becomes an image part");
  assert.equal(p.expandPromptTemplates, false, "the caption starts with /status — literal, never template-expanded");
  assert.equal(out.calls.filter((c) => c.kind === "send").length, 0, "no warnings, no queued ack on a full-success idle batch");
});

test("mediaBatchPrompt (idle, no caption): prompt text is the attachment lines only", async () => {
  const { pi, deps } = mediaSetup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "a.bin" }), mediaItem(2, { filename: "b.bin" })],
  });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "[Attached file: /tmp/att-1]\n[Attached file: /tmp/att-2]");
  assert.equal(p.expandPromptTemplates, false);
});

test("mediaBatchPrompt (idle, only non-image files): images undefined, still literal (Review Focus #4)", async () => {
  const { pi, deps } = mediaSetup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "Q1.xlsx" })],
    caption: "/status",
  });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "/status\n\n[Attached file: /tmp/att-1]");
  assert.equal(p.images, undefined, "no image parts for a non-image batch");
  assert.equal(p.expandPromptTemplates, false);
});

test("mediaBatchPrompt (busy): steer + ⚡️ Message queued ack, still literal", async () => {
  const { pi, out, deps } = mediaSetup({ busy: true });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "a.bin" })],
    caption: "check",
  });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "check\n\n[Attached file: /tmp/att-1]");
  assert.equal(p.deliverAs, "steer");
  assert.equal(p.expandPromptTemplates, false);
  assert.equal(lastSend(out), "⚡️ Message queued");
});

test("mediaBatchPrompt: per-file partial failure → ⚠️ warning (parseMode: null) + the rest still dispatch (Review Focus #2)", async () => {
  const { pi, out, deps } = mediaSetup({
    download: async (item) => {
      if (item.messageId === 1) throw new Error("exceeds Telegram's 20 MB bot download limit");
      return { path: `/tmp/att-${item.messageId}`, isImage: false };
    },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "big.zip" }), mediaItem(2, { filename: "ok.xlsx" })],
    caption: "check",
  });
  const warns = out.calls.filter((c) => c.kind === "send" && c.text?.startsWith("⚠️"));
  assert.equal(warns.length, 1, "one warning for the one failed file");
  assert.equal(warns[0]!.text, "⚠️ big.zip: exceeds Telegram's 20 MB bot download limit");
  assert.equal(warns[0]!.opts?.parseMode, null, "plain text — no HTML parsing of file content");
  assert.equal(pi.sentPrompts.length, 1, "the surviving file still dispatches");
  assert.equal(pi.sentPrompts[0]!.text, "check\n\n[Attached file: /tmp/att-2]");
  assert.equal(pi.sentPrompts[0]!.expandPromptTemplates, false);
});

test("mediaBatchPrompt: all downloads fail → warnings only, no prompt, no onPromptAccepted, no draft", async () => {
  const { pi, out, deps, onPromptAcceptedCalls } = mediaSetup({
    download: async (item) => { throw new Error(`boom ${item.messageId}`); },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "a.bin" }), mediaItem(2, { filename: "b.bin" })],
  });
  const warns = out.calls.filter((c) => c.kind === "send" && c.text?.startsWith("⚠️"));
  assert.equal(warns.length, 2, "one warning per failed file");
  assert.equal(pi.sentPrompts.length, 0, "no prompt when every file failed");
  assert.equal(onPromptAcceptedCalls(), 0, "the spinner must never be raised for a batch that fails entirely");
  assert.equal(out.calls.filter((c) => c.kind === "sendDraft").length, 0, "no draft may go out");
});

test("mediaBatchPrompt: no downloadAttachment wired → clear message, no prompt", async () => {
  const pi = new FakePi();
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "mediaBatchPrompt", chatId: 42, items: [mediaItem(1)] });
  assert.equal(pi.sentPrompts.length, 0);
  assert.match(lastSend(out), /File handling unavailable/);
});

test("mediaBatchPrompt while a manual compaction is in flight: B6 rejection, zero downloads, compact draft re-raised", async () => {
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "compact", chatId: 42 }); // sets compactState
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1, { filename: "a.bin" })],
  });
  assert.equal(lastSend(out), "🗜 Compaction already in progress — resend your prompt after it finishes");
  assert.equal(dlCalls.length, 0, "B6: no downloads while compacting");
  assert.equal(pi.sentPrompts.length, 0);
  assert.equal(onPromptAcceptedCalls(), 0);
  const drafts = out.calls.filter((c) => c.kind === "sendDraft");
  assert.equal(drafts.length, 2, "the compact draft was raised by /compact and re-raised by the B6 gate (a plain send dismisses it)");
  assert.equal(drafts[1]!.draftId, drafts[0]!.draftId, "the SAME draft id is re-raised");
});

// ── Dispose / torn-down-bridge guards ──

test("mediaBatchPrompt: dispose while a download is in flight — loop bails, no prompt, no warning leak", async () => {
  let resolveFirst!: (att: SavedAttachment) => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((r) => { startedFirst = r; });
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: (item) => {
      if (item.messageId === 1) {
        startedFirst();
        return new Promise<SavedAttachment>((res) => { resolveFirst = res; });
      }
      return Promise.resolve({ path: "/tmp/b", isImage: false });
    },
  });
  const bridge = new SessionBridge(deps);
  const dispatchP = bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1), mediaItem(2)],
  });
  await firstStarted; // item 1 is in flight — no timer, deterministic
  assert.equal(dlCalls.length, 1, "item 1 is downloading");
  bridge.dispose(); // /new, /reload, /tg:config, session_shutdown — mid-download
  resolveFirst({ path: "/tmp/a", isImage: false });
  await dispatchP;
  assert.equal(dlCalls.length, 1, "the loop bailed after dispose — item 2 was never downloaded");
  assert.equal(pi.sentPrompts.length, 0, "no prompt may be dispatched after dispose");
  assert.equal(onPromptAcceptedCalls(), 0, "no stray T6 draft may spawn after dispose");
  assert.equal(out.calls.filter((c) => c.kind === "send").length, 0, "no warning or spinner may be sent after dispose");
});

test("mediaBatchPrompt: dispose during the LAST item — the post-loop disposed guard bails", async () => {
  let resolveFirst!: (att: SavedAttachment) => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((r) => { startedFirst = r; });
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: (item) => {
      if (item.messageId === 1) {
        startedFirst();
        return new Promise<SavedAttachment>((res) => { resolveFirst = res; });
      }
      return Promise.resolve({ path: "/tmp/b", isImage: false });
    },
  });
  const bridge = new SessionBridge(deps);
  const dispatchP = bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1)], // dispose lands inside the LAST (only) item — the in-loop guard never fires
  });
  await firstStarted; // item 1 is in flight
  bridge.dispose();
  resolveFirst({ path: "/tmp/a", isImage: false });
  await dispatchP;
  assert.equal(dlCalls.length, 1, "the item was downloaded before dispose");
  assert.equal(pi.sentPrompts.length, 0, "the post-loop guard must bail — no prompt after teardown");
  assert.equal(onPromptAcceptedCalls(), 0, "no stray T6 draft may spawn after dispose");
  assert.equal(out.calls.filter((c) => c.kind === "send").length, 0, "no warning or spinner may be sent after dispose");
});

test("mediaBatchPrompt: dispose mid-download + the download rejects — zero ⚠️ sends", async () => {
  let rejectFirst!: (err: Error) => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((r) => { startedFirst = r; });
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: (item) => {
      if (item.messageId === 1) {
        startedFirst();
        return new Promise<SavedAttachment>((_res, rej) => { rejectFirst = rej; });
      }
      return Promise.resolve({ path: "/tmp/b", isImage: false });
    },
  });
  const bridge = new SessionBridge(deps);
  const dispatchP = bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1), mediaItem(2)],
  });
  await firstStarted; // item 1 is in flight
  bridge.dispose();
  rejectFirst(new Error("boom"));
  await dispatchP;
  assert.equal(dlCalls.length, 1, "item 2 was never downloaded");
  assert.equal(out.calls.filter((c) => c.kind === "send").length, 0, "no ⚠️ warning may be sent after dispose");
  assert.equal(pi.sentPrompts.length, 0, "no prompt may be dispatched after dispose");
  assert.equal(onPromptAcceptedCalls(), 0, "no stray T6 draft may spawn after dispose");
});

test("mediaBatchPrompt: manual /compact starting mid-download — B6 rejection + COMPACT_DRAFT re-raise, no dispatch", async () => {
  let resolveFirst!: (att: SavedAttachment) => void;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((r) => { startedFirst = r; });
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = mediaSetup({
    download: (item) => {
      if (item.messageId === 1) {
        startedFirst();
        return new Promise<SavedAttachment>((res) => { resolveFirst = res; });
      }
      return Promise.resolve({ path: "/tmp/b", isImage: false });
    },
  });
  const bridge = new SessionBridge(deps);
  const dispatchP = bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 42,
    items: [mediaItem(1), mediaItem(2)],
  });
  await firstStarted; // item 1 is in flight
  // manual compaction starts while the download is in flight (pi.isIdle() stays true)
  await bridge.dispatch({ kind: "compact", chatId: 42 });
  resolveFirst({ path: "/tmp/a", isImage: false });
  await dispatchP;
  assert.equal(dlCalls.length, 1, "the loop broke early — item 2 was never downloaded");
  assert.equal(pi.sentPrompts.length, 0, "B6: no prompt may be submitted into pi's compaction guard");
  assert.equal(onPromptAcceptedCalls(), 0, "no stray T6 draft may spawn");
  const sends = out.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 1, "the only send is the B6 rejection");
  assert.equal(sends[0]!.text, "🗜 Compaction already in progress — resend your prompt after it finishes");
  const drafts = out.calls.filter((c) => c.kind === "sendDraft");
  assert.ok(drafts.length >= 2, "the compact draft was raised by /compact and re-raised by the post-loop B6 gate");
  assert.equal(drafts[1]!.draftId, drafts[0]!.draftId, "the SAME draft id is re-raised");
});
