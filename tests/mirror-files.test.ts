// Outbound file staging in the Mirror: staged files (via stageFile — the
// pi_tg_send_file tool) reach the user as Telegram DOCUMENTS as message 3
// (m3) at the clean end; m1 carries the skipped-file warnings; stop/error
// ends drop everything staged; mid-run segments (dialog pause / queued-message
// move) and provider auto-retry carryover preserve the staged set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Mirror, type MirrorMessage } from "../src/mirror.ts";
import { TgError } from "../src/telegram-client.ts";
import type { OutFile } from "../src/files.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";
import type { FakeOutCall } from "./fake-pi.ts";

type H = ReturnType<typeof makeMirrorDeps>;

const file = (name: string, size = 16): OutFile => ({
  bytes: new Uint8Array(size).fill(0x61),
  filename: name,
});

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
const filesCalls = (h: H): FakeOutCall[] => h.out.calls.filter((c) => c.kind === "sendFiles");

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

test("400 on sendFiles: m1 + m2 remain delivered, m3 is not retried, and a plain ⚠️ is sent", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  const err = new TgError("sendDocument", 400, "bad request");
  h.out.sendFilesFailScript = () => err;
  m.onAgentStart();
  await tick();
  await driveTool(m);
  m.stageFile(file("shot.png"), "/proj/shot.png");
  await driveConfirm(m, "The answer is 42.");

  const rich = richCalls(h);
  assert.equal(rich.length, 2, "m1 + m2 remain delivered");
  assert.equal(h.out.sendFilesAttempts, 1, "sendFiles does not retry on 400");
  const warns = h.out.calls.filter((c) => c.kind === "send");
  assert.equal(warns.length, 1, "exactly one plain warning send");
  assert.match(warns[0]!.text!, /⚠️ File attachment rejected by Telegram: bad request/);
  assert.equal(warns[0]?.opts?.parseMode, null, "the warning is sent with no HTML parse mode");
});
