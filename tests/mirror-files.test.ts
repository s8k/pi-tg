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
import type { OutFile } from "../src/files.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";
import type { FakeOutCall } from "./fake-pi.ts";
import type { TgBlock } from "../src/rich-blocks.ts";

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

test("moveDraftToBottom mid-run: staged files survive and send at the final finalize", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await m.moveDraftToBottom();
  await tick();
  await driveConfirm(m, "The answer is 42.");

  const files = filesCalls(h);
  assert.equal(files.length, 1, "the file survived the move and delivered at finalize");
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
// Clean up the temp dir — 1 file per test run would accumulate ~150 MB otherwise.
after(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* already gone */ }
});
