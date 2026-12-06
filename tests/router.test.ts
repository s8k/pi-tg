import { test } from "node:test";
import assert from "node:assert/strict";
import { route, CB } from "../src/router.ts";
import type { TgAction } from "../src/router.ts";
import type { TgUpdate } from "../src/telegram-client.ts";

const chat = { id: 7, type: "private" };
const from = (id: number, bot = false) => ({ id, is_bot: bot });
const msgUpdate = (updateId: number, id: number, text: string, bot = false): TgUpdate => ({
  update_id: updateId,
  message: { message_id: 1, date: 1, chat, from: from(id, bot), text },
});
const cbUpdate = (updateId: number, id: number, data: string): TgUpdate => ({
  update_id: updateId,
  callback_query: { id: "cb" + updateId, from: from(id), message: { message_id: 1, date: 1, chat }, data },
});

test("ignore: no message, non-text, bot messages", () => {
  assert.deepEqual(route({ update_id: 1 }, 5), { kind: "ignore" });
  assert.deepEqual(route({ update_id: 2, edited_message: { message_id: 9, date: 1, chat, from: from(5), text: "x" } }, 5), { kind: "ignore" });
  assert.deepEqual(route(msgUpdate(3, 5, "hello", true), 5), { kind: "ignore" });
});

test("unpaired: /start → pair, anything else → notAuthorized", () => {
  assert.deepEqual(route(msgUpdate(1, 42, "/start"), undefined), { kind: "pair", chatId: 7, fromId: 42 });
  assert.deepEqual(route(msgUpdate(2, 42, "/start@MyBot"), undefined), { kind: "pair", chatId: 7, fromId: 42 });
  assert.deepEqual(route(msgUpdate(3, 42, "hi"), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
  assert.deepEqual(route(msgUpdate(4, 42, "/new"), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
  assert.deepEqual(route(msgUpdate(5, 42, "/mute"), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
});

test("paired: non-owner rejected; owner commands map", () => {
  assert.deepEqual(route(msgUpdate(1, 99, "/status"), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  const owner = 5;
  assert.deepEqual(route(msgUpdate(1, owner, "/start"), owner), { kind: "start", chatId: 7 });
  assert.deepEqual(route(msgUpdate(2, owner, "/help"), owner), { kind: "help", chatId: 7 });
  assert.deepEqual(route(msgUpdate(3, owner, "/new"), owner), { kind: "new", chatId: 7 });
  assert.deepEqual(route(msgUpdate(4, owner, "/sessions"), owner), { kind: "sessions", chatId: 7 });
  assert.deepEqual(route(msgUpdate(5, owner, "/models"), owner), { kind: "modelList", chatId: 7 });
  assert.deepEqual(route(msgUpdate(6, owner, "/thinking"), owner), { kind: "thinkingList", chatId: 7 });
  assert.deepEqual(route(msgUpdate(7, owner, "/status"), owner), { kind: "status", chatId: 7 });
  assert.deepEqual(route(msgUpdate(8, owner, "/stop"), owner), { kind: "stop", chatId: 7 });
  assert.deepEqual(route(msgUpdate(9, owner, "/stop@MyBot"), owner), { kind: "stop", chatId: 7 });
  assert.deepEqual(route(msgUpdate(10, owner, "/compact"), owner), { kind: "compact", chatId: 7 });
  assert.deepEqual(route(msgUpdate(11, owner, "/name My Project"), owner), { kind: "nameSet", chatId: 7, name: "My Project" });
  assert.deepEqual(route(msgUpdate(12, owner, "/kill"), owner), { kind: "killAsk", chatId: 7 });
  assert.deepEqual(route(msgUpdate(15, owner, "/level_mute"), owner), { kind: "level_mute", chatId: 7 });
  assert.deepEqual(route(msgUpdate(16, owner, "/level_minimal"), owner), { kind: "level_minimal", chatId: 7 });
  assert.deepEqual(route(msgUpdate(19, owner, "/level_full"), owner), { kind: "level_full", chatId: 7 });
  assert.deepEqual(route(msgUpdate(20, owner, "/mute"), owner), { kind: "unknown", chatId: 7, text: "/mute" });
  assert.deepEqual(route(msgUpdate(21, owner, "/unmute"), owner), { kind: "unknown", chatId: 7, text: "/unmute" });
  assert.deepEqual(route(msgUpdate(17, owner, "/reload"), owner), { kind: "reload", chatId: 7 });
  assert.deepEqual(route(msgUpdate(18, owner, "/reload@MyBot"), owner), { kind: "reload", chatId: 7 });
  assert.deepEqual(route(msgUpdate(13, owner, "/bogus"), owner), { kind: "unknown", chatId: 7, text: "/bogus" });
  assert.deepEqual(route(msgUpdate(14, owner, "just some prompt text"), owner), { kind: "prompt", chatId: 7, text: "just some prompt text" });
});

test("callbacks: owner only, vocabulary maps, stale → ignore", () => {
  const owner = 5;
  assert.deepEqual(route(cbUpdate(1, 99, "stop"), owner), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  assert.deepEqual(route(cbUpdate(1, owner, CB.STOP), owner), { kind: "stop", chatId: 7 });
  assert.deepEqual(route(cbUpdate(2, owner, CB.session(3)), owner), { kind: "sessionActivate", chatId: 7, index: 3 });
  assert.deepEqual(route(cbUpdate(3, owner, "so:2"), owner), { kind: "ignore" }); // the dead switchOk button: stale → ignore
  assert.deepEqual(route(cbUpdate(4, owner, CB.model(0)), owner), { kind: "modelSet", chatId: 7, index: 0 });
  assert.deepEqual(route(cbUpdate(5, owner, CB.thinking(1)), owner), { kind: "thinkingSet", chatId: 7, index: 1 });
  assert.deepEqual(route(cbUpdate(6, owner, CB.kill(true)), owner), { kind: "kill", chatId: 7, yes: true });
  assert.deepEqual(route(cbUpdate(7, owner, CB.kill(false)), owner), { kind: "kill", chatId: 7, yes: false });
  assert.deepEqual(route(cbUpdate(8, owner, CB.clear(true)), owner), { kind: "clear", chatId: 7, doIt: true });
  assert.deepEqual(route(cbUpdate(9, owner, CB.clear(false)), owner), { kind: "clear", chatId: 7, doIt: false });
  // one-shot confirmation nonces (clear/kill questions are stamped + disabled per nonce)
  assert.equal(CB.kill(true, "k7"), "k:1:k7");
  assert.equal(CB.clear(false, "c9"), "c:0:c9");
  assert.deepEqual(route(cbUpdate(12, owner, "k:1:k7"), owner), { kind: "kill", chatId: 7, yes: true, nonce: "k7" });
  assert.deepEqual(route(cbUpdate(13, owner, "k:0:k7"), owner), { kind: "kill", chatId: 7, yes: false, nonce: "k7" });
  assert.deepEqual(route(cbUpdate(14, owner, "c:0:c9"), owner), { kind: "clear", chatId: 7, doIt: false, nonce: "c9" });
  assert.deepEqual(route(cbUpdate(15, owner, "c:1:c9"), owner), { kind: "clear", chatId: 7, doIt: true, nonce: "c9" });
  assert.deepEqual(route(cbUpdate(16, owner, "c:1:"), owner), { kind: "ignore" }); // empty nonce
  assert.deepEqual(route(cbUpdate(17, owner, "k:2:k7"), owner), { kind: "ignore" }); // bad yes/no
  assert.deepEqual(route(cbUpdate(10, owner, "garbage"), owner), { kind: "ignore" });
  assert.deepEqual(route(cbUpdate(11, owner, "s:999999"), owner), { kind: "sessionActivate", chatId: 7, index: 999999 });
});

test("stopped_message_generation → stop (the draft's native Stop button)", () => {
  // Spike 2026-08-31 (live Bot API 10.3 payload): draft_id is a STRING, and
  // the update carries a full chat object.
  const live = {
    update_id: 920563834,
    stopped_message_generation: {
      chat: { id: 55, first_name: "Ya", username: "x", type: "private" },
      draft_id: "6",
    },
  };
  // The stopped draft's id is carried through (the mirror arms its
  // can_stop=false reset packet for it).
  assert.deepEqual(route(live, 42), { kind: "stop", chatId: 55, draftId: 6 });
  // ownerId is irrelevant: the draft's Stop button only ever comes from the
  // user it was shown to (we only send drafts in the owner's private chat).
  assert.deepEqual(route(live, undefined), { kind: "stop", chatId: 55, draftId: 6 });
});

test("dialog callbacks: da:<id>:<idx> → dialogAnswer, dc:<id> → dialogCancel, owner-gated, malformed → ignore", () => {
  assert.deepEqual(route(cbUpdate(1, 5, "da:3:1"), 5), { kind: "dialogAnswer", chatId: 7, dialogId: 3, index: 1 });
  assert.deepEqual(route(cbUpdate(2, 5, "dc:3"), 5), { kind: "dialogCancel", chatId: 7, dialogId: 3 });
  assert.equal(route(cbUpdate(3, 9, "da:3:1"), 5).kind, "notAuthorized"); // non-owner
  assert.equal(route(cbUpdate(4, 5, "da:x:1"), 5).kind, "ignore"); // malformed dialogId
  assert.equal(route(cbUpdate(5, 5, "da:3:x"), 5).kind, "ignore"); // malformed index
  assert.equal(route(cbUpdate(6, 5, "da:3"), 5).kind, "ignore"); // missing index
  assert.equal(route(cbUpdate(7, 5, "dc:0"), 5).kind, "ignore"); // dialogId must be > 0
  assert.equal(route(cbUpdate(8, 5, "da:0:1"), 5).kind, "ignore");
});

test("reply to a dialog message → dialogText (even command-looking); reply elsewhere / no mapper → prompt", () => {
  const replyUpdate = (updateId: number, id: number, text: string, replyTo: number): TgUpdate => ({
    update_id: updateId,
    message: { message_id: 1, date: 1, chat, from: from(id), text, reply_to_message: { message_id: replyTo } },
  });
  const isDialog = (mid: number) => mid === 100;
  assert.deepEqual(route(replyUpdate(1, 5, "hello", 100), 5, { isDialogMessage: isDialog }), { kind: "dialogText", chatId: 7, replyToMessageId: 100, text: "hello" });
  assert.deepEqual(route(replyUpdate(2, 5, "/stop", 100), 5, { isDialogMessage: isDialog }), { kind: "dialogText", chatId: 7, replyToMessageId: 100, text: "/stop" });
  assert.deepEqual(route(replyUpdate(3, 5, "hello", 101), 5, { isDialogMessage: isDialog }), { kind: "prompt", chatId: 7, text: "hello" });
  assert.deepEqual(route(replyUpdate(4, 5, "hello", 100), 5), { kind: "prompt", chatId: 7, text: "hello" }); // no mapper → prompt
  assert.equal(route(replyUpdate(5, 9, "hello", 100), 5, { isDialogMessage: isDialog }).kind, "notAuthorized"); // non-owner
});

test("plain message with an active text-answer dialog → dialogPlain (no reply-to needed)", () => {
  const plainAnswer = (t: string) => (t.trim() === "17" || t.trim() === "Mr. Bean" ? 9 : undefined);
  assert.deepEqual(route(msgUpdate(1, 5, "17"), 5, { plainAnswer }), { kind: "dialogPlain", chatId: 7, dialogId: 9, text: "17" });
  assert.deepEqual(route(msgUpdate(2, 5, "Mr. Bean"), 5, { plainAnswer }), { kind: "dialogPlain", chatId: 7, dialogId: 9, text: "Mr. Bean" });
  assert.equal(route(msgUpdate(3, 5, "17"), 5).kind, "prompt", "no mapper → prompt");
  assert.equal(route(msgUpdate(4, 5, "5"), 5, { plainAnswer }).kind, "prompt", "mapper says no match → prompt");
  assert.equal(route(msgUpdate(5, 5, "17"), 9, { plainAnswer }).kind, "notAuthorized"); // non-owner never answers dialogs
});

// R9 (live 2026-10-08): a forwarded rich message carries `rich_message`
// blocks and NO `text` field — the router used to silently ignore it.
// Now the blocks are projected to plain text and routed like a text message.
const richUpdate = (updateId: number, id: number, blocks: unknown[], bot = false): TgUpdate =>
  ({
    update_id: updateId,
    message: { message_id: 1, date: 1, chat, from: from(id, bot), rich_message: { blocks } },
  }) as TgUpdate;

test("R9: rich_message without text is projected to plain text and routed as text", () => {
  const owner = 5;
  const blocks = [
    { type: "heading", text: "T10-4", size: 2 },
    {
      type: "paragraph",
      text: [
        "Defined",
        { type: "superscript", text: [{ type: "anchor", name: "fnref-1-1" }, { type: "reference_link", text: "1", reference_name: "fn-1" }] },
        " end",
      ],
    },
    { type: "footer", text: ["1. ", { type: "reference", text: "First def.", name: "fn-1" }] },
  ];
  assert.deepEqual(route(richUpdate(1, owner, blocks), owner), {
    kind: "prompt",
    chatId: 7,
    text: "T10-4\nDefined1 end\n1. First def.",
  });
});

test("R9: projection feeds command + dialog paths like text", () => {
  const owner = 5;
  // a rich message whose projection is a command routes as that command
  assert.deepEqual(route(richUpdate(1, owner, [{ type: "paragraph", text: "/status" }]), owner), { kind: "status", chatId: 7 });
  // and a projected text answer matches the plain-dialog mapper
  const plainAnswer = (t: string) => (t.trim() === "17" ? 9 : undefined);
  assert.deepEqual(route(richUpdate(2, owner, [{ type: "paragraph", text: "17" }]), owner, { plainAnswer }), { kind: "dialogPlain", chatId: 7, dialogId: 9, text: "17" });
});

test("R9: empty projection is ignored; text wins when both present; auth still enforced", () => {
  const owner = 5;
  // only zero-content anchor blocks → empty projection → ignore
  assert.deepEqual(route(richUpdate(1, owner, [{ type: "anchor", name: "x" }]), owner), { kind: "ignore" });
  // text takes precedence over rich_message (defensive; the server doesn't send both)
  assert.deepEqual(
    route({ update_id: 1, message: { message_id: 1, date: 1, chat, from: from(owner), text: "hello", rich_message: { blocks: [{ type: "paragraph", text: "RICH" }] } } } as TgUpdate, owner),
    { kind: "prompt", chatId: 7, text: "hello" },
  );
  // non-owner rich message is rejected like any non-owner text
  assert.equal(route(richUpdate(2, 9, [{ type: "paragraph", text: "hi" }]), owner).kind, "notAuthorized");
});

// ── inline command picker: session-command fallback ──

const sessionCommand = (name: string, rest: string, chatId: number): TgAction | undefined => {
  if (name === "model") return { kind: "modelList", chatId };
  if (name === "skill:brainstorming") return { kind: "cmdSend", chatId, name, args: rest };
  if (name === "tg:pair") return { kind: "cmdSend", chatId, name, args: rest };
  if (name === "tree") return { kind: "cmdTerminal", chatId: 7, name };
  if (name === "skill:requesting-code-review") return { kind: "cmdSend", chatId, name, args: rest };
  if (name === "scoped-models") return { kind: "cmdTerminal", chatId, name };
  return undefined; // unknown → the router must keep its "unknown" behavior
};

test("sessionCommand fallback: typed built-in/resource/terminal names route via the injected table", () => {
  assert.deepEqual(route(msgUpdate(1, 5, "/model"), 5, { sessionCommand }), { kind: "modelList", chatId: 7 });
  assert.deepEqual(route(msgUpdate(2, 5, "/skill:brainstorming go"), 5, { sessionCommand }), { kind: "cmdSend", chatId: 7, name: "skill:brainstorming", args: "go" });
  assert.deepEqual(route(msgUpdate(3, 5, "/tree"), 5, { sessionCommand }), { kind: "cmdTerminal", chatId: 7, name: "tree" });
});

test("sessionCommand fallback: unknown name stays unknown; non-command text never reaches it", () => {
  assert.deepEqual(route(msgUpdate(1, 5, "/definitely-not-a-command"), 5, { sessionCommand }), { kind: "unknown", chatId: 7, text: "/definitely-not-a-command" });
  assert.deepEqual(route(msgUpdate(2, 5, "plain prompt"), 5, { sessionCommand }), { kind: "prompt", chatId: 7, text: "plain prompt" });
});

test("existing TG commands win over the fallback (no fallback call for them)", () => {
  const spy = (name: string, rest: string) => {
    throw new Error(`fallback must not be consulted for /${name}`);
  };
  assert.deepEqual(route(msgUpdate(1, 5, "/new"), 5, { sessionCommand: spy }), { kind: "new", chatId: 7 });
  assert.deepEqual(route(msgUpdate(2, 5, "/name x"), 5, { sessionCommand: spy }), { kind: "nameSet", chatId: 7, name: "x" });
});

test("@<botusername> prefix (inserted by the ⌨️ entry button) is stripped before routing", () => {
  // switch_inline_query_current_chat inserts "@botusername /…" into the input
  // field — pressing Enter with arguments typed sends exactly this shape; it
  // must route like the bare command, not become a confused prompt.
  assert.deepEqual(
    route(msgUpdate(1, 5, "@pi-tg /model"), 5, { sessionCommand, botUsername: "pi-tg" }),
    { kind: "modelList", chatId: 7 },
  );
  assert.deepEqual(
    route(msgUpdate(2, 5, "@Pi-TG /skill:brainstorming go"), 5, { sessionCommand, botUsername: "pi-tg" }),
    { kind: "cmdSend", chatId: 7, name: "skill:brainstorming", args: "go" },
  );
  // a DIFFERENT bot's mention is not ours — plain text
  assert.deepEqual(
    route(msgUpdate(3, 5, "@otherbot /model"), 5, { sessionCommand, botUsername: "pi-tg" }),
    { kind: "prompt", chatId: 7, text: "@otherbot /model" },
  );
  // no botUsername configured → no stripping (unchanged behavior)
  assert.deepEqual(
    route(msgUpdate(4, 5, "@pi-tg /model"), 5, { sessionCommand }),
    { kind: "prompt", chatId: 7, text: "@pi-tg /model" },
  );
});

test("colon names match the command regex: /tg:pair and /skill:x@BotName", () => {
  assert.deepEqual(route(msgUpdate(1, 5, "/tg:pair"), 5, { sessionCommand }), { kind: "cmdSend", chatId: 7, name: "tg:pair", args: "" });
  assert.deepEqual(route(msgUpdate(2, 5, "/skill:brainstorming@MyBot"), 5, { sessionCommand }), { kind: "cmdSend", chatId: 7, name: "skill:brainstorming", args: "" });
});

test("hyphenated names route intact (skill names and built-ins like scoped-models contain -)", () => {
  assert.deepEqual(
    route(msgUpdate(1, 5, "/skill:requesting-code-review check the only index.ts"), 5, { sessionCommand }),
    { kind: "cmdSend", chatId: 7, name: "skill:requesting-code-review", args: "check the only index.ts" },
  );
  assert.deepEqual(
    route(msgUpdate(2, 5, "/scoped-models"), 5, { sessionCommand }),
    { kind: "cmdTerminal", chatId: 7, name: "scoped-models" },
  );
});

// ── inline picker: chosen_inline_result (Flow A) ──

const chosenUpdate = (updateId: number, id: number, resultId: string): TgUpdate => ({
  update_id: updateId,
  chosen_inline_result: {
    from: from(id),
    chat_type: "private",
    query: "mod",
    result_id: resultId,
  },
});

test("chosen_inline_result: owner + known chat → cmdRun with the nonce", () => {
  const u = chosenUpdate(1, 5, "c" + "ab12cd34");
  assert.deepEqual(route(u, 5, { ownerChatId: 7 }), { kind: "cmdRun", chatId: 7, nonce: "ab12cd34" });
});

test("chosen_inline_result: non-owner / unpaired → ignore (no leak, no execution)", () => {
  const u1 = chosenUpdate(1, 9, "cab12cd34");
  assert.deepEqual(route(u1, 5, { ownerChatId: 7 }), { kind: "ignore" });
  const u2 = chosenUpdate(2, 5, "cab12cd34");
  assert.deepEqual(route(u2, undefined, { ownerChatId: 7 }), { kind: "ignore" });
});

test("chosen_inline_result: no learned ownerChatId → ignore (nowhere to reply)", () => {
  const u = chosenUpdate(1, 5, "cab12cd34");
  assert.deepEqual(route(u, 5, {}), { kind: "ignore" });
});

test("chosen_inline_result: malformed result_id → ignore", () => {
  const owner = 5;
  assert.deepEqual(route(chosenUpdate(1, owner, "xabc"), owner, { ownerChatId: 7 }), { kind: "ignore" });
  // t<nonce> = the run-as-typed card: it executes via its AUTO-SENT message,
  // so the chosen_inline_result for it must be ignored (no double execution)
  assert.deepEqual(route(chosenUpdate(2, owner, "tabc123"), owner, { ownerChatId: 7 }), { kind: "ignore" });
  assert.deepEqual(route(chosenUpdate(2, owner, "c" + "A".repeat(20)), owner, { ownerChatId: 7 }), { kind: "ignore" });
  assert.deepEqual(route(chosenUpdate(3, owner, "c"), owner, { ownerChatId: 7 }), { kind: "ignore" });
});

test("typed /compact <instructions> carries them (inline-picker parity)", () => {
  const owner = 5;
  assert.deepEqual(route(msgUpdate(1, owner, "/compact keep the tests"), owner), { kind: "compact", chatId: 7, instructions: "keep the tests" });
  assert.deepEqual(route(msgUpdate(2, owner, "/compact"), owner), { kind: "compact", chatId: 7 });
});

// ── Inbound media (photo / document / video / audio / voice / animation / sticker) ──

const photoUpdate = (updateId: number, id: number, opts?: { caption?: string; bot?: boolean; photos?: { file_id: string; file_unique_id: string; width: number; height: number }[] }): TgUpdate => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10,
    date: 1,
    chat,
    from: from(id, opts?.bot ?? false),
    photo: opts?.photos ?? [
      { file_id: "small", file_unique_id: "u1", width: 90, height: 90 },
      { file_id: "medium", file_unique_id: "u2", width: 320, height: 240 },
      { file_id: "large", file_unique_id: "u3", width: 800, height: 600 },
    ],
    ...(opts?.caption !== undefined ? { caption: opts.caption } : {}),
  },
});

const mediaUpdate = (updateId: number, id: number, media: Record<string, unknown>, opts?: { caption?: string; bot?: boolean; mediaGroupId?: string }): TgUpdate => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10,
    date: 1,
    chat,
    from: from(id, opts?.bot ?? false),
    ...media,
    ...(opts?.caption !== undefined ? { caption: opts.caption } : {}),
    ...(opts?.mediaGroupId !== undefined ? { media_group_id: opts.mediaGroupId } : {}),
  },
});

test("photo: owner → mediaPrompt (kind photo) with the largest PhotoSize + literal caption (never /commands)", () => {
  assert.deepEqual(route(photoUpdate(1, 5, { caption: "/status bar overlaps" }), 5), {
    kind: "mediaPrompt", chatId: 7,
    item: { messageId: 10, fileId: "large", mediaKind: "photo", caption: "/status bar overlaps" },
  });
  // whitespace caption → omitted
  assert.deepEqual(route(photoUpdate(2, 5, { caption: "   " }), 5), {
    kind: "mediaPrompt", chatId: 7,
    item: { messageId: 20, fileId: "large", mediaKind: "photo" },
  });
  // no caption → omitted
  assert.deepEqual(route(photoUpdate(3, 5), 5), {
    kind: "mediaPrompt", chatId: 7,
    item: { messageId: 30, fileId: "large", mediaKind: "photo" },
  });
});

test("document: owner → mediaPrompt with filename, mimeType, fileSize; media_group_id carried", () => {
  assert.deepEqual(
    route(mediaUpdate(1, 5, { document: { file_id: "doc1", file_unique_id: "u", file_name: "Q1 report.xlsx", mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", file_size: 12345 } }), 5),
    {
      kind: "mediaPrompt", chatId: 7,
      item: { messageId: 10, fileId: "doc1", mediaKind: "document", filename: "Q1 report.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileSize: 12345 },
    },
  );
  assert.deepEqual(
    route(mediaUpdate(2, 5, { document: { file_id: "doc2", file_unique_id: "u", file_name: "a.png" } }, { mediaGroupId: "g1", caption: "check" }), 5),
    {
      kind: "mediaPrompt", chatId: 7,
      item: { messageId: 20, fileId: "doc2", mediaKind: "document", filename: "a.png", mediaGroupId: "g1", caption: "check" },
    },
  );
  // a document without file_name / mime_type / file_size → those keys are absent
  assert.deepEqual(route(mediaUpdate(3, 5, { document: { file_id: "doc3", file_unique_id: "u" } }), 5), {
    kind: "mediaPrompt", chatId: 7,
    item: { messageId: 30, fileId: "doc3", mediaKind: "document" },
  });
});

test("voice: owner → mediaPrompt (kind voice, no filename); video / audio / animation kinds", () => {
  assert.deepEqual(
    route(mediaUpdate(1, 5, { voice: { file_id: "v1", file_unique_id: "u", mime_type: "audio/ogg", file_size: 999 } }, { caption: "note" }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 10, fileId: "v1", mediaKind: "voice", mimeType: "audio/ogg", fileSize: 999, caption: "note" } },
  );
  assert.deepEqual(
    route(mediaUpdate(2, 5, { video: { file_id: "vid1", file_unique_id: "u", file_name: "clip.mp4", mime_type: "video/mp4", file_size: 1 } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 20, fileId: "vid1", mediaKind: "video", filename: "clip.mp4", mimeType: "video/mp4", fileSize: 1 } },
  );
  assert.deepEqual(
    route(mediaUpdate(3, 5, { audio: { file_id: "au1", file_unique_id: "u", file_name: "track.mp3", mime_type: "audio/mpeg", file_size: 2 } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 30, fileId: "au1", mediaKind: "audio", filename: "track.mp3", mimeType: "audio/mpeg", fileSize: 2 } },
  );
  assert.deepEqual(
    route(mediaUpdate(4, 5, { animation: { file_id: "an1", file_unique_id: "u", file_name: "g.gif", mime_type: "video/mp4", file_size: 3 } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 40, fileId: "an1", mediaKind: "animation", filename: "g.gif", mimeType: "video/mp4", fileSize: 3 } },
  );
});

test("sticker: owner → mediaPrompt (kind sticker); mimeType by is_animated / is_video flags; fileSize preserved when present", () => {
  // static (.webp) sticker — image/webp, no filename (Sticker has no file_name)
  assert.deepEqual(
    route(mediaUpdate(1, 5, { sticker: { file_id: "st1", file_unique_id: "u", width: 512, height: 512, is_animated: false, is_video: false, file_size: 1234 } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 10, fileId: "st1", mediaKind: "sticker", mimeType: "image/webp", fileSize: 1234 } },
  );
  // static sticker without file_size → the key is absent (not undefined)
  assert.deepEqual(
    route(mediaUpdate(2, 5, { sticker: { file_id: "st2", file_unique_id: "u", width: 100, height: 100, is_animated: false, is_video: false } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 20, fileId: "st2", mediaKind: "sticker", mimeType: "image/webp" } },
  );
  // animated (.tgs) sticker → application/x-tgsticker
  assert.deepEqual(
    route(mediaUpdate(3, 5, { sticker: { file_id: "st3", file_unique_id: "u", width: 320, height: 320, is_animated: true, is_video: false } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 30, fileId: "st3", mediaKind: "sticker", mimeType: "application/x-tgsticker" } },
  );
  // video (.webm) sticker → video/webm
  assert.deepEqual(
    route(mediaUpdate(4, 5, { sticker: { file_id: "st4", file_unique_id: "u", width: 360, height: 640, is_animated: false, is_video: true } }), 5),
    { kind: "mediaPrompt", chatId: 7, item: { messageId: 40, fileId: "st4", mediaKind: "sticker", mimeType: "video/webm" } },
  );
});

test("sticker: auth guards — non-owner → notAuthorized; unpaired → notAuthorized; bot sender → ignore", () => {
  const st = { file_id: "st", file_unique_id: "u", width: 512, height: 512, is_animated: false, is_video: false };
  assert.deepEqual(route(mediaUpdate(1, 99, { sticker: st }), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  assert.deepEqual(route(mediaUpdate(2, 42, { sticker: st }), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
  assert.deepEqual(route(mediaUpdate(3, 5, { sticker: st }, { bot: true }), 5), { kind: "ignore" });
});

test("GIF: a message with BOTH animation and document → exactly ONE mediaPrompt (no duplication)", () => {
  const a = route(
    mediaUpdate(1, 5, {
      animation: { file_id: "an1", file_unique_id: "u", file_name: "g.gif", mime_type: "video/mp4", file_size: 3 },
      document: { file_id: "doc1", file_unique_id: "u", file_name: "g.gif", mime_type: "video/mp4", file_size: 3 },
    }),
    5,
  );
  assert.equal(a.kind, "mediaPrompt");
  if (a.kind === "mediaPrompt") {
    assert.equal(a.item.mediaKind, "animation", "the more specific field wins — one item, never two");
  }
});

test("media: unpaired user → pair only for /start caption, else notAuthorized", () => {
  assert.deepEqual(route(photoUpdate(1, 42, { caption: "/start" }), undefined), { kind: "pair", chatId: 7, fromId: 42 });
  assert.deepEqual(route(photoUpdate(2, 42, { caption: "/start@MyBot" }), undefined), { kind: "pair", chatId: 7, fromId: 42 });
  assert.deepEqual(route(photoUpdate(3, 42, { caption: "hi" }), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
  assert.deepEqual(route(photoUpdate(4, 42), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
  assert.deepEqual(route(mediaUpdate(5, 42, { document: { file_id: "d", file_unique_id: "u" } }, { caption: "/start" }), undefined), { kind: "pair", chatId: 7, fromId: 42 });
  assert.deepEqual(route(mediaUpdate(6, 42, { document: { file_id: "d", file_unique_id: "u" } }), undefined), { kind: "notAuthorized", chatId: 7, fromId: 42 });
});

test("media: non-owner → notAuthorized; bot sender → ignore", () => {
  assert.deepEqual(route(photoUpdate(1, 99, { caption: "hi" }), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  assert.deepEqual(route(photoUpdate(2, 99), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  assert.deepEqual(route(photoUpdate(3, 5, { bot: true }), 5), { kind: "ignore" });
  assert.deepEqual(route(mediaUpdate(4, 99, { voice: { file_id: "v", file_unique_id: "u" } }), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
  // the largest PhotoSize wins even with a single-entry list
  assert.deepEqual(route(photoUpdate(5, 5, { photos: [{ file_id: "only", file_unique_id: "u", width: 10, height: 10 }] }), 5), {
    kind: "mediaPrompt", chatId: 7,
    item: { messageId: 50, fileId: "only", mediaKind: "photo" },
  });
});

test("callback_query: CB.UPLOAD_CANCEL routes to uploadCancel for owner only", () => {
  const cbUpdate = (fromId: number) => ({
    update_id: 99,
    callback_query: { id: "q1", from: { id: fromId, is_bot: false, first_name: "U" }, data: CB.UPLOAD_CANCEL, message: { message_id: 10, date: 1, chat: { id: 7, type: "private" as const } } },
  });
  assert.deepEqual(route(cbUpdate(5), 5), { kind: "uploadCancel", chatId: 7 });
  assert.deepEqual(route(cbUpdate(99), 5), { kind: "notAuthorized", chatId: 7, fromId: 99 });
});
