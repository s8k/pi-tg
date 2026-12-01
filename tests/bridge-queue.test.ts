// The bridge-side event-driven prompt queue (T5 of the outbound-streaming plan).
// A prompt arriving while the previous run's finalize is in flight is queued —
// not dispatched into a broken run: B dispatches with "now" once finalize
// resolves, C/D hold until agent_start and steer in order, and a concurrent
// TUI run steers into the new run without waiting for m3. /stop clears the
// queue; dispose() cancels pending drains.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionBridge } from "../src/session-bridge.ts";
import { FakeOut, FakePi } from "./fake-pi.ts";
import { makeDeps, lastSend } from "./helpers.ts";
import type { BridgeDeps } from "../src/session-bridge.ts";
import type { PiImageInput } from "../src/session-bridge.ts";

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

interface QueueSetup {
  pi: FakePi;
  out: FakeOut;
  deps: BridgeDeps;
  /** onPromptAccepted call count */
  accepted: () => number;
  /** Simulate the mirror's finalize being in flight (m3 uploading) */
  startFinalize(): void;
  /** Let the finalize complete (isFinalizing → false AND whenFinalized resolves) */
  releaseFinalize(): void;
}

function setup(busy = false): QueueSetup {
  const pi = new FakePi({ busy });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  let accepted = 0;
  deps.onPromptAccepted = () => { accepted++; };
  let finalizing = false;
  let resolveGate: () => void;
  const gate = new Promise<void>((res) => { resolveGate = res; });
  deps.isFinalizing = () => finalizing;
  deps.whenFinalized = () => gate;
  return {
    pi, out, deps,
    accepted: () => accepted,
    startFinalize: () => { finalizing = true; },
    releaseFinalize: () => { finalizing = false; resolveGate(); },
  };
}

function queuedCount(bridge: SessionBridge): number {
  return (bridge as unknown as { pendingPrompts: unknown[] }).pendingPrompts?.length ?? 0;
}

test("B while finalizing: queued synchronously (before the ack await), no onPromptAccepted, awaits whenFinalized", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  // Hold the queued-ack open — the push must happen synchronously, BEFORE
  // the ack send resolves. Reversing the push and the ack await would
  // leave queuedCount === 0 here and fail the test.
  let releaseAck!: () => void;
  const ackGate = new Promise<void>((r) => { releaseAck = r; });
  const originalSend = s.out.send;
  s.out.send = async (chatId: number, text: string, opts?: unknown) => {
    const p = originalSend(chatId, text, opts as never);
    await ackGate;
    return p;
  };
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  assert.equal(s.pi.sentPrompts.length, 0, "B is not dispatched while finalizing");
  assert.equal(queuedCount(bridge), 1, "B is pushed synchronously — before the ack send resolves");
  assert.equal(s.accepted(), 0, "no onPromptAccepted while finalizing");
  releaseAck();
  await dispatchP;
  assert.equal(lastSend(s.out), "⚡️ Message queued", "the queued ack goes out");
  s.releaseFinalize();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches after finalize resolves");
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now", "B dispatches as \"now\"");
  assert.equal(s.accepted(), 1, "onPromptAccepted fires exactly once (at dispatch time)");
});

test("burst B, C, D while finalizing: B steers nothing, dispatches now; C, D hold until agent_start, then steer in exact order", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "D" });
  assert.equal(s.pi.sentPrompts.length, 0, "nothing dispatched while finalizing");
  assert.equal(queuedCount(bridge), 3);
  assert.equal(s.accepted(), 0);
  s.releaseFinalize();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as \"now\" after finalize resolves");
  assert.equal(s.pi.sentPrompts[0]!.text, "B");
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now");
  assert.equal(s.accepted(), 1, "onPromptAccepted fires once (B)");
  assert.equal(s.pi.sentPrompts.length, 1, "C and D hold until the run starts");
  // the run actually starts (TUI/pi) — C and D steer in order
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  await tick(); await tick(); await tick();
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "C", "D"], "exact order");
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.deliverAs), ["now", "steer", "steer"]);
});

test("concurrent TUI run during m3: queued B steers into the new run immediately — never waits for m3 or Run 2's settlement", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 0);
  // TUI starts Run 2 mid-m3: pi goes busy and agent_start fires — while m3 is
  // (still) in flight.
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B steers into Run 2 immediately");
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "steer");
  assert.equal(s.pi.sentPrompts[0]!.text, "B");
  await dispatchP;
  // m3 is STILL in flight — the gate was never released — and B is queued
  // nowhere: it is already dispatched.
  assert.equal(s.deps.isFinalizing?.(), true, "m3 is still finalizing");
});

test("pre-agent_start gap: E queued behind a starting B; agent_start steers E instead of a duplicate now", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  const dispatchB = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as \"now\" immediately");
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now");
  assert.equal(s.accepted(), 1);
  // E arrives before pi's agent_start (isIdle still true, startingRun set) —
  // it must queue behind B, not start a second duplicate run
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "E" });
  assert.equal(s.pi.sentPrompts.length, 1, "E does not dispatch before the run starts");
  assert.equal(queuedCount(bridge), 1);
  // the run actually starts
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  await tick(); await tick(); await tick();
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "E"]);
  assert.equal(s.pi.sentPrompts[1]!.deliverAs, "steer", "E steers into B's run");
  await dispatchB;
});

test("queued photoPrompt: images survive the queue (expandPromptTemplates: false)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.deps.downloadPhoto = async (fileId: string, chatId: number, messageId: number) => ({
    path: "/tmp/pi-tg-x/photo-7-10.jpg",
    mimeType: "image/jpeg",
    base64: "QUJD",
  });
  s.startFinalize();
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 10, fileId: "f", caption: "hi" });
  assert.equal(s.pi.sentPrompts.length, 0);
  s.releaseFinalize();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1);
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now");
  assert.deepEqual(s.pi.sentPrompts[0]!.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
});

test("failed downloadPhoto aborts before the queue gate — no queued push, no spinner", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  s.deps.downloadPhoto = async () => { throw new Error("boom"); };
  await bridge.dispatch({ kind: "photoPrompt", chatId: 7, messageId: 1, fileId: "f", caption: "hi" });
  assert.equal(s.pi.sentPrompts.length, 0);
  assert.equal(s.accepted(), 0);
  assert.equal(queuedCount(bridge), 0, "nothing queued for a prompt that fails");
  assert.match(lastSend(s.out), /⚠️ Photo download failed/);
});

test("/stop while idle with queued prompts clears the queue and replies", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(queuedCount(bridge), 2);
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "⏹️ Cleared queued message(s).");
  assert.equal(queuedCount(bridge), 0, "the queue is cleared");
  // nothing dispatches even after the finalize resolves
  s.releaseFinalize();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 0, "no dispatch after the queue is cleared");
});

test("dispose() cancels a pending drain and dispatches nothing", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 0);
  bridge.dispose();
  await dispatchP;
  s.releaseFinalize();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 0, "nothing dispatches after dispose");
  assert.equal(queuedCount(bridge), 0);
});

test("sync onAgentStart inside sendPrompt: the drain does not stall — the next queued prompt steers immediately", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  // pi emits agent_start synchronously when the run starts — fire it
  // synchronously from sendPrompt, the way the real wiring would.
  const original = s.deps.pi.sendPrompt;
  s.deps.pi.sendPrompt = (text, deliverAs, images) => {
    s.pi.opts.busy = true;
    bridge.onAgentStart();
    return original(text, deliverAs, images);
  };
  s.releaseFinalize();
  await tick(); await tick(); await tick(); await tick();
  assert.equal(
    s.pi.sentPrompts.length,
    2,
    "B dispatched and C steered immediately — no stall until the run ends",
  );
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "C"]);
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.deliverAs), ["now", "steer"]);
});

test("onAgentSettled releases the run-start gap (a preflight failure before agent_start must not hold the queue)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now");
  // B never starts (no agent_start) — queue C behind it
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(s.pi.sentPrompts.length, 1, "C holds while the gap is open");
  bridge.onAgentSettled(); // preflight failed — no agent_start
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 2, "C dispatches once the gap is released");
  assert.equal(s.pi.sentPrompts[1]!.text, "C");
});

test("the 2 s fallback timer releases the run-start gap (no agent_start, no agent_settled)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now");
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  // No agent_start / agent_settled — the 2 s fallback must release the gap.
  await new Promise((r) => setTimeout(r, 2300));
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 2, "C dispatches after the fallback timer");
  assert.equal(s.pi.sentPrompts[1]!.text, "C");
});

test("sync sendPrompt throw in the drain: the failure is reported and the remaining prompts keep draining", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  const original = s.deps.pi.sendPrompt;
  s.deps.pi.sendPrompt = (text, deliverAs, images) => {
    if (text === "B") throw new Error("stale context");
    return original(text, deliverAs, images);
  };
  s.releaseFinalize();
  await tick(); await tick(); await tick(); await tick();
  assert.deepEqual(
    s.pi.sentPrompts.map((p) => p.text),
    ["C"],
    "B failed synchronously — C dispatches instead",
  );
  const warning = s.out.calls.find((c) => c.kind === "send" && /stale context/.test(c.text ?? ""));
  assert.ok(warning, "the failure is reported to the chat");
  assert.equal(queuedCount(bridge), 0, "the queue is drained");
});

test("compaction in flight in the drain: queued prompts are rejected with the B6 notice", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  // Simulate the direct /compact path marking compactState (a manual compaction
  // in flight when the finalize resolves and the drain runs).
  (bridge as unknown as { compactState: unknown }).compactState = {
    chatId: 7,
    draftId: 42,
    stopRequested: false,
    controller: new AbortController(),
  };
  s.releaseFinalize();
  await tick(); await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 0, "no dispatch into the active manual compaction");
  assert.equal(queuedCount(bridge), 0, "the queue is emptied");
  assert.ok(
    s.out.calls.some((c) => c.kind === "send" && /Compaction already in progress/.test(c.text ?? "")),
    "the B6 notice goes out",
  );
});
