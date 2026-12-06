import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramClient, TgError, TgNetworkError, pollLoop, encodeMultipartFilename, buildMultipartStream, FileAccessError } from "../src/telegram-client.ts";
import type { UploadProgressEvent } from "../src/files.ts";
import type { FetchLike, InputRichMessage } from "../src/telegram-client.ts";
import { BOT_COMMANDS } from "../src/bot-commands.ts";
import { makeFakeFetch } from "./fake-fetch.ts";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
after(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

test("call: ok:true → result, correct URL + JSON body", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { hello: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  assert.deepEqual(await c.call("anyMethod", { a: 1 }), { hello: 1 });
  assert.equal(ff.calls[0].url, "https://api.telegram.org/botT/anyMethod");
  assert.equal(ff.calls[0].init?.method, "POST");
  assert.equal(ff.calls[0].init?.body, JSON.stringify({ a: 1 }));
});

test("call: ok:false → TgError(method, code, description)", async () => {
  const ff = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "chat not found" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(
    c.call("sendMessage"),
    (e: unknown) => e instanceof TgError && e.code === 400 && e.description === "chat not found" && e.method === "sendMessage",
  );
});

test("call: 429 → sleep(retry_after) then retry", async () => {
  const sleeps: number[] = [];
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: "ok-now" } }));
  ff.queue.push({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } } });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(await c.call("getUpdates"), "ok-now");
  assert.deepEqual(sleeps, [7000]);
  assert.equal(ff.calls.length, 2);
});

test("call: 429 exhausted (3 retries) → throws TgError(429)", async () => {
  const ff = makeFakeFetch(() => ({ status: 429, body: { ok: false, error_code: 429, description: "slow down", parameters: { retry_after: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  await assert.rejects(c.call("getUpdates"), (e: unknown) => e instanceof TgError && e.code === 429);
  assert.equal(ff.calls.length, 4);
});

test("sendRichMessageDraft: 429 is NOT retried (ephemeral payload) — one request, retryAfter surfaced", async () => {
  const ff = makeFakeFetch(() => ({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 25 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  await assert.rejects(
    c.sendRichMessageDraft(7, 1, { blocks: [{"type":"paragraph", text: "x"}]}),
    (e: unknown) => e instanceof TgError && e.code === 429 && e.retryAfter === 25,
  );
  assert.equal(ff.calls.length, 1, "the mirror paces the retry via its failure cooldown");
});

test("call: network failure → TgNetworkError", async () => {
  const ff = makeFakeFetch(() => {
    throw new Error("ECONNREFUSED");
  });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(c.call("getMe"), TgNetworkError);
});

test("sendMessage: HTML request with reply", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 5, chat: { id: 1, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const msg = await c.sendMessage(1, "**hi**", { parseMode: "HTML", replyToId: 4 });
  assert.equal(msg.message_id, 5);
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.deepEqual(body, { chat_id: 1, text: "**hi**", parse_mode: "HTML", reply_to_message: { message_id: 4 } });
});

test("sendMessage: parseMode null → no parse_mode key (plain fallback)", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 6, chat: { id: 1, type: "plain" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendMessage(1, "<raw>", { parseMode: null });
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.equal("parse_mode" in body, false);
  assert.equal(body.text, "<raw>");
});

test("editMessageText: ok → true; 'Message is not modified' → false (no throw)", async () => {
  const ok = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c1 = new TelegramClient("T", { fetchImpl: ok.fetchImpl });
  assert.equal(await c1.editMessageText(1, 2, "x"), true);
  const nm = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Message is not modified" } }));
  const c2 = new TelegramClient("T", { fetchImpl: nm.fetchImpl });
  assert.equal(await c2.editMessageText(1, 2, "same"), false);
});

test("editMessageText: real error → throws TgError", async () => {
  const ff = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "message to edit not found" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(c.editMessageText(1, 999, "x"), TgError);
});

test("deleteMessage: 'Message to delete not found' → resolves (idempotent)", async () => {
  const ff = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Message to delete not found" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.deleteMessage(1, 999); // must not throw
});

test("deleteMessage: real error → throws", async () => {
  const ff = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is too old" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(c.deleteMessage(1, 1), TgError);
});

test("answerCallbackQuery: sends callback_query_id (+ optional text)", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.answerCallbackQuery("cb-1", "ok");
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.deepEqual(body, { callback_query_id: "cb-1", text: "ok" });
});

test("getUpdates: offset, timeout, allowed_updates", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: [] } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.getUpdates(42, 30);
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.deepEqual(body, { offset: 42, timeout: 30, allowed_updates: ["message", "callback_query", "edited_message", "stopped_message_generation", "inline_query", "chosen_inline_result"] });
});

test("answerInlineQuery: sends inline_query_id + results (+ cache_time, is_personal)", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const results = [{ type: "article", id: "cab12cd", title: "/compact", input_message_content: { message_text: "x" } }];
  assert.equal(await c.answerInlineQuery("iq-1", results, { cacheTime: 0, isPersonal: true }), true);
  assert.equal(ff.calls[0].url, "https://api.telegram.org/botT/answerInlineQuery");
  const body = JSON.parse(String(ff.calls[0].init?.body));
  assert.deepEqual(body, { inline_query_id: "iq-1", results, cache_time: 0, is_personal: true });
});

test("answerInlineQuery: empty results (non-owner) — no optional fields", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.answerInlineQuery("iq-2", [], { isPersonal: true });
  const body = JSON.parse(String(ff.calls[0].init?.body));
  assert.deepEqual(body, { inline_query_id: "iq-2", results: [], is_personal: true });
});


async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("pollLoop: delivers batches, advances offset, stops on flag", async () => {
  const delivered: number[] = [];
  let offset = 0;
  let stop = false;
  const ff = makeFakeFetch();
  ff.queue.push(
    { status: 200, body: { ok: true, result: [
      { update_id: 1, message: { message_id: 1, chat: { id: 7, type: "private" }, date: 1 } },
      { update_id: 2, message: { message_id: 2, chat: { id: 7, type: "private" }, date: 2 } },
    ] } },
    { status: 200, body: { ok: true, result: [] } },
  );
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  const seen = new Set<number>();
  const p = pollLoop({
    client,
    getOffset: () => offset,
    setOffset: (n) => (offset = n),
    onUpdate: async (u) => { delivered.push(u.update_id); },
    isSeen: (id) => seen.has(id),
    markSeen: (id) => seen.add(id),
    onError: () => {},
    onConflict: () => {},
    shouldStop: () => stop,
    // real (short) timer: a no-op sleep would spin in microtasks and starve the event loop
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  await waitFor(() => delivered.length === 2); // per-update now: the whole batch lands in one tick
  stop = true;
  await p;
  assert.deepEqual(delivered, [1, 2]);
  assert.equal(offset, 3);
});

test("pollLoop: network error → backoff(1s) then retry succeeds", async () => {
  const sleeps: number[] = [];
  const errors: unknown[] = [];
  // call 1: network failure; call 2: one update; call 3+: empty, yielding like a real long poll
  let n = 0;
  const ff = makeFakeFetch(async () => {
    n++;
    if (n === 1) throw new Error("boom");
    if (n > 2) await new Promise((r) => setTimeout(r, 5));
    const updates = n === 2
      ? [{ update_id: 9, message: { message_id: 9, chat: { id: 7, type: "private" }, date: 9 } }]
      : [];
    return { status: 200, body: { ok: true, result: updates } };
  });
  let offset = 0;
  let stop = false;
  const delivered: number[] = [];
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  const p = pollLoop({
    client,
    getOffset: () => offset,
    setOffset: (m) => (offset = m),
    onUpdate: async (u) => { delivered.push(u.update_id); },
    isSeen: () => false,
    markSeen: () => {},
    onError: (e) => errors.push(e),
    onConflict: (e) => { throw new Error("no conflicts expected"); },
    shouldStop: () => stop,
    // real (short) timer so the error path yields to the event loop; records the backoff ms
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  });
  await waitFor(() => delivered.length === 1);
  stop = true;
  await p;
  assert.deepEqual(delivered, [9]);
  assert.equal(offset, 10);
  assert.equal(errors.length, 1);
  assert.ok(sleeps.includes(1000));
});

test("pollLoop: 409 conflict → onConflict (not onError), backoff, retry — never dies", async () => {
  // Two 409s (another poller active), then one update, then empty polls.
  let n = 0;
  const conflicts: unknown[] = [];
  const errors: unknown[] = [];
  const sleeps: number[] = [];
  const ff = makeFakeFetch(async () => {
    n++;
    if (n <= 2)
      return { status: 409, body: { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot client is running" } };
    if (n > 3) await new Promise((r) => setTimeout(r, 5)); // yield like a real long poll
    const updates = n === 3
      ? [{ update_id: 4, message: { message_id: 4, chat: { id: 7, type: "private" }, date: 4 } }]
      : [];
    return { status: 200, body: { ok: true, result: updates } };
  });
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  let offset = 0;
  let stop = false;
  const delivered: number[] = [];
  const seen = new Set<number>();
  const p = pollLoop({
    client,
    getOffset: () => offset,
    setOffset: (m) => (offset = m),
    onUpdate: async (u) => { delivered.push(u.update_id); },
    isSeen: (id) => seen.has(id),
    markSeen: (id) => seen.add(id),
    onError: (e) => errors.push(e),
    onConflict: (e) => conflicts.push(e),
    shouldStop: () => stop,
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  });
  await waitFor(() => delivered.length === 1);
  stop = true;
  await p;
  assert.deepEqual(delivered, [4], "the loop survives the conflicts and delivers the later update");
  assert.equal(offset, 5);
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts[0] instanceof TgError && (conflicts[0] as TgError).code === 409);
  assert.equal(errors.length, 0, "a conflict is a warning, not a hard error");
  assert.ok(sleeps.includes(1000) && sleeps.includes(2000), "conflicts back off like any error");
});

test("pollLoop: generation signal aborted → in-flight long-poll dies at once, quiet exit", async () => {
  const ac = new AbortController();
  let calls = 0;
  // Emulates a 50 s long poll that hangs until the signal aborts it.
  const fetchImpl = (async (_url: string, init?: RequestInit) =>
    await new Promise<never>((resolve, reject) => {
      calls++;
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => reject(new Error("test: long poll should have been aborted first")), 2000);
      if (init?.signal) {
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener("abort", onAbort, { once: true });
      }
    })) as FetchLike;
  const client = new TelegramClient("T", { fetchImpl, sleep: async () => {} });
  const errors: unknown[] = [];
  const conflicts: unknown[] = [];
  const p = pollLoop({
    client,
    getOffset: () => 0,
    setOffset: () => {},
    onUpdate: async () => {},
    isSeen: () => false,
    markSeen: () => {},
    onError: (e) => errors.push(e),
    onConflict: (e) => conflicts.push(e),
    shouldStop: () => false, // the ONLY stop path here is the signal
    sleep: async () => {},
    signal: ac.signal,
  });
  await waitFor(() => calls >= 1);
  const t0 = Date.now();
  ac.abort();
  await p;
  assert.ok(Date.now() - t0 < 500, "exits promptly on abort, not at the long-poll timeout");
  assert.equal(errors.length, 0, "an abort is not an error — no toast");
  assert.equal(conflicts.length, 0);
});

test("call: aborted signal → rejects (AbortError → TgNetworkError), no retry", async () => {
  const ac = new AbortController();
  const fetchImpl = (async (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
      if (init?.signal) {
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener("abort", onAbort, { once: true });
      }
    })) as FetchLike;
  const c = new TelegramClient("T", { fetchImpl });
  const p = c.call("getUpdates", {}, { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e: unknown) => e instanceof TgNetworkError && /abort/i.test(String(e)));
});

test("pollLoop: already stopping → returns without any call", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: [] } }));
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  await pollLoop({
    client,
    getOffset: () => 0,
    setOffset: () => {},
    onUpdate: async () => {},
    isSeen: () => false,
    markSeen: () => {},
    onError: () => {},
    onConflict: () => {},
    shouldStop: () => true,
    sleep: async () => {},
  });
  assert.equal(ff.calls.length, 0);
});

test("sendRichMessage: rich_message param, optional reply_to_message", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 9, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const msg = await c.sendRichMessage(7, { blocks: [{"type":"paragraph", text: "| a | b |"}]}, { replyToId: 4 });
  assert.equal(msg.message_id, 9);
  assert.equal(ff.calls[0].url, "https://api.telegram.org/botT/sendRichMessage");
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.deepEqual(body, { chat_id: 7, rich_message: { blocks: [{"type":"paragraph", text: "| a | b |"}]}, reply_to_message: { message_id: 4 } });
});

test("sendRichMessage: no replyToId omits reply_to_message", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 5, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const rich: InputRichMessage = { blocks: [{ type: "paragraph", text: "# hi" }] };
  await c.sendRichMessage(7, rich);
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.equal(body.chat_id, 7);
  assert.deepEqual(body.rich_message, rich);
  assert.ok(!("reply_to_message" in body));
});

test("sendRichMessage: disableNotification → disable_notification param; omitted when absent", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 5, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendRichMessage(7, { blocks: [{"type":"paragraph", text: "x"}]}, { disableNotification: true });
  const b1 = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.equal(b1.disable_notification, true, "silent send carries disable_notification: true");
  await c.sendRichMessage(7, { blocks: [{"type":"paragraph", text: "y"}]});
  const b2 = JSON.parse(String(ff.calls[1].init?.body ?? "{}"));
  assert.ok(!("disable_notification" in b2), "a notifying send omits the param");
});

test("sendRichMessageDraft: draft_id + can_stop only when true; omitted when falsy", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  assert.equal(await c.sendRichMessageDraft(7, 3, { blocks: [{"type":"paragraph", text: "x"}]}, true), true);
  assert.deepEqual(JSON.parse(String(ff.calls[0].init?.body)), { chat_id: 7, draft_id: 3, rich_message: { blocks: [{"type":"paragraph", text: "x"}]}, can_stop: true });
  assert.equal(await c.sendRichMessageDraft(7, 4, { blocks: [{"type":"paragraph", text: "y"}]}), true);
  const body2 = JSON.parse(String(ff.calls[1].init?.body));
  assert.equal("can_stop" in body2, false);
  assert.equal(body2.draft_id, 4);
});

test("sendRichMessageDraft: keep_on_stop only when true (drafts survive Stop so the bot can persist them)", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  assert.equal(await c.sendRichMessageDraft(7, 5, { blocks: [{"type":"paragraph", text: "x"}]}, true, true), true);
  assert.deepEqual(JSON.parse(String(ff.calls[0].init?.body)), {
    chat_id: 7,
    draft_id: 5,
    rich_message: { blocks: [{"type":"paragraph", text: "x"}]},
    can_stop: true,
    keep_on_stop: true,
  });
  assert.equal(await c.sendRichMessageDraft(7, 6, { blocks: [{"type":"paragraph", text: "y"}]}, true, false), true);
  const body2 = JSON.parse(String(ff.calls[1].init?.body));
  assert.equal("keep_on_stop" in body2, false, "falsy keepOnStop is omitted, not sent as false");
});

test("sendRichMessage: 400 surfaces as TgError (fallback trigger)", async () => {
  const ff = makeFakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: rich message parse error" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(c.sendRichMessage(7, { blocks: [{"type":"paragraph", text: "<broken"}]}), (e: unknown) => e instanceof TgError && e.code === 400);
});

test("setMyCommands: posts the full menu (global scope, no language_code)", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  assert.equal(await c.setMyCommands(), true);
  assert.equal(ff.calls[0].url, "https://api.telegram.org/botT/setMyCommands");
  const body = JSON.parse(String(ff.calls[0].init?.body ?? "{}"));
  assert.deepEqual(body, { commands: BOT_COMMANDS });
  assert.equal("scope" in body, false);
  assert.equal("language_code" in body, false);
});

// ── replay protection + per-update isolation (incident 2026-09-27: one /stop
// answered three times after an outage redelivered the same update batch) ──

test("pollLoop: replayed updates (regressed offset) are skipped — handled exactly once, offset never regresses", async () => {
  // Telegram redelivers the SAME batch twice (offset regressed after a crash /
  // 409 twin), then goes quiet like a real long poll.
  let n = 0;
  const batch = [
    { update_id: 5, message: { message_id: 5, chat: { id: 7, type: "private" }, date: 5 } },
    { update_id: 6, message: { message_id: 6, chat: { id: 7, type: "private" }, date: 6 } },
  ];
  const ff = makeFakeFetch(async () => {
    n++;
    if (n > 2) await new Promise((r) => setTimeout(r, 5));
    return { status: 200, body: { ok: true, result: n <= 2 ? batch : [] } };
  });
  let offset = 0;
  let stop = false;
  const seen = new Set<number>();
  const handled: number[] = [];
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  const p = pollLoop({
    client,
    getOffset: () => offset,
    setOffset: (m) => (offset = m),
    onUpdate: async (u) => { handled.push(u.update_id); },
    isSeen: (id) => seen.has(id),
    markSeen: (id) => seen.add(id),
    onError: () => { throw new Error("no errors expected"); },
    onConflict: () => {},
    shouldStop: () => stop,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  await waitFor(() => handled.length === 2);
  stop = true;
  await p;
  assert.deepEqual(handled, [5, 6], "each update handled exactly once despite the replay");
  assert.equal(offset, 7, "offset advanced past the batch");
});

test("pollLoop: a throwing update is contained — error surfaced, batch continues, offset advances past it", async () => {
  let n = 0;
  const ff = makeFakeFetch(async () => {
    n++;
    if (n > 1) await new Promise((r) => setTimeout(r, 5));
    const updates = n === 1
      ? [
          { update_id: 10, message: { message_id: 10, chat: { id: 7, type: "private" }, date: 10 } },
          { update_id: 11, message: { message_id: 11, chat: { id: 7, type: "private" }, date: 11 } },
        ]
      : [];
    return { status: 200, body: { ok: true, result: updates } };
  });
  let offset = 0;
  let stop = false;
  const seen = new Set<number>();
  const errors: unknown[] = [];
  const handled: number[] = [];
  const client = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  const p = pollLoop({
    client,
    getOffset: () => offset,
    setOffset: (m) => (offset = m),
    onUpdate: async (u) => {
      if (u.update_id === 10) throw new Error("handler boom");
      handled.push(u.update_id);
    },
    isSeen: (id) => seen.has(id),
    markSeen: (id) => seen.add(id),
    onError: (e) => errors.push(e),
    onConflict: () => {},
    shouldStop: () => stop,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  await waitFor(() => handled.length === 1 && errors.length === 1);
  stop = true;
  await p;
  assert.deepEqual(handled, [11], "the healthy update after the bad one was still processed");
  assert.equal(offset, 12, "offset advanced past BOTH updates — the bad one cannot wedge the batch");
  assert.equal(String(errors[0]), "Error: handler boom");
});

test("getFile: POSTs { file_id } and returns the TgFile", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { file_id: "f1", file_path: "photos/file_0.jpg" } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const f = await c.getFile("f1");
  assert.equal(f.file_id, "f1");
  assert.equal(f.file_path, "photos/file_0.jpg");
  assert.equal(ff.calls[0].url, "https://api.telegram.org/botT/getFile");
  assert.equal(ff.calls[0].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(ff.calls[0].init?.body ?? "{}")), { file_id: "f1" });
});

test("downloadFile: GETs the file URL and returns the exact bytes", async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3]);
  const ff = makeFakeFetch(() => ({ status: 200, body: undefined, rawBytes: bytes }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const out = await c.downloadFile("photos/file_0.jpg");
  assert.deepEqual(new Uint8Array(out), bytes);
  assert.equal(ff.calls[0].url, "https://api.telegram.org/file/botT/photos/file_0.jpg");
  assert.equal(ff.calls[0].init?.method, "GET");
});

test("downloadFile: HTTP 404 → TgError(\"downloadFile\", 404)", async () => {
  const ff = makeFakeFetch(() => ({ status: 404, body: { ok: false, error_code: 404, description: "Not Found" } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(
    c.downloadFile("photos/gone.jpg"),
    (e: unknown) => e instanceof TgError && e.method === "downloadFile" && e.code === 404,
  );
});

test("downloadFile: fetch rejection → TgNetworkError(\"downloadFile\")", async () => {
  const ff = makeFakeFetch(() => {
    throw new Error("ECONNREFUSED");
  });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(c.downloadFile("photos/file_0.jpg"), (e: unknown) => e instanceof TgNetworkError && e.method === "downloadFile");
});

function freshFile(dir: string, name: string, bytes: number | string): { path: string; filename: string; size: number } {
  const p = join(dir, name);
  writeFileSync(p, typeof bytes === "string" ? bytes : Buffer.alloc(bytes, 0x61));
  return { path: p, filename: name, size: statSync(p).size };
}

test("sendDocument: streams multipart — duplex half, content-type + exact content-length", async () => {
  const dir = tempDir("pi-tg-client-");
  const f = freshFile(dir, "shot.png", 500);
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 99, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const out = await c.sendDocument(7, { path: f.path, filename: f.filename, size: f.size, mimeType: "image/png" }, { disableNotification: true });
  assert.equal(out.message_id, 99);
  assert.equal(ff.calls.length, 1);
  const init = ff.calls[0].init!;
  assert.equal(init.method, "POST");
  assert.equal((init as { duplex?: string }).duplex, "half");
  const headers = init.headers as Record<string, string>;
  assert.match(headers["content-type"], /^multipart\/form-data; boundary=-+\S+$/);
  const boundary = headers["content-type"].split("boundary=")[1]!;
  const captured = ff.calls[0].capturedBodyBytes!;
  assert.ok(captured instanceof Uint8Array, "body was drained into bytes");
  assert.equal(headers["content-length"], String(captured.byteLength), "content-length matches the body exactly");
  const text = Buffer.from(captured).toString("latin1");
  assert.ok(text.includes(`--${boundary}`), "boundary opens the body");
  assert.ok(text.includes('name="chat_id"'), "carries chat_id field");
  assert.ok(text.includes('name="disable_notification"'), "carries disable_notification");
  assert.ok(
    text.includes('name="disable_content_type_detection"\r\n\r\ntrue'),
    "carries disable_content_type_detection=true (never sticker-reclassified)",
  );
  assert.ok(text.includes('name="document"'), "single file uses the document field");
  assert.ok(text.includes('filename="shot.png"'), "carries the filename");
  assert.ok(text.includes("Content-Type: image/png"), "carries the file's mime type");
  assert.ok(text.endsWith(`--${boundary}--\r\n`), "closes the body");
});

test("sendDocument: 429 → fresh streamed body retried once", async () => {
  const dir = tempDir("pi-tg-client-");
  const f = freshFile(dir, "a.png", 100);
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 5, chat: { id: 7, type: "private" }, date: 1 } } }));
  ff.queue.push({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } } });
  const sleeps: number[] = [];
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  const out = await c.sendDocument(7, { path: f.path, filename: f.filename, size: f.size });
  assert.equal(out.message_id, 5);
  assert.equal(ff.calls.length, 2);
  assert.deepEqual(sleeps, [1000]);
  const bodies = ff.calls.map((x) => x.capturedBodyBytes);
  assert.ok(bodies.every((b) => b instanceof Uint8Array), "both attempts emitted streamed bodies");
  assert.notDeepEqual(bodies[0], bodies[1], "fresh body per attempt");
});

test("sendDocument: a throwing onProgress callback never turns the upload into a FileAccessError", async () => {
  const dir = tempDir("pi-tg-client-");
  const f = freshFile(dir, "shot.png", 500);
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 99, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  let ticks = 0;
  const out = await c.sendDocument(
    7,
    { path: f.path, filename: f.filename, size: f.size, mimeType: "image/png" },
    { onProgress: () => { ticks++; throw new Error("callback blew up"); } },
  );
  assert.equal(out.message_id, 99, "the upload completes despite the throwing callback");
  assert.ok(ticks > 0, "the progress callback was invoked (and its throws contained)");
  assert.equal(ff.calls.length, 1, "no retry — a callback throw is not a FileAccessError");
});

test("buildMultipartStream: emits exactly one terminal done event after the final file's last byte", async () => {
  const dir = tempDir("pi-tg-client-");
  const a = freshFile(dir, "big.bin", 200 * 1024);
  const b = freshFile(dir, "small.bin", 10 * 1024);
  const events: UploadProgressEvent[] = [];
  const { body } = buildMultipartStream([a, b], { chat_id: "7" }, ["f0", "f1"], undefined, (ev) => events.push({ ...ev }));
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  const terminal = events.filter((e) => e.done === true);
  assert.equal(terminal.length, 1, "exactly one terminal event per attempt");
  const last = terminal[0]!;
  assert.equal(last.fileIndex, 1, "the terminal event belongs to the last file");
  assert.equal(last.batchBytesSent, 210 * 1024, "all file bytes accounted for");
  assert.ok(events.indexOf(last) === events.length - 1, "the terminal event is the LAST progress event");
});

test("sendMediaGroup: multipart with f0/f1 parts", async () => {
  const dir = tempDir("pi-tg-client-");
  const a = freshFile(dir, "a.png", 3);
  const b = freshFile(dir, "b.png", 4);
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: [{ message_id: 1, chat: { id: 7, type: "private" }, date: 1 }, { message_id: 2, chat: { id: 7, type: "private" }, date: 2 }] } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  const out = await c.sendMediaGroup(7, [
    { path: a.path, filename: a.filename, size: a.size, mimeType: "image/png" },
    { path: b.path, filename: b.filename, size: b.size, mimeType: "image/png" },
  ]);
  assert.deepEqual(out.map((m) => m.message_id), [1, 2]);
  const init = ff.calls[0].init!;
  assert.equal((init as { duplex?: string }).duplex, "half");
  const headers = init.headers as Record<string, string>;
  const captured = ff.calls[0].capturedBodyBytes!;
  assert.equal(headers["content-length"], String(captured.byteLength));
  const text = Buffer.from(captured).toString("latin1");
  assert.ok(text.includes('name="media"'), "carries the media field");
  const mediaJson = text.match(/name="media"[\s\S]*?\r\n\r\n([^\r\n]+)\r\n/)![1]!;
  assert.deepEqual(JSON.parse(mediaJson), [
    { type: "document", media: "attach://f0", disable_content_type_detection: true },
    { type: "document", media: "attach://f1", disable_content_type_detection: true },
  ]);
  assert.ok(text.includes('name="f0"') && text.includes('filename="a.png"'));
  assert.ok(text.includes('name="f1"') && text.includes('filename="b.png"'));
});

test("sendDocument: pre-flight failures throw FileAccessError with 0 fetch calls", async () => {
  const dir = tempDir("pi-tg-client-");
  const zero = join(dir, "empty.png");
  writeFileSync(zero, "");
  const missing = join(dir, "nope.png");
  mkdirSync(join(dir, "subdir"));
  for (const [path, filename, reason] of [
    [missing, "nope.png", "file not found"],
    [join(dir, "subdir"), "subdir", "not a regular file"],
    [zero, "empty.png", "empty file"],
  ] as const) {
    const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 1, chat: { id: 7, type: "private" }, date: 1 } } }));
    const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
    await assert.rejects(
      c.sendDocument(7, { path, filename, size: 1 }),
      (e: unknown) => {
        assert.ok(e instanceof FileAccessError, `got ${e}`);
        assert.equal(e.filePath, path);
        assert.equal(e.filename, filename);
        assert.equal(e.reason, reason);
        return true;
      },
    );
    assert.equal(ff.calls.length, 0, "no fetch call for a pre-flight failure");
  }
});

test("sendDocument: a network error wraps the FileAccessError in the .cause chain → unwrapped", async () => {
  const dir = tempDir("pi-tg-client-");
  const p = join(dir, "wrapped.bin");
  writeFileSync(p, Buffer.alloc(64, 0x61));
  // A single-level wrap (Undici-style) and a multi-level wrap (aggregate)
  // must both surface the FileAccessError — never a TgNetworkError.
  for (const wrap of [1, 3]) {
    const inner = new FileAccessError(p, "wrapped.bin", "file changed during upload");
    let err: unknown = inner;
    for (let i = 0; i < wrap; i++) err = new Error("wrapper " + i, { cause: err });
    const ff = makeFakeFetch(async () => {
      throw err;
    });
    const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
    await assert.rejects(
      c.sendDocument(7, { path: p, filename: "wrapped.bin", size: 64 }),
      (e: unknown) => {
        assert.ok(e instanceof FileAccessError, "got " + e);
        assert.equal(e.filePath, p);
        return true;
      },
    );
  }
});

test("sendDocument: a plain network failure → TgNetworkError (no wrapped cause)", async () => {
  const dir = tempDir("pi-tg-client-");
  const p = join(dir, "net.bin");
  writeFileSync(p, Buffer.alloc(64, 0x61));
  const ff = makeFakeFetch(async () => {
    throw new Error("ECONNRESET");
  });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(
    c.sendDocument(7, { path: p, filename: "net.bin", size: 64 }),
    (e: unknown) => e instanceof TgNetworkError,
  );
});

test("sendDocument: file truncated mid-stream → FileAccessError, FD closed, then sendable again", async () => {
  const dir = tempDir("pi-tg-client-");
  const p = join(dir, "mid.bin");
  writeFileSync(p, Buffer.alloc(1024 * 1024, 0x61));
  const ff = makeFakeFetch(async () => {
    // truncate the file during the body drain — exactly like a file shrinking mid-upload
    writeFileSync(p, "");
    return { status: 200, body: { ok: true, result: { message_id: 1, chat: { id: 7, type: "private" }, date: 1 } } };
  });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await assert.rejects(
    c.sendDocument(7, { path: p, filename: "mid.bin", size: 1024 * 1024 }),
    (e: unknown) => {
      assert.ok(e instanceof FileAccessError, `got ${e}`);
      assert.equal(e.filePath, p);
      assert.equal(e.filename, "mid.bin");
      assert.match(e.reason, /changed during upload/);
      return true;
    },
  );
  // the FD must be closed: deleting the file works even on Windows
  unlinkSync(p);
});

test("encodeMultipartFilename: quotes + UTF-8 → WHATWG fallback + RFC 5987 filename*", () => {
  const encoded = encodeMultipartFilename('café "1".png');
  assert.ok(/^[\x20-\x7e]*$/.test(encoded), "encoded header must be 100% ASCII");
  assert.equal(
    encoded,
    `filename="caf%C3%A9 %221%22.png"; filename*=UTF-8''caf%C3%A9%20%221%22.png`,
    "quotes → %22, non-ASCII → percent-encoded fallback + filename* preservation",
  );
});

test("encodeMultipartFilename: pure-ASCII names stay unchanged (no filename*)", () => {
  assert.equal(encodeMultipartFilename("report.pdf"), 'filename="report.pdf"');
  assert.equal(encodeMultipartFilename("a file (1).png"), 'filename="a file (1).png"');
});

test("encodeMultipartFilename: RFC 5987 — non-attr-char chars (', (, ), *) percent-encoded in filename*", () => {
  const encoded = encodeMultipartFilename("éry (final)'.mp4*");
  assert.equal(
    encoded,
    `filename="%C3%A9ry (final)'.mp4*"; filename*=UTF-8''%C3%A9ry%20%28final%29%27.mp4%2A`,
    "parens / quote / asterisk percent-encoded in the filename* value; the WHATWG fallback keeps them raw (quoted-string safe)",
  );
});


test("encodeMultipartFilename: control chars percent-encoded in the fallback", () => {
  const encoded = encodeMultipartFilename("a\u0007b\u001fc.png");
  assert.ok(/^[\x20-\x7e]*$/.test(encoded), "encoded header must be 100% ASCII");
  assert.ok(encoded.includes('filename="a%07b%1Fc.png"'), encoded);
});

test("sendDocument: UTF-8 + space filename → ASCII-only headers + exact content-length", async () => {
  const dir = tempDir("pi-tg-client-");
  const fname = "café 1.png";
  const p = join(dir, fname);
  writeFileSync(p, Buffer.alloc(64, 0x62));
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 1, chat: { id: 7, type: "private" }, date: 1 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendDocument(7, { path: p, filename: fname, size: 64, mimeType: "image/png" });
  const init = ff.calls[0].init!;
  const headers = init.headers as Record<string, string>;
  for (const [k, v] of Object.entries(headers)) {
    assert.ok(/^[\x20-\x7e]*$/.test(k), `header name ${k} must be ASCII`);
    assert.ok(/^[\x20-\x7e]*$/.test(v), `header value ${v} must be ASCII`);
  }
  const captured = ff.calls[0].capturedBodyBytes!;
  assert.equal(headers["content-length"], String(captured.byteLength));
  const text = Buffer.from(captured).toString("latin1");
  // Parts before the file payload: chat_id, disable_content_type_detection,
  // and the document part's own headers (its Content-Disposition with the
  // percent-encoded filename must stay ASCII — the raw UTF-8 bytes only ever
  // appear in the file payload, which is not a header line).
  const headerLines = text.split("\r\n\r\n").slice(0, 3).join("\r\n\r\n");
  for (const line of headerLines.split("\r\n")) {
    assert.ok(/^[\x20-\x7e]*$/.test(line), `header line must be ASCII: ${line}`);
  }
  assert.ok(headerLines.includes('filename="caf%C3%A9 1.png"'), "the document part's header is covered by the ASCII check");
  assert.ok(
    text.includes('filename="caf%C3%A9 1.png"'),
    `fallback percent-encoded: ${text}`,
  );
  assert.ok(
    text.includes("filename*=UTF-8''caf%C3%A9%201.png"),
    "filename* preserves the original name",
  );
});

test("sendChatAction: POSTs { chat_id, action } — and does NOT retry on 429", async () => {
  const ff = makeFakeFetch(() => ({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 9 } } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  await assert.rejects(c.sendChatAction(7, "upload_document"), (e: unknown) => e instanceof TgError && e.code === 429);
  assert.equal(ff.calls.length, 1, "no 429 retry for sendChatAction");
  const body = JSON.parse(String(ff.calls[0].init?.body));
  assert.deepEqual(body, { chat_id: 7, action: "upload_document" });
});

test("sendChatAction: 200 → resolves without throwing", async () => {
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: true } }));
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  assert.equal(await c.sendChatAction(7, "upload_document"), true);
});
test("buildMultipartStream: re-checks maxFileBytes per attempt — overgrown file throws FileAccessError", () => {
  const dir = tempDir("pi-tg-client-");
  const p = join(dir, "grown.png");
  writeFileSync(p, Buffer.alloc(64, 0x62));
  const file = { path: p, filename: "grown.png", size: 64 };
  // maxFileBytes below the staged size → the stream builder must refuse it
  // immediately (like preflight does), instead of streaming the overgrown bytes.
  assert.throws(
    () => buildMultipartStream([file], { chat_id: "7" }, ["document"], 32),
    (err: unknown) => {
      assert.ok(err instanceof FileAccessError, "must be FileAccessError");
      assert.match((err as FileAccessError).reason, /exceeds Telegram limit/);
      assert.equal((err as FileAccessError).filename, "grown.png");
      return true;
    },
  );
  // within the limit → the stream builds
  assert.ok(buildMultipartStream([file], { chat_id: "7" }, ["document"], 128));
});

test("buildMultipartStream: throws when a file has no field name (explicit fieldNames, never inferred)", () => {
  const dir = tempDir("pi-tg-client-");
  const p = join(dir, "x.png");
  writeFileSync(p, Buffer.alloc(16, 0x61));
  const file = { path: p, filename: "x.png", size: 16 };
  assert.throws(() => buildMultipartStream([file], {}, []), /missing field name for file #0/);
  // an explicit field name is accepted
  assert.ok(buildMultipartStream([file], { chat_id: "7" }, ["document"]));
});

// ── Upload byte progress (unified upload progress draft) ──

test("buildMultipartStream: onProgress reports file start (0 bytes) and per-chunk bytes up to the exact total", async () => {
  const dir = tempDir("pi-tg-client-");
  const a = freshFile(dir, "big.bin", 200 * 1024);
  const b = freshFile(dir, "small.bin", 10 * 1024);
  const events: UploadProgressEvent[] = [];
  const { body } = buildMultipartStream([a, b], { chat_id: "7" }, ["f0", "f1"], undefined, (ev) => events.push({ ...ev }));
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.ok(events.length >= 3, `expected several progress events, got ${events.length}`);
  assert.equal(events[0]!.fileIndex, 0, "the first event is before file 0's bytes");
  assert.equal(events[0]!.filename, "big.bin");
  assert.equal(events[0]!.fileSize, 200 * 1024);
  assert.equal(events[0]!.batchBytesSent, 0, "file 0 starts at 0 bytes");
  const big = events.filter((e) => e.fileIndex === 0);
  assert.ok(big.length >= 2, `a 200 KB file streams in multiple chunks (${big.length} events)`);
  for (let i = 1; i < big.length; i++)
    assert.ok(big[i]!.batchBytesSent > big[i - 1]!.batchBytesSent, "bytes grow monotonically within a file");
  assert.equal(big[big.length - 1]!.batchBytesSent, 200 * 1024, "file 0 ends at its exact size");
  const small = events.filter((e) => e.fileIndex === 1);
  assert.equal(small[0]!.batchBytesSent, 200 * 1024, "file 1 starts at file 0's end");
  assert.equal(small[small.length - 1]!.batchBytesSent, 210 * 1024, "the last event is the exact total");
  assert.equal(events[events.length - 1]!.batchBytesSent, 210 * 1024);
});

test("sendDocument: 429 retry mid-stream resets batch progress (Review Focus #2)", async () => {
  const dir = tempDir("pi-tg-client-");
  const f = freshFile(dir, "vid.bin", 100 * 1024);
  const ff = makeFakeFetch(() => ({ status: 200, body: { ok: true, result: { message_id: 1, chat: { id: 7, type: "private" }, date: 1 } } }));
  ff.queue.push({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } } });
  const c = new TelegramClient("T", { fetchImpl: ff.fetchImpl, sleep: async () => {} });
  const events: UploadProgressEvent[] = [];
  await c.sendDocument(7, { path: f.path, filename: f.filename, size: f.size }, { onProgress: (ev) => events.push(ev) });
  assert.ok(events.every((e) => e.batchBytesSent <= f.size), `progress never exceeds the file size (max ${Math.max(...events.map((e) => e.batchBytesSent))})`);
  // the reset: a batchBytesSent-0 event AFTER a positive one (attempt 2 restarts)
  let sawPositive = false;
  let sawReset = false;
  for (const e of events) {
    if (e.batchBytesSent > 0) sawPositive = true;
    else if (sawPositive) sawReset = true;
  }
  assert.ok(sawReset, "attempt 2 restarts batch progress from 0 instead of accumulating");
  assert.equal(ff.calls.length, 2);
});

test("sendDocument/sendMediaGroup: replyToId serializes reply_parameters; omitted when undefined", async () => {
  const dir = tempDir("pi-tg-client-");
  const a = freshFile(dir, "a.png", 3);
  const b = freshFile(dir, "b.png", 4);
  const okDoc = { status: 200, body: { ok: true, result: { message_id: 9, chat: { id: 7, type: "private" }, date: 1 } } };
  const okGroup = { status: 200, body: { ok: true, result: [{ message_id: 1, chat: { id: 7, type: "private" }, date: 1 }, { message_id: 2, chat: { id: 7, type: "private" }, date: 2 }] } };

  // sendDocument WITH replyToId
  let ff = makeFakeFetch(() => okDoc);
  let c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendDocument(7, { path: a.path, filename: a.filename, size: a.size }, { replyToId: 777 });
  let text = Buffer.from(ff.calls[0].capturedBodyBytes!).toString("latin1");
  assert.ok(text.includes('name="reply_parameters"'), "reply_parameters field present");
  const rpDoc = text.match(/name="reply_parameters"[\s\S]*?\r\n\r\n([^\r\n]+)\r\n/)![1]!;
  assert.equal(rpDoc, '{"message_id":777,"allow_sending_without_reply":true}');

  // sendDocument WITHOUT replyToId → omitted
  ff = makeFakeFetch(() => okDoc);
  c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendDocument(7, { path: a.path, filename: a.filename, size: a.size });
  text = Buffer.from(ff.calls[0].capturedBodyBytes!).toString("latin1");
  assert.ok(!text.includes('name="reply_parameters"'), "reply_parameters omitted when replyToId is undefined");

  // sendMediaGroup WITH replyToId
  ff = makeFakeFetch(() => okGroup);
  c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendMediaGroup(7, [
    { path: a.path, filename: a.filename, size: a.size },
    { path: b.path, filename: b.filename, size: b.size },
  ], { replyToId: 42 });
  text = Buffer.from(ff.calls[0].capturedBodyBytes!).toString("latin1");
  assert.ok(text.includes('name="reply_parameters"'));
  const rpGroup = text.match(/name="reply_parameters"[\s\S]*?\r\n\r\n([^\r\n]+)\r\n/)![1]!;
  assert.equal(rpGroup, '{"message_id":42,"allow_sending_without_reply":true}');

  // sendMediaGroup WITHOUT replyToId → omitted
  ff = makeFakeFetch(() => okGroup);
  c = new TelegramClient("T", { fetchImpl: ff.fetchImpl });
  await c.sendMediaGroup(7, [
    { path: a.path, filename: a.filename, size: a.size },
    { path: b.path, filename: b.filename, size: b.size },
  ]);
  text = Buffer.from(ff.calls[0].capturedBodyBytes!).toString("latin1");
  assert.ok(!text.includes('name="reply_parameters"'));
});
