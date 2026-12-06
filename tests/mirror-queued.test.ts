// Queued-message draft move: when pi DELIVERS a queued (steer/follow-up)
// user message mid-run, the live draft is segmented as a silent persistent
// message and RE-SPAWNED — the fresh draft lands BELOW the segment, i.e., at
// the bottom of the chat, instead of keeping its original position (client-
// controlled: no position parameter, no stop-draft method — same mechanics
// as the post-dialog re-spawn, live-verified 2026-09-27). The run's OWN
// prompt (the run's first user message) never triggers a move.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mirror, type MirrorMessage } from "../src/mirror.ts";
import type { TgBlock } from "../src/rich-blocks.ts";
import type { OutFile } from "../src/files.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";

type H = ReturnType<typeof makeMirrorDeps>;

const tmpDir = mkdtempSync(join(tmpdir(), "pi-tg-mqueued-"));
const file = (name: string, size = 16): OutFile => {
  const p = join(tmpDir, name);
  writeFileSync(p, Buffer.alloc(size, 0x61));
  return { path: p, filename: name, size };
};
after(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* already gone */ }
});

const draftCalls = (h: H) =>
  h.out.calls.filter((c): c is (typeof h.out.calls)[number] & { kind: "sendDraft" } => c.kind === "sendDraft");

const textMsg = (text: string, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...extra,
});
const userMsg = (text = "queued"): MirrorMessage => ({ role: "user", content: [{ type: "text", text }] });

/** A working run with a live draft and a committed tool-carrying message in the log. */
async function seededRun(h: H): Promise<Mirror> {
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  m.onAssistantStart(userMsg("initial")); // the run's own prompt
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("working on it"));
  await m.onAssistantEnd({
    role: "assistant",
    content: [
      { type: "text", text: "working on it" },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
    ],
  });
  await tick();
  return m;
}

test("the run's OWN prompt (its first user message) does NOT move the draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  await tick();
  assert.equal(h.out.calls.filter((c) => c.kind === "sendRich").length, 0, "no segment for the initial prompt");
});

test("a QUEUED user message mid-run → the pre-queue work is segmented and the draft re-spawned at the bottom", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);
  const before = h.out.calls.length;

  m.onAssistantStart(userMsg("do this instead")); // the queued steer is delivered
  await tick();

  const seg = h.out.calls.slice(before).filter((c) => c.kind === "sendRich");
  assert.equal(seg.length, 1, "the pre-queue work is ONE persistent segment");
  assert.ok((seg[0]?.text ?? "").includes("working on it"), "the segment carries the pre-queue log");
  assert.ok(
    (seg[0]?.text ?? "").includes("⚡️ Processing queued message…"),
    "the segment ends with the queued-message marker",
  );
  assert.ok(!(seg[0]?.text ?? "").includes("Completed ✔️"), "the segment has no run-end marker");
  assert.ok(seg[0]?.opts?.disableNotification, "the segment is silent");

  // the fresh draft (spinner) goes out AFTER the segment → it lands below it
  const after = h.out.calls.slice(before);
  const drafts = after.filter((c) => c.kind === "sendDraft");
  assert.ok(drafts.length > 0, "a fresh draft is re-spawned");
  assert.ok(after.indexOf(drafts[0]!) > after.indexOf(seg[0]!), "the segment lands BEFORE the fresh draft (the draft sits at the bottom)");
  assert.match(drafts[0]?.text ?? "", /^\w+…$/, "the fresh draft is the spinner alone (no stale content)");

  // the continuation streams into the fresh draft with ONLY the post-queue content
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("post-queue"));
  await tick();
  const last = draftCalls(h).at(-1);
  assert.ok((last?.text ?? "").includes("post-queue"), "the continuation streams");
  assert.ok(!(last?.text ?? "").includes("working on it"), "the pre-queue content was segmented out (no duplication)");
});

test("a second queued message moves the draft AGAIN (each delivery re-baselines at the bottom)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);

  m.onAssistantStart(userMsg("first queued"));
  await tick();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("mid work"));
  await m.onAssistantEnd({
    role: "assistant",
    content: [
      { type: "text", text: "mid work" },
      { type: "toolCall", id: "t2", name: "read", arguments: { path: "a.ts" } },
    ],
  });
  await tick();

  const before = h.out.calls.length;
  m.onAssistantStart(userMsg("second queued"));
  await tick();

  const seg = h.out.calls.slice(before).filter((c) => c.kind === "sendRich");
  assert.equal(seg.length, 1, "the post-first-queue work is segmented too");
  assert.ok((seg[0]?.text ?? "").includes("mid work"), "the segment carries the post-first-queue log");
  assert.ok(!(seg[0]?.text ?? "").includes("working on it"), "the earlier segment's content is not duplicated");
  const after = h.out.calls.slice(before);
  assert.ok(after.filter((c) => c.kind === "sendDraft").length > 0, "the draft re-spawns below the new segment");
});

test("a stream event mid-move does NOT re-spawn the draft BEFORE the segment (the pipeline is gated)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);
  // Park the segment's sendRich until explicitly released
  const releases: Array<() => void> = [];
  const realSendRich = h.out.sendRich;
  h.out.sendRich = async (chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }) => {
    await new Promise<void>((r) => releases.push(r));
    return realSendRich(chatId, blocks, opts);
  };

  m.onAssistantStart(userMsg("queued")); // move starts, segment parked
  await tick();
  // the model starts the next message while the segment is in flight
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("next"));
  await tick();
  const before = h.out.calls.length;
  assert.equal(h.out.calls.slice(before).filter((c) => c.kind === "sendDraft").length, 0, "no draft send while the segment is in flight");

  releases[0]?.(); // segment delivered
  await tick();
  const after = h.out.calls.slice(before);
  const iRich = after.findIndex((c) => c.kind === "sendRich");
  assert.ok(iRich >= 0, "the segment lands");
  const drafts = after.filter((c) => c.kind === "sendDraft");
  assert.ok(drafts.length > 0, "the fresh draft goes out after the segment");
  assert.ok(drafts.every((c) => after.indexOf(c) > iRich), "every draft send is AFTER the segment (the draft sits at the bottom)");
  assert.ok((drafts.at(-1)?.text ?? "").includes("next"), "the in-flight content is not lost");
});

test("no move without a live draft (no run / draft retired) — the next event re-spawns normally", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAssistantStart(userMsg("queued")); // no run at all
  await tick();
  assert.equal(h.out.calls.length, 0, "no segment, no draft, no crash");
});

test("no move for an error-end run — the draft carries retry-carryover semantics (finalization owns it)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("partial"));
  await m.onAssistantEnd(textMsg("partial", { stopReason: "error", errorMessage: "boom" }));
  await tick();
  const before = h.out.calls.length;
  m.onAssistantStart(userMsg("queued"));
  await tick();
  assert.equal(h.out.calls.length, before, "no segment for an error-end draft");
});

// ── re-arm (2026-10-12 field report): a steer delivered AFTER the confirming
// message ends the mirror's segment (phase → "finalized" at message_end) but pi
// injects it INSIDE THE SAME agent run (agent-loop polls getSteeringMessages
// after the turn; agent_end fires only after the continuation) — NO new
// agent_start comes. Without a re-arm the continuation is invisible in
// Telegram: no draft, no final message, while the TUI shows it working.
test("a continuation arriving at message_start is captured synchronously — not dropped behind the settle; its sends are serialized behind Segment 1's final messages", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("first answer"));
  // Park EVERY persistent send — Segment 1's m1 lands (not parked: it is pushed to releases[0]
  // BEFORE the assert below), Segment 2's sends are chained behind Segment 1's finalize.
  const releases: Array<() => void> = [];
  const realSendRich = h.out.sendRich;
  h.out.sendRich = async (chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }) => {
    await new Promise<void>((r) => releases.push(r));
    return realSendRich(chatId, blocks, opts);
  };
  const waitReleases = async (n: number): Promise<void> => {
    for (let i = 0; i < 200 && releases.length < n; i++) await tick();
    assert.ok(releases.length >= n, `expected ${n} parked sends, got ${releases.length}`);
  };
  void m.onAssistantEnd(textMsg("first answer", { stopReason: "stop" })); // finalize starts — m1 parks
  await waitReleases(1);
  // the steer is delivered while Segment 1's answer is still in flight — the
  // mirror must re-arm synchronously and capture the continuation's messages
  m.onAssistantStart(userMsg("queued"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("second answer"));
  void m.onAssistantEnd(textMsg("second answer", { stopReason: "stop" })); // chained behind Segment 1's finalize
  await tick(); await tick(); await tick();
  assert.equal(releases.length, 1, "Segment 2's sends are chained behind Segment 1's finalize — not sent yet");
  releases[0]!(); // Segment 1's m1 lands → its m2 parks
  await waitReleases(2);
  releases[1]!(); // Segment 1's m2 lands → finally → Segment 2's finalize chains behind
  await waitReleases(3); // Segment 2's m1 parks
  assert.ok(releases[2] !== undefined);
  releases[2]!(); // Segment 2's m1 lands → its m2 parks
  await waitReleases(4);
  releases[3]!(); // Segment 2's m2 lands → finally
  await tick(); await tick();
  const rich = h.out.calls.filter((c) => c.kind === "sendRich").map((c) => c.text ?? "");
  assert.equal(rich.length, 4, "both segments post m1 + m2 — nothing dropped behind the settle");
  assert.ok(rich[0]!.includes("Completed"), "Segment 1's m1 lands first");
  assert.ok(rich[1]!.includes("first answer"), "Segment 1's m2 lands after its m1");
  assert.ok(rich[2]!.includes("Completed"), "Segment 2's m1 lands after Segment 1's m2");
  assert.ok(rich[3]!.includes("second answer"), "Segment 2's m2 lands after its m1");
});

test("a steer delivered AFTER a clean finalize → the continuation is re-armed: draft + final messages (no new agent_start)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("first answer"));
  await m.onAssistantEnd(textMsg("first answer", { stopReason: "stop" })); // clean confirm → m1 + m2
  await tick();
  assert.equal(h.out.calls.filter((c) => c.kind === "sendRich").length, 2, "segment 1: m1 + m2 posted");
  const before = h.out.calls.length;

  // the queued steer is delivered to the ALREADY-FINALIZED run
  m.onAssistantStart(userMsg("queued"));
  await tick(); // the re-arm (waits for the settled segment) runs

  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("second answer"));
  await m.onAssistantEnd(textMsg("second answer", { stopReason: "stop" }));
  await tick();

  const after = h.out.calls.slice(before);
  assert.ok(after.some((c) => c.kind === "sendDraft"), "the continuation got a draft");
  const rich = after.filter((c) => c.kind === "sendRich");
  assert.equal(rich.length, 2, "the continuation's m1 + m2 were posted");
  assert.ok((rich.at(-1)?.text ?? "").includes("second answer"), "m2 is the second answer");
  assert.ok(!(rich.at(-1)?.text ?? "").includes("first answer"), "no duplication of segment 1");
  assert.ok((draftCalls(h).at(-1)?.text ?? "").includes("second answer"), "the draft streamed the continuation");
});

test("a continuation arriving AFTER Segment 1 fully settled spawns the prefill spinner immediately (no draft held behind a nonexistent finalize)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("first answer"));
  await m.onAssistantEnd(textMsg("first answer", { stopReason: "stop" }));
  await tick();
  assert.equal(m.hasLiveDraft(), false, "no live draft after Segment 1");
  const before = h.out.calls.length;
  m.onAssistantStart(userMsg("queued")); // Segment 1 settled — finalizingCount is 0
  await tick();
  const ds = h.out.calls.slice(before).filter((c) => c.kind === "sendDraft");
  assert.equal(ds.length, 1, "the continuation's spinner draft spawns immediately at message_start — not held until the first assistant event");
  assert.equal(m.hasLiveDraft(), true);
});

test("re-arm WAITS for the previous segment's final messages — its draft must land AFTER them (a late m2 would clear the ephemeral draft)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("first answer"));
  // Park segment 1's persistent sends (m1 work log, m2 answer)
  const releases: Array<() => void> = [];
  const realSendRich = h.out.sendRich;
  h.out.sendRich = async (chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }) => {
    await new Promise<void>((r) => releases.push(r));
    return realSendRich(chatId, blocks, opts);
  };
  void m.onAssistantEnd(textMsg("first answer", { stopReason: "stop" })); // finalize starts, m1 parked
  await tick();

  // the steer is delivered while m1/m2 are still in flight
  m.onAssistantStart(userMsg("queued"));
  await tick();
  const draftsAtSteer = draftCalls(h).length;
  releases[0]?.(); // m1 delivered → m2 starts (parked)
  await tick();
  assert.equal(draftCalls(h).length, draftsAtSteer, "no draft spawned while the segment's final messages are in flight");
  releases[1]?.(); // m2 delivered → settlement → the re-arm may spawn
  await tick();
  await tick();

  const all = h.out.calls;
  const lastRich = all.map((c) => c.kind).lastIndexOf("sendRich");
  const lastDraft = all.map((c) => c.kind).lastIndexOf("sendDraft");
  assert.ok(lastDraft > lastRich, "the continuation's draft lands AFTER segment 1's final messages (bottom of the chat)");
});

// ── Mid-steer FILE flushing: staged files flush SILENTLY behind the queued
// segment onto finalizeChain while the steered turn keeps working — a slow
// upload never holds back the fast steered answer, and the answer never
// lands ahead of the in-flight upload.

test("slow mid-steer upload vs fast steered turn: strict order Segment 1 → silent upload (reply→segment) → steered m1 → steered m2", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);
  m.stageFile(file("slow.bin", 1024), "/proj/slow.bin");
  // gate the upload — it stays in flight across the whole steered turn
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((r) => { releaseUpload = r; });
  let uploadOpts: { disableNotification?: boolean; replyToId?: number } | undefined;
  const realSendFileBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await uploadGate;
    return realSendFileBatch(chatId, batch, opts);
  };

  m.onAssistantStart(userMsg("what time is it?")); // fires void moveDraftToBottom()
  await tick();

  // drive the steered turn to completion WHILE the upload is still gated
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("It is 3:00 PM."));
  const endP = m.onAssistantEnd(textMsg("It is 3:00 PM.", { stopReason: "stop" }));
  await tick();
  await tick();

  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  assert.equal(rich.length, 1, "only Segment 1 is out while the upload is gated — no steered m1/m2 yet");
  assert.ok((rich[0]!.text ?? "").includes("⚡️ Processing queued message…"), "Segment 1 landed");
  assert.ok(uploadOpts !== undefined, "the silent upload is in flight (hook fired)");
  assert.equal(uploadOpts?.disableNotification, true, "the mid-steer flush is silent");
  assert.equal(uploadOpts?.replyToId, rich[0]!.messageId, "the upload replies to Segment 1");
  assert.equal(m.isFinalizing(), true, "the flush chain holds finalizingCount — post-steer spinner drafts are held");

  releaseUpload();
  await endP;
  await tick();

  // strict chat order: Segment 1 → Upload 1 → steered m1 → steered m2
  const kinds = h.out.calls.map((c) => c.kind);
  const iSeg = kinds.indexOf("sendRich");
  const iUp = kinds.indexOf("sendFileBatch");
  const richIdx = kinds.reduce<number[]>((acc, k, i) => (k === "sendRich" ? [...acc, i] : acc), []);
  assert.ok(iSeg >= 0 && iUp > iSeg, `Segment 1 lands before the upload: ${JSON.stringify(kinds)}`);
  assert.equal(richIdx.length, 3, "Segment 1 + steered m1 + steered m2");
  assert.ok(richIdx[1]! > iUp, "steered m1 lands AFTER the upload resolved");
  assert.ok(richIdx[2]! > richIdx[1]!, "steered m2 lands after m1");
  assert.ok((richAt(h, 1)?.text ?? "").includes("Completed"), "steered m1 is the work log");
  assert.ok((richAt(h, 2)?.text ?? "").includes("It is 3:00 PM."), "steered m2 is the answer");
  assert.ok(!richAt(h, 2)?.opts?.disableNotification, "the steered answer notifies (no files left in snap)");
});

const richAt = (h: H, i: number) => h.out.calls.filter((c) => c.kind === "sendRich")[i];

test("long steered turn outliving the mid-steer upload: the held spinner spawns BELOW Upload 1 carrying the post-steer content", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);
  m.stageFile(file("slow.bin", 1024), "/proj/slow.bin");
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((r) => { releaseUpload = r; });
  const realSendFileBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId, batch, opts) => {
    await uploadGate;
    return realSendFileBatch(chatId, batch, opts);
  };

  m.onAssistantStart(userMsg("keep working")); // move starts — segment + gated upload
  await tick();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("thinking hard"));
  await tick();
  assert.equal(draftCalls(h).filter((d) => (d.text ?? "").includes("thinking hard")).length, 0, "the post-steer spinner is HELD while finalizingCount > 0");

  releaseUpload(); // the upload resolves while the steered turn is still in phase "work"
  await tick();
  await tick();

  const drafts = draftCalls(h);
  const last = drafts.at(-1);
  assert.ok(last !== undefined, "the held spinner spawns once the flush chain drains");
  assert.ok((last!.text ?? "").includes("thinking hard"), "the fresh draft carries the post-steer content — below Upload 1");
  const kinds = h.out.calls.map((c) => c.kind);
  assert.ok(kinds.lastIndexOf("sendFileBatch") < kinds.lastIndexOf("sendDraft"), "the draft sits BELOW the upload");
});

test("mid-steer flush while Run 1's finalize chain is in flight: Run 2's pre-steer log/tail rides the segment — never wiped", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  // Run 1: staged file, clean end → m3 gated — the finalize chain stays BUSY
  m.onAgentStart();
  await tick();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantUpdate(textMsg("working on it"));
  m.stageFile(file("r1.bin", 1024), "/proj/r1.bin");
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((r) => { releaseUpload = r; });
  const realSendFileBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId, batch, opts) => {
    await uploadGate;
    return realSendFileBatch(chatId, batch, opts);
  };
  const end1 = m.onAssistantEnd(textMsg("done", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(m.isFinalizing(), true, "Run 1's m3 is gated — finalizingCount > 0");

  // Run 2 starts (TUI prompt / follow-up), accumulates content + its own file…
  m.onAgentStart();
  await tick();
  m.onAssistantStart(userMsg("run two"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("run two working"));
  m.stageFile(file("r2.bin", 2048), "/proj/r2.bin");

  // …then a steer arrives WHILE the chain is busy — Run 2 has NO live draft
  // (held by finalizingCount), so the old code would wipe its log/tail and
  // flush the file with no segment.
  m.onAssistantStart(userMsg("keep going")); // fires void moveDraftToBottom()
  await tick();

  releaseUpload();
  await end1;
  await tick();
  await tick();

  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  const flush = rich.find((c) => (c.text ?? "").includes("run two working"));
  assert.ok(flush, "Run 2's pre-steer content is segmented — not silently lost");
  assert.ok((flush!.text ?? "").includes("⚡️ Processing queued message…"), "the segment carries the queued marker");
  assert.equal(flush!.opts?.disableNotification, true, "the segment is silent");
  const fileCall = h.out.calls.find((c) => c.kind === "sendFileBatch" && c.files?.[0]?.filename === "r2.bin");
  assert.ok(fileCall, "Run 2's staged file still flushes");
  assert.equal(fileCall!.opts?.replyToId, flush!.messageId, "the flush replies to the pre-steer segment");
  assert.equal(fileCall!.opts?.disableNotification, true, "the mid-steer flush is silent");
});

test("mute level switched mid-upload: a mid-steer flush posts NOTHING into the muted chat (matches finalize's mute skip)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 }); // starts FULL
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantUpdate(textMsg("working on it"));
  m.stageFile(file("r1.bin", 1024), "/proj/r1.bin"); // staged while FULL
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((r) => { releaseUpload = r; });
  const realSendFileBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId, batch, opts) => {
    await uploadGate;
    return realSendFileBatch(chatId, batch, opts);
  };
  const end1 = m.onAssistantEnd(textMsg("done", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(m.isFinalizing(), true, "Run 1's m3 is gated — finalizingCount > 0");
  h.cfg.level = "mute"; // the user mutes MID-UPLOAD
  // Run 2 accumulates content while the chain is busy…
  m.onAgentStart();
  await tick();
  m.onAssistantStart(userMsg("run two"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("run two working"));
  // …then a steer arrives — the SERIALIZED path (chainBusy) must NOT post the
  // tail+marker segment into the muted chat (stageFile never stages in mute,
  // so the chain path is reached via chainBusy, not hasFiles).
  m.onAssistantStart(userMsg("keep going"));
  await tick();
  releaseUpload();
  await end1;
  await tick();
  await tick();
  assert.equal(
    h.out.calls.filter((c) => c.kind === "sendRich" && (c.text ?? "").includes("run two working")).length,
    0,
    "no mute-level segment leak",
  );
});

test("no-file steer regression: fast path untouched — isFinalizing stays false, segment + spinner as before", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = await seededRun(h);
  m.onAssistantStart(userMsg("queued"));
  await tick();
  assert.equal(m.isFinalizing(), false, "the fast path never touches finalizingCount");
  const seg = h.out.calls.filter((c) => c.kind === "sendRich");
  assert.equal(seg.length, 1, "the segment lands immediately (no chain wait)");
  assert.ok(draftCalls(h).length > 0, "the spinner re-spawns immediately");
  assert.equal(h.out.sendFileBatchAttempts, 0, "no file activity at all");
});

test("re-arm is SKIPPED when the stream already ended (agent_settled arrived while finalized) — no stray spinner draft; the next run still works", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(userMsg("initial"));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("answer"));
  await m.onAssistantEnd(textMsg("answer", { stopReason: "stop" }));
  await m.onAgentSettled(); // the whole stream is over
  await tick();
  const before = h.out.calls.length;
  m.onAssistantStart(userMsg("late")); // a user message that arrives after settlement
  await tick();
  await tick();
  assert.equal(h.out.calls.length, before, "no re-arm, no stray spinner draft");

  // the NEXT real run must work normally (the settled flag is reset)
  m.onPromptAccepted();
  await tick();
  assert.ok(draftCalls(h).length > 0, "the next run's draft spawns");
});
