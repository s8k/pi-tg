// Inbound compressed-photo dispatch: the photoPrompt action → download (via
// deps.downloadPhoto) → literal-caption prompt with an image part. Hard
// guarantees: never routed through /command parsing or dialog routing, never
// dispatched before the download resolves, failures surface as a ⚠️ message
// with ZERO spinner drafts or queued acks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionBridge } from "../src/session-bridge.ts";
import { FakeOut, FakePi } from "./fake-pi.ts";
import { makeDeps, lastSend } from "./helpers.ts";
import type { BridgeDeps } from "../src/session-bridge.ts";
import type { SavedAttachment } from "../src/files.ts";
import type { PiModel } from "../src/thinking.ts";
import type { InboundMediaItem } from "../src/inbound-media.ts";

interface PhotoSetup {
  pi: FakePi;
  out: FakeOut;
  deps: BridgeDeps;
  onPromptAcceptedCalls: () => number;
  dlCalls: [string, number, number][];
}

function setup(opts: { busy?: boolean; model?: PiModel } = {}): PhotoSetup {
  const pi = new FakePi({ busy: opts.busy ?? false, model: opts.model });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  const dlCalls: [string, number, number][] = [];
  let accepted = 0;
  deps.onPromptAccepted = () => { accepted++; };
  deps.downloadPhoto = async (fileId: string, chatId: number, messageId: number) => {
    dlCalls.push([fileId, chatId, messageId]);
    return { path: "/tmp/pi-tg-x/photo-7-10.jpg", mimeType: "image/jpeg", base64: "QUJD" };
  };
  return { pi, out, deps, onPromptAcceptedCalls: () => accepted, dlCalls };
}

test("photoPrompt (idle, caption): download → onPromptAccepted → sendPrompt with image, no queued ack", async () => {
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = setup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 10, fileId: "file-123", caption: "Fix button" });
  assert.deepEqual(dlCalls, [["file-123", 7, 10]], "downloadPhoto receives (fileId, chatId, messageId)");
  assert.equal(onPromptAcceptedCalls(), 1, "T6 early draft hook fires");
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "Fix button\n\n[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]", "the literal caption is the prompt text, never command-parsed");
  assert.equal(p.deliverAs, "now");
  assert.deepEqual(p.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
  const sends = out.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 0, "no queued-ack send while idle");
});

test("photoPrompt (idle, no caption): prompt text is the attachment line only", async () => {
  const { pi, deps } = setup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 11, fileId: "f" });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]");
  assert.deepEqual(p.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
});

test("photoPrompt (busy): steer + ⚡️ Message queued ack", async () => {
  const { pi, out, deps } = setup({ busy: true });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 1, fileId: "f", caption: "Fix button" });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "Fix button\n\n[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]");
  assert.equal(p.deliverAs, "steer");
  assert.equal(lastSend(out), "⚡️ Message queued");
});

test("photoPrompt with a text-only model: still dispatches the path text and the image part", async () => {
  const { pi, deps } = setup({
    model: { id: "qwen", name: "Qwen", provider: "local", reasoning: false },
  });
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 1, fileId: "f", caption: "hi" });
  const p = pi.sentPrompts[0]!;
  assert.equal(p.text, "hi\n\n[Attached image: /tmp/pi-tg-x/photo-7-10.jpg]");
  assert.deepEqual(p.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
});

test("photoPrompt download failure: ⚠️ message, no onPromptAccepted, no sendPrompt, no spinner draft", async () => {
  const { pi, out, deps, onPromptAcceptedCalls } = setup();
  deps.downloadPhoto = async () => { throw new Error("boom"); };
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 1, fileId: "f", caption: "hi" });
  const sends = out.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 1);
  assert.match(sends[0]!.text!, /⚠️ Photo download failed/);
  assert.match(sends[0]!.text!, /boom/);
  assert.equal(onPromptAcceptedCalls(), 0, "the spinner must never be raised for a prompt that fails");
  assert.equal(pi.sentPrompts.length, 0);
  assert.equal(out.calls.filter((c) => c.kind === "sendDraft").length, 0, "no draft may go out");
});

test("photoPrompt while a manual compaction is in flight: B6 rejection, no download, no prompt", async () => {
  const { pi, out, deps, onPromptAcceptedCalls, dlCalls } = setup();
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "compact", chatId: 7 }); // sets compactState
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 1, fileId: "f", caption: "hi" });
  assert.equal(lastSend(out), "🗜 Compaction already in progress — resend your prompt after it finishes");
  assert.equal(dlCalls.length, 0, "the download must never start while compaction is in flight");
  assert.equal(pi.sentPrompts.length, 0);
  assert.equal(onPromptAcceptedCalls(), 0);
});

// ── mediaBatchPrompt (inbound documents / multi-file batches) ──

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
