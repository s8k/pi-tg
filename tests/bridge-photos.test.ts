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
import type { PiModel } from "../src/thinking.ts";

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
