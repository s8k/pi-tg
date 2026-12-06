// Single-draft stream (2026-09-03 flow revision): ONE richMessageDraft carries
// everything — the work log, the in-flight message text (tail), and the
// <tg-thinking> spinner. No slot draft, no second id, ever. A tool-carrying
// message's text commits to the log at message_end (the tail clears); the
// confirmed text stays as the answer under the final marker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Mirror, THINKING_WORDS, type MirrorMessage } from "../src/mirror.ts";
import { blocksLen, type TgBlock } from "../src/rich-blocks.ts";
import { RICH_CAP, DRAFT_TAIL_CAP } from "../src/markdown.ts";
import { makeMirrorDeps, tick } from "./mirror-helpers.ts";

type H = ReturnType<typeof makeMirrorDeps>;
type DraftCall = { draftId?: number; text?: string; blocks?: TgBlock[]; canStop?: boolean; keepOnStop?: boolean };

const draftCalls = (h: H): DraftCall[] =>
  h.out.calls.filter((c): c is (typeof h.out.calls)[number] & { kind: "sendDraft" } => c.kind === "sendDraft");
const draftIds = (h: H): number[] => [...new Set(draftCalls(h).map((c) => c.draftId).filter((d): d is number => d !== undefined))];
/** The whole run used exactly ONE draft id, in the run lane (1..999_999 — below the compact lane). */
const oneRunLaneId = (h: H, label?: string): void => {
  const ids = draftIds(h);
  assert.ok(ids.length === 1 && ids[0]! >= 1 && ids[0]! < 1_000_000, `${label ?? "one draft id"}: got ${JSON.stringify(ids)}`);
};
/** Text of the latest draft call (a run's drafts share one id per Mirror — no id filter needed). */
const latest = (h: H): string => {
  const calls = draftCalls(h);
  return calls[calls.length - 1]?.text ?? "";
};

const textMsg = (text: string, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  ...extra,
});

test("agent_start creates the single draft (a random id in the run lane) with can_stop + keep_on_stop and a thinking bottom line", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  const calls = draftCalls(h);
  assert.equal(calls.length, 1);
  assert.ok(calls[0] && Number.isInteger(calls[0].draftId) && calls[0].draftId! >= 1 && calls[0].draftId! < 1_000_000, `spawn id ${calls[0]?.draftId} is in 1..999_999 (the run lane, below the compact lane)`);
  assert.equal(calls[0]?.canStop, true);
  assert.equal(calls[0]?.keepOnStop, true);
  assert.match(calls[0]?.text ?? "", /^\w+…$/, "the draft is the thinking spinner alone");
});

test("the answer text streams into the SAME draft — no second draft is ever created", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("He"));
  m.onAssistantUpdate(textMsg("Hello"));
  await tick();
  oneRunLaneId(h, "one draft for the whole run");
  const content = latest(h);
  assert.ok(content.startsWith("Hello"), `text on top, got: ${JSON.stringify(content)}`);
  assert.match(content, /\n\w+…$/, "the spinner stays below the streaming text");
  assert.ok((draftCalls(h).at(-1)?.blocks ?? []).some((b) => b.type === "thinking"), "the last block is the thinking spinner");
});

test("the draft tail is capped at DRAFT_TAIL_CAP (8k), the persistent commit at RICH_CAP (16k) — mobile re-render cost (2026-10-08)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  // ~12k of plain text: above the 8k draft-tail cap, below the 16k persistent cap
  const big = "word ".repeat(2_400).trim(); // 11_996 chars
  assert.ok(big.length > DRAFT_TAIL_CAP && big.length <= RICH_CAP);
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg(big));
  await tick();
  const draft = draftCalls(h).at(-1)!;
  const dLen = blocksLen(draft.blocks ?? []);
  assert.ok(dLen <= DRAFT_TAIL_CAP, `draft tail within ${DRAFT_TAIL_CAP}, got ${dLen}`);
  assert.ok((draft.blocks ?? []).some((b) => b.type === "paragraph" && b.text === "⋯"), "truncation marker present");
  // the same text, committed persistently, fits ONE message (16k) — no chunking
  m.onAssistantEnd(textMsg(big, { stopReason: "stop" }));
  await tick();
  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  const answer = rich.find((c) => c.text === big);
  assert.ok(answer, "the full 12k text committed as a single persistent send");
  assert.ok(blocksLen(answer.blocks ?? []) <= RICH_CAP);
});

test("textless candidates never trigger a draft update", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] });
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "thinking", thinking: "hmm, let me think" }] });
  await tick();
  assert.equal(draftCalls(h).length, 1, "the spawn send only — no update for textless parts");
  oneRunLaneId(h);
});

test("draft shows tool calls COLLAPSED (details) — same form as the finalized send (2026-10-08 experiment reverted 2026-10-11)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  const toolMsg = {
    role: "assistant" as const,
    content: [
      { type: "thinking" as const, thinking: "reading the file" },
      { type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "src/app.ts" } },
    ],
  };
  m.onAssistantStart(toolMsg);
  await tick();
  // tool blocks enter the log at message_end (the commit) — the draft shows
  // them from then on, while the tool runs (state "…")
  await m.onAssistantEnd(toolMsg);
  await tick();
  const draft = draftCalls(h).at(-1)!;
  const db = draft.blocks ?? [];
  assert.ok(db.some((b) => b.type === "details"), "the live draft uses the collapsed details form");
  assert.ok(db.some((b) => b.type === "details" && b.blocks.some((p) => p.type === "pre" && p.text.includes("src/app.ts"))), "the args pre lives inside the details");
  // finalize: the persistent m1 carries the COLLAPSED details form
  m.onToolEnd("c1", false, { content: [{ type: "text", text: "ok" }] });
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Done."));
  m.onAssistantEnd(textMsg("Done.", { stopReason: "stop" }));
  await tick();
  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  assert.ok(rich.some((c) => (c.blocks ?? []).some((b) => b.type === "details")), "the finalized log message collapses the tool call");
});

test("a toolCall mid-stream does not wipe the tail — the text keeps showing until the commit", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "I need to see the file." },
      { type: "text", text: "Let me check the file." },
    ],
  });
  await tick();
  assert.ok(latest(h).includes("Let me check the file."), "the text streams into the draft");
  // the tool call arrives in the next chunk — the visible text must stay
  m.onAssistantUpdate({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "I need to see the file." },
      { type: "text", text: "Let me check the file." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } },
    ],
  });
  await tick();
  assert.ok(latest(h).includes("Let me check the file."), "no spinner flash when the toolCall chunk arrives");
  // message_end commits: the text becomes a log block (same place), the tail clears
  m.onAssistantEnd({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "I need to see the file." },
      { type: "text", text: "Let me check the file." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } },
    ],
    stopReason: "toolUse",
  });
  await tick();
  const log = latest(h);
  assert.equal((log.match(/Let me check the file\./g) ?? []).length, 1, "exactly once — committed, not duplicated");
  assert.ok(log.includes("⚙ read …"), log);
  assert.ok(log.includes("💭"), "why line from the thinking stream");
});

test("no flicker across a tool loop: committed text and streamed text are never wiped from the draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Let me check the file."));
  await tick();
  m.onAssistantUpdate({
    role: "assistant",
    content: [
      { type: "text", text: "Let me check the file." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    ],
  });
  m.onAssistantEnd({
    role: "assistant",
    content: [
      { type: "text", text: "Let me check the file." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    ],
    stopReason: "toolUse",
  });
  await tick();
  m.onToolEnd("c1", false, { content: [{ type: "text", text: "file body" }] });
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Fixed it."));
  await tick();

  const calls = draftCalls(h);
  oneRunLaneId(h, "one draft id for the whole loop");
  const all = calls.map((c) => c.text ?? "");
  const firstCommitted = all.findIndex((t) => t.includes("Let me check the file."));
  assert.ok(firstCommitted >= 0, "the text is visible from the first stream chunk");
  for (let i = firstCommitted; i < all.length; i++) {
    assert.ok(all[i]!.includes("Let me check the file."), `committed text stays visible (send ${i}): ${JSON.stringify(all[i])}`);
    assert.ok(all[i]!.includes("…"), `spinner present while working (send ${i})`);
  }
  const firstFixed = all.findIndex((t) => t.includes("Fixed it."));
  assert.ok(firstFixed > firstCommitted, "the next message's text streams in");
  for (let i = firstFixed; i < all.length; i++) {
    assert.ok(all[i]!.includes("Fixed it."), `new tail stays visible (send ${i})`);
  }
});

test("re-candidate: the next message streams into the SAME draft; tool stamps update the log", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }] });
  m.onAssistantEnd({
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
    stopReason: "toolUse",
  });
  await tick();
  oneRunLaneId(h, "a textless tool message adds nothing");
  m.onToolEnd("c1", false, { content: [{ type: "text", text: "file body" }] });
  await tick();
  assert.ok(latest(h).includes("⚙ read ✔"), latest(h));
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Fixed it."));
  await tick();
  oneRunLaneId(h, "still one draft — the next message reuses it");
  assert.ok(latest(h).includes("Fixed it."), "the new message's text streams into the same draft");
});

test("confirm (stop, no tools): no further draft updates after (one-way switch)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("The answer is 42."));
  m.onAssistantEnd(textMsg("The answer is 42.", { stopReason: "stop" }));
  await tick();
  const before = draftCalls(h).length;
  // a late event must not touch the draft
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("late"));
  m.onToolEnd("cX", false, {});
  m.onAgentEnd([]);
  await tick();
  assert.equal(draftCalls(h).length, before);
});

test("a 'length' stop WITH a tool call does NOT confirm — the run continues in the same draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({
    role: "assistant",
    content: [{ type: "text", text: "Trying." }, { type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls" } }],
  });
  m.onAssistantEnd({
    role: "assistant",
    content: [{ type: "text", text: "Trying." }, { type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls" } }],
    stopReason: "length",
  });
  await tick();
  // not finalized: the failed tool stamps in and the next candidate streams on
  m.onToolEnd("c2", true, { content: [{ type: "text", text: "not executed: output token limit" }] });
  await tick();
  const log = latest(h);
  assert.ok(log.includes("⚙ bash ✖"), log);
  assert.ok(log.includes("not executed: output token limit"), log);
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Retry."));
  await tick();
  oneRunLaneId(h, "still the single draft");
  assert.ok(latest(h).includes("Retry."), "the new candidate streams into it");
});

test("spinner-only run: the single draft never gains text", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "thinking", thinking: "…" }] });
  m.onAssistantEnd({ role: "assistant", content: [{ type: "thinking", thinking: "…" }], stopReason: "stop" });
  await tick();
  oneRunLaneId(h);
});

test("muted: no draft calls of any kind", async () => {
  const h = makeMirrorDeps({ level: "mute" });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("secret"));
  m.onAgentEnd([]);
  await tick();
  assert.equal(h.out.calls.length, 0, JSON.stringify(h.out.calls));
});

test("shared throttle: a fast second update is coalesced and drained at streamEditMs", async () => {
  const h = makeMirrorDeps({ streamEditMs: 1000 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick(); // let the spawn pump settle (it owns the throttle window)
  h.out.calls.length = 0;
  m.onAssistantStart(textMsg("")); // forceNext: the first send of a message breaks the window
  m.onAssistantUpdate(textMsg("A")); // out now
  m.onAssistantUpdate(textMsg("AB")); // gated by the streamEditMs window
  await tick();
  assert.ok(latest(h).includes("A"), `latest shows "A", got: ${JSON.stringify(latest(h))}`);
  assert.ok(!latest(h).includes("AB"), "the fast second update is still queued");
  h.advance(1000);
  await tick();
  assert.ok(latest(h).includes("AB"), "the coalesced update drains at the window edge");
});

test("heartbeat re-sends the live draft", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0, draftHeartbeatMs: 17000 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("Hi"));
  await tick();
  h.out.calls.length = 0;
  h.advance(17000);
  await tick();
  assert.equal(draftCalls(h).length, 1, "exactly one refresh");
  assert.ok(Number.isInteger(draftCalls(h)[0]?.draftId) && (draftCalls(h)[0]?.draftId ?? 0) >= 1 && (draftCalls(h)[0]?.draftId ?? 0) < 1_000_000, "the refresh stays in the run lane");
  assert.ok(draftCalls(h)[0]?.text?.includes("Hi"), "the refresh carries the current content");
});

test("tool end ✖: error text visible in a <pre>, HTML-escaped and capped at 400 chars", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate({
    role: "assistant",
    content: [{ type: "text", text: "x" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "boom" } }],
  });
  m.onAssistantEnd({
    role: "assistant",
    content: [{ type: "text", text: "x" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "boom" } }],
    stopReason: "toolUse",
  });
  await tick();
  const errText = "a <b> error ".repeat(40); // 480 chars
  m.onToolEnd("c1", true, errText);
  await tick();
  const call = draftCalls(h)[draftCalls(h).length - 1]!;
  const log = call.text ?? "";
  assert.ok(log.includes("⚙ bash ✖"), log);
  const pre = (call.blocks ?? []).find((b) => b.type === "pre" && b.text.includes("a <b> error"));
  assert.ok(pre, log);
  assert.ok(pre.type === "pre" && pre.text.includes("a <b> error"), "the pre block carries the raw error text (no HTML tier to escape for)");
  assert.ok(pre.type === "pre" && pre.text.length <= 401, `errorText capped, got ${pre.type === "pre" ? pre.text.length : "?"}`);
  assert.ok(pre.type === "pre" && pre.text.endsWith("…"), "cap marked with an ellipsis");
});

test("a drain firing early (window extended after arming) does not kill the pipeline", async (t) => {
  // Real-clock scenario the fake clock usually masks: the spawn pump arms the
  // drain at the OLD window edge, then a forced send (the next message start)
  // extends the window. The old drain now fires while the window is still
  // closed — its pump body completes synchronously (gate → re-arm → return).
  // If that path leaves the inflight flag stuck (settled promise), every
  // later pump is a no-op and the draft pipeline dies until the run ends.
  const h = makeMirrorDeps({ streamEditMs: 1000 });
  const m = new Mirror(h.deps);
  const draftCalls = () => h.out.calls.filter((c) => c.kind === "sendDraft");

  m.onAgentStart();
  await tick(); // spawn @0: window → 1000, drain armed @1000
  assert.equal(draftCalls().length, 1);

  h.advance(40);
  m.onAssistantStart({ role: "assistant", content: [] }); // forceNext
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "text", text: "mid" }] });
  await tick(); // forced send @40: window → 1040 (old drain now "early")
  const p = m.onAssistantEnd({
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  });
  await tick(); // commit @40
  m.onToolEnd("c1", true, { content: [{ type: "text", text: "boom" }] });
  await tick(); // stamp @40

  h.advance(960); // now = 1000: the old drain fires early (window is 1040)
  await tick();
  assert.equal(draftCalls().length, 2, "the stamped update waits for the re-armed window");
  h.advance(40); // now = 1040: the re-armed drain fires → the stamped update goes out
  await tick();
  assert.equal(draftCalls().length, 3, "the pipeline survived the early drain");
  assert.ok(String(draftCalls()[2]!.text).includes("boom"), "the stamped content was delivered");
  p.catch((e) => {
    throw e;
  });
});

// ── mid-run chat learning (post-reload gap) ────────────────────────────────
// A fresh generation (after /reload or restart) may start a run BEFORE the
// owner chat is learned (the owner types in the terminal; the chat arrives
// later with some owner update). The draft must then spawn LATE (when the
// chat becomes known) instead of the run going silent on Telegram.

test("run started without a learned chat: the draft spawns when onChatLearned fires mid-run, and the run finalizes normally", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  let chat: number | undefined; // not learned yet (fresh generation)
  h.deps.getChatId = () => chat;
  const m = new Mirror(h.deps);
  m.onAgentStart();
  await tick();
  assert.equal(draftCalls(h).length, 0, "no draft — the chat is unknown");
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("working on it"));
  await tick();
  assert.equal(draftCalls(h).length, 0, "still no draft while unlearned");

  chat = 7; // an owner update just taught the chat (index.ts learn path)
  m.onChatLearned();
  await tick();
  assert.equal(draftCalls(h).length, 1, "the draft spawned late");
  assert.ok(Number.isInteger(draftCalls(h)[0]?.draftId) && (draftCalls(h)[0]?.draftId ?? 0) >= 1 && (draftCalls(h)[0]?.draftId ?? 0) < 1_000_000, "the late spawn is in the run lane");
  assert.match(draftCalls(h)[0]?.text ?? "", /working on it/);

  await m.onAssistantEnd(textMsg("working on it", { stopReason: "stop" }));
  await tick();
  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  assert.equal(rich.length, 2, "m1 + m2 still go out on the clean end");
});

test("onChatLearned is a no-op: no run in progress / a draft is already live", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  let chat: number | undefined;
  h.deps.getChatId = () => chat;
  const m = new Mirror(h.deps);
  m.onChatLearned(); // no run ever started
  chat = 7;
  m.onChatLearned(); // still no run in progress
  await tick();
  assert.equal(draftCalls(h).length, 0);

  m.onAgentStart(); // chat known now — the draft spawns normally
  await tick();
  assert.equal(draftCalls(h).length, 1);
  m.onChatLearned(); // a live draft exists — no second draft
  await tick();
  oneRunLaneId(h);
});

test("the run draft id is STABLE across runs (always 1) — clients follow one draft per chat", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  // run 1
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("one"));
  m.onAssistantEnd(textMsg("one", { stopReason: "stop" }));
  m.onAgentEnd([]);
  await tick();
  // run 2 — same Mirror instance (same generation): the draft id must not advance
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("two"));
  await tick();
  const ids = h.out.calls.filter((c) => c.kind === "sendDraft").map((c) => c.draftId);
  assert.ok(
    ids.length === 4 && ids.every((id) => id === ids[0]! && id >= 1 && id < 1_000_000),
    `every run streams into the SAME stable id (${ids.join(",")}) — stable across runs, never per-run`,
  );
});

// ── dialog pause (2026-09-27): a mirrored dialog finalizes the live draft as a
// persistent segment BEFORE the dialog message lands, so the dialog + its
// stamped answer sit after the segment and the post-answer continuation
// streams in a fresh draft BELOW the dialog (live-verified on PC + Android).
test("pauseForDialog: working draft → persistent segment; log segmented; next content re-spawns a fresh draft with only the new content", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  // pre-dialog work: a tool-carrying message commits text to the log
  m.onAssistantStart({ role: "assistant", content: [] });
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "text", text: "pre-dialog work" }] });
  await m.onAssistantEnd({
    role: "assistant",
    content: [
      { type: "text", text: "pre-dialog work" },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
    ],
  });
  await tick();
  const before = h.out.calls.length;
  const draftsBefore = draftCalls(h).length;

  await m.pauseForDialog();

  const seg = h.out.calls.slice(before).filter((c) => c.kind === "sendRich");
  assert.equal(seg.length, 1, "the segment is one persistent rich message");
  assert.ok((seg[0]?.text ?? "").includes("pre-dialog work"), "the segment carries the pre-dialog log");
  assert.ok(!(seg[0]?.text ?? "").includes("Completed ✔️"), "the segment has no run-end marker");
  assert.ok((seg[0]?.text ?? "").includes("⏸️ Paused — answer the dialog below"), "the segment ends with the paused status line");
  assert.ok(seg[0]?.opts?.disableNotification, "the segment is silent (the dialog is the notification)");

  // the answer arrives — the agent continues: the next content event re-spawns
  // the draft with ONLY the post-dialog content
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("post-dialog"));
  await tick();
  const after = draftCalls(h).slice(draftsBefore);
  assert.ok(after.length > 0, "a fresh draft is re-spawned after the dialog");
  assert.equal(after[after.length - 1]?.draftId, draftCalls(h)[0]?.draftId, "same stable draft id (no stop — the id only rotates on a stop)");
  const cont = after[after.length - 1]?.text ?? "";
  assert.ok(cont.includes("post-dialog"), "the continuation streams");
  assert.ok(!cont.includes("pre-dialog work"), "the pre-dialog content was segmented out (no duplication)");
});

test("pauseForDialog: no-op without a live working draft (no run / error end)", async () => {
  // no run at all
  {
    const h = makeMirrorDeps({ streamEditMs: 0 });
    const m = new Mirror(h.deps);
    await m.pauseForDialog();
    assert.equal(h.out.calls.length, 0);
  }
  // error end: the draft is live but carries retry-carryover semantics — never
  // segmented; the dialog WAITS for the run to settle (the error message
  // lands first) and only then proceeds
  {
    const h = makeMirrorDeps({ streamEditMs: 0 });
    const m = new Mirror(h.deps);
    m.onAgentStart();
    m.onAssistantStart(textMsg(""));
    m.onAssistantUpdate(textMsg("partial"));
    await m.onAssistantEnd(textMsg("partial", { stopReason: "error", errorMessage: "boom" }));
    await tick();
    const before = h.out.calls.length;
    const pauseP = m.pauseForDialog();
    await tick();
    assert.equal(h.out.calls.length, before, "no segment for an error-end draft");
    void m.onAgentSettled(); // settles the error end → releases the wait
    await pauseP;
  }
});

test("pauseForDialog: an ended run — waits until the FINAL message of the finalize split is delivered (the dialog must land AFTER it)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("the final answer"));
  // Gate the persistent sends: each sendRich parks until explicitly released
  const releases: Array<() => void> = [];
  const realSendRich = h.out.sendRich;
  h.out.sendRich = async (chatId: number, blocks: TgBlock[], opts?: { disableNotification?: boolean }) => {
    await new Promise<void>((r) => { releases.push(r); });
    return realSendRich(chatId, blocks, opts);
  };
  const waitReleases = async (n: number): Promise<void> => {
    for (;;) {
      if (releases.length >= n) return;
      await new Promise((r) => setImmediate(r));
    }
  };
  void m.onAssistantEnd(textMsg("the final answer", { stopReason: "stop" })); // clean confirm → finalize starts (m1 work log → m2 final answer)
  await waitReleases(1); // m1 is parked in the gate

  const pauseP = m.pauseForDialog();
  let resolved = false;
  void pauseP.then(() => {
    resolved = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(resolved, false, "must not resolve while the finalized message is still in flight");
  releases[0]?.(); // m1 delivered → m2 (the final answer) starts
  await waitReleases(2);
  await new Promise((r) => setImmediate(r));
  assert.equal(resolved, false, "must not resolve until the FINAL answer (m2) is delivered too");
  releases[1]?.(); // m2 delivered → settlement → the dialog may proceed
  await pauseP;
  const rich = h.out.calls.filter((c) => c.kind === "sendRich");
  assert.equal(rich.length, 2, "m1 + m2 delivered");
  assert.ok(rich[1]?.text?.includes("the final answer"), "m2 is the final answer");
});

test("pauseForDialog: an error-end run — waits for the settled finalization (the error message lands BEFORE the dialog)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("partial"));
  await m.onAssistantEnd(textMsg("partial", { stopReason: "error", errorMessage: "boom" }));
  await tick();
  await m.onAgentEnd([]); // error end: no finalize yet (the stream may continue)
  const before = h.out.calls.length;
  const pauseP = m.pauseForDialog();
  await tick();
  assert.equal(h.out.calls.length, before, "no error persistence before settlement");
  void m.onAgentSettled(); // settles the error end → persists + releases the wait
  await pauseP;
  assert.ok(h.out.calls.length > before, "the error message was persisted before the dialog could land");
});

test("post-dialog: the fresh draft re-appears (spinner) at the next assistant MESSAGE START — before any visible text (thinking-only output)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("pre"));
  await tick();
  await m.pauseForDialog();
  const n = draftCalls(h).length;

  // the model starts responding — thinking-only so far (no visible text, no
  // usage change): the draft must still come back with the spinner
  m.onAssistantStart(textMsg(""));
  await tick();
  const fresh = draftCalls(h).slice(n);
  assert.ok(fresh.length > 0, "the draft re-appears at message start (not at the first visible text)");
  assert.ok((fresh[fresh.length - 1]?.blocks ?? []).some((b) => b.type === "thinking"), "it carries the spinner");

  // a thinking-only update must not be needed to bring it back
  m.onAssistantUpdate({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] });
  await tick();
  assert.equal(draftCalls(h).slice(n).length, fresh.length, "the thinking-only update adds no duplicate re-spawn");
});

test("pauseForDialog waits for an in-flight draft send — the segment must land AFTER it (a late draft would revive the old draft above the dialog)", async () => {
  const h = makeMirrorDeps({ streamEditMs: 0 });
  const m = new Mirror(h.deps);
  m.onAgentStart();
  m.onAssistantStart(textMsg(""));
  m.onAssistantUpdate(textMsg("pre"));
  await tick();
  // make the NEXT draft send slow (gated)
  let rel: () => void = () => {};
  const realSendDraft = h.out.sendDraft;
  h.out.sendDraft = async (chatId: number, draftId: number, blocks: TgBlock[], canStop?: boolean, keepOnStop?: boolean) => {
    await new Promise<void>((r) => {
      rel = r;
    });
    return realSendDraft(chatId, draftId, blocks, canStop, keepOnStop);
  };
  // trigger an update → the draft send goes in flight (the gate arms)
  m.onAssistantUpdate(textMsg("pre2"));
  await new Promise((r) => setImmediate(r)); // let the pump enter the slow send
  const pauseP = m.pauseForDialog(); // must NOT pass the segment before the in-flight draft settles
  rel(); // the in-flight draft send completes
  await pauseP;
  const calls = h.out.calls;
  const segIdx = calls.findIndex((c) => c.kind === "sendRich");
  let lastDraftIdx = -1;
  calls.forEach((c, i) => {
    if (c.kind === "sendDraft") lastDraftIdx = i;
  });
  assert.notEqual(segIdx, -1, "the segment was sent");
  assert.ok(segIdx > lastDraftIdx, `the segment landed after the in-flight draft (seg=${segIdx}, lastDraft=${lastDraftIdx})`);
});

test("THINKING_WORDS: unique single-word verbs with misleading tool/network labels removed", () => {
  assert.equal(THINKING_WORDS.length, 65);
  assert.equal(new Set(THINKING_WORDS).size, THINKING_WORDS.length, "no duplicate words");
  for (const w of THINKING_WORDS) {
    assert.match(w, /^[A-Z][a-z]+$/, `single capitalized word required for spinner regex: ${w}`);
  }
  for (const banned of ["Translating", "Connecting", "Bridging", "Tracing", "Navigating", "Exploring", "Gathering", "Unraveling", "Aligning"]) {
    assert.ok(!THINKING_WORDS.includes(banned), `removed confusing word: ${banned}`);
  }
});
