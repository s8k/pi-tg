// Outbound file staging in the Mirror: staged files (via stageFile — the
// pi_tg_send_file tool) reach the user as Telegram DOCUMENTS as message 3
// (m3) at the clean end; m1 carries the skipped-file warnings; stop/error
// ends drop everything staged; mid-run segments (dialog pause / queued-message
// move) and provider auto-retry carryover preserve the staged set.
import { test, after } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Mirror, type MirrorMessage } from "../src/mirror.ts";
import { TgError, FileAccessError } from "../src/telegram-client.ts";
import type { OutFile, UploadProgressEvent } from "../src/files.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";
import type { FakeOutCall } from "./fake-pi.ts";
import { type TgBlock, blocksToPlainText } from "../src/rich-blocks.ts";

type H = ReturnType<typeof makeMirrorDeps>;

const tmpDir = mkdtempSync(join(tmpdir(), "pi-tg-mfiles-"));
const file = (name: string, size = 16): OutFile => {
  const p = join(tmpDir, name);
  writeFileSync(p, Buffer.alloc(size, 0x61));
  return { path: p, filename: name, size };
};

/** Delete a staged file from disk (e.g. after a tool-time stage). */
const deleteFile = (f: OutFile): void => {
  try { rmSync(f.path); } catch { /* already gone */ }
};

const textMsg = (text: string, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...extra,
});

const toolMsg = (text: string, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: "check it" },
    { type: "text", text },
    { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
  ],
  ...extra,
});

/** Drive a run's tool stage: one committed tool block (✔). */
async function driveTool(m: Mirror): Promise<void> {
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(toolMsg("Let me check."));
  await m.onAssistantEnd(toolMsg("Let me check.", { stopReason: "toolUse" }));
  m.onToolEnd("c1", false, { content: [{ type: "text", text: "ok" }] });
  await tick();
}

/** Drive a confirming answer (or the empty-answer tool-only turn). */
async function driveConfirm(m: Mirror, answer: string, stopReason?: string): Promise<void> {
  m.onAssistantStart(textMsg(""));
  if (answer) m.onAssistantUpdate(textMsg(answer));
  await m.onAssistantEnd(textMsg(answer, { stopReason: stopReason ?? "stop" }));
  await tick();
}

const richCalls = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendRich");
const filesCalls = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendFileBatch");

test("clean end (full) with 2 staged files + answer text → m1 → m2 → m3", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.stageFile(file("report.pdf"), "/proj/report.pdf");
  await driveConfirm(m, "The answer is 42.");

  const rich = richCalls(h);
  const files = filesCalls(h);
  assert.equal(rich.length, 2, `m1 + m2, got ${rich.length}`);
  assert.equal(files.length, 1, `exactly one m3 call, got ${files.length}`);
  const m1 = rich[0]!;
  assert.equal(m1.opts?.disableNotification, true, "m1 is silent — no notification");
  assert.ok(m1.text?.includes("Completed ✔️"), "m1 ends with the marker");
  const m2 = rich[1]!;
  assert.equal(m2.text, "The answer is 42.", "m2 is the answer");
  assert.equal(m2.opts?.disableNotification, true, "m2 stays silent when m3 notifies");
  const m3 = files[0]!;
  assert.equal(m3.files?.length, 2, "both files are in m3");
  assert.equal(m3.files![0]!.filename, "shot.png");
  assert.equal(m3.files![1]!.filename, "report.pdf");
  assert.notEqual(m3.opts?.disableNotification, true, "m3 NOTIFIES");
});

test("clean end (full) with staged file and empty tail (tool-only turn) → m1 → m3, never dropping m3", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "");

  const rich = richCalls(h);
  const files = filesCalls(h);
  assert.equal(rich.length, 1, `m1 only (no answer → no m2), got ${rich.length}`);
  assert.equal(rich[0]?.opts?.disableNotification, true, "m1 is silent");
  assert.ok(rich[0]?.text?.includes("Completed ✔️"), "m1 carries the marker even with an empty tail");
  assert.equal(files.length, 1, "m3 is still delivered");
  assert.notEqual(files[0]?.opts?.disableNotification, true);
});

test("stageFile dedups by resolved path within a run; a new run can send again", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.stageFile(file("shot.png"), "/proj/shot.png"); // duplicate — ignored
  await driveConfirm(m, "ok");

  let files = filesCalls(h);
  assert.equal(files[0]?.files?.length, 1, "duplicate path sends one attachment");
  assert.equal(files[0]?.files?.[0]?.filename, "shot.png");

  // a new run (onAgentStart after finalize) resets the staging — the same
  // resolved path can be sent again
  h.out.calls.length = 0;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "ok");
  files = filesCalls(h);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.files?.length, 1);
});

test("warnFileSkipped: the ⚠️ line lands in m1; valid sibling files still deliver in m3", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.warnFileSkipped("huge.zip", "exceeds Telegram limit (60 MB > 50 MB)");
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");

  const rich = richCalls(h);
  const m1 = rich[0]!;
  assert.ok(m1.text?.includes("⚠️ huge.zip: exceeds Telegram limit (60 MB > 50 MB)"), `m1 carries the warning: ${m1.text}`);
  const files = filesCalls(h);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.files?.length, 1, "only the valid file delivers");
  assert.equal(files[0]?.files?.[0]?.filename, "shot.png");
});

test("minimal level: warning filtered from the single message; valid files still deliver", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0, level: "minimal" });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.warnFileSkipped("huge.zip", "exceeds Telegram limit (60 MB > 50 MB)");
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");

  const rich = richCalls(h);
  assert.equal(rich.length, 1, "one minimal message");
  assert.ok(!rich[0]!.text?.includes("huge.zip"), "the warning is dropped at minimal");
  assert.equal(rich[0]?.opts?.disableNotification, true, "the minimal text is silent — m3 notifies");
  const files = filesCalls(h);
  assert.equal(files.length, 1, "the file still delivers at minimal");
  assert.equal(files[0]?.files?.length, 1);
  assert.notEqual(files[0]?.opts?.disableNotification, true);
});

test("stop end: staged files are NOT sent and are cleared at finalize", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "aborted answer", "aborted");
  await m.onAgentEnd([]);
  await tick();

  assert.equal(filesCalls(h).length, 0, "a stop end drops the staged files");

  // the new run starts fresh — the dropped file is not re-sent
  h.out.calls.length = 0;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("other.png"), "/proj/other.png");
  await driveConfirm(m, "ok");
  const files = filesCalls(h);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.files?.[0]?.filename, "other.png", "only newly staged files deliver");
});

test("terminal error end: staged files are NOT sent and are cleared at finalize", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  // the run ends in an error (toolless message)
  m.onAssistantStart(textMsg(""));
  await m.onAssistantEnd(textMsg("", { stopReason: "error", errorMessage: "502 status code (no body)" }));
  await m.onAgentEnd([]);
  await tick();
  assert.equal(filesCalls(h).length, 0);
  await m.onAgentSettled(); // terminal end — finalizes with files dropped
  await tick();
  assert.equal(filesCalls(h).length, 0, "the error end never sends files");

  // the staged file was cleared — the next run is independent
  h.out.calls.length = 0;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("other.png"), "/proj/other.png");
  await driveConfirm(m, "ok");
  const files = filesCalls(h);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.files?.[0]?.filename, "other.png");
});

test("provider auto-retry carryover: staged files survive into the retried turn and send at the clean end", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  // the run ends in an error (pi may retry — no agent_settled yet)
  m.onAssistantStart(textMsg(""));
  await m.onAssistantEnd(textMsg("", { stopReason: "error", errorMessage: "502 status code (no body)" }));
  await tick();
  await m.onAgentEnd([]);
  await tick();
  assert.equal(filesCalls(h).length, 0, "nothing persisted while the retry is pending");

  // pi retries: agent_start carries the log over (and the staged files too)
  m.onAgentStart();
  await tick();
  await driveTool(m);
  await driveConfirm(m, "Done.");
  const files = filesCalls(h);
  assert.equal(files.length, 1, "files from run 1 arrive at the retried run's clean end");
  assert.equal(files[0]?.files?.[0]?.filename, "shot.png");

  await m.onAgentSettled();
  await tick();
});

test("pauseForDialog mid-run: staged files survive and send at the final finalize", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await m.pauseForDialog();
  await tick();
  await driveConfirm(m, "The answer is 42.");

  const files = filesCalls(h);
  assert.equal(files.length, 1, "the file survived the pause and delivered at finalize");
  assert.equal(files[0]?.files?.[0]?.filename, "shot.png");
});

test("moveDraftToBottom mid-run: staged files flush immediately behind the queued segment (silent, replying to segment)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await m.moveDraftToBottom();
  await tick();

  // flushed DURING the move — not held back to the final finalize
  const flushed = filesCalls(h);
  assert.equal(flushed.length, 1, "the file flushed immediately behind the queued segment");
  assert.equal(flushed[0]!.opts?.disableNotification, true, "the mid-steer flush is silent — the phone must not buzz");
  const seg = richCalls(h)[0]!;
  assert.ok((seg.text ?? "").includes("⚡️ Processing queued message…"), "the segment went out");
  assert.equal(flushed[0]!.opts?.replyToId, seg.messageId, "the flush replies to the queued segment");

  await driveConfirm(m, "The answer is 42.");
  const after = filesCalls(h);
  assert.equal(after.length, 1, "driveConfirm does NOT re-send the already-flushed file");
  const m2 = richCalls(h).at(-1)!;
  assert.ok((m2.text ?? "").includes("The answer is 42."), "the post-steer answer still lands");
  assert.ok(!m2.opts?.disableNotification, "post-steer m2 notifies (snap.files is empty)");
});

test("400 on sendFileBatch: m1 + m2 remain delivered, m3 is not retried, and plain ⚠️ lines are sent", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const err = new TgError("sendDocument", 400, "bad request");
  h.out.sendFileBatchFailScript = () => err;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");

  const rich = richCalls(h);
  assert.equal(rich.length, 2, "m1 + m2 remain delivered");
  assert.equal(h.out.sendFileBatchAttempts, 1, "sendFileBatch does not retry on 400");
  const warns = h.out.calls.filter((c) => c.kind === "send");
  assert.equal(warns.length, 1, "exactly one plain warning send");
  assert.match(warns[0]!.text!, /⚠️ shot.png: rejected by Telegram: bad request/);
  assert.equal(warns[0]?.opts?.parseMode, null, "the warning is sent with no HTML parse mode");
});

// ── Task 3: snapshot delivery, per-batch exclusion, heartbeat, 1-ping ──

const batchesCall = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendFileBatch");
const warnSends = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "send");
const beatCalls = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendChatAction");
const draftCalls = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendDraft");
const pings = (h: H): number => h.out.calls.filter(
  (c) => (c.kind === "send" || c.kind === "sendRich" || c.kind === "sendFileBatch") && c.opts?.disableNotification !== true,
).length;

/** Drive a full run to finalize; flush microtasks so the chain settles. */
async function driveToEnd(m: Mirror, answer = "ok"): Promise<void> {
  await driveConfirm(m, answer);
  await tick();
}

test("m3 batching: 11 files → 10 silent + 1 notifying batch; exactly 1 ping total", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  for (let i = 0; i < 11; i++) m.stageFile(file(`f${i}.png`), `/proj/f${i}.png`);
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 2, `expected 2 batches, got ${b.length}`);
  assert.equal(b[0]!.files!.length, 10, "batch 1 = the first 10 files");
  assert.equal(b[0]!.opts?.disableNotification, true, "batch 1 is silent");
  assert.equal(b[1]!.files!.length, 1, "batch 2 = the overflow file");
  assert.equal(b[1]!.opts?.disableNotification, false, "batch 2 notifies");
  assert.equal(pings(h), 1, "exactly one ping — m3's last batch");
});

test("m3 batching: a single >30 MB file is sent alone", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", 31 * 1024 * 1024), "/proj/big.bin");
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 1);
  assert.equal(b[0]!.files!.length, 1);
  assert.equal(b[0]!.opts?.disableNotification, false);
});

test("m3 exclusion: a staged file deleted before finalize is excluded with a ⚠️ line", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  const gone = file("gone.png");
  m.stageFile(gone, "/proj/gone.png");
  m.stageFile(file("kept.png"), "/proj/kept.png");
  deleteFile(gone);
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 1);
  assert.deepEqual(b[0]!.files!.map((f) => f.filename), ["kept.png"], "only the healthy file sends");
  const w = warnSends(h);
  assert.equal(w.length, 1);
  assert.match(w[0]!.text!, /⚠️ gone\.png: file not found/);
  assert.equal(w[0]!.opts?.disableNotification, true, "notified already → warning is silent");
  assert.equal(pings(h), 1, "one ping — the last batch");
});

test("m3 exclusion: an empty file is excluded with a ⚠️ line", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("empty.png", 0), "/proj/empty.png");
  m.stageFile(file("ok.png"), "/proj/ok.png");
  await driveToEnd(m, "ok");

  const w = warnSends(h);
  assert.equal(w.length, 1);
  assert.match(w[0]!.text!, /⚠️ empty\.png: empty file/);
  const b = batchesCall(h);
  assert.deepEqual(b[0]!.files!.map((f) => f.filename), ["ok.png"]);
});

test("m3: sendFileBatch carries maxFileBytes so the transport re-checks the cap per attempt", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0, maxFileBytes: 1024 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("ok.png"), "/proj/ok.png");
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 1);
  assert.equal(b[0]!.opts?.maxFileBytes, 1024, "the mirror hands the configured cap to the transport");
});

test("m3 exclusion: a mid-stream FileAccessError drops the failed file; siblings still send", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const bad = file("bad.png");
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("good.png"), "/proj/good.png");
  m.stageFile(bad, "/proj/bad.png");
  h.out.sendFileBatchFailScript = (attempt, batch) =>
    attempt === 0 && batch.some((f) => f.filename === "bad.png")
      ? new FileAccessError(bad.path, "bad.png", "file changed during upload")
      : undefined;
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 1, "the survivors send as one retry");
  assert.deepEqual(b[0]!.files!.map((f) => f.filename), ["good.png"]);
  assert.equal(h.out.sendFileBatchAttempts, 2);
  const w = warnSends(h);
  assert.equal(w.length, 1);
  assert.match(w[0]!.text!, /⚠️ bad\.png: file changed during upload/);
});

test("m3 failure: 3 attempts exhausted → per-file ⚠️ line, no batch notification", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  h.out.sendFileBatchFailScript = () => new TgError("sendDocument", 500, "Internal Server Error");
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  h.advance(5000); // fire the 1 s backoff sleep → attempt 2 starts
  await tick();
  h.advance(5000); // fire the 2 s backoff sleep → attempt 3 starts → exhausted
  await tick();
  await endP;
  await tick();

  const b = batchesCall(h);
  assert.equal(b.length, 0, "nothing ever sends");
  assert.equal(h.out.sendFileBatchAttempts, 3, "three attempts, then give up");
  const w = warnSends(h);
  assert.equal(w.length, 1);
  assert.match(w[0]!.text!, /⚠️ shot\.png: failed to send/);
});

test("m3 1-ping matrix (b): last batch fails → the excluded ⚠️ notifies (1 ping total)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  h.out.sendFileBatchFailScript = (attempt, batch) =>
    batch.length === 1 && batch[0]!.filename === "f10.png"
      ? new TgError("sendDocument", 400, "bad request")
      : undefined;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  for (let i = 0; i < 11; i++) m.stageFile(file(`f${i}.png`), `/proj/f${i}.png`);
  await driveToEnd(m, "ok");

  const b = batchesCall(h);
  assert.equal(b.length, 1, "batch 1 (10 files) sends fine; batch 2 (1 file) is excluded");
  assert.equal(b[0]!.files!.length, 10);
  const w = warnSends(h);
  assert.equal(w.length, 1);
  assert.match(w[0]!.text!, /⚠️ f10\.png/);
  assert.notEqual(w[0]!.opts?.disableNotification, true, "nothing notified yet → the warning notifies");
  assert.equal(pings(h), 1, "exactly one ping — the excluded ⚠️");
});

test("m3 1-ping matrix (c): 3 files, all fail → first two warnings silent, last notifies (1 ping total)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  h.out.sendFileBatchFailScript = () => new TgError("sendMediaGroup", 400, "bad request");
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("a.png"), "/proj/a.png");
  m.stageFile(file("b.png"), "/proj/b.png");
  m.stageFile(file("c.png"), "/proj/c.png");
  await driveToEnd(m, "ok");

  assert.equal(batchesCall(h).length, 0);
  const w = warnSends(h);
  assert.equal(w.length, 3);
  assert.match(w[0]!.text!, /⚠️ a\.png/);
  assert.match(w[1]!.text!, /⚠️ b\.png/);
  assert.match(w[2]!.text!, /⚠️ c\.png/);
  assert.equal(w[0]!.opts?.disableNotification, true, "first warning is silent");
  assert.equal(w[1]!.opts?.disableNotification, true, "second warning is silent");
  assert.notEqual(w[2]!.opts?.disableNotification, true, "last warning notifies");
  assert.equal(pings(h), 1);
});

test("m3 heartbeat: upload_document fires at t=0, repeats every 4s while m3 is in flight, stops in finally", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  let released = false;
  const gates: (() => void)[] = [];
  const realBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean }) => {
    if (!released) await new Promise<void>((r) => gates.push(r));
    return realBatch(chatId, batch, opts);
  };
  const release = (): void => {
    released = true;
    gates.splice(0).forEach((g) => g());
  };

  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();

  assert.equal(beatCalls(h).length, 1, "the t=0 beat fires immediately");
  assert.equal(beatCalls(h)[0]!.chatId, 7);
  assert.equal(beatCalls(h)[0]!.action, "upload_document");

  h.advance(4000);
  await tick();
  assert.equal(beatCalls(h).length, 2, "the heartbeat repeats every 4000ms while m3 is in flight");
  h.advance(4000);
  await tick();
  assert.equal(beatCalls(h).length, 3);

  release();
  await endP;
  await tick();
  const total = beatCalls(h).length;
  h.advance(8000);
  await tick();
  assert.equal(beatCalls(h).length, total, "the heartbeat stops in finally");
});

test("m3 heartbeat: sendChatAction errors are swallowed (the send still proceeds)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  h.out.sendChatActionFailsWith = new Error("boom");
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveToEnd(m, "ok"); // must not throw
  assert.ok(batchesCall(h).length > 0, "the file still sends");
});

test("isFinalizing + whenFinalized: true across the sends, false before whenFinalized() resolves, bound to the old run across onAgentStart", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const observed: boolean[] = [];
  let released = false;
  const gates: (() => void)[] = [];
  const realBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean }) => {
    observed.push(m.isFinalizing());
    if (!released) await new Promise<void>((r) => gates.push(r));
    return realBatch(chatId, batch, opts);
  };
  const release = (): void => {
    released = true;
    gates.splice(0).forEach((g) => g());
  };

  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();

  assert.equal(observed.length, 1, "m3 is in flight");
  assert.equal(observed[0], true, "isFinalizing() is true across the sends");

  const p = m.whenFinalized();
  let done = false;
  void p.then(() => { done = true; });
  await tick();
  assert.equal(done, false, "the chain is still pending while the sends are in flight");

  // a new run starts — whenSettled() is swapped, the finalized chain must NOT
  m.onAgentStart();
  await tick();
  assert.equal(done, false);

  release();
  await endP;
  await tick();
  assert.equal(done, true, "whenFinalized() resolves once that run's finalize completes");
  assert.equal(m.isFinalizing(), false, "isFinalizing() is false by then");
});

test("a concurrent TUI-started run's draft is held until finalize() finishes, then spawns", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  let released = false;
  const gates: (() => void)[] = [];
  const realBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean }) => {
    if (!released) await new Promise<void>((r) => gates.push(r));
    return realBatch(chatId, batch, opts);
  };
  const release = (): void => {
    released = true;
    gates.splice(0).forEach((g) => g());
  };

  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();

  // the finalize chain is in flight (m3 gated) — a new run starts (TUI prompt)
  const beforeNewRun = draftCalls(h).length;
  m.onAgentStart();
  await tick();
  assert.equal(draftCalls(h).length, beforeNewRun, "no draft spawns while finalizing (the draft is held for the new run)");

  release();
  await endP;
  await tick();
  assert.ok(draftCalls(h).length > beforeNewRun, "the held draft spawns after finalize() finishes");
});

test("pauseForDialog while finalizing (a concurrent TUI run started mid-m3): waits for m3 so the dialog lands below it", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  let released = false;
  const gates: (() => void)[] = [];
  const realBatch = h.out.sendFileBatch;
  h.out.sendFileBatch = async (chatId: number, batch: OutFile[], opts?: { disableNotification?: boolean }) => {
    if (!released) await new Promise<void>((r) => gates.push(r));
    return realBatch(chatId, batch, opts);
  };
  const release = (): void => {
    released = true;
    gates.splice(0).forEach((g) => g());
  };

  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  assert.ok(gates.length > 0, "m3 is in flight (SendFileBatch gated)");

  // A concurrent TUI run starts mid-m3 (new run owns the draft; endKind cleared)
  m.onAgentStart();
  await tick();

  // The dialog must wait for Run 1's m3 — not slip ahead of it.
  let paused = false;
  const pauseP = m.pauseForDialog().then(() => {
    paused = true;
  });
  await tick();
  await tick();
  assert.equal(paused, false, "pauseForDialog waits for the in-flight m3");

  release();
  await pauseP;
  await endP;
  assert.equal(paused, true, "pauseForDialog finishes once m3 is delivered");
  assert.equal(filesCalls(h).length, 1, "m3 delivered exactly once");
});

test("m3 exclusion: a surviving file gets a FRESH retry budget (prior transient attempts reset)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const bad = file("bad.png");
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(bad, "/proj/bad.png");
  m.stageFile(file("good.png"), "/proj/good.png");
  // call 0: transient 500 on [bad, good]
  // call 1: bad excluded (mid-stream FileAccessError)
  // call 2: transient 500 on [good] (survivor — fresh budget: one 1 s backoff)
  // call 3: transient 500 on [good] (fresh budget: one 2 s backoff)
  // call 4: success (fresh budget — without the reset the survivor would be exhausted here)
  h.out.sendFileBatchFailScript = (attempt, batch) => {
    if (attempt === 0) return new TgError("sendDocument", 500, "Internal Server Error");
    if (attempt === 1) return new FileAccessError(bad.path, "bad.png", "file changed during upload");
    if (attempt === 2 || attempt === 3) return new TgError("sendDocument", 500, "Internal Server Error");
    return undefined;
  };
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  h.advance(1500); // fire the 1 s backoff → call 1 starts
  await tick(); await tick();
  h.advance(1500); // fire the survivor's 1 s backoff → call 3 starts
  await tick(); await tick(); await tick();
  h.advance(2500); // fire the survivor's 2 s backoff → call 4
  await tick(); await tick(); await tick();
  await endP;
  await tick();
  assert.equal(h.out.sendFileBatchAttempts, 5, "call 0 transient, call 1 bad excluded, call 2 transient, call 3 transient, call 4 success");
  const b = batchesCall(h);
  assert.equal(b.length, 1, "the survivor sends (fresh budget)");
  assert.deepEqual(b[0]?.files?.map((f) => f.filename), ["good.png"]);
});

test("same-basename files in different directories: both staged and delivered (dedup is by path, not basename)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const dirA = join(tmpDir, "a"); mkdirSync(dirA);
  const dirB = join(tmpDir, "b"); mkdirSync(dirB);
  const pa = join(dirA, "out.png"); writeFileSync(pa, Buffer.alloc(16, 0x61));
  const pb = join(dirB, "out.png"); writeFileSync(pb, Buffer.alloc(16, 0x61));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile({ path: pa, filename: "out.png", size: 16 }, pa);
  m.stageFile({ path: pb, filename: "out.png", size: 16 }, pb);
  await driveToEnd(m, "ok");
  const b = batchesCall(h);
  assert.equal(b.length, 1, "one m3 batch");
  assert.equal(b[0]?.files?.length, 2, "both files sent — same basename, different paths");
  assert.equal(b[0]?.files?.[0]?.filename, "out.png");
  assert.equal(b[0]?.files?.[1]?.filename, "out.png");
});
// ── Live upload progress draft (📤 Sending …) + m2/m1 reply threading ──

const uploadDrafts = (h: H): FakeOutCall[] => draftCalls(h).filter((d) => (d.text ?? "").includes("📤 Sending"));

const MB = 1024 * 1024;

/** Gate sendFileBatch via FakeOut's onSendFileBatch hook; capture the opts (onProgress). */
function gatedUpload(h: H, onHook?: (batch: OutFile[], attempt: number) => void): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  h.out.onSendFileBatch = async (_chatId, batch, opts) => {
    const attempt = h.out.sendFileBatchAttempts;
    onHook?.(batch, attempt);
    await gate;
  };
  return { release: () => release() };
}

test("upload progress draft: single file — t=0 2-line draft, throttled update after streamEditMs", async () => {
  const h = makeMirrorDeps({ streamEditMs: 1500 });
  const m = new Mirror(h.deps);
  const size = Math.round(5.5 * MB);
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h, (_batch, _attempt) => {});
  // capture opts from the real FakeOut call
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("video_clip.mp4", size), "/proj/video_clip.mp4");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();

  const t0 = uploadDrafts(h);
  assert.equal(t0.length, 1, "exactly one t=0 upload draft");
  assert.equal(t0[0]!.text, "📤 Sending video_clip.mp4\n[ ･･････････ ] 0.0 / 5.5 MB");
  assert.equal(t0[0]!.canStop, false, "the upload draft has no Stop button");
  assert.equal(t0[0]!.keepOnStop, true);

  // progress inside the streamEditMs window — throttled (latest state wins)
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "video_clip.mp4", fileSize: size, batchBytesSent: Math.round(1.2 * MB) });
  await tick();
  assert.equal(uploadDrafts(h).length, 1, "throttled — no send inside the window");

  h.advance(1500);
  await tick();
  const after = uploadDrafts(h);
  assert.equal(after.length, 2, "one throttled send after the window opens");
  assert.equal(after[1]!.text, "📤 Sending video_clip.mp4\n[ ￭￭････････ ] 1.2 / 5.5 MB", "2-line card, no Current: line");

  gate.release();
  await endP;
  await tick();
});

test("upload progress draft: 12 files — 3-line card, coalesced throttling, multi-batch continuity + 17 s heartbeat", async () => {
  const h = makeMirrorDeps({ streamEditMs: 1500, draftHeartbeatMs: 17000 });
  const m = new Mirror(h.deps);
  const gates: { release: () => void }[] = [];
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    const g = { release: (): void => {} };
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    g.release = () => release();
    gates.push(g);
    await origHook?.(chatId, batch, opts);
    await gate;
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  for (let i = 0; i < 12; i++) m.stageFile(file(`f${i}.png`, 16), `/proj/f${i}.png`);
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();

  // t=0 draft of batch 1: 3-line multi-file card, 192 B total
  let ups = uploadDrafts(h);
  assert.equal(ups.length, 1);
  assert.equal(ups[0]!.text, "📤 Sending 1 of 12 files\n[ ･･････････ ] 0 / 192 B\nCurrent: f0.png (16 B)");

  // 20 rapid progress events — coalesce into ONE throttled send
  for (let i = 1; i <= 20; i++)
    uploadOpts!.onProgress!({ fileIndex: i % 3, filename: `f${i % 3}.png`, fileSize: 16, batchBytesSent: Math.min(192, i * 8) });
  await tick();
  assert.equal(uploadDrafts(h).length, 1, "20 rapid events coalesce — nothing sent inside the window");
  h.advance(1500);
  await tick();
  ups = uploadDrafts(h);
  assert.equal(ups.length, 2, "exactly one coalesced send after the window");
  // latest event: batchBytesSent = 160, fileIndex = 2 → 3 of 12
  assert.equal(ups[1]!.text, "📤 Sending 3 of 12 files\n[ ￭￭￭￭￭￭￭￭･･ ] 160 / 192 B\nCurrent: f2.png (16 B)");

  // release batch 1 → batch 2 starts with an IMMEDIATE t=0 draft (completedFiles = 10)
  gates[0]!.release();
  await tick();
  await tick();
  ups = uploadDrafts(h);
  assert.equal(ups.length, 3, "batch 2 re-raises the draft immediately");
  assert.ok(ups[2]!.text!.startsWith("📤 Sending 11 of 12 files"), `batch 2 continues at file 11: ${ups[2]!.text}`);

  // stall batch 2 with no progress — the 17 s keepalive re-sends the draft
  h.advance(17000);
  await tick();
  ups = uploadDrafts(h);
  assert.ok(ups.length >= 4, "the heartbeat keeps the draft alive during a stalled upload");

  gates[1]!.release();
  await endP;
  await tick();
});

test("upload progress draft: final-byte ghost guard + all-failed cleanup (Review Focus #1)", async () => {
  // (a) the final batch's last byte stops scheduling throttle sends; after
  // deliverFiles finishes no timer fires a trailing draft.
  const h = makeMirrorDeps({ streamEditMs: 1500 });
  const m = new Mirror(h.deps);
  const size = 100 * 1024;
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h);
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(uploadDrafts(h).length, 1);

  // (a) the final byte CANCELS an already-armed throttle timer
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size - 4096 });
  await tick();
  assert.ok(h.timerCount() >= 1, "the partial tick armed the throttle timer");
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size });
  await tick();
  h.advance(2000); // well past any throttle window (1500 ms)
  await tick();
  assert.equal(uploadDrafts(h).length, 1, "the armed timer was cancelled — no trailing send on the final byte");

  // (b) the final byte with the throttle window already OPEN schedules nothing
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size - 2048 });
  await tick();
  assert.equal(uploadDrafts(h).length, 2, "window still open (next 1500) — the partial update went out immediately");
  h.advance(1500); // t=3500 — past the post-send window (3500): now >= uploadNextDraftAt
  await tick();
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size });
  await tick();
  h.advance(2000);
  await tick();
  assert.equal(uploadDrafts(h).length, 2, "no trailing send with the window open on the final byte");

  gate.release();
  await endP;
  await tick();
  const n = uploadDrafts(h).length;
  h.advance(30_000);
  await tick();
  assert.equal(uploadDrafts(h).length, n, "zero ghost sendDraft calls after deliverFiles finishes");

  // (b) sendFileBatch fails with 400 → the trailing ⚠️ send lands strictly
  // AFTER the last sendDraft (clearing it), with no sendDraft after.
  const h2 = makeMirrorDeps({ streamEditMs: 0 });
  const m2 = new Mirror(h2.deps);
  h2.out.sendFileBatchFailScript = () => new TgError("sendDocument", 400, "bad request");
  m2.onAgentStart();
  await tick();
  await driveTool(m2);
  m2.stageFile(file("shot.png"), "/proj/shot.png");
  await driveToEnd(m2, "ok");
  const calls = h2.out.calls;
  const lastDraft = calls.map((c) => c.kind).lastIndexOf("sendDraft");
  assert.ok(lastDraft >= 0, "the t=0 upload draft went out");
  const warnIdx = calls.findIndex((c, i) => i > lastDraft && c.kind === "send");
  assert.ok(warnIdx > lastDraft, "the ⚠️ exclusion send lands after the last sendDraft");
  assert.match(calls[warnIdx]!.text!, /⚠️ shot\.png/);
  assert.ok(!calls.slice(warnIdx).some((c) => c.kind === "sendDraft"), "no sendDraft after the clearing ⚠️ send");
});

test("upload progress draft: mid-batch FileAccessError shrinks 2 → 1 (3-line → 2-line card) (Review Focus #3)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const bad = file("bad.bin", 4 * MB);
  const good = file("good.bin", 6 * MB);
  h.out.onSendFileBatch = async (_chatId, batch, opts) => {
    if (batch.some((f) => f.filename === "bad.bin")) {
      // attempt 0: an initial progress event, then the failing file throws
      opts?.onProgress?.({ fileIndex: 0, filename: "bad.bin", fileSize: 4 * MB, batchBytesSent: 1024 });
    } else {
      // attempt 1 (survivor only): stream good.bin to 3 MB
      opts?.onProgress?.({ fileIndex: 0, filename: "good.bin", fileSize: 6 * MB, batchBytesSent: 3 * MB });
    }
  };
  h.out.sendFileBatchFailScript = (attempt, batch) =>
    attempt === 0 && batch.some((f) => f.filename === "bad.bin")
      ? new FileAccessError(bad.path, "bad.bin", "file not found")
      : undefined;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(bad, "/proj/bad.bin");
  m.stageFile(good, "/proj/good.bin");
  await driveToEnd(m, "ok");

  const ups = uploadDrafts(h);
  assert.ok(ups.length >= 2, "attempt 0 (multi-file) and attempt 1 (survivor) both raised drafts");
  assert.equal(ups[0]!.text, "📤 Sending 1 of 2 files\n[ ･･････････ ] 0.0 / 10.0 MB\nCurrent: bad.bin (4 MB)");
  assert.equal(ups.at(-1)!.text, "📤 Sending good.bin\n[ ￭￭￭￭￭･････ ] 3.0 / 6.0 MB", "survivor switches to the 2-line single-file card");
  assert.ok(!ups.some((d) => /of 1 files/.test(d.text ?? "")), "never renders 'of 1 files'");
});

test("reRaiseUploadDraft(): re-sends the latest progress inside the throttle window; no-op when no upload is active", async () => {
  const h = makeMirrorDeps({ streamEditMs: 1500 });
  const m = new Mirror(h.deps);
  const gate = gatedUpload(h);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  const n0 = uploadDrafts(h).length;
  assert.equal(n0, 1);

  // a plain control send (⚡️ Message queued) dismissed the draft — re-raise it NOW
  m.reRaiseUploadDraft();
  await tick();
  const n1 = uploadDrafts(h).length;
  assert.equal(n1, 2, "an immediate re-send inside the streamEditMs window");
  assert.equal(uploadDrafts(h)[1]!.text, uploadDrafts(h)[0]!.text, "the same progress blocks are re-raised");

  gate.release();
  await endP;
  await tick();
  const n2 = uploadDrafts(h).length;
  m.reRaiseUploadDraft(); // no upload active — no-op
  await tick();
  assert.equal(uploadDrafts(h).length, n2, "re-raise with no active upload is a no-op");
});

/**
 * Park the 📤 upload progress drafts only (the test decides when each
 * in-flight send resolves). Other sendDraft calls (the run's spinner) pass
 * through to the real FakeOut — parking those would deadlock the draft
 * pipeline (finalize awaits the spinner's inflight send before m1).
 */
function parkedDrafts(h: H): { text: string; resolve: () => void }[] {
  const parked: { text: string; resolve: () => void }[] = [];
  const real = h.out.sendDraft.bind(h.out);
  h.out.sendDraft = (chatId, draftId, blocks, canStop, keepOnStop) => {
    const text = blocksToPlainText(blocks);
    if (!text.includes("📤 Sending")) return real(chatId, draftId, blocks, canStop, keepOnStop);
    return new Promise<boolean>((resolve) => { parked.push({ text, resolve: () => resolve(true) }); });
  };
  return parked;
}

test("upload progress draft: single-flight — stacked ticks never send twice; latest state wins", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 }); // the throttle window is ALWAYS open
  const m = new Mirror(h.deps);
  const size = 100 * 1024;
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h);
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  const parked = parkedDrafts(h);
  // the run's spinner draft is parked too — filter for the 📤 progress drafts
  const ups = (): { text: string; resolve: () => void }[] => parked.filter((p) => p.text.includes("📤 Sending"));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();

  // the t=0 draft is the one in-flight send (sendFileBatch waits for it)
  assert.equal(ups().length, 1, "the t=0 draft is in flight");
  ups()[0]!.resolve();
  await tick();
  await tick();
  assert.ok(uploadOpts !== undefined, "sendFileBatch started once the t=0 draft resolved");

  // the first tick (window open) goes out — it is now the ONE in-flight send
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 4096 });
  await tick();
  assert.equal(ups().length, 2, "the first tick sends once");

  // 9 more rapid ticks while that send is in flight — they never stack
  for (let i = 2; i <= 10; i++)
    uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: i * 4096 });
  await tick();
  assert.equal(ups().length, 2, "the ticks never stack a second sendDraft on the in-flight one");

  // resolving drains the pending ticks exactly once — with the LATEST state
  ups()[1]!.resolve();
  await tick();
  assert.equal(ups().length, 3, "one coalesced follow-up send");
  assert.match(ups()[2]!.text, /40(\.0)? \/ 100(\.0)? KB/, "the follow-up carries the latest progress (40 KB of 100 KB)");
  ups()[2]!.resolve();
  await tick();

  gate.release();
  await endP;
  await tick();
  assert.equal(ups().length, 3, "no sends after deliverFiles settles");
});

test("upload progress draft: a sendDraft resolving after teardown must not re-arm the keepalive", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const gate = gatedUpload(h);
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  const parked = parkedDrafts(h);
  const ups = (): { text: string; resolve: () => void }[] => parked.filter((p) => p.text.includes("📤 Sending"));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(ups().length, 1, "the t=0 draft is in flight");
  ups()[0]!.resolve(); // the t=0 draft lands → sendFileBatch starts
  await tick();
  await tick();

  uploadOpts!.onProgress!({ fileIndex: 0, filename: "shot.png", fileSize: 16, batchBytesSent: 8 });
  await tick();
  assert.equal(ups().length, 2, "a progress draft is in flight when teardown starts");

  gate.release();
  await tick();
  await tick(); // sendFileBatch resolves; stopUploadDraft awaits the in-flight send
  ups()[1]!.resolve(); // …and it settles AFTER uploadActive went false
  await endP;
  await tick();
  assert.equal(h.timerCount(), 0, "the late-settling draft send re-armed no keepalive timer");
});

test("onDraftStopped mid-upload rotates the progress draft id too (the stopped id is dead server-side)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const gate = gatedUpload(h);
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();

  const ups0 = uploadDrafts(h);
  assert.equal(ups0.length, 1);
  const stoppedId = ups0[0]!.draftId!;
  m.onDraftStopped(stoppedId); // the user stopped the draft while the upload runs

  uploadOpts!.onProgress!({ fileIndex: 0, filename: "shot.png", fileSize: 16, batchBytesSent: 8 });
  await tick();
  const ups = uploadDrafts(h);
  assert.equal(ups.length, 2, "the upload continues with progress drafts");
  assert.notEqual(ups[1]!.draftId, stoppedId, "the next send uses a fresh draft id — the stopped one is filtered server-side");

  gate.release();
  await endP;
  await tick();
});

test("upload progress draft: per-attempt settle — a stale throttle timer never fires into the next batch or the retry backoff", async () => {
  // (a) between batches: the timer armed during batch 1 is cleared when the
  // batch settles — advancing past the window sends nothing extra
  const h = makeMirrorDeps({ streamEditMs: 1500 });
  const m = new Mirror(h.deps);
  const gates: { release: () => void }[] = [];
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
    const gate = new Promise<void>((r) => { gates.push({ release: r }); });
    await gate;
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  for (let i = 0; i < 12; i++) m.stageFile(file(`f${i}.png`, 16), `/proj/f${i}.png`);
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();

  // a partial tick during batch 1 arms the throttle timer
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "f0.png", fileSize: 16, batchBytesSent: 8 });
  await tick();
  assert.ok(h.timerCount() >= 1, "the throttle timer is armed inside the window");

  gates[0]!.release(); // batch 1 settles → the stale timer must be cleared
  await tick();
  await tick();
  assert.equal(uploadDrafts(h).length, 2, "batch 2 raised its t=0 draft; no throttled send from batch 1");
  h.advance(1500);
  await tick();
  assert.equal(uploadDrafts(h).length, 2, "the stale throttle timer fired nothing after the batch settled");

  gates[1]!.release();
  await endP;
  await tick();

  // (b) retry backoff: the timer armed before a transient failure must not
  // fire during the sleep (streamEditMs < RETRY_BACKOFF_MS[0])
  const h2 = makeMirrorDeps({ streamEditMs: 500 });
  const m2 = new Mirror(h2.deps);
  const size = 64 * 1024;
  let opts2: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  h2.out.onSendFileBatch = async (_chatId, _batch, opts) => {
    opts2 = opts;
    opts?.onProgress?.({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 64 });
  };
  h2.out.sendFileBatchFailScript = (attempt) =>
    attempt === 0 ? new TgError("sendDocument", 502, "bad gateway") : undefined;
  m2.onAgentStart();
  await tick();
  await driveTool(m2);
  m2.stageFile(file("big.bin", size), "/proj/big.bin");
  m2.onAssistantStart(textMsg(""));
  const endP2 = m2.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick(); // attempt 0: t=0 draft, progress tick, 502 → backoff sleep
  assert.equal(uploadDrafts(h2).length, 1, "only the t=0 draft of the failed attempt so far");
  h2.advance(600); // inside the 1000 ms backoff — past the 500 ms throttle window
  await tick();
  assert.equal(uploadDrafts(h2).length, 1, "the stale throttle timer fired nothing during the retry backoff");
  h2.advance(400); // the backoff elapses → attempt 1 re-raises its t=0 draft
  await tick();
  await tick();
  await endP2;
  await tick();
  assert.equal(uploadDrafts(h2).length, 2, "attempt 1 re-raised exactly one draft — no extras");
});

test("settle parks the pump: a pending tick never emits a trailing draft after the final batch commits", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const size = 100 * 1024;
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h);
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  const parked = parkedDrafts(h);
  const ups = (): { text: string; resolve: () => void }[] => parked.filter((p) => p.text.includes("📤 Sending"));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(ups().length, 1);
  ups()[0]!.resolve(); // the t=0 draft lands → sendFileBatch streams
  await tick();
  await tick();

  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 4096 });
  await tick();
  assert.equal(ups().length, 2, "a progress draft is in flight");
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 8192 });
  await tick(); // pending — queued behind the in-flight send

  gate.release(); // the FINAL batch commits while the draft send is still parked
  await tick();
  ups()[1]!.resolve(); // the in-flight send settles DURING settleUploadDraft's await
  await tick();
  assert.equal(ups().length, 2, "settle parked the pump — no trailing draft after the commit");

  await endP;
  await tick();
  assert.equal(ups().length, 2, "and none after deliverFiles finishes either");
});

test("settle parks the pump across a retry backoff: no draft send or timer survives into the sleep", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const size = 64 * 1024;
  // attempt 0: two progress ticks (one in flight, one pending), then 502
  h.out.onSendFileBatch = async (_chatId, _batch, opts) => {
    const attempt = h.out.sendFileBatchAttempts;
    if (attempt === 0) {
      opts?.onProgress?.({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 1024 });
      opts?.onProgress?.({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 2048 });
    }
  };
  h.out.sendFileBatchFailScript = (attempt) => (attempt === 0 ? new TgError("sendDocument", 502, "bad gateway") : undefined);
  const parked = parkedDrafts(h);
  const ups = (): { text: string; resolve: () => void }[] => parked.filter((p) => p.text.includes("📤 Sending"));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(ups().length, 1, "the t=0 draft is in flight");
  ups()[0]!.resolve(); // → attempt 0 starts: its hook fires both ticks, then 502
  await tick();
  await tick();
  assert.equal(ups().length, 2, "a progress draft is in flight when the 502 lands");

  ups()[1]!.resolve(); // settle is awaiting it — the pump must NOT drain into the backoff
  await tick();
  assert.equal(ups().length, 2, "settle parked the pump — nothing drains into the retry backoff");
  // the backoff sleep + the 4 s upload_document heartbeat are legitimate —
  // a leaked draft keepalive (17 s) or throttle timer would make it 3
  assert.ok(h.timerCount() <= 2, "no leaked draft keepalive/throttle timer — only sleep + upload heartbeat");

  h.advance(1000); // the backoff elapses → attempt 1
  await tick();
  await tick();
  assert.equal(ups().length, 3, "attempt 1 re-raises its t=0 draft — no extras");
  ups()[2]!.resolve(); // attempt 1's t=0 draft lands → sendFileBatch succeeds
  await tick();
  await endP;
  await tick();
});

test("upload progress draft: the ghost guard fires on the terminal done event even when batchBytesSent never reaches the preflight size (shrunk-file case, review #9)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 1500 });
  const m = new Mirror(h.deps);
  const size = 100 * 1024;
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h);
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(uploadDrafts(h).length, 1);

  // a partial tick arms the throttle timer
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size - 4096 });
  await tick();
  assert.ok(h.timerCount() >= 1, "the partial tick armed the throttle timer");

  // the file shrank mid-upload: the stream ends with done FAR below the
  // preflight size — the byte comparison alone would never fire the guard
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size - 40_000, batchBytesSent: size - 40_000, done: true });
  await tick();
  h.advance(2000); // well past the armed throttle window
  await tick();
  assert.equal(uploadDrafts(h).length, 1, "the done event fired the guard — armed timer cancelled, no trailing send");

  gate.release();
  await endP;
  await tick();
});

test("final-byte ghost guard clears the pending flag — an in-flight send drains to nothing", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const size = 100 * 1024;
  let uploadOpts: { onProgress?: (ev: UploadProgressEvent) => void } | undefined;
  const gate = gatedUpload(h);
  const origHook = h.out.onSendFileBatch;
  h.out.onSendFileBatch = async (chatId, batch, opts) => {
    uploadOpts = opts;
    await origHook?.(chatId, batch, opts);
  };
  const parked = parkedDrafts(h);
  const ups = (): { text: string; resolve: () => void }[] => parked.filter((p) => p.text.includes("📤 Sending"));
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("big.bin", size), "/proj/big.bin");
  m.onAssistantStart(textMsg(""));
  const endP = m.onAssistantEnd(textMsg("ok", { stopReason: "stop" }));
  await tick();
  await tick();
  assert.equal(ups().length, 1);
  ups()[0]!.resolve();
  await tick();
  await tick();

  // a partial tick goes in flight; another partial tick queues behind it…
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 4096 });
  await tick();
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: 8192 });
  await tick();
  assert.equal(ups().length, 2);
  // …then the FINAL byte arrives while that send is still in flight — the
  // guard must leave NOTHING scheduled behind it (pending included)
  uploadOpts!.onProgress!({ fileIndex: 0, filename: "big.bin", fileSize: size, batchBytesSent: size });
  await tick();
  ups()[1]!.resolve();
  await tick();
  assert.equal(ups().length, 2, "the pending flag was cleared — no trailing draft");

  gate.release();
  await endP;
  await tick();
  assert.equal(ups().length, 2);
});

// ── Always reply to m2 (fallback m1) — reply_parameters on every batch ──

test("replyToId: full clean turn → m3 replies to m2's last chunk id", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");
  const rich = richCalls(h);
  assert.equal(rich.length, 2, "m1 + m2");
  assert.equal(filesCalls(h)[0]!.opts?.replyToId, rich[1]!.messageId, "m3 replies to m2");
});

test("replyToId (Review Focus #4): multi-chunk m2 → the LAST chunk's id", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  // a 40 000-char answer splits into 3 rich chunks (RICH_CAP = 16 000)
  await driveConfirm(m, "x".repeat(40_000));
  const rich = richCalls(h);
  assert.equal(rich.length, 4, `m1 + 3 m2 chunks, got ${rich.length}`);
  assert.equal(filesCalls(h)[0]!.opts?.replyToId, rich[3]!.messageId, "m3 replies to the LAST m2 chunk");
});

test("replyToId (Review Focus #4): m2 400 → plain fallback chunks — replies to the last PLAIN chunk id", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  h.out.sendRichFailScript = (attempt) => (attempt >= 1 ? new TgError("sendRichMessage", 400, "bad blocks") : undefined);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "x".repeat(40_000));
  const calls = h.out.calls;
  const fileIdx = calls.findIndex((c) => c.kind === "sendFileBatch");
  assert.ok(fileIdx > 0);
  // the last persistent send before m3 is the plain fallback's LAST chunk
  let lastId: number | undefined;
  for (let i = 0; i < fileIdx; i++)
    if (calls[i]!.kind === "send" || calls[i]!.kind === "sendRich") lastId = calls[i]!.messageId;
  assert.equal(filesCalls(h)[0]!.opts?.replyToId, lastId, "m3 replies to the bottom-most answer chunk");
});

test("replyToId: tool-only full turn (empty m2) → replies to m1", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "");
  const rich = richCalls(h);
  assert.equal(rich.length, 1, "m1 only — no m2");
  assert.equal(filesCalls(h)[0]!.opts?.replyToId, rich[0]!.messageId, "m3 replies to m1");
});

test("replyToId: minimal turn with text → replies to the single minimal message", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0, level: "minimal" });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");
  const rich = richCalls(h);
  assert.equal(rich.length, 1);
  assert.equal(filesCalls(h)[0]!.opts?.replyToId, rich[0]!.messageId);
});

// Clean up the temp dir — 1 file per test run would accumulate ~150 MB otherwise.
after(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* already gone */ }
});
