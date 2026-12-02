// T6 early draft: the run's draft (thinking spinner) appears at prompt-ACCEPT
// time — before pi's agent_start (which can lag behind the first model token)
// — and the run's agent_start takes over the SAME draft (no second spawn, no
// log wipe). A steer into a live run (prompt while working) is a no-op: that
// run already owns its draft.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Mirror, type MirrorMessage } from "../src/mirror.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";
import type { FakeOutCall } from "./fake-pi.ts";

const textMsg = (text: string, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...extra,
});

const drafts = (calls: FakeOutCall[]): FakeOutCall[] => calls.filter((c) => c.kind === "sendDraft");
const rich = (calls: FakeOutCall[]): FakeOutCall[] => calls.filter((c) => c.kind === "sendRich");

test("onPromptAccepted: the draft spawns BEFORE agent_start, and agent_start takes over the same draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  assert.equal(m.hasLiveDraft(), false, "no live draft before any prompt");

  m.onPromptAccepted();
  await tick();
  const spawn = drafts(h.out.calls).at(-1);
  assert.ok(spawn, "the early draft went out without any agent event");
  assert.equal(spawn!.canStop, true, "the early draft is stoppable");
  assert.ok(spawn!.blocks?.some((b) => b.type === "thinking"), `spinner in the early draft: ${spawn!.text}`);
  assert.equal(m.hasLiveDraft(), true);

  m.onAgentStart(); // the run starts: takes over the SAME draft
  await tick();
  assert.equal(drafts(h.out.calls).length, 1, "agent_start must not spawn a second draft");
  assert.equal(drafts(h.out.calls)[0]!.draftId, spawn!.draftId, "the takeover keeps the same draft id");
});

test("onPromptAccepted while a run is live (steer): no-op — the run already owns its draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  const before = h.out.calls.length;
  m.onPromptAccepted(); // steer into the live run
  await tick();
  assert.equal(h.out.calls.length, before, "no draft activity for a steer");
});

test("onPromptAccepted after finalization: a fresh draft with a clean log", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("old answer"));
  await m.onAssistantEnd(textMsg("old answer", { stopReason: "stop" }));
  await tick();
  assert.ok(rich(h.out.calls).length >= 1, "the run finalized");
  assert.equal(rich(h.out.calls).at(-1)?.text, "old answer", "the answer was posted");
  assert.equal(m.hasLiveDraft(), false, "no live draft after finalization");
  const beforeDrafts = drafts(h.out.calls).length;
  const beforeTotal = h.out.calls.length;

  m.onPromptAccepted(); // the next prompt
  await tick();
  const ds = drafts(h.out.calls);
  assert.equal(ds.length, beforeDrafts + 1, "a new draft for the new run");
  assert.equal(h.out.calls.length, beforeTotal + 1, "exactly one draft update (no persistent activity)");
  const last = ds.at(-1)!;
  assert.ok(!last.text!.includes("old answer"), "the previous run's answer is not carried");
  assert.ok(last.blocks?.some((b) => b.type === "thinking"), "the new draft shows the spinner");
  assert.equal(m.hasLiveDraft(), true);
});

test("cancelEarlyDraft: the early draft is retired, the heartbeat stops, the settlement promise resolves — the next run re-arms", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0, draftHeartbeatMs: 17000 });
  const m = new Mirror(h.deps);
  m.onPromptAccepted();
  await tick();
  const spawn = drafts(h.out.calls).at(-1);
  assert.ok(spawn, "the early draft spawned");
  assert.equal(m.hasLiveDraft(), true);
  const before = h.out.calls.length;

  m.cancelEarlyDraft(); // the bridge aborted during preflight — no run ever starts
  assert.equal(m.hasLiveDraft(), false, "the live draft is retired");
  const settled = await Promise.race([
    m.whenSettled().then(() => true),
    new Promise((r) => setTimeout(() => r(false), 50)),
  ]);
  assert.equal(settled, true, "the settlement promise resolves — wrapWaitForIdle's stamp lands (no leak)");

  h.advance(17000 * 3);
  await tick();
  assert.equal(h.out.calls.length, before, "no heartbeat re-sends the dead draft (no leak)");

  // the next run re-arms cleanly — not an early-return on the stale "work" phase
  const draftsBefore = h.out.calls.filter((c) => c.kind === "sendDraft").length;
  m.onPromptAccepted();
  await tick();
  assert.ok(h.out.calls.filter((c) => c.kind === "sendDraft").length > draftsBefore, "a fresh draft spawns for the next run");
  assert.equal(m.hasLiveDraft(), true, "a live draft for the next run");
});

test("cancelEarlyDraft clears the pending update and the drain timer — no send to the retired draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 500, draftHeartbeatMs: 17000 });
  const m = new Mirror(h.deps);
  m.onPromptAccepted();
  await tick();
  assert.ok(drafts(h.out.calls).at(-1), "the early draft spawned");
  m.onAssistantUpdate(textMsg("hello")); // window open → sent, then the window closes (nextDraftAt = now + 500)
  await tick();
  const afterFirst = h.out.calls.length;
  m.onAssistantUpdate(textMsg("hello world")); // window closed → queued in pending, drain timer armed
  assert.equal(h.out.calls.length, afterFirst, "the update is queued behind the throttle window — not sent yet");
  m.cancelEarlyDraft(); // the bridge aborted during preflight
  h.advance(500); // the drain timer's deadline passes
  await tick(); await tick();
  assert.equal(h.out.calls.length, afterFirst, "no send to the retired draft — the pending update and the drain timer were cleared");
});
