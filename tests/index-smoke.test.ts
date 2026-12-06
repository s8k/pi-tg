// Wiring smoke: boot the real extension entry (index.ts) with a fake pi +
// fake fetch, and drive it with pi events — proving the glue end to end:
//   - the single draft goes out with can_stop + keep_on_stop,
//   - tool_execution_end's `result` reaches the wire (✖ block + error text),
//   - the clean-end finalization: the draft gets the completed state
//     ([log] Completed ✔️ [answer] — no divider), then the split —
//     m1 = log + Completed ✔️ (answer cut) and m2 = the answer, as
//     regular richMessages.
// Config is isolated via PI_CODING_AGENT_DIR (a fresh temp agent dir — the
// module snapshots getAgentDir() at load time, so the env must be set before
// importing index.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blocksToPlainText, type TgBlock } from "../src/rich-blocks.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-tg-smoke-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_TELEGRAM_BOT_TOKEN = "TEST-TOKEN";
// paired config: the mirror only works for the owner's chat, and the chat id
// is learned from the first owner update (below)
writeFileSync(join(agentDir, "pi-tg.json"), JSON.stringify({ botToken: "TEST-TOKEN", ownerId: 123456 }));

const { default: piTelegram } = await import("../index.ts");

const wireText = (c: WireCall): string => {
  const blocks = (c.body.rich_message as { blocks?: unknown[] } | undefined)?.blocks;
  return blocks ? blocksToPlainText(blocks as TgBlock[]) : String(c.body.text ?? "");
};

interface WireCall {
  method: string;
  body: Record<string, unknown>;
  markdown: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, what: string, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`waitFor timeout: ${what}`);
    await sleep(10);
  }
}

// shared across the tests in this file: the extension is registered ONCE
// against a fake pi; each test boots a fresh polling generation via
// session_start.
const handlers = new Map<string, (...a: unknown[]) => unknown>();
// The fake pi replays `/tg …` sendUserMessage calls through the captured
// command handler — exactly what real pi does (the poller's dispatch path).
let tgCommand: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
let tgConfigCommand: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
let tgUnpairCommand: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
// every sendUserMessage the extension sends (the resource-command execution
// path: chosen picker item → cmdSend → pi.sendUserMessage("/name args"))
const sentMessages: string[] = [];
// Rich sendUserMessage payloads (content array + opts) — the inbound-photo
// dispatch path. Recorded for assertions; the string path is replayed through
// the captured /tg command handler below, exactly like real pi does.
const contentMessages: { content: unknown; opts: unknown }[] = [];
// pi_tg_send_file registrations + the active-tools list (pi's runtime
// auto-activates a freshly registered tool — mimic that starting state).
const registeredTools: {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  execute: (...args: unknown[]) => Promise<unknown>;
}[] = [];
let activeTools = ["read", "bash", "edit", "write", "pi_tg_send_file"];
// The ctx the fake pi hands to the /tg command handler (the handler stores it
// as the adapter's cmdCtx). Minimal by default; a test whose action reads ctx
// (e.g. stop → isIdle) swaps in a fuller one for its duration.
let cmdCtxFake: unknown = { ui: { notify: () => {} } };
piTelegram({
  registerCommand: (name: string, def: unknown) => {
    if (name === "tg") tgCommand = def as typeof tgCommand;
    if (name === "tg:config") tgConfigCommand = def as typeof tgConfigCommand;
    if (name === "tg:unpair") tgUnpairCommand = def as typeof tgUnpairCommand;
  },
  registerTool: (tool: (typeof registeredTools)[number]) => {
    registeredTools.push(tool);
  },
  getActiveTools: () => [...activeTools],
  setActiveTools: (tools: string[]) => {
    activeTools = [...tools];
  },
  on: (name: string, fn: (...a: unknown[]) => unknown) => handlers.set(name, fn),
  sendUserMessage: (content: unknown, opts?: unknown) => {
    if (typeof content === "string") {
      sentMessages.push(content);
      if (content.startsWith("/tg ") && tgCommand)
        void tgCommand.handler(content.slice(4), cmdCtxFake);
    } else {
      contentMessages.push({ content, opts });
    }
  },
  // the session's resource commands (mimics pi.getCommands): one extension
  // command so the picker list has content — every BUILT-IN is either a
  // duplicate of a direct bot command (List A) or terminal-only (List B/C).
  getCommands: () => [{ name: "mcp", description: "Manage MCP servers", source: "extension" as const }],
  getSessionName: () => undefined, // status card → "Untitled session" (the real pi has it)
} as never);
// The fake ctx exposes the post-compact session context so index.ts can
// re-derive pi's "after" count exactly as pi does internally (Σ estimateTokens
// over buildSessionContext().messages): user "hi" = ceil(2/4) = 1,
// compactionSummary "s" = ceil(1/4) = 1 → after = 2.
// `ui` mimics pi's shared ctx.ui object (mode tui + dialog methods) so
// installUiProxy has something to patch, exactly like the real runner's.
let selectPress: ((v?: string) => void) | undefined;
// every TUI notice the extension emits (the ui() helper resolves to
// sessionCtx — this is it — so capturing here sees startup/poller warnings)
const uiNotices: { text: string; level?: string }[] = [];
const fakeCtx = {
  cwd: "/tmp",
  mode: "tui",
  hasUI: true,
  isIdle: () => true, // the bridge's prompt gate calls ctx.isIdle()
  getContextUsage: () => undefined, // status card → "📖 context: n/a" (the real ctx has it)
  ui: {
    notify: (text: string, level?: string) => {
      uiNotices.push({ text, level });
    },
    // mimics pi's showExtensionSelector: resolves on keypress OR opts.signal abort
    select: (_title: string, _options?: string[], opts?: { signal?: AbortSignal }) =>
      new Promise<string | undefined>((resolve) => {
        if (opts?.signal?.aborted) return resolve(undefined);
        const onAbort = () => resolve(undefined);
        opts?.signal?.addEventListener("abort", onAbort, { once: true });
        selectPress = (v?: string) => {
          opts?.signal?.removeEventListener("abort", onAbort);
          resolve(v);
        };
      }),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    editor: () => Promise.resolve(undefined),
  },
  sessionManager: {
    buildSessionContext: () => ({
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "compactionSummary", summary: "s" },
      ],
    }),
  },
};

/**
 * Fake wire: getMe ok; the FIRST getUpdates returns one owner prompt (that
 * teaches the extension the owner's chat id); later getUpdates long-poll
 * forever. Every call lands in `calls`.
 */
function fakeWire(calls: WireCall[]): { restore: () => void; ownerLearned: () => boolean } {
  let getUpdatesCount = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const blocks = (body.rich_message as { blocks?: unknown[] } | undefined)?.blocks;
    calls.push({ method, body, markdown: blocks ? blocksToPlainText(blocks as TgBlock[]) : "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      getUpdatesCount++;
      if (getUpdatesCount === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 1,
                  date: 1,
                  chat: { id: 42, type: "private" },
                  from: { id: 123456, is_bot: false, first_name: "O" },
                  text: "hi",
                },
              },
            ],
          }),
          { status: 200 },
        );
      // long poll: hangs forever — unless the request is aborted (generation
      // replaced), in which case reject like real fetch does on AbortSignal.
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  return { restore: () => (globalThis.fetch = realFetch), ownerLearned: () => getUpdatesCount >= 2 };
}

test("poller liveness: double session_start → old long-poll aborted, new poller keeps polling (no 409 death)", async (t) => {
  // Emulates Telegram's getUpdates concurrency rule: while one long poll is in
  // flight, a second concurrent getUpdates gets 409 Conflict. The first
  // session_start boots the poller; the second (resume/swap/reload) must abort
  // the old long poll BEFORE its new getUpdates goes out — otherwise the new
  // poll 409s and (on pre-fix code) dies, leaving the bot deaf.
  const calls: WireCall[] = [];
  const getUpdatesOffsets: number[] = [];
  const conflicts: number[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      getUpdatesOffsets.push(body.offset as number);
      if (inFlight) {
        // a second getUpdates while one is in flight → 409 (the incident)
        conflicts.push(body.offset as number);
        return new Response(
          JSON.stringify({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot client is running" }),
          { status: 409 },
        );
      }
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => {
          inFlight = undefined; // an aborted request frees the in-flight slot
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        inFlight = () => {
          inFlight = undefined;
          resolve(new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }));
        };
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  let inFlight: (() => void) | undefined;

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => getUpdatesOffsets.length >= 1, "first generation starts polling");
  // session resume/swap/reload → a second session_start while the first long poll is in flight
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => getUpdatesOffsets.length >= 2, "new generation started polling");
  assert.equal(conflicts.length, 0, "no concurrent getUpdates ever — the old long poll is aborted before the new one starts");
  // Prove the new loop is ALIVE (not 409-dead): resolve its long poll and it
  // must issue the next one.
  inFlight?.();
  await waitFor(() => getUpdatesOffsets.length >= 3, "surviving poller issued its next poll after the double session_start");
});

test("index.ts wiring: events → mirror → client wire (full clean run)", async (t) => {
  const calls: WireCall[] = [];
  const wire = fakeWire(calls);
  t.after(wire.restore);

  // bootstrap (getMe → mirror created); pendingAction is absent (fresh config).
  // The owner prompt's bridge.dispatch throws against the fake ctx (no pi
  // behind it); dispatch's catch swallows it after posting a ⚠ message.
  handlers.get("session_start")!({}, fakeCtx);
  // wait until the first owner update was processed (the 2nd getUpdates went out)
  await waitFor(wire.ownerLearned, "owner chat learned");

  // run 1: the work log
  handlers.get("agent_start")!();
  await waitFor(() => calls.some((c) => c.method === "sendRichMessageDraft"), "draft 1 spawn");
  const spawn = calls.filter((c) => c.method === "sendRichMessageDraft")[0]!;
  assert.equal(spawn.body.can_stop, true, "draft 1 is stoppable");
  assert.equal(spawn.body.keep_on_stop, true, "draft 1 survives Stop (the bot persists it)");

  // Realistic gap: the model takes a moment to start. This matters — the
  // spawn's pump must have finished (and armed its drain at the old window
  // edge) before the first message's forced send extends the window. That is
  // exactly the interleaving that used to deadlock the draft pipeline.
  await sleep(50);

  const toolContent = [
    { type: "thinking", thinking: "check it" },
    { type: "text", text: "Let me check." },
    { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
  ];
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: toolContent } });
  handlers.get("message_end")!({ message: { role: "assistant", content: toolContent, stopReason: "toolUse" } });
  // the pi event's `result` must reach the wire — this is the glue under test
  handlers.get("tool_execution_end")!({
    toolCallId: "c1",
    toolName: "read",
    isError: true,
    result: { content: [{ type: "text", text: "RangeError: boom" }] },
  });
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("RangeError: boom")),
    "tool result on the wire",
  );
  const stamped = calls.filter((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("RangeError: boom")).pop()!;
  assert.ok(stamped.markdown.includes("✖"), "the ✖ stamp is on the wire");

  // the answer
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: [{ type: "text", text: "The answer is 42." }] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "The answer is 42." }], stopReason: "stop" } });

  // the draft's completed state: the full composed message is visible in the
  // draft (log → marker → divider → answer, spinner gone)
  await waitFor(
    () =>
      calls.some(
        (c) =>
          c.method === "sendRichMessageDraft" &&
          c.markdown.includes("Completed ✔️") &&
          c.markdown.includes("The answer is 42."),
      ),
    "completed-state draft",
  );
  const preview = calls
    .filter((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("Completed ✔️"))
    .pop()!;
  assert.ok(!preview.markdown.includes("─"), "no divider between the log and the answer");
  const pOrder = [preview.markdown.indexOf("⚙ read ✖"), preview.markdown.indexOf("Completed ✔️"), preview.markdown.indexOf("The answer is 42.")];
  assert.ok(pOrder.every((i) => i >= 0), `all parts in the preview, got: ${JSON.stringify(preview.markdown)}`);
  assert.ok(pOrder[0]! < pOrder[1]! && pOrder[1]! < pOrder[2]!, `wrong preview order: ${pOrder}`);
  assert.ok(!preview.body.can_stop, "no Stop button on the completed preview (can_stop omitted when false)");
  assert.ok(!preview.markdown.includes("<tg-thinking>"), "the spinner is gone from the preview");

  // the split: m1 = log + Completed ✔️ (the answer is CUT) → m2 = the answer
  await waitFor(() => calls.filter((c) => c.method === "sendRichMessage").length >= 2, "the two persistent sends");
  const richSends = calls.filter((c) => c.method === "sendRichMessage");
  assert.equal(richSends.length, 2, `m1 + m2, got ${richSends.length}`);
  const m1 = richSends[0]!;
  const m2 = richSends[1]!;
  assert.ok(m1.markdown.includes("⚙ read ✖"), "the failed tool block is in m1");
  assert.ok(m1.markdown.includes("Completed ✔️"), "m1 ends with the marker");
  assert.ok(!m1.markdown.includes("The answer is 42."), "the answer is cut from m1");
  assert.ok(!m1.markdown.includes("─"), "no divider in m1");
  assert.equal(m2.markdown, "The answer is 42.", "m2 is the answer, verbatim");
  const draftIdx = calls.indexOf(calls.filter((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("Completed ✔️")).pop()!);
  assert.ok(draftIdx < calls.indexOf(m1) && calls.indexOf(m1) < calls.indexOf(m2), "chronology: completed-state draft → m1 → m2");
});

// ── T6: early draft + auto-compaction lanes (index.ts wiring) ──────────────

test("T6 early draft: the run's draft goes out at prompt acceptance — before any agent event", async (t) => {
  const calls: WireCall[] = [];
  const wire = fakeWire(calls);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(wire.ownerLearned, "owner chat learned");

  // NO agent event has fired in this test — the early draft must already be
  // on the wire (spawned when the prompt was dispatched).
  const drafts = calls.filter((c) => c.method === "sendRichMessageDraft");
  assert.ok(drafts.length >= 1, "the early draft went out before any agent event");
  assert.equal(drafts[0]!.body.can_stop, true, "the early draft is stoppable");

  // agent_start takes over the SAME draft — no second spawn
  const before = drafts.length;
  handlers.get("agent_start")!();
  await sleep(80);
  assert.equal(calls.filter((c) => c.method === "sendRichMessageDraft").length, before, "no new draft at takeover");
});

test("T6 lane 2: auto-compact with a live draft → C1 status in the run's draft, stamped line lands in m1", async (t) => {
  const calls: WireCall[] = [];
  const wire = fakeWire(calls);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(wire.ownerLearned, "owner chat learned");
  assert.ok(calls.some((c) => c.method === "sendRichMessageDraft"), "the early draft is live");

  // pi auto-compacts (threshold) while the early draft is live → lane 2
  handlers.get("session_before_compact")!({
    reason: "threshold",
    preparation: {},
    branchEntries: [],
    willRetry: false,
    signal: new AbortController().signal,
  }, fakeCtx);
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("🗜 Auto-compacting…")),
    "C1 status in the run's draft",
  );

  // success: the auto detail is "before → after tokens" — the "after" is
  // re-derived by index.ts from the public buildSessionContext() +
  // estimateTokens (pi's own internal formula, same number)
  handlers.get("session_compact")!({
    reason: "threshold",
    compactionEntry: {
      id: "e2", parentId: "e1", timestamp: 0, type: "compaction",
      summary: "s", firstKeptEntryId: "e1", tokensBefore: 128432,
    },
    fromExtension: false,
    willRetry: false,
  });
  await waitFor(
    () =>
      calls.some(
        (c) =>
          c.method === "sendRichMessageDraft" &&
          !c.markdown.includes("🗜 Auto-compacting…") &&
          c.markdown.includes("🗜 Context auto-compacted ✔️ 128,432 → 2 tokens"),
      ),
    "stamped narration in the draft (status back to the spinner)",
  );

  // the (continued) run confirms → m1 carries the stamped narration
  handlers.get("agent_start")!();
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" } });
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessage" && c.markdown.includes("🗜 Context auto-compacted ✔️ 128,432 → 2 tokens")),
    "stamped narration in m1",
  );
});

test("T6 lane 2 failure: the draft carries on; a standalone ⚠️ notice goes out (C3); abort w/o message: silent", async (t) => {
  const calls: WireCall[] = [];
  const wire = fakeWire(calls);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(wire.ownerLearned, "owner chat learned");

  // lane 2: auto-compact with the early draft live
  handlers.get("session_before_compact")!({
    reason: "overflow", preparation: {}, branchEntries: [], willRetry: true, signal: new AbortController().signal,
  }, fakeCtx);
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("🗜 Auto-compacting…")),
    "C1 status in the run's draft",
  );

  // it FAILS → the standalone ⚠️ notice (pi's prefixed message verbatim)
  handlers.get("session_compact_failed")!({
    reason: "overflow", aborted: false, errorMessage: "Auto-compaction failed: the model exploded", willRetry: true, fromExtension: false,
  });
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("⚠️ Auto-compaction failed: the model exploded")),
    "standalone ⚠️ notice on the wire",
  );
  const notice = calls.filter((c) => c.method === "sendMessage").pop()!;
  assert.ok(!("parse_mode" in notice.body), "the ⚠️ notice is plain text (no parse_mode)");
  // the live draft is back to the spinner (no C1 status left) — the update
  // is throttled (~1.2 s on the real clock), so wait for it
  await waitFor(
    () => !calls.filter((c) => c.method === "sendRichMessageDraft").pop()!.markdown.includes("🗜 Auto-compacting…"),
    "the draft carries on (status reverted)",
  );

  // an aborted failure WITHOUT a message (teardown/cancel) → silent
  const sendsBefore = calls.filter((c) => c.method === "sendMessage").length;
  handlers.get("session_before_compact")!({
    reason: "threshold", preparation: {}, branchEntries: [], willRetry: false, signal: new AbortController().signal,
  }, fakeCtx);
  await waitFor(
    () => calls.filter((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("🗜 Auto-compacting…")).length >= 2,
    "C1 status again",
  );
  handlers.get("session_compact_failed")!({
    reason: "threshold", aborted: true, willRetry: false, fromExtension: false,
  });
  await sleep(60);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, sendsBefore, "no ⚠️ for a silent abort");
});

test("T6 lane 1: auto-compact with no live draft → standalone draft; finish stamps it and sends the result", async (t) => {
  const calls: WireCall[] = [];
  const wire = fakeWire(calls);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(wire.ownerLearned, "owner chat learned");

  // finish a run first, so NO run draft is live when the auto-compact fires
  handlers.get("agent_start")!();
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
  await waitFor(() => calls.some((c) => c.method === "sendRichMessage" && c.markdown === "ok"), "the run finalized");

  const draftsBefore = calls.filter((c) => c.method === "sendRichMessageDraft").length;
  // no live draft → lane 1: the bridge's standalone draft (id ≥ 1e6, no Stop)
  handlers.get("session_before_compact")!({
    reason: "threshold", preparation: {}, branchEntries: [], willRetry: false, signal: new AbortController().signal,
  }, fakeCtx);
  await waitFor(
    () =>
      calls.filter((c) => c.method === "sendRichMessageDraft").length > draftsBefore &&
      calls.filter((c) => c.method === "sendRichMessageDraft").pop()!.markdown.includes("🗜 Auto-compacting…"),
    "the standalone auto-compact draft",
  );
  const lane1 = calls.filter((c) => c.method === "sendRichMessageDraft").pop()!;
  assert.ok((lane1.body.draft_id as number) >= 1_000_000, "the standalone draft uses a dedicated id space");
  assert.ok(!("can_stop" in lane1.body), "no Stop button on the auto-compact draft");

  // success → stamp + plain-text result
  handlers.get("session_compact")!({
    reason: "threshold",
    compactionEntry: {
      id: "e2", parentId: "e1", timestamp: 0, type: "compaction",
      summary: "s", firstKeptEntryId: "e1", tokensBefore: 128432,
    },
    fromExtension: false,
    willRetry: false,
  });
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "") === "🗜 Context auto-compacted ✔️ 128,432 → 2 tokens"),
    "the plain-text result",
  );
  const stampedDrafts = calls.filter((c) => c.method === "sendRichMessageDraft" && c.markdown.includes("✔️"));
  assert.ok(stampedDrafts.some((c) => (c.body.draft_id as number) >= 1_000_000), "the standalone draft was stamped");

  // a FAILED lane-1 compact → ⚠️ result, stamped draft
  handlers.get("session_before_compact")!({
    reason: "threshold", preparation: {}, branchEntries: [], willRetry: false, signal: new AbortController().signal,
  }, fakeCtx);
  await waitFor(
    () =>
      calls.filter((c) => c.method === "sendRichMessageDraft" && !c.markdown.includes("✔️") && c.markdown.includes("🗜 Auto-compacting…")).length >= 2,
    "the second standalone draft",
  );
  handlers.get("session_compact_failed")!({
    reason: "threshold", aborted: false, errorMessage: "Auto-compaction failed: disk on fire", willRetry: false, fromExtension: false,
  });
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "") === "⚠️ Auto-compaction failed: disk on fire"),
    "the ⚠️ result",
  );
});

// ── dialog mirroring E2E (Option A: the in-place ctx.ui proxy) ─────────────

test("dialog mirroring E2E: extension select → TG buttons → owner tap wins (stamped); terminal key wins (stamped 'terminal')", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  let batch = 0;
  let msgId = 100;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        // teaches the owner chat (42)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" } },
            ],
          }),
          { status: 200 },
        );
      // every later poll hangs until the test resolves it with a batch
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage")
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgId } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  // A FRESH ctx per generation is what pi does (each runner swap creates a
  // new shared ui object) — the proxy must be (re)installed on it.
  let e2ePress: ((v?: string) => void) | undefined;
  let e2eOpened = 0; // how many times the TUI dialog actually opened (a key can only be pressed once it did)
  const e2eCtx = {
    cwd: "/tmp",
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: {
      notify: () => {},
      select: (_title: string, _options?: string[], opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          if (opts?.signal?.aborted) return resolve(undefined);
          const onAbort = () => resolve(undefined);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          e2eOpened++;
          // mimic pi's wrapUIPromptContext: the TUI dialog opening emits ui_prompt_start
          handlers.get("ui_prompt_start")?.({ title: _title });
          e2ePress = (v?: string) => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve(v);
          };
        }),
      confirm: () => Promise.resolve(false),
      input: () => Promise.resolve(undefined),
      editor: () => Promise.resolve(undefined),
    },
    sessionManager: fakeCtx.sessionManager,
  };

  handlers.get("session_start")!({}, e2eCtx);
  // wait until batch 1 was processed (the 2nd getUpdates went out = chat learned)
  await waitFor(() => calls.filter((c) => c.method === "getUpdates").length >= 2, "owner chat learned");

  // 1) TG tap wins: another extension asks via the shared ctx.ui
  const p1 = e2eCtx.ui.select("Pick flavor", ["vanilla", "chocolate"]);
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessage" && JSON.stringify(c.body.reply_markup ?? "").includes("da:1:0")),
    "TG dialog with buttons on the wire",
  );
  resolveLongPoll!([
    {
      update_id: 10,
      callback_query: { id: "cb1", from: { id: 123456, is_bot: false }, data: "da:1:1", message: { message_id: 200, date: 1, chat: { id: 42, type: "private" } } },
    },
  ]);
  assert.equal(await p1, "chocolate", "the extension got the TAPPED option");
  // every callback query is ANSWERED (silent) — otherwise the tapped button
  // keeps Telegram's loading animation
  await waitFor(
    () => calls.some((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cb1"),
    "the tap's callback_query is answered on the wire (stops the button animation)",
  );
  await waitFor(
    () => calls.some((c) => c.method === "editMessageText" && wireText(c).includes("chocolate")),
    "✔️ stamp on the wire (rich edit carries rich_message, not text)",
  );

  // 2) terminal key wins: the TUI answer resolves, the TG message is stamped 'terminal'
  const p2 = e2eCtx.ui.select("Pick again", ["a", "b"]);
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessage" && JSON.stringify(c.body.reply_markup ?? "").includes("da:2:0")),
    "second TG dialog on the wire",
  );
  // The TUI dialog opens only after the TG dialog's send settled — a key can
  // not be pressed before that (the wrapper races the TUI dialog against the
  // phone). Wait for the open, then press.
  await waitFor(() => e2eOpened >= 2, "TUI dialog 2 opened (the press needs an open dialog)");
  e2ePress!("b");
  assert.equal(await p2, "b");
  await waitFor(
    () => calls.some((c) => c.method === "editMessageText" && wireText(c).includes("terminal")),
    "💻 terminal stamp on the wire",
  );

  // 3) ⚠️ dedupe: a TUI-only prompt keeps the “⚠️ terminal prompt” work-log line
  //    (positive control — proves the mirror is in the work phase), but a MIRROR-ed
  //    dialog must not add one (the TG dialog is the notification itself).
  handlers.get("ui_prompt_start")!({ title: "unmirrored prompt" });
  await waitFor(
    () => calls.some((c) => wireText(c).includes("⚠️ terminal prompt: unmirrored prompt")),
    "⚠️ line for the unmirrored prompt (positive control)",
  );
  assert.ok(
    !calls.some((c) => wireText(c).includes("⚠️ terminal prompt: Pick flavor")),
    "no ⚠️ work-log line for the mirrored dialog (the TG dialog is the notification)",
  );
});

test("dialog mirroring follows the output level: mute suppresses, minimal/full mirror (live re-read)", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => {
    handlers.get("session_shutdown")!(); // stop THIS test's poller — it would steal the next test's fake fetch
    globalThis.fetch = realFetch;
  });
  let batch = 0;
  let msgId = 500;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" } },
            ],
          }),
          { status: 200 },
        );
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage")
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgId } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const lvlCtx = {
    cwd: "/tmp",
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: {
      notify: () => {},
      select: (_title: string, _options?: string[], opts?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          if (opts?.signal?.aborted) return resolve(undefined);
          const onAbort = () => resolve(undefined);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          lvlOpened++;
          lvlPress = (v?: string) => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve(v);
          };
        }),
      confirm: () => Promise.resolve(false),
      input: () => Promise.resolve(undefined),
      editor: () => Promise.resolve(undefined),
    },
    sessionManager: fakeCtx.sessionManager,
  };
  let lvlOpened = 0;
  let lvlPress: ((v?: string) => void) | undefined;

  handlers.get("session_start")!({}, lvlCtx);
  await waitFor(() => calls.filter((c) => c.method === "getUpdates").length >= 2, "owner chat learned");

  const ownerMsg = (updateId: number, text: string) => ({
    update_id: updateId,
    message: { message_id: 600 + updateId, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false }, text },
  });
  const hasDialog = (id: number) => calls.some((c) => c.method === "sendRichMessage" && JSON.stringify(c.body.reply_markup ?? "").includes(`da:${id}:0`));
  // Resolve the Nth getUpdates batch — but only after the poller has actually
  // issued it (resolving an already-consumed promise loses the update).
  // Batches: 1 = "hi" (auto), 2 = tap da:1:0, 3 = /level_mute, 4 = /level_minimal, 5 = tap da:2:1.
  const resolveBatch = async (n: number, updates: unknown[]) => {
    await waitFor(() => calls.filter((c) => c.method === "getUpdates").length >= n, `getUpdates batch ${n} issued`);
    resolveLongPoll!(updates);
  };

  // 1) default level=full: the dialog IS mirrored
  const p1 = lvlCtx.ui.select("L-full", ["x", "y"]);
  await waitFor(() => hasDialog(1), "full: TG dialog on the wire");
  await resolveBatch(2, [{ update_id: 10, callback_query: { id: "cb1", from: { id: 123456, is_bot: false }, data: "da:1:0", message: { message_id: 200, date: 1, chat: { id: 42, type: "private" } } } }]);
  assert.equal(await p1, "x", "full: the tapped option reaches the extension");

  // 2) /level_mute (LIVE): the next dialog is NOT mirrored — TUI stays the only interface
  await resolveBatch(3, [ownerMsg(11, "/level_mute")]);
  await waitFor(() => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("🔇")), "/level_mute confirmed");
  const p2 = lvlCtx.ui.select("L-mute", ["a", "b"]);
  await waitFor(() => lvlOpened >= 1, "TUI dialog opened (pass-through at mute)");
  await sleep(150); // a mirror send (there must not be one) would have landed by now
  assert.ok(!hasDialog(2), "mute: no TG dialog for a new prompt");
  lvlPress!("a");
  assert.equal(await p2, "a", "mute: the TUI dialog still works (answer in the terminal)");

  // 3) /level_minimal (LIVE): dialogs are mirrored again
  await resolveBatch(4, [ownerMsg(12, "/level_minimal")]);
  await waitFor(() => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("🔉")), "/level_minimal confirmed");
  // NOTE: the muted p2 consumed no dialog id (show() gates BEFORE nextId++),
  // so this dialog is id 2, not 3.
  const p3 = lvlCtx.ui.select("L-minimal", ["m", "n"]);
  await waitFor(() => hasDialog(2), "minimal: TG dialog on the wire");
  await resolveBatch(5, [{ update_id: 13, callback_query: { id: "cb3", from: { id: 123456, is_bot: false }, data: "da:2:1", message: { message_id: 200, date: 1, chat: { id: 42, type: "private" } } } }]);
  assert.equal(await p3, "n", "minimal: the tapped option reaches the extension");
});

// Incident 2026-09-27: after a network outage the SAME update batch was
// redelivered (regressed offset) and one /stop produced THREE "Nothing to stop"
// replies. With update_id dedupe the replay must be answered exactly once.
test("replayed /stop update (regressed offset) is answered exactly once", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => {
    handlers.get("session_shutdown")!(); // stop THIS test's poller
    globalThis.fetch = realFetch;
    cmdCtxFake = { ui: { notify: () => {} } }; // restore the minimal default
  });
  let batch = 0;
  let msgId = 800;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  const stopUpdate = {
    update_id: 900,
    message: { message_id: 900, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false }, text: "/stop" },
  };
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      batch++;
      // Batches 1 AND 2 carry the SAME update (the replay); batch 3+ long-polls.
      if (batch <= 2)
        return new Response(JSON.stringify({ ok: true, result: [stopUpdate] }), { status: 200 });
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage")
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgId } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const ctx = {
    cwd: "/tmp",
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: { notify: () => {} },
    sessionManager: fakeCtx.sessionManager,
  };
  cmdCtxFake = ctx; // the stop dispatch reads ctx.isIdle() through the adapter
  handlers.get("session_start")!({}, ctx);
  const idleAcks = () => calls.filter((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("Nothing to stop"));
  await waitFor(() => idleAcks().length >= 1, "first idle-ack sent");
  await sleep(400); // a duplicate dispatch from the replayed update would have landed by now
  assert.equal(idleAcks().length, 1, "the replayed /stop update must NOT be answered a second time");
});

// ── inline command picker E2E (index.ts wiring) ────────────────────────────

test("inline picker E2E: inline_query → articles + nonces; chosen_inline_result → executes the command", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => {
    handlers.get("session_shutdown")!(); // stop THIS test's poller
    globalThis.fetch = realFetch;
  });
  let batch = 0;
  let msgId = 900;
  let failedIq4 = false;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" } },
            ],
          }),
          { status: 200 },
        );
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage")
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgId } }), { status: 200 });
    // the first answer for iq4 is REJECTED (400) — the client's spinner must
    // still be cleared by a fallback EMPTY answer for the same query id
    if (method === "answerInlineQuery" && body.inline_query_id === "iq4" && !failedIq4) {
      failedIq4 = true;
      return new Response(
        JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: simulated rejection" }),
        { status: 400 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const ctx = { cwd: "/tmp", mode: "tui", hasUI: true, isIdle: () => true, ui: { notify: () => {} }, sessionManager: fakeCtx.sessionManager };
  handlers.get("session_start")!({}, ctx);
  await waitFor(() => calls.filter((c) => c.method === "getUpdates").length >= 2, "owner chat learned");

  // allowed_updates must include the two inline update types (Bot API)
  const firstPoll = calls.find((c) => c.method === "getUpdates")!;
  assert.ok((firstPoll.body.allowed_updates as string[]).includes("inline_query"), "polls for inline_query");
  assert.ok((firstPoll.body.allowed_updates as string[]).includes("chosen_inline_result"), "polls for chosen_inline_result");

  // 1) the owner's inline search → answerInlineQuery with the command table
  const resolveBatch = async (n: number, updates: unknown[]) => {
    await waitFor(() => calls.filter((c) => c.method === "getUpdates").length >= n, `getUpdates batch ${n} issued`);
    resolveLongPoll!(updates);
  };
  await resolveBatch(2, [
    { update_id: 20, inline_query: { id: "iq1", from: { id: 123456 }, query: "m", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq1"), "the inline query is answered");
  const answer = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq1")!;
  const results = answer.body.results as { id: string; title: string; input_message_content: { message_text: string } }[];
  const mcp = results.find((r) => r.title === "/mcp")!;
  assert.ok(mcp, "the /mcp extension command is in the results");
  assert.ok(!results.some((r) => r.title === "/model"), "the /model built-in is a duplicate of /models — NOT listed (List A)");
  assert.equal(mcp.input_message_content.message_text, "/mcp", "the tap auto-sends the bare command (no emoji, no description)");
  assert.equal(answer.body.is_personal, true, "results are per-user (no cross-user cache leak)");
  assert.ok(!("reply_markup" in mcp), "the article carries NO Run button (2026-10-11 — no zombie button on the auto-sent card)");
  assert.ok(/^c[a-z0-9]{1,32}$/.test(mcp.id), "the result id is c<nonce> (the pending-runs key)");

  // 2) the owner taps it → chosen_inline_result → the resource command runs
  //    (mcp → cmdSend → pi.sendUserMessage("/mcp") — the normal dispatch path)
  //    the resource dispatch reads ctx.isIdle() through the adapter
  cmdCtxFake = { ui: { notify: () => {} }, isIdle: () => true };
  await resolveBatch(3, [
    {
      update_id: 21,
      chosen_inline_result: {
        from: { id: 123456 },
        chat_type: "private",
        query: "m",
        result_id: mcp.id,
      },
    },
  ]);
  await waitFor(() => sentMessages.includes("/mcp"), "the chosen resource command is dispatched via sendUserMessage");
  assert.ok(sentMessages.includes("/mcp"), "the tap executed /mcp exactly once through the message path");

  // 3) a NON-owner inline search gets an empty answer (nothing leaks)
  await resolveBatch(4, [
    { update_id: 22, inline_query: { id: "iq2", from: { id: 999 }, query: "", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq2"), "the non-owner query is answered");
  const answer2 = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq2")!;
  assert.deepEqual(answer2.body.results, [], "non-owner gets zero results");
  assert.equal(answer2.body.is_personal, true, "the empty answer is per-user too");

  // 4) the owner's query matching NOTHING → an EMPTY answer (the client's
  //    spinner must clear so the user can press Enter and send the raw text
  //    — e.g. "/mcp serve …" — as an ordinary message)
  await resolveBatch(5, [
    { update_id: 23, inline_query: { id: "iq3", from: { id: 123456 }, query: "zzz-no-match", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq3"), "the no-match query is answered");
  const answer3 = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq3")!;
  assert.deepEqual(answer3.body.results, [], "no match → empty results (the spinner clears)");

  // 5) a REJECTED answer must still end in an empty answer — the spinner
  //    must ALWAYS clear, whatever the API did to the first attempt. Query
  //    "qu" now matches NOTHING (List A removed /quit from the list), so
  //    this also proves the empty-primary case: even an empty answer that
  //    fails is retried empty (otherwise the spinner would never clear).
  await resolveBatch(6, [
    { update_id: 24, inline_query: { id: "iq4", from: { id: 123456 }, query: "qu", chat_type: "private" } },
  ]);
  await waitFor(
    () => calls.filter((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq4").length >= 2,
    "the rejected answer is followed by an empty fallback answer",
  );
  const iq4Fallback = calls.filter((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq4").pop()!;
  assert.deepEqual(iq4Fallback.body.results, [], "the fallback answer is empty");

  // 6) '<command> <args>' → a SINGLE run-as-typed result: the tap auto-sends
  //    the full typed text, which the router executes (t-id: the
  //    chosen_inline_result for it is ignored — no double execution)
  await resolveBatch(7, [
    { update_id: 25, inline_query: { id: "iq5", from: { id: 123456 }, query: "compact be brief", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq5"), "the args query is answered");
  const answer5 = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq5")!;
  const r5 = answer5.body.results as { id: string; title: string; input_message_content: { message_text: string }; reply_markup?: unknown }[];
  assert.equal(r5.length, 1, "exactly one result (the run-as-typed entry)");
  assert.ok(r5[0]!.id.startsWith("t"), "t-id — NOT executed via chosen_inline_result");
  assert.equal(r5[0]!.input_message_content.message_text, "/compact be brief", "the tap auto-sends the full typed command");
  assert.equal(r5[0]!.reply_markup, undefined, "no ▶ Run button — the auto-send IS the execution");

  // 7) unknown command + args → empty answer (the spinner clears)
  await resolveBatch(8, [
    { update_id: 26, inline_query: { id: "iq6", from: { id: 123456 }, query: "definitely-not-a-command serve x", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq6"), "the unknown-args query is answered");
  const answer6 = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq6")!;
  assert.deepEqual(answer6.body.results, [], "unknown command with args → no results");

  // 8) the hint appears the moment the query EXACTLY matches a name (the
  //    client strips the trailing space, so "command+space" arrives as the
  //    bare name) — before any argument character is typed
  await resolveBatch(9, [
    { update_id: 27, inline_query: { id: "iq7", from: { id: 123456 }, query: "mcp", chat_type: "private" } },
  ]);
  await waitFor(() => calls.some((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq7"), "the exact-name query is answered");
  const answer7 = calls.find((c) => c.method === "answerInlineQuery" && c.body.inline_query_id === "iq7")!;
  const r7 = answer7.body.results as { id: string; title: string; description?: string }[];
  const mcpItem = r7.find((r) => r.title === "/mcp")!;
  assert.ok(mcpItem.description!.toLowerCase().includes("tap to send"), "the keep-typing hint on the exact match");
});

// ── inline-mode-off warning: EVENT-DRIVEN (pairing / /tg:config only) ──

const inlineModeOffWire = (calls: WireCall[]): void => {
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb", supports_inline_queries: false } }),
        { status: 200 },
      );
    if (method === "getUpdates")
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
};

test("startup: inline mode off → NO TUI warning (2026-10-11: event-driven only — the /help footer is the standing signal)", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  inlineModeOffWire(calls);
  uiNotices.length = 0;
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => calls.some((c) => c.method === "getMe"), "getMe ran on startup");
  await sleep(50); // give any (buggy) startup warning time to land
  assert.ok(!uiNotices.some((n) => String(n.text).includes("INLINE MODE IS DISABLED")), "no per-restart nag");
});

test("/tg:config: inline mode off → the TUI warning fires (event-driven, 2026-10-11)", async (t) => {
  const calls: WireCall[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  inlineModeOffWire(calls);
  const notices: { text: string; level?: string }[] = [];
  const cfgCtx = { ui: { notify: (text: string, level?: string) => notices.push({ text, level }) } };
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => calls.some((c) => c.method === "getMe"), "startup getMe");
  assert.ok(tgConfigCommand, "the /tg:config command is registered");
  await tgConfigCommand.handler("123456:AAFAKEAAFAKEAAFAKEAAFAKE", cfgCtx); // <digits>:<20+ alnum>
  assert.ok(notices.some((n) => String(n.text).includes("INLINE MODE IS DISABLED") && n.level === "warning"), "the config-time warning fired");
  assert.ok(notices.some((n) => String(n.text).includes("token saved")), "the normal config notice still fires");
});

test("sent message ids persist to the config file (regression: /new's Clear must see the PRE-replacement messages, not just the post-/new ack+card)", async (t) => {
  // The user's live bug: /new replaces the session → session_start rebuilds
  // TelegramState from cfg.sentMessageIds — but persist() never synced the
  // live state's ids into cfg, so the restore saw an empty list and "Clear"
  // only deleted the messages sent AFTER the replacement.
  const calls: (WireCall & { msgId?: number })[] = [];
  let nextId = 1000;
  let getUpdatesCount = 0;
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const blocks = (body.rich_message as { blocks?: unknown[] } | undefined)?.blocks;
    const call: WireCall & { msgId?: number } = { method, body, markdown: blocks ? blocksToPlainText(blocks as TgBlock[]) : "" };
    calls.push(call);
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      getUpdatesCount++;
      if (getUpdatesCount === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 1,
                  date: 1,
                  chat: { id: 42, type: "private" },
                  from: { id: 123456, is_bot: false, first_name: "O" },
                  text: "hi",
                },
              },
            ],
          }),
          { status: 200 },
        );
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage") {
      call.msgId = ++nextId;
      return new Response(JSON.stringify({ ok: true, result: { message_id: call.msgId } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => getUpdatesCount >= 2, "owner chat learned");

  // A clean run: the persistent finalization sends must be tracked AND persisted.
  // The answer carries a UNIQUE marker so I can identify MY sends — other tests
  // in this file share the module + globalThis.fetch and can leave in-flight
  // sends that land in `calls` but were tracked to an older generation's state.
  const MARKER = "persist-probe-7f3a";
  handlers.get("agent_start")!();
  await sleep(50);
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: MARKER }], stopReason: "stop" } });
  await waitFor(() => calls.some((c) => c.method === "sendRichMessage" && c.markdown.includes(MARKER)), "the answer's persistent send");

  // Wait until every persistent send carrying MY marker is in the config file.
  const persisted = (): number[] =>
    (JSON.parse(readFileSync(join(agentDir, "pi-tg.json"), "utf-8")) as { sentMessageIds?: number[] }).sentMessageIds ?? [];
  await waitFor(() => {
    const mine = calls.filter((c) => (c.method === "sendMessage" || c.method === "sendRichMessage") && c.markdown.includes(MARKER) && c.msgId !== undefined);
    if (mine.length === 0) return false;
    return mine.every((c) => persisted().includes(c.msgId!));
  }, "my persistent sends' ids persisted to the config file");
  const mine = calls.filter((c) => (c.method === "sendMessage" || c.method === "sendRichMessage") && c.markdown.includes(MARKER) && c.msgId !== undefined);
  assert.ok(mine.length >= 1, "the bot sent at least one persistent message carrying my marker");
  for (const c of mine)
    assert.ok(persisted().includes(c.msgId!), `message id ${c.msgId} is in the persisted sentMessageIds (got ${JSON.stringify(persisted())})`);
});

test("baseline: native stop button — the plugin KEEPS sending run drafts afterwards (real wiring, fake wire)", async (t) => {
  // Faithful sequence: prompt → streaming draft (can_stop) → user presses the
  // NATIVE stop button (stopped_message_generation) → pi aborts (message_end
  // "aborted" + agent_end + agent_settled) → new prompt → the run's draft
  // must go out again. PROVES the mirror/bridge/poller fully recover after a
  // native stop — the 2026-10 "no more drafts after Stop" field report is
  // therefore NOT plugin state: the wire keeps carrying sendRichMessageDraft
  // (always draft_id 1) for subsequent runs.
  const calls: (WireCall & { msgId?: number })[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  // controllable run state for the bridge's stop path (pi.isIdle / ctx.abort) —
  // the adapter's ctx() prefers the COMMAND ctx (stored when the /tg command
  // handler ran), so swap cmdCtxFake (like the /stop test), not fakeCtx.
  let running = false;
  const origCmdCtx = cmdCtxFake;
  t.after(() => (cmdCtxFake = origCmdCtx));
  cmdCtxFake = {
    cwd: "/tmp",
    ui: { notify: () => {} },
    isIdle: () => !running,
    abort: () => {
      running = false;
    },
  };

  let getUpdatesCount = 0;
  let nextId = 9100;
  const ownerMsg = (text: string, update_id: number, message_id: number) => ({
    update_id,
    message: { message_id, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text },
  });
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const blocks = (body.rich_message as { blocks?: unknown[] } | undefined)?.blocks;
    const call: WireCall & { msgId?: number } = { method, body, markdown: blocks ? blocksToPlainText(blocks as TgBlock[]) : "" };
    calls.push(call);
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      getUpdatesCount++;
      if (getUpdatesCount === 1) return new Response(JSON.stringify({ ok: true, result: [ownerMsg("hi", 1, 1)] }), { status: 200 });
      if (getUpdatesCount === 2) {
        // The server echoes the id of the draft whose Stop button was pressed
        // (arrives as a string) — model that with the id actually sent.
        const lastDraft = [...calls].reverse().find((c) => c.method === "sendRichMessageDraft");
        return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, stopped_message_generation: { chat: { id: 42, type: "private" }, draft_id: String(lastDraft?.body.draft_id ?? 1) } }] }), { status: 200 });
      }
      if (getUpdatesCount === 3) return new Response(JSON.stringify({ ok: true, result: [ownerMsg("next", 3, 3)] }), { status: 200 });
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage") {
      call.msgId = ++nextId;
      return new Response(JSON.stringify({ ok: true, result: { message_id: call.msgId } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  // the run is live from the moment the prompt is dispatched — the first
  // getUpdates ("hi") is already in flight, so this must be set NOW or the
  // stop update races ahead and sees an idle session.
  running = true;
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => calls.some((c) => c.method === "sendRichMessageDraft"), "early draft for run 1");
  const draftsAfterRun1 = calls.filter((c) => c.method === "sendRichMessageDraft").length;

  // pi events for a streaming assistant message
  handlers.get("agent_start")!();
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: [{ type: "text", text: "working " }] } });
  await sleep(50);

  // user presses the NATIVE stop button on the draft
  await waitFor(() => getUpdatesCount >= 2, "poller picks up stopped_message_generation");
  await waitFor(() => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("⏹️")), "the ⏹️ Stopping… ack");
  assert.equal(running, false, "ctx.abort() was called");

  // pi finishes the aborted run: aborted message_end + agent_end + settled
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "working " }], stopReason: "aborted" } });
  handlers.get("agent_end")!({ messages: [] });
  handlers.get("agent_settled")!();
  await sleep(50);

  // a NEW request — its draft must go out
  await waitFor(() => getUpdatesCount >= 3, "poller picks up the new prompt");
  await waitFor(
    () => calls.filter((c) => c.method === "sendRichMessageDraft").length > draftsAfterRun1,
    "a draft for the SECOND run",
  );

  // the stop state must be cleared on the WIRE: the first draft send after the
  // native stop goes out can_stop=false (the one-time RESET packet — a
  // can_stop=true send to a just-stopped id is filtered by Telegram and renders
  // nothing, the 2026-10 field report), and every send after the reset resumes
  // can_stop=true. Let run 2 stream so the resume is observable (the harness
  // throttles draft updates by streamEditMs).
  const stopIdx = calls.findIndex((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("⏹️"));
  assert.ok(stopIdx >= 0, "the ⏹️ Stopping… ack was sent");
  handlers.get("agent_start")!();
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_update")!({ message: { role: "assistant", content: [{ type: "text", text: "run2 " }] } });
  await waitFor(
    () => calls.filter((c) => c.method === "sendRichMessageDraft" && calls.indexOf(c) > stopIdx).length >= 2,
    "run 2's streaming update after its early draft",
  );

  // 1) within a run the draft keeps ONE id (animated refresh) — a random id in
  //    the run lane (1..999_999, below the compact lane 1_000_000+seq).
  const drafts = calls.filter((c) => c.method === "sendRichMessageDraft");
  const id1 = Number(drafts[0]!.body.draft_id);
  assert.ok(Number.isInteger(id1) && id1 >= 1 && id1 < 1_000_000, `run 1's draft id ${id1} is in 1..999_999 (below the compact lane)`);
  const beforeStop = drafts.filter((c) => calls.indexOf(c) <= stopIdx);
  assert.ok(beforeStop.every((c) => c.body.draft_id === id1), "run 1's drafts all keep the same id (stable within a run — never per-run ids)");
  // 2) the STOPPED id is never reused: run 2 streams on a FRESH id, stoppable
  //    from its first frame (a fresh, live stream).
  const afterStop = drafts.filter((c) => calls.indexOf(c) > stopIdx);
  assert.ok(afterStop.every((c) => c.body.draft_id !== id1), "run 2 streams on a FRESH id (the stopped id is dead server-side — never reused)");
  assert.equal(afterStop[0]!.body.can_stop, true, "the fresh stream is stoppable from its first frame");
});

test("smoke: session card carries a 💲 cost line when the session branch has cost (real wiring, fake wire)", async (t) => {
  // End-to-end: wiring.ts's branch walk (cost over ALL cost-bearing entries)
  // feeds statusBlocks' conditional line. The smoke's fakeCtx has no
  // getBranch → give it a branch with one paid assistant message + a
  // cache-warm usage entry (0.45 + 0.015 = 0.465 → the 3-decimal band),
  // fire session_start, and inspect the card.
  const calls: (WireCall & { msgId?: number })[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  // The shared module-level fakeCtx: override getBranch for this test ONLY —
  // restore it so the branch doesn't leak into the next test's cards.
  const sm = fakeCtx.sessionManager as { getBranch?: () => unknown[] };
  t.after(() => {
    sm.getBranch = undefined;
  });
  sm.getBranch = () => [
    { type: "message", message: { role: "assistant", usage: { input: 1000, output: 100, cost: { total: 0.45 } } } },
    { type: "usage", kind: "cache_warm", usage: { cost: { total: 0.015 } } },
  ];
  // The card is only posted on session_start for a pending action (/new or a
  // session switch) — seed one into the shared config file; session_start
  // re-loads cfg, and onSessionReplaced clears it. Restore the file after.
  const cfgPath = join(agentDir, "pi-tg.json");
  const cfgBefore = readFileSync(cfgPath, "utf-8");
  t.after(() => writeFileSync(cfgPath, cfgBefore));
  writeFileSync(
    cfgPath,
    JSON.stringify({ ...JSON.parse(cfgBefore), pendingAction: { type: "new", chatId: 42 } }),
  );

  let getUpdatesCount = 0;
  let nextId = 9000;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const method = String(url).split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const blocks = (body.rich_message as { blocks?: unknown[] } | undefined)?.blocks;
    const call: WireCall & { msgId?: number } = { method, body, markdown: blocks ? blocksToPlainText(blocks as TgBlock[]) : "" };
    calls.push(call);
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      getUpdatesCount++;
      if (getUpdatesCount === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 1,
                  date: 1,
                  chat: { id: 42, type: "private" },
                  from: { id: 123456, is_bot: false, first_name: "O" },
                  text: "hi",
                },
              },
            ],
          }),
          { status: 200 },
        );
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
    if (method === "sendMessage" || method === "sendRichMessage") {
      call.msgId = ++nextId;
      return new Response(JSON.stringify({ ok: true, result: { message_id: call.msgId } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => calls.some((c) => c.method === "sendRichMessage"), "the session card");
  const card = calls.find((c) => c.method === "sendRichMessage")!.markdown;
  assert.ok(card.includes("💲 cost: $0.465"), `the card carries the summed cost line (got: ${card})`);
  assert.ok(card.includes("🪙 tokens: ↑1k ↓100"), "the tokens line is intact");
});

// ── Task 5: pi_tg_send_file tool, visibility gate, inbound photo dispatch ──

/** The paired config the smoke tests agree on (written before each session_start). */
const PAIRED_CFG = { botToken: "TEST-TOKEN", ownerId: 123456, level: "full" };
/** A fake wire with a scripted long poll: batch 1 teaches the owner chat,
 *  later batches hang until the test resolves them. Every message-sending
 *  call gets a fresh message_id that is echoed back into `calls`. */
async function drainBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function scriptedWire(calls: { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array }[]): {
  resolveLongPoll: (updates: unknown[]) => void;
  getUpdatesCount: () => number;
  holdSendDocument: (gate: Promise<void>) => void;
} {
  let batch = 0;
  let nextId = 9000;
  let resolveLongPoll: (updates: unknown[]) => void = () => {};
  let holdSendDocumentGate: Promise<void> | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    let body: Record<string, unknown> | FormData;
    let bodyBytes: Uint8Array | undefined;
    if (init?.body instanceof ReadableStream) {
      bodyBytes = await drainBody(init.body as ReadableStream<Uint8Array>);
      body = {};
    } else if (init?.body instanceof FormData) body = init.body;
    else {
      try { body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>; } catch { body = {}; }
    }
    const blocks = !(body instanceof FormData) ? (body as { rich_message?: { blocks?: unknown[] } }).rich_message?.blocks : undefined;
    const call = { method, body, markdown: blocks ? blocksToPlainText(blocks as TgBlock[]) : "", bodyBytes } as { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array };
    calls.push(call);
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 1,
                message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" },
              },
            ],
          }),
          { status: 200 },
        );
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates: unknown[]) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    if (method === "sendDocument" && holdSendDocumentGate) {
      // Hold the response open so a test can drive a queued prompt while m3 is in flight.
      await holdSendDocumentGate;
    }
    if (method === "sendMessage" || method === "sendRichMessage" || method === "sendDocument") {
      call.id = ++nextId;
      return new Response(JSON.stringify({ ok: true, result: { message_id: call.id } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  return {
    resolveLongPoll: (updates) => resolveLongPoll(updates),
    getUpdatesCount: () => batch,
    holdSendDocument: (gate) => { holdSendDocumentGate = gate; },
  };
}
test("smoke: pi_tg_send_file visibility tracks paired && level !== mute", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const calls: { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array }[] = [];
  const wire = scriptedWire(calls);
  const ownerMsg = (updateId: number, text: string) => ({
    update_id: updateId,
    message: { message_id: 600 + updateId, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false }, text },
  });
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");

  // paired + full at session_start → the tool is active
  assert.ok(activeTools.includes("pi_tg_send_file"), "paired + full: the tool is active");

  // /level_mute → the tool is removed
  await waitFor(() => wire.getUpdatesCount() >= 2, "batch issued");
  wire.resolveLongPoll([ownerMsg(11, "/level_mute")]);
  await waitFor(() => calls.some((c) => c.method === "sendMessage" && String((c.body as { text?: string }).text ?? "").includes("🔇")), "/level_mute confirmed");
  assert.ok(!activeTools.includes("pi_tg_send_file"), "mute: the tool is dropped");

  // /level_minimal → the tool is re-added
  await waitFor(() => wire.getUpdatesCount() >= 3, "batch issued");
  wire.resolveLongPoll([ownerMsg(12, "/level_minimal")]);
  await waitFor(() => calls.some((c) => c.method === "sendMessage" && String((c.body as { text?: string }).text ?? "").includes("🔉")), "/level_minimal confirmed");
  assert.ok(activeTools.includes("pi_tg_send_file"), "minimal: the tool is re-added");

  // /tg:unpair → the tool is dropped
  await tgUnpairCommand!.handler("", fakeCtx);
  assert.ok(!activeTools.includes("pi_tg_send_file"), "unpaired: the tool is dropped");
});
test("smoke: inbound compressed photo downloads, writes temp file, and dispatches literal [TextContent, ImageContent]", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const calls: { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array }[] = [];
  let batch = 0;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    calls.push({ method, body: init?.body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getFile")
      return new Response(JSON.stringify({ ok: true, result: { file_id: "photoFileId", file_path: "photos/file_0.jpg", file_unique_id: "u1", file_size: jpegBytes.length } }), { status: 200 });
    if (u.includes("/file/bot"))
      return new Response(jpegBytes, { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        return new Response(JSON.stringify({ ok: true, result: [{
          update_id: 1,
          message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" },
        }] }), { status: 200 });
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates: unknown[]) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const beforeDispatches = contentMessages.length;
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => batch >= 2, "owner chat learned");
  // the owner sends a compressed photo with the literal caption "/login broken"
  await waitFor(() => batch >= 2, "batch issued");
  resolveLongPoll!([{
    update_id: 2,
    message: {
      message_id: 700,
      date: 1,
      chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      caption: "/login broken",
      photo: [{ file_id: "photoFileId", file_unique_id: "u1", width: 90, height: 90 }],
    },
  }]);
  await waitFor(
    () => contentMessages.slice(beforeDispatches).some((m) => Array.isArray(m.content) && (m.content as unknown[]).length === 2),
    "photo dispatched",
  );
  const dispatched = contentMessages.slice(beforeDispatches).find((m) => Array.isArray(m.content) && (m.content as unknown[]).length === 2)!;
  const [textPart, imagePart] = dispatched.content as [{ type: string; text: string }, { type: string; data: string; mimeType: string }];
  assert.equal(textPart.type, "text");
  assert.equal(dispatched.opts && (dispatched.opts as { expandPromptTemplates?: boolean }).expandPromptTemplates, false, "literal caption dispatch");
  const m = /^\/login broken\n\n\[Attached image: (.*)\]$/.exec(textPart.text);
  assert.ok(m, `text is caption + attachment line: ${textPart.text}`);
  assert.equal(imagePart.type, "image");
  assert.equal(imagePart.mimeType, "image/jpeg");
  const persisted = readFileSync(m![1]!);
  assert.deepEqual([...persisted], [...jpegBytes], "the persisted file holds the downloaded bytes");
  assert.equal(imagePart.data, Buffer.from(jpegBytes).toString("base64"), "the image part carries the same bytes");
});

// ── Inbound documents + multi-file coalescing (E2E) ──

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);
const XLSX_BYTES = new TextEncoder().encode("PK\\x03\\x04xlsx");

/** A media-aware fake wire: batch 1 teaches the owner chat; later batches hang
 *  until resolveLongPoll; getFile + /file/bot serve per-file bytes. */
function mediaWire(
  calls: { method: string; body: unknown; markdown: string }[],
  fileBytes: Record<string, Uint8Array>,
  learn = true,
): { restore: () => void; getUpdatesCount: () => number; resolveLongPoll: (updates: unknown[]) => void } {
  let batch = 0;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getFile") {
      const fileId = body.file_id as string;
      return new Response(JSON.stringify({ ok: true, result: { file_id: fileId, file_path: `files/${fileId}.bin`, file_unique_id: `u-${fileId}`, file_size: 100 } }), { status: 200 });
    }
    if (u.includes("/file/bot")) {
      const path = u.slice(u.indexOf("/file/bot") + "/file/bot".length).split("/").pop() ?? "";
      const bytes = fileBytes[`files/${path}`];
      if (!bytes) return new Response("not found", { status: 404 });
      return new Response(bytes, { status: 200 });
    }
    if (method === "getUpdates") {
      batch++;
      if (batch === 1 && learn)
        return new Response(JSON.stringify({ ok: true, result: [{
          update_id: 1,
          message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" },
        }] }), { status: 200 });
      if (batch === 1 && !learn)
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates: unknown[]) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  return {
    restore: () => { globalThis.fetch = realFetch; },
    getUpdatesCount: () => batch,
    resolveLongPoll: (updates: unknown[]) => resolveLongPoll!(updates),
  };
}

test("smoke: 12-document upload (10× g1 + 2× g2, PNG + xlsx mix) coalesces into ONE literal prompt (Review Focus #3)", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = {};
  for (let n = 1; n <= 12; n++) fileBytes[`files/f${n}.bin`] = n % 2 === 1 ? PNG_BYTES : XLSX_BYTES;
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");
  const docMsg = (n: number, group: string, caption?: string) => ({
    update_id: 100 + n,
    message: {
      message_id: 200 + n,
      date: 1,
      chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: group,
      ...(caption ? { caption } : {}),
      document: {
        file_id: `f${n}`,
        file_unique_id: `u${n}`,
        file_name: n % 2 === 1 ? `img${n}.png` : `data${n}.xlsx`,
        mime_type: n % 2 === 1 ? "image/png" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        file_size: 100,
      },
    },
  });
  // 10 items in album g1, 2 in g2 (the overflow group), caption on item 1 —
  // all in ONE long-poll batch, like a real multi-file upload.
  wire.resolveLongPoll([
    docMsg(1, "g1", "check all of these"),
    ...Array.from({ length: 9 }, (_, i) => docMsg(i + 2, "g1")),
    docMsg(11, "g2"),
    docMsg(12, "g2"),
  ]);
  const beforeDispatches = contentMessages.length;
  await waitFor(
    () => contentMessages.length > beforeDispatches,
    "the coalesced batch dispatches after the 1.5 s window",
    15000,
  );
  // Let any (incorrect) early dispatches land too, then assert there was exactly ONE.
  await sleep(300);
  assert.equal(contentMessages.length, beforeDispatches + 1, "ONE prompt for the whole 12-file upload — never one per file");
  const dispatched = contentMessages[beforeDispatches]!;
  assert.equal(dispatched.opts && (dispatched.opts as { expandPromptTemplates?: boolean }).expandPromptTemplates, false, "literal — never template-expanded");
  const content = dispatched.content as { type: string; text?: string; data?: string; mimeType?: string }[];
  assert.equal(content[0]!.type, "text");
  const lines = content[0]!.text!.split("\n");
  assert.equal(lines[0], "check all of these", "the caption leads the prompt");
  assert.equal(lines.length, 14, "caption + blank line + 12 attachment lines");
  for (let n = 1; n <= 12; n++) {
    const kind = n % 2 === 1 ? "image" : "file";
    const name = n % 2 === 1 ? `img${n}.png` : `data${n}.xlsx`;
    assert.match(lines[2 + (n - 1)]!, new RegExp(`^\\[Attached ${kind}: .*file-42-${200 + n}-${name}\\]$`), `line for item ${n}: ${lines[2 + (n - 1)]}`);
  }
  const images = content.filter((c) => c.type === "image");
  assert.equal(images.length, 6, "the six PNG documents become image parts; the xlsx files stay path-only");
  for (const img of images) {
    assert.equal(img.mimeType, "image/png");
    assert.equal(img.data, Buffer.from(PNG_BYTES).toString("base64"), "magic-byte-verified PNG bytes ride along");
  }
  assert.equal(calls.filter((c) => c.method === "getFile").length, 12, "every file was downloaded exactly once");
  // the persisted files hold the exact downloaded bytes
  const firstLine = lines[2]!; // item 1 → img1.png
  const path = /\[Attached image: (.*)\]$/.exec(firstLine)![1]!;
  assert.deepEqual([...readFileSync(path)], [...PNG_BYTES], "exact bytes on disk");
});

test("smoke: a plain text message while a media_group_id batch is open flushes the batch BEFORE the text prompt (Review Focus #5)", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = { "files/f1.bin": PNG_BYTES };
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes);
  t.after(wire.restore);

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");
  // an album item opens the coalescing window (1.5 s)
  wire.resolveLongPoll([{
    update_id: 101,
    message: {
      message_id: 301, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await sleep(200); // inside the window — the batch is still open
  const beforeDispatches = contentMessages.length;
  const sentBefore = sentMessages.length;
  // the owner types a plain text message while the batch is open — wait for
  // the poller to re-enter (batch 3 hangs) BEFORE resolving it, so the
  // update never races the poll-loop re-entry
  await waitFor(() => wire.getUpdatesCount() >= 3, "the poller re-entered after the album item");
  wire.resolveLongPoll([{
    update_id: 102,
    message: {
      message_id: 302, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      text: "hello world",
    },
  }]);
  // The flush is AWAITED before the text prompt dispatches: the batch lands
  // first (within milliseconds — the fake download is instant), and the text
  // prompt is still queued behind it when the batch arrives.
  await waitFor(
    () => contentMessages.length > beforeDispatches,
    "the open batch flushes when the text message arrives",
    5000,
  );
  assert.ok(!sentMessages.slice(sentBefore).includes("hello world"), "the text prompt has NOT dispatched yet — it is queued behind the batch");
  const dispatched = contentMessages[beforeDispatches]!;
  const content = dispatched.content as { type: string; text?: string }[];
  assert.match(content[0]!.text!, /^\[Attached image: .*file-42-301-img1\.png\]$/);
  // the text prompt dispatches afterwards (the run-start fallback releases it)
  await waitFor(() => sentMessages.slice(sentBefore).includes("hello world"), "the text prompt dispatches after the batch", 10000);
});

test("smoke: /stop while idle with a pending collector batch clears it — ⏹️ reply, and the batch never dispatches (Review Focus #5)", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  // Pre-seed the owner chat (reload path) — no learn prompt, so the
  // session is TRULY idle here (no preflight window) when /stop arrives.
  writeFileSync(cfgPath, JSON.stringify({ ...PAIRED_CFG, ownerChatId: 42 }));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = { "files/f1.bin": PNG_BYTES };
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes, false); // no learn prompt — the owner chat is pre-seeded
  t.after(wire.restore);

  handlers.get("session_start")!({ reason: "reload" }, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "batch issued (pre-seeded)");
  wire.resolveLongPoll([{
    update_id: 101,
    message: {
      message_id: 301, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await sleep(200); // inside the window
  // the owner sends /stop while idle — wait for the poller to re-enter
  // (batch 3 hangs) BEFORE resolving it
  await waitFor(() => wire.getUpdatesCount() >= 3, "the poller re-entered after the album item");
  wire.resolveLongPoll([{
    update_id: 102,
    message: {
      message_id: 302, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      text: "/stop",
    },
  }]);
  const beforeDispatches = contentMessages.length;
  const sentBefore = sentMessages.length;
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && (c.body as { text?: string }).text === "⏹️ Cleared queued message(s)."),
    "the /stop reply lands",
    5000,
  );
  // the coalescing window (1.5 s) elapses — the cleared batch must NOT dispatch
  await sleep(2000);
  assert.equal(contentMessages.length, beforeDispatches, "the cleared batch never dispatches");
  assert.equal(sentMessages.length, sentBefore, "no prompt of any kind after the clear");
  assert.ok(!calls.some((c) => c.method === "getFile"), "the cleared file was never downloaded");
});
test("smoke: /stop while busy with a pending media batch — the batch is dropped, /stop reaches the bridge (Review Focus #1)", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = { "files/f1.bin": PNG_BYTES };
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes);
  t.after(wire.restore);

  // busy session (active run) — sessionCtx is what the adapter (and the
  // handleUpdate stop guard) reads, so the busy fake goes to session_start;
  // cmdCtxFake is what the /tg replay stores (the bridge sees the same fake).
  let running = false;
  const busyCtx = {
    cwd: "/tmp",
    mode: "tui",
    hasUI: true,
    isIdle: () => !running,
    abort: () => { running = false; },
    ui: { notify: () => {} },
    sessionManager: fakeCtx.sessionManager,
  };
  const origCmdCtx = cmdCtxFake;
  t.after(() => (cmdCtxFake = origCmdCtx));
  cmdCtxFake = busyCtx;
  running = true;

  handlers.get("session_start")!({}, busyCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");
  wire.resolveLongPoll([{
    update_id: 101,
    message: {
      message_id: 301, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await sleep(200); // inside the coalescing window — the batch is still open
  const beforeDispatches = contentMessages.length;
  // wait for the poller to re-enter (batch 3 hangs) BEFORE resolving the /stop update
  await waitFor(() => wire.getUpdatesCount() >= 3, "the poller re-entered after the album item");
  wire.resolveLongPoll([{
    update_id: 102,
    message: {
      message_id: 302, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      text: "/stop",
    },
  }]);
  // /stop is forwarded to the bridge → the active run aborts and the ⏹️ Stopping… ack lands
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String((c.body as { text?: string }).text ?? "").includes("⏹️ Stopping…")),
    "the bridge's ⏹️ Stopping… ack lands",
    5000,
  );
  assert.equal(running, false, "ctx.abort() was called — the active run is stopped");
  // wait past the coalescing window — the cleared batch's timer is cancelled,
  // so the batch must NEVER fire (not just "not yet fired")
  await sleep(1700);
  assert.equal(contentMessages.length, beforeDispatches, "the pending batch was never dispatched");
  assert.equal(calls.filter((c) => c.method === "getFile").length, 0, "the pending batch was never downloaded");
  assert.ok(!calls.some((c) => c.method === "sendMessage" && (c.body as { text?: string }).text === "⏹️ Cleared queued message(s)."),
    "no early-clear reply — the stop reached the bridge instead");
});

test("smoke: /stop while idle with BOTH a pending batch and a dispatched-during-m3 prompt — the preflight is aborted and the batch never fires (Review Focus #1)", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileDir = mkdtempSync(join(tmpdir(), "pi-tg-smoke-stopqueue-"));
  t.after(() => {
    try { rmSync(fileDir, { recursive: true, force: true }); } catch { /* already gone */ }
  });
  const filePath = join(fileDir, "shot.png");
  writeFileSync(filePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const calls: { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array }[] = [];
  const wire = scriptedWire(calls);
  // Hold m3 (the sendDocument) so a prompt queues while m3 is in flight.
  let releaseSendDocument!: () => void;
  wire.holdSendDocument(new Promise<void>((res) => { releaseSendDocument = res; }));
  // Fake getFile/download for the media item — a small PNG.
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    if (method === "getFile") {
      const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: "files/f1.bin", file_unique_id: "u1", file_size: PNG_BYTES.length } }), { status: 200 });
    }
    if (u.includes("/file/bot")) return new Response(PNG_BYTES, { status: 200 });
    return realFetch2(url, init);
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = realFetch2));

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");

  // drive an agent run — the mirror is in the work phase
  handlers.get("agent_start")!();
  await waitFor(() => calls.some((c) => c.method === "sendRichMessageDraft"), "draft spawn");

  // stage a file via the tool so m3 has something to send
  const tool = registeredTools.find((t) => t.name === "pi_tg_send_file")!;
  await tool.execute("call-1", { paths: [filePath] }, undefined, undefined, fakeCtx);

  // finish the run — finalize starts (m1→m2→m3) and m3's sendDocument is held
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "The answer." }], stopReason: "stop" } });
  await waitFor(() => calls.some((c) => c.method === "sendDocument"), "m3 sendDocument on the wire (held)");

  // a Telegram prompt arrives while m3 is STILL in flight — it dispatches
  // IMMEDIATELY with "now" (immediate-dispatch design) and opens the
  // preflight gap
  wire.resolveLongPoll([
    {
      update_id: 2,
      message: { message_id: 2, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hello again" },
    },
  ]);
  await waitFor(() => sentMessages.includes("hello again"), "the prompt dispatches immediately during m3");
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String((c.body as { text?: string }).text ?? "").includes("⚡️ Message queued")),
    "the queued ack goes out",
  );
  // wait for the poller to re-enter (batch 3 hangs) BEFORE resolving it
  await waitFor(() => wire.getUpdatesCount() >= 3, "the poller re-entered after the queued prompt");

  // an album item opens the coalescing window (1.5 s)
  wire.resolveLongPoll([
    {
      update_id: 3,
      message: {
        message_id: 301, date: 1, chat: { id: 42, type: "private" },
        from: { id: 123456, is_bot: false, first_name: "O" },
        media_group_id: "g1",
        document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
      },
    },
  ]);
  await sleep(200); // inside the window

  // 1st /stop arrives while m3 is still uploading — clears the pending media
  // batch AND cancels ONLY the in-flight upload (leaving "hello again"'s
  // preflight alive). A 2nd /stop then aborts the preflight.
  await waitFor(() => wire.getUpdatesCount() >= 4, "the poller re-entered after the album item");
  wire.resolveLongPoll([
    {
      update_id: 4,
      message: { message_id: 302, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "/stop" },
    },
  ]);
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && (c.body as { text?: string }).text === "⏹️ Upload cancelled."),
    "1st /stop cancels the active upload first",
    5000,
  );
  await waitFor(() => wire.getUpdatesCount() >= 5, "the poller re-entered after 1st /stop");
  wire.resolveLongPoll([
    {
      update_id: 5,
      message: { message_id: 303, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "/stop" },
    },
  ]);
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && (c.body as { text?: string }).text === "⏹️ Stopping…"),
    "2nd /stop aborts the preflight run",
    5000,
  );
  // let m3 finish — the cleared batch must NOT dispatch. Wait past the
  // coalescing window — the cleared batch's timer is cancelled, so the
  // batch must NEVER fire (not just "not yet fired").
  releaseSendDocument();
  await sleep(1700);
  assert.equal(sentMessages.filter((m) => m === "hello again").length, 1, "the prompt dispatched during m3 (immediate design)");
  assert.equal(calls.filter((c) => c.method === "getFile").length, 0, "the cleared batch was never downloaded");
});

test("smoke: a standalone single file + a follow-up text in the same poll batch — the file lands FIRST", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  // A 300 ms-delayed getFile — a standalone dispatch is ASYNC, so a slow
  // download makes the text-overtaking-the-batch regression deterministic.
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  let batch = 0;
  let resolveLongPoll: ((updates: unknown[]) => void) | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = u.split("/").pop() ?? "";
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ method, body, markdown: "" });
    if (method === "getMe")
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: "Tg", username: "tgb" } }), { status: 200 });
    if (method === "getFile") {
      await sleep(300);
      return new Response(JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: "files/f1.bin", file_unique_id: "u1", file_size: PNG_BYTES.length } }), { status: 200 });
    }
    if (u.includes("/file/bot")) return new Response(PNG_BYTES, { status: 200 });
    if (method === "getUpdates") {
      batch++;
      if (batch === 1)
        return new Response(JSON.stringify({ ok: true, result: [{
          update_id: 1,
          message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hi" },
        }] }), { status: 200 });
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (sig) {
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
        resolveLongPoll = (updates: unknown[]) => resolve(new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 }));
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => batch >= 2, "owner chat learned");
  // ONE long-poll batch: a standalone doc (no media_group_id) followed by a plain text
  resolveLongPoll!([
    {
      update_id: 101,
      message: {
        message_id: 301, date: 1, chat: { id: 42, type: "private" },
        from: { id: 123456, is_bot: false, first_name: "O" },
        document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
      },
    },
    {
      update_id: 102,
      message: {
        message_id: 302, date: 1, chat: { id: 42, type: "private" },
        from: { id: 123456, is_bot: false, first_name: "O" },
        text: "explain this",
      },
    },
  ]);
  const beforeContent = contentMessages.length;
  const beforeSent = sentMessages.length;
  await waitFor(() => sentMessages.slice(beforeSent).includes("explain this"), "the text prompt dispatches", 10000);
  assert.equal(contentMessages.length, beforeContent + 1, "exactly one batch (the file)");
  // at the moment the text landed, the batch had already landed — ordering
  const dispatchedBatch = contentMessages[beforeContent]!;
  assert.equal(dispatchedBatch.opts && (dispatchedBatch.opts as { expandPromptTemplates?: boolean }).expandPromptTemplates, false, "literal batch dispatch");
  const content = dispatchedBatch.content as { type: string; text?: string }[];
  assert.match(content[0]!.text!, /^\[Attached image: .*file-42-301-img1\.png\]$/);
});

test("smoke: pi_tg_send_file stages valid files into m3 and logs ⚠️ skipped files in m1", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileDir = mkdtempSync(join(tmpdir(), "pi-tg-smoke-out-"));
  t.after(() => {
    try { rmSync(fileDir, { recursive: true, force: true }); } catch { /* already gone */ }
  });
  const validPath = join(fileDir, "shot.png");
  writeFileSync(validPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const missingPath = join(fileDir, "missing.png");
  const calls: { method: string; body: unknown; markdown: string; id?: number; bodyBytes?: Uint8Array }[] = [];
  const wire = scriptedWire(calls);
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");

  // drive an agent run — the mirror is in the work phase
  handlers.get("agent_start")!();
  await waitFor(() => calls.some((c) => c.method === "sendRichMessageDraft"), "draft spawn");
  // call the tool with one valid + one missing path
  const tool = registeredTools.find((t) => t.name === "pi_tg_send_file")!;
  assert.equal(tool.description, "Attach one or more local files as-is to send to the user in Telegram.");
  assert.equal(tool.promptSnippet, "Send local files or screenshots to the user in Telegram");
  assert.deepEqual(tool.promptGuidelines, [
    "When the user asks to receive or view local or generated files, images, or screenshots, call pi_tg_send_file with their paths.",
    "Send existing files as-is: never modify, compress, or re-encode originals to send them, and never split files unless the user approves (keeping the original intact).",
  ]);
  const validOnly = (await tool.execute("call-0", { paths: [validPath] }, undefined, undefined, fakeCtx)) as { content: { type: string; text: string }[]; isError?: boolean };
  assert.equal(validOnly.content[0]!.text, "Queued for Telegram delivery.");
  const result = (await tool.execute("call-1", { paths: [validPath, missingPath] }, undefined, undefined, fakeCtx)) as { content: { type: string; text: string }[]; isError?: boolean };
  assert.notEqual(result.isError, true, "the tool resolves without error — skipped files log ⚠️ instead");
  assert.equal(result.content[0]!.text, "Queued 1 file(s). Skipped: missing.png (file not found).");

  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "The answer is 42." }], stopReason: "stop" } });
  await waitFor(() => calls.some((c) => c.method === "sendDocument"), "m3 on the wire");

  const richSends = calls.filter((c) => c.method === "sendRichMessage");
  const m1 = richSends.find((c) => c.markdown.includes("⚠️"))!;
  assert.ok(m1, "m1 carries the ⚠️ warning");
  assert.ok(m1.markdown.includes("missing.png"), `m1 names the missing file (got: ${m1.markdown})`);
  assert.ok(m1.markdown.includes("file not found"), "m1 carries the skip reason");
  const m2 = richSends.find((c) => c.markdown.includes("The answer is 42."))!;
  assert.ok(m2, "m2 is the answer");
  const m3 = calls.find((c) => c.method === "sendDocument")!;
  assert.ok(m3, "m3 sent");
  const streamed = Buffer.from(m3.bodyBytes ?? new Uint8Array()).toString("latin1");
  assert.ok(streamed.includes('name="document"'), "the m3 body carries a document part");
  assert.ok(streamed.includes('filename="shot.png"'), "the m3 body carries the attachment");
  assert.ok(m3.bodyBytes!.length > 0, "the streamed body is non-empty");
  // the message id is persisted in the config file
  await waitFor(() => {
    const persisted = JSON.parse(readFileSync(cfgPath, "utf-8")) as { sentMessageIds?: number[] };
    return (persisted.sentMessageIds ?? []).includes(m3.id!);
  }, "m3's message_id persisted");
});

test("smoke: a Telegram prompt sent while m3 is in flight dispatches IMMEDIATELY — ack + upload-draft re-raise; its output lands only after m3", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  writeFileSync(cfgPath, JSON.stringify(PAIRED_CFG));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileDir = mkdtempSync(join(tmpdir(), "pi-tg-smoke-queue-"));
  t.after(() => {
    try { rmSync(fileDir, { recursive: true, force: true }); } catch { /* already gone */ }
  });
  const filePath = join(fileDir, "shot.png");
  writeFileSync(filePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const calls: { method: string; body: Record<string, unknown>; markdown: string; id?: number; bodyBytes?: Uint8Array }[] = [];
  const wire = scriptedWire(calls);
  let releaseSendDocument!: () => void;
  wire.holdSendDocument(new Promise<void>((res) => { releaseSendDocument = res; }));
  handlers.get("session_start")!({}, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "owner chat learned");

  // drive an agent run — the mirror is in the work phase
  handlers.get("agent_start")!();
  await waitFor(() => calls.some((c) => c.method === "sendRichMessageDraft"), "draft spawn");

  // stage a file via the tool so m3 has something to send
  const tool = registeredTools.find((t) => t.name === "pi_tg_send_file")!;
  await tool.execute("call-1", { paths: [filePath] }, undefined, undefined, fakeCtx);

  // finish the run — finalize starts (m1→m2→m3) and m3's sendDocument is held
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "The answer is 42." }], stopReason: "stop" } });
  await waitFor(() => calls.some((c) => c.method === "sendDocument"), "m3 sendDocument on the wire (held)");
  assert.ok(
    calls.some((c) => c.method === "sendChatAction" && String(c.body.action ?? "") === "upload_document"),
    "m3 fired sendChatAction(upload_document) at t=0",
  );
  // the temporary upload progress message (📤 Sending shot.png) posts after
  // streamEditMs (1.5 s) while m3's sendDocument is held
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessage" && (c.markdown ?? "").includes("📤 Sending shot.png")),
    "the 📤 temporary upload progress message on the wire",
  );
  const progressMsg = calls.find((c) => c.method === "sendRichMessage" && (c.markdown ?? "").includes("📤 Sending shot.png"))!;
  const sentBefore = [...sentMessages];

  // a Telegram prompt arrives while m3 is STILL in flight — it dispatches
  // IMMEDIATELY with "now" (immediate-dispatch design), acked with ⚡️ Message queued
  wire.resolveLongPoll([
    {
      update_id: 2,
      message: { message_id: 2, date: 1, chat: { id: 42, type: "private" }, from: { id: 123456, is_bot: false, first_name: "O" }, text: "hello again" },
    },
  ]);
  await waitFor(() => sentMessages.includes("hello again"), "prompt 2 dispatches immediately — during m3");
  assert.equal(sentMessages.filter((m) => m === "hello again").length, 1);
  await waitFor(
    () => calls.some((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("⚡️ Message queued")),
    "the queued ack goes out",
  );

  // prompt 2's RUN outputs while m3 is STILL held — its finalize chains
  // behind m3 on finalizeChain: nothing of run 2 lands before m3 resolves
  handlers.get("agent_start")!();
  handlers.get("message_start")!({ message: { role: "assistant", content: [] } });
  handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Run 2 answer." }], stopReason: "stop" } });
  await sleep(400);
  assert.ok(
    !calls.some((c) => c.method === "sendRichMessage" && c.markdown.includes("Run 2 answer.")),
    "run 2's output chains behind m3 — not sent while m3 is in flight",
  );

  releaseSendDocument();
  await waitFor(
    () => calls.some((c) => c.method === "sendRichMessage" && c.markdown.includes("Run 2 answer.")),
    "run 2's output lands after m3 resolved",
  );
  // the temporary progress message is deleted 1.5 s after m3 resolved
  await waitFor(
    () => calls.some((c) => c.method === "deleteMessage" && (c.body as { message_id?: number }).message_id === progressMsg.id),
    "the 📤 temporary upload progress message is deleted after the 1.5 s hold",
  );

  // run 1's m3 carries reply_parameters → run 1's m2 (the answer) — a
  // multipart FIELD inside the streamed body
  const m3 = calls.find((c) => c.method === "sendDocument")!;
  const m2 = calls.find((c) => c.method === "sendRichMessage" && c.markdown.includes("The answer is 42."))!;
  const streamed = Buffer.from(m3.bodyBytes ?? new Uint8Array()).toString("latin1");
  const match = streamed.match(/name="reply_parameters"\r\n\r\n(\{.*?\})\r\n--/s);
  assert.ok(match, `the m3 body carries a reply_parameters field (got: ${streamed.slice(0, 400)})`);
  const rp = JSON.parse(match[1]!) as { message_id?: number; allow_sending_without_reply?: boolean };
  assert.equal(rp.message_id, m2.id, "m3 replies to run 1's m2");
  assert.equal(rp.allow_sending_without_reply, true, "a deleted anchor never fails the upload");
});


// ── Lifecycle: re-entry + /tg:unpair with an open album batch ──

test("smoke: startPolling() re-entry (/reload) while an album batch is open — the old collector is disposed and the stale batch never dispatches", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  // Pre-seed the owner chat (reload path) — no learn prompt.
  writeFileSync(cfgPath, JSON.stringify({ ...PAIRED_CFG, ownerChatId: 42 }));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = { "files/f1.bin": PNG_BYTES };
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes, false); // no learn prompt — the owner chat is pre-seeded
  t.after(wire.restore);

  handlers.get("session_start")!({ reason: "reload" }, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "batch issued (pre-seeded)");
  // an album item opens the coalescing window (1.5 s)
  wire.resolveLongPoll([{
    update_id: 101,
    message: {
      message_id: 301, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await sleep(200); // inside the window — the batch is still open
  const beforeDispatches = contentMessages.length;
  // /reload — the NEW generation boots (startPolling re-entry): the old
  // collector (and its 1.5 s timer) is disposed before the new one replaces it.
  handlers.get("session_start")!({ reason: "reload" }, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 3, "the new generation is polling");
  // wait past the coalescing window — the stale batch must NEVER flush
  await sleep(1700);
  assert.equal(contentMessages.length, beforeDispatches, "the stale batch never dispatches into the new generation");
  assert.equal(calls.filter((c) => c.method === "getFile").length, 0, "the stale batch was never downloaded");
});

test("smoke: /tg:unpair while an album batch is open — the batch never dispatches, and re-pairing still accepts attachments", async (t) => {
  const realFetch = globalThis.fetch;
  const cfgPath = join(agentDir, "pi-tg.json");
  const before = readFileSync(cfgPath, "utf-8");
  // Pre-seed the owner chat (reload path) — no learn prompt.
  writeFileSync(cfgPath, JSON.stringify({ ...PAIRED_CFG, ownerChatId: 42 }));
  t.after(() => {
    writeFileSync(cfgPath, before);
    handlers.get("session_shutdown")!();
    globalThis.fetch = realFetch;
  });
  const fileBytes: Record<string, Uint8Array> = { "files/f1.bin": PNG_BYTES };
  const calls: { method: string; body: unknown; markdown: string }[] = [];
  const wire = mediaWire(calls, fileBytes, false); // no learn prompt — the owner chat is pre-seeded
  t.after(wire.restore);

  handlers.get("session_start")!({ reason: "reload" }, fakeCtx);
  await waitFor(() => wire.getUpdatesCount() >= 2, "batch issued (pre-seeded)");
  // an album item opens the coalescing window (1.5 s)
  wire.resolveLongPoll([{
    update_id: 101,
    message: {
      message_id: 301, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img1.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await sleep(200); // inside the window — the batch is still open
  // /tg:unpair while the batch is open — the batch must be dropped WITHOUT
  // disposing the collector (the handler keeps pollLoop + collector alive)
  await tgUnpairCommand!.handler("", fakeCtx);
  const beforeDispatches = contentMessages.length;
  const sentBefore = sentMessages.length;
  // wait past the coalescing window — the cleared batch must NEVER dispatch
  await sleep(1700);
  assert.equal(contentMessages.length, beforeDispatches, "the unpaired batch never dispatches");
  assert.equal(sentMessages.length, sentBefore, "no prompt of any kind after the unpair");
  assert.equal(calls.filter((c) => c.method === "getFile").length, 0, "the unpaired batch was never downloaded");

  // re-pair: the owner sends /start — the pair flow must rebind the bot
  await waitFor(() => wire.getUpdatesCount() >= 3, "the poller re-entered after the album item");
  wire.resolveLongPoll([{
    update_id: 102,
    message: {
      message_id: 302, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      text: "/start",
    },
  }]);
  await waitFor(() => {
    try {
      const c = JSON.parse(readFileSync(cfgPath, "utf-8")) as { ownerId?: number; ownerChatId?: number };
      return c.ownerId === 123456 && c.ownerChatId === 42;
    } catch { return false; }
  }, "the bot is paired again");
  // a NEW attachment must be accepted by the cleared (not disposed) collector
  await waitFor(() => wire.getUpdatesCount() >= 4, "the poller re-entered after the pair");
  const beforeRepair = contentMessages.length;
  wire.resolveLongPoll([{
    update_id: 103,
    message: {
      message_id: 303, date: 1, chat: { id: 42, type: "private" },
      from: { id: 123456, is_bot: false, first_name: "O" },
      media_group_id: "g1",
      document: { file_id: "f1", file_unique_id: "u1", file_name: "img2.png", mime_type: "image/png", file_size: 100 },
    },
  }]);
  await waitFor(
    () => contentMessages.length > beforeRepair,
    "the re-paired bot accepts a new attachment (the collector was cleared, not disposed)",
    10000,
  );
  assert.equal(contentMessages.length, beforeRepair + 1, "exactly one batch prompt for the re-paired album");
});
