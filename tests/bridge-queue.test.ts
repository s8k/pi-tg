// The bridge-side event-driven prompt queue (T5) + immediate dispatch during
// m3 (unified-upload design, Task 4). A prompt arriving while the previous
// run's finalize (m1→m2→m3) is in flight dispatches IMMEDIATELY with "now"
// (pi queues it internally) — acked with ⚡️ Message queued and followed by
// onQueuedAckSent (the mirror re-raises the upload progress draft the plain
// send dismissed). Only the startingRun preflight gap / an active queue hold
// prompts back: C/D steer in order once agent_start fires. /stop clears the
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
  /** onQueuedAckSent call count (the upload-draft re-raise hook) */
  ackCount: () => number;
  /** Simulate the mirror's finalize being in flight (m3 uploading) */
  startFinalize(): void;
  /** Let the finalize complete (isFinalizing → false) */
  releaseFinalize(): void;
}

function setup(busy = false): QueueSetup {
  const pi = new FakePi({ busy });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  let accepted = 0;
  deps.onPromptAccepted = () => { accepted++; };
  let acks = 0;
  deps.onQueuedAckSent = () => { acks++; };
  let finalizing = false;
  deps.isFinalizing = () => finalizing;
  return {
    pi, out, deps,
    accepted: () => accepted,
    ackCount: () => acks,
    startFinalize: () => { finalizing = true; },
    releaseFinalize: () => { finalizing = false; },
  };
}

function queuedCount(bridge: SessionBridge): number {
  return (bridge as unknown as { pendingPrompts: unknown[] }).pendingPrompts?.length ?? 0;
}

test("prompt B during m3 (idle + isFinalizing): dispatches \"now\" IMMEDIATELY; ack + onQueuedAckSent fire only after the ack send resolves", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  // Hold the queued-ack open — onQueuedAckSent must fire only AFTER the ack
  // send resolves (the re-raise would land above the ack otherwise).
  let releaseAck!: () => void;
  const ackGate = new Promise<void>((r) => { releaseAck = r; });
  const originalSend = s.out.send;
  s.out.send = async (chatId: number, text: string, opts?: unknown) => {
    const p = originalSend(chatId, text, opts as never);
    await ackGate;
    return p;
  };
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches immediately — no waiting for the finalize");
  assert.equal(s.pi.sentPrompts[0]!.text, "B");
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now");
  assert.equal(s.accepted(), 1, "onPromptAccepted fires at dispatch time");
  assert.equal(queuedCount(bridge), 0, "nothing is queued");
  await tick();
  assert.equal(s.ackCount(), 0, "onQueuedAckSent waits for the ack send to resolve");
  releaseAck();
  await dispatchP;
  assert.equal(lastSend(s.out), "⚡️ Message queued", "the queued ack goes out");
  assert.equal(s.ackCount(), 1, "onQueuedAckSent fired once after the ack send");
  assert.equal(s.deps.isFinalizing?.(), true, "m3 is STILL in flight — B runs regardless");
});

test("idle prompt without a finalize: dispatches \"now\" immediately — NO ack send, NO onQueuedAckSent", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  assert.equal(s.pi.sentPrompts.length, 1);
  assert.equal(s.pi.sentPrompts[0]!.deliverAs, "now");
  assert.equal(s.accepted(), 1);
  assert.ok(!s.out.calls.some((c) => c.kind === "send"), "no queued ack for a plain idle dispatch");
  assert.equal(s.ackCount(), 0, "no re-raise without a queued ack");
});

test("Review Focus #5 — rapid B, C, D burst while idle + finalizing: B dispatches \"now\" at once; C, D hold (zero duplicate \"now\"); agent_start during m3 steers both in order; 3 acks", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  const dispatchB = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches immediately");
  assert.equal(s.pi.sentPrompts[0]!.text, "B");
  assert.equal(queuedCount(bridge), 0);
  const dispatchC = bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  const dispatchD = bridge.dispatch({ kind: "prompt", chatId: 7, text: "D" });
  await dispatchC;
  await dispatchD;
  assert.equal(s.pi.sentPrompts.length, 1, "C and D hold in pendingPrompts — zero duplicate \"now\" calls");
  assert.equal(queuedCount(bridge), 2);
  // the run actually starts (TUI/pi) WHILE m3 is still in flight
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  await tick(); await tick(); await tick();
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "C", "D"], "exact order");
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.deliverAs), ["now", "steer", "steer"]);
  assert.equal(s.ackCount(), 3, "one onQueuedAckSent per ⚡️ Message queued (B, C, D)");
  assert.equal(s.deps.isFinalizing?.(), true, "m3 still in flight while C and D steer in");
  await dispatchB;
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

test("queued mediaBatchPrompt (photo item): images survive the queue (expandPromptTemplates: false)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.deps.downloadAttachment = async (item) => {
    assert.equal(item.mediaKind, "photo");
    return { path: "/tmp/pi-tg-x/photo-7-10.jpg", isImage: true, mimeType: "image/jpeg", base64: "QUJD" };
  };
  // A dispatches immediately and opens the startingRun preflight gap — the
  // media batch queues behind it and dispatches "now" once the gap releases.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "A" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1);
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 10, fileId: "f", mediaKind: "photo" }],
    caption: "hi",
  });
  assert.equal(s.pi.sentPrompts.length, 1, "the media batch holds behind A's run-start gap");
  bridge.onAgentSettled(); // A's preflight failed — the gap releases; the drain dispatches the batch
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 2);
  assert.equal(s.pi.sentPrompts[1]!.deliverAs, "now");
  assert.deepEqual(s.pi.sentPrompts[1]!.images, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
  assert.equal(s.pi.sentPrompts[1]!.expandPromptTemplates, false);
});

test("failed downloadAttachment aborts before the queue gate — no queued push, no spinner", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize();
  s.deps.downloadAttachment = async () => { throw new Error("boom"); };
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 1, fileId: "f", mediaKind: "photo", filename: "photo.jpg" }],
    caption: "hi",
  });
  assert.equal(s.pi.sentPrompts.length, 0);
  assert.equal(s.accepted(), 0);
  assert.equal(queuedCount(bridge), 0, "nothing queued for a prompt that fails");
  assert.match(lastSend(s.out), /⚠️ photo.jpg: boom/);
});

test("/stop while idle with queued prompts clears the queue and replies (+ re-raises the upload draft)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  // B dispatches immediately and opens the preflight gap; C queues behind it.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(queuedCount(bridge), 1);
  // The gap releases (B's preflight failed) — the drain would resume on a
  // microtask; the /stop's synchronous state check runs FIRST (no await in
  // between) and finds: idle, no startingRun, queued prompts.
  bridge.onAgentSettled();
  const acksBefore = s.ackCount(); // C's queued ack already fired one
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "⏹️ Cleared queued message(s).");
  assert.equal(queuedCount(bridge), 0, "the queue is cleared");
  assert.equal(s.ackCount(), acksBefore + 1, "onQueuedAckSent fires for the /stop reply — the upload draft re-appears");
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "C never dispatches — the queue was cleared");
});

test("/stop while idle + finalizing (no prompt dispatched yet): \"Nothing to stop\" + onQueuedAckSent re-raises the upload draft", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.startFinalize(); // m3 in flight, no prompts yet
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "Nothing to stop — session is idle.");
  assert.equal(s.ackCount(), 1, "the plain reply dismissed the upload draft — re-raise it");
  assert.equal(s.pi.sentPrompts.length, 0);
});

test("dispose() cancels a pending drain and dispatches nothing", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  // B dispatches immediately (gap open); C queues behind the gap.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(queuedCount(bridge), 1);
  bridge.dispose();
  bridge.onAgentSettled(); // the drain was kicked but is disposed — nothing happens
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "nothing dispatches after dispose");
  assert.equal(queuedCount(bridge), 0);
});

test("sync onAgentStart inside the drain's sendPrompt: no stall — the NEXT queued prompt steers immediately", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  // B dispatches immediately (gap open); C and D queue behind the gap.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "D" });
  assert.equal(queuedCount(bridge), 2);
  // pi emits agent_start synchronously when the run starts — fire it
  // synchronously from sendPrompt, the way the real wiring would.
  const original = s.deps.pi.sendPrompt;
  s.deps.pi.sendPrompt = (text, deliverAs, images) => {
    s.pi.opts.busy = true;
    bridge.onAgentStart();
    return original(text, deliverAs, images);
  };
  bridge.onAgentSettled(); // B's preflight failed — the drain resumes and dispatches C through the override
  await tick(); await tick(); await tick(); await tick();
  assert.equal(
    s.pi.sentPrompts.length,
    3,
    "C dispatched (sync agent_start did not stall the drain) and D steered immediately",
  );
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "C", "D"]);
  // C is the drain's fresh dispatch (B's run never started); D steers into C's run
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.deliverAs), ["now", "now", "steer"]);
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

test("a stale agent_settled from Run 1 must not release Run 2's startingRun gap (task C survives)", async () => {
  const s = setup(true); // Run 1 is live (busy)
  const bridge = new SessionBridge(s.deps);
  bridge.onAgentStart(); // Run 1 started
  // Run 1's confirming message_end — pi flips isIdle; the burst arrives
  s.pi.opts.busy = false;
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now");
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(s.pi.sentPrompts.length, 1, "C holds behind B's run-start gap");
  assert.equal(queuedCount(bridge), 1);
  // Run 1's WRAP-UP agent_settled arrives — it belongs to Run 1, not to B's gap.
  bridge.onAgentSettled();
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "C must NOT dispatch on the stale settle");
  assert.equal(queuedCount(bridge), 1, "C is still queued");
  // Run B starts — the gap releases — C steers into B's run
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  await tick(); await tick(); await tick();
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B", "C"], "C steers into B's run");
  assert.equal(s.pi.sentPrompts[1]!.deliverAs, "steer");
  await dispatchP;
});

test("/stop while a run is ACTIVE (pre-agent_start) clears the queue — no new run launches after the abort", async () => {
  const s = setup(); // Run B just dispatched — busy flips only when pi starts the run
  const bridge = new SessionBridge(s.deps);
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now");
  // pi flipped isIdle (the run exists, pre-agent_start) — no agent_start yet
  s.pi.opts.busy = true;
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(queuedCount(bridge), 1, "C holds behind the run-start gap");
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(queuedCount(bridge), 0, "the queue must be discarded on stop");
  assert.equal(lastSend(s.out), "⏹️ Stopping…", "the stop ack goes out");
  await tick(); await tick(); await tick();
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B"], "no new run for C after the abort");
  await dispatchP;
});

test("/stop on the T6 early draft during preflight retires the draft and says Stopping (not 'Nothing to stop')", async () => {
  const s = setup();
  const retired: number[] = [];
  s.deps.onDraftStopped = (draftId: number) => { retired.push(draftId); };
  const bridge = new SessionBridge(s.deps);
  const dispatchP = bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now (preflight in flight, pi still idle)");
  // the owner taps Stop on the spinner draft the T6 early-draft spawned
  await bridge.dispatch({ kind: "stop", chatId: 7, draftId: 42 });
  assert.deepEqual(retired, [42], "the early draft is retired — its spinner stops heartbeating");
  assert.equal(lastSend(s.out), "⏹️ Stopping…", "the stop ack goes out — not 'Nothing to stop'");
  assert.equal(s.ackCount(), 1, "⏹️ Stopping… fired onQueuedAckSent — it dismisses an upload draft");
  await dispatchP;
});

test("/stop during preflight arms abortOnStart — the starting run is aborted the moment agent_start fires", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatched as now");
  assert.equal(s.pi.abortCalls, 0);
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(s.pi.abortCalls, 0, "a preflight stop aborts nothing synchronously (pi.abort() is a no-op until the run exists)");
  assert.equal(lastSend(s.out), "⏹️ Stopping…");
  // Preflight completes — the run starts — it must be aborted immediately
  s.pi.opts.busy = true;
  bridge.onAgentStart();
  assert.equal(s.pi.abortCalls, 1, "the run is aborted the moment it starts");
  assert.deepEqual(s.pi.sentPrompts.map((p) => p.text), ["B"], "nothing new dispatched");
});

test("/stop during preflight releases startingRun — a second /stop inside the window is a clean 'Nothing to stop'", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "⏹️ Stopping…");
  // startingRun was released — a second /stop inside the 2 s window is a no-op
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "Nothing to stop — session is idle.");
  assert.equal(s.pi.abortCalls, 0, "the second /stop must not abort anything");
});

test("/stop during preflight fires onPreflightAbort — the mirror retires the early draft without a draftId", async () => {
  const s = setup();
  let fired = 0;
  s.deps.onPreflightAbort = () => { fired++; };
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(fired, 1, "the hook fired — the early draft is cancelled without a draftId");
});

test("/stop on the native draft during preflight fires onDraftStopped AND onPreflightAbort — the mirror retires the draft both ways", async () => {
  const s = setup();
  let fired = 0;
  s.deps.onPreflightAbort = () => { fired++; };
  const retired: number[] = [];
  s.deps.onDraftStopped = (id: number) => { retired.push(id); };
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "stop", chatId: 7, draftId: 42 });
  assert.deepEqual(retired, [42], "the native-draft stop retires the draft id");
  assert.equal(fired, 1, "the early-draft cancel also fired");
});

test("abortOnStart expires with the preflight window — a later unrelated agent_start (a TUI prompt) is NOT aborted", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "B dispatches as now");
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(s.pi.abortCalls, 0, "nothing aborted yet — preflight in flight, the run does not exist");
  // B's preflight FAILED — no agent_start, no agent_settled will ever come.
  // Wait past the 2 s preflight window.
  await new Promise((r) => setTimeout(r, 2300));
  await tick();
  // A later, UNRELATED run (the user typed in the TUI) starts.
  bridge.onAgentStart();
  assert.equal(s.pi.abortCalls, 0, "the unrelated run is not aborted — abortOnStart expired with the preflight window");
});

test("a resource command after a preflight /stop is not aborted — runSessionCommand resets abortOnStart", async () => {
  const pi = new FakePi({ commands: [{ name: "myskill", description: "test skill", source: "skill" }] });
  const out = new FakeOut();
  const deps = makeDeps(pi.build(), out);
  deps.onPromptAccepted = () => {};
  const bridge = new SessionBridge(deps);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  assert.equal(pi.sentPrompts.length, 1, "B dispatches as now");
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(pi.abortCalls, 0, "nothing aborted yet — preflight in flight");
  // The user immediately runs a resource command (a skill) — it must run, not be aborted.
  await bridge.dispatch({ kind: "cmdSend", chatId: 7, name: "myskill", args: "" });
  await tick();
  assert.equal(pi.runCommands.length, 1, "the command ran");
  assert.equal(pi.runCommands[0]!.name, "myskill");
  // The command's run starts — it is NOT the run the user asked to stop.
  bridge.onAgentStart();
  assert.equal(pi.abortCalls, 0, "the command's run is not aborted — runSessionCommand reset the flag before pi.runCommand");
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

test("sync sendPrompt throw in the drain: the failure is reported, the ack hook fires, and the remaining prompts keep draining", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  // B dispatches immediately (gap open); C and D queue behind the gap.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "D" });
  const original = s.deps.pi.sendPrompt;
  s.deps.pi.sendPrompt = (text, deliverAs, opts) => {
    if (text === "C") throw new Error("stale context");
    return original(text, deliverAs, opts);
  };
  bridge.onAgentSettled(); // the drain resumes and C's dispatch throws
  await tick(); await tick(); await tick(); await tick();
  assert.deepEqual(
    s.pi.sentPrompts.map((p) => p.text),
    ["B", "D"],
    "C failed synchronously in the drain — D still dispatches",
  );
  const warning = s.out.calls.find((c) => c.kind === "send" && /stale context/.test(c.text ?? ""));
  assert.ok(warning, "the failure is reported to the chat");
  assert.equal(s.ackCount(), 3, "C's + D's queued-acks, plus the ⚠️ send's onQueuedAckSent (it dismisses an upload draft)");
  assert.equal(queuedCount(bridge), 0, "the queue is drained");
});

test("a direct prompt whose sendPrompt throws synchronously: ⚠️ reported AND onQueuedAckSent fires", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.deps.pi.sendPrompt = () => { throw new Error("boom"); };
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "A" });
  assert.ok(
    s.out.calls.some((c) => c.kind === "send" && /boom/.test(c.text ?? "")),
    "the failure is reported to the chat",
  );
  assert.equal(s.ackCount(), 1, "the ⚠️ send fired onQueuedAckSent — it could dismiss an upload draft");
});

test("compaction in flight in the drain: queued prompts are rejected with the B6 notice", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  // B dispatches immediately (gap open); C queues behind the gap.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" });
  await tick(); await tick();
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  // Simulate the direct /compact path marking compactState (a manual compaction
  // in flight when the gap releases and the drain runs).
  (bridge as unknown as { compactState: unknown }).compactState = {
    chatId: 7,
    draftId: 42,
    stopRequested: false,
    controller: new AbortController(),
  };
  const acksBeforeDrain = s.ackCount(); // C's queued-ack already fired at enqueue
  bridge.onAgentSettled();
  await tick(); await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 1, "no dispatch into the active manual compaction — C never runs");
  assert.equal(queuedCount(bridge), 0, "the queue is emptied");
  assert.ok(
    s.out.calls.some((c) => c.kind === "send" && /Compaction already in progress/.test(c.text ?? "")),
    "the B6 notice goes out",
  );
  assert.equal(s.ackCount(), acksBeforeDrain + 1, "the B6 rejection notice fired onQueuedAckSent — it dismisses an upload draft");
});

test("mediaBatchPrompt download failure: the per-file ⚠️ fires onQueuedAckSent — it dismisses an upload draft", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.deps.downloadAttachment = async (item) => { throw new Error("file expired"); };
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 1, fileId: "f1", mediaKind: "document", filename: "Q1.xlsx" }],
    caption: "look at this",
  });
  await tick(); await tick(); await tick();
  assert.ok(
    s.out.calls.some((c) => c.kind === "send" && /⚠️ Q1\.xlsx: file expired/.test(c.text ?? "")),
    "the per-file warning goes out",
  );
  assert.equal(s.pi.sentPrompts.length, 0, "a fully failed batch never prompts");
  assert.equal(s.ackCount(), 1, "the ⚠️ send fired onQueuedAckSent — it dismisses an active 📤 upload draft");
});

test("queued mediaBatchPrompt: dispatched literally with images undefined (Review Focus #4)", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  s.deps.downloadAttachment = async (item) => ({ path: `/tmp/${item.filename ?? "f"}`, isImage: false });
  // A dispatches immediately (gap open); the media batch queues behind it.
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "A" });
  await tick(); await tick();
  await bridge.dispatch({
    kind: "mediaBatchPrompt",
    chatId: 7,
    items: [{ messageId: 1, fileId: "f1", mediaKind: "document", filename: "Q1.xlsx" }],
    caption: "/status check",
  });
  assert.equal(s.pi.sentPrompts.length, 1, "the media batch holds behind A's run-start gap");
  bridge.onAgentSettled(); // the gap releases — the drain dispatches the batch
  await tick(); await tick(); await tick();
  assert.equal(s.pi.sentPrompts.length, 2, "dispatches once the queue drains");
  const p = s.pi.sentPrompts[1]!;
  assert.equal(p.text, "/status check\n\n[Attached file: /tmp/Q1.xlsx]");
  assert.equal(p.deliverAs, "now");
  assert.equal(p.images, undefined, "non-image batch → no image parts");
  assert.equal(p.expandPromptTemplates, false, "literal — never template-expanded");
});

test("hasPendingPrompts(): true while prompts are queued behind the run-start gap, false once drained", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  assert.equal(bridge.hasPendingPrompts(), false);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "B" }); // dispatches now — gap open
  await tick();
  assert.equal(bridge.hasPendingPrompts(), false, "B is not queued — it dispatched immediately");
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "C" });
  assert.equal(bridge.hasPendingPrompts(), true, "C is queued behind B's run-start gap");
  bridge.onAgentSettled(); // the gap releases — the drain dispatches C
  await tick(); await tick(); await tick();
  assert.equal(bridge.hasPendingPrompts(), false, "the queue is drained");
});

test("isPreflightInFlight(): true between dispatch-now and agent_start, false after settle", async () => {
  const s = setup();
  const bridge = new SessionBridge(s.deps);
  assert.equal(bridge.isPreflightInFlight(), false);
  await bridge.dispatch({ kind: "prompt", chatId: 7, text: "now" });
  assert.equal(bridge.isPreflightInFlight(), true, "preflight is in flight (no agent_start yet)");
  bridge.onAgentSettled(); // the settle that ends the preflight window
  assert.equal(bridge.isPreflightInFlight(), false);
});

test("uploadCancel button & /stop while idle + uploading cancel the upload; /stop while busy aborts Pi as usual", async () => {
  const s = setup();
  let uploading = true;
  let cancelCalls = 0;
  s.deps.onCancelUpload = () => {
    cancelCalls++;
    if (!uploading) return false;
    uploading = false;
    return true;
  };
  const bridge = new SessionBridge(s.deps);

  // 1. Inline ⏹ Cancel button while uploading → cancels upload & replies
  await bridge.dispatch({ kind: "uploadCancel", chatId: 7 });
  assert.equal(cancelCalls, 1);
  assert.equal(lastSend(s.out), "⏹️ Upload cancelled.");

  // 2. Stale inline button after upload finished → silent no-op
  const sendsBefore = s.out.calls.length;
  await bridge.dispatch({ kind: "uploadCancel", chatId: 7 });
  assert.equal(s.out.calls.length, sendsBefore, "stale cancel button is silent");

  // 3. /stop while idle + uploading → cancels upload
  uploading = true;
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "⏹️ Upload cancelled.");
  assert.equal(s.pi.abortCalls, 0);

  // 4. /stop while idle + NOT uploading → normal "Nothing to stop"
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(lastSend(s.out), "Nothing to stop — session is idle.");

  // 5. /stop while Pi is busy AND an upload is active → 1st /stop cancels ONLY
  // the upload (Run 2 stays alive); 2nd /stop stops the busy run as usual
  uploading = true;
  s.pi.opts.busy = true;
  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(s.pi.abortCalls, 0, "1st /stop cancels the upload without aborting Run 2");
  assert.equal(lastSend(s.out), "⏹️ Upload cancelled.");

  await bridge.dispatch({ kind: "stop", chatId: 7 });
  assert.equal(s.pi.abortCalls, 1, "2nd /stop aborts the busy run");
  assert.equal(lastSend(s.out), "⏹️ Stopping…");
});
