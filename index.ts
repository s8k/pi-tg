
import { SessionManager, getAgentDir, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, saveConfig, getBotToken, configPath } from "./src/config.ts";
import { TelegramClient, pollLoop } from "./src/telegram-client.ts";
import type { TgUpdate } from "./src/telegram-client.ts";
import { route } from "./src/router.ts";
import { encodeInternal, parseInternal } from "./src/command-args.ts";
import { TelegramState } from "./src/state.ts";
import { SessionBridge, INLINE_MODE_OFF_WARNING } from "./src/session-bridge.ts";
import { probeGpu } from "./src/gpu.ts";
import { SysSampler } from "./src/sys.ts";
import { probeGitBranch } from "./src/git.ts";
import type { Out, TelegramPi } from "./src/session-bridge.ts";
import { Mirror, compactTokenDetail } from "./src/mirror.ts";
import type { MirrorMessage } from "./src/mirror.ts";
import { tokenLooksValid, notAuthorizedBlocks, buildPairingTitle } from "./src/onboarding.ts";
import { makeOut, makeTelegramPi, ctxIsAlive, wrapWaitForIdle, installUiProxy } from "./src/wiring.ts";
import { PendingDialogs } from "./src/ui-dialogs.ts";
import { runTgCompaction } from "./src/compact.ts";
import { mergeCommands, filterCommands, customCommandMatch, toInlineResults, toCustomResult, isListable, dispatchFor, actionForDecision } from "./src/pi-commands.ts";
import type { TgInlineQuery } from "./src/telegram-client.ts";
import { ensureTempDir, saveInboundAttachment, stageLocalFile, formatSendFileToolResult, TG_MAX_DOWNLOAD_BYTES } from "./src/files.ts";
import { debugLog } from "./src/debug-log.ts";
import { InboundMediaCollector, type InboundMediaItem } from "./src/inbound-media.ts";

// pi's agent dir honors PI_CODING_AGENT_DIR (tests point it at a temp dir).
const CFG = { agentDir: getAgentDir() };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The "after" count for the AUTO compact detail (`before → after tokens`).
 * pi computes estimatedTokensAfter = Σ estimateTokens(buildSessionContext()
 * .messages) internally right before it emits session_compact, but only
 * tokensBefore reaches the extension event. The compaction entry is already
 * appended to the session when the event fires, so the public
 * buildSessionContext() returns the POST-compact context — summing pi's own
 * public estimateTokens over its messages reproduces the identical number.
 * `undefined` = unavailable (API drift, stale ctx, …) → the detail degrades
 * to before-only; version-safe against 0.85.0.
 */
const estimatePostCompactTokens = (ctx: ExtensionContext | undefined): number | undefined => {
  try {
    // The ctx type exposes the read-only Pick; at runtime it is the full
    // SessionManager (pi constructs it). If a future pi drops the method
    // from the runtime object, the ?. chain degrades to undefined (before-only).
    const sm = ctx?.sessionManager as SessionManager | undefined;
    const messages = sm?.buildSessionContext?.()?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    let total = 0;
    for (const m of messages) total += estimateTokens(m as never);
    return total;
  } catch {
    return undefined;
  }
};

const listSessionsImpl = async (cwd: string) => {
  const infos = await SessionManager.list(cwd);
  return infos.map((i) => ({
    path: i.path,
    id: i.id,
    cwd: i.cwd,
    name: i.name,
    created: i.created.getTime(),
    modified: i.modified.getTime(),
    messageCount: i.messageCount,
    firstMessage: i.firstMessage,
  }));
};

export default function piTelegram(pi: ExtensionAPI): void {
  let cfg = loadConfig(CFG);
  let state: TelegramState | undefined;
  let bridge: SessionBridge | undefined;
  let mediaCollector: InboundMediaCollector | undefined;
  let client: TelegramClient | undefined;
  let out: Out | undefined;
  let piAdapter: TelegramPi | undefined;
  let ownerChatId: number | undefined;
  let botUsername: string | undefined;
  let cmdCtx: ExtensionCommandContext | undefined;
  let sessionCtx: ExtensionContext | undefined;
  let stopping = false;
  let pollGen = 0;
  /** One AbortController per polling generation: aborting it rejects the
   * in-flight long poll so the dying generation exits in milliseconds and
   * can never overlap a replacement poller on the wire. */
  let pollAbort: AbortController | undefined;
  let pollPromise: Promise<unknown> | undefined;
  let currentMirror: Mirror | undefined;
  /**
   * Aborts the open pairing selector (set while it is up, cleared when it
   * settles). The bridge calls it to close the selector the moment a Telegram
   * account pairs (abort ⇒ the select resolves undefined). Idempotent — a
   * second call is a no-op.
   */
  let qrAbort: (() => void) | undefined;
  /** Mirrored TUI dialogs (one instance per polling generation). */
  let dialogs: PendingDialogs | undefined;
  // T6 auto-compact lane, chosen at session_before_compact (auto): where the
  // result events land — the live run's draft (mirror) or the bridge's
  // standalone draft (bridge). Undefined = nothing to report (mute level /
  // unpaired / manual / no result yet).
  let autoCompactLane: "mirror" | "bridge" | undefined;

  // ── inbound/outbound file support (pi_tg_send_file + photo prompts) ──
  // A single per-process temp directory for inbound photo persistence (created
  // lazily on the first photo; the agent dir is a fallback root if the OS temp
  // dir is unusable).
  let tempDir: string | undefined;
  const getTempDir = (): string => (tempDir ??= ensureTempDir({ fallbackRoot: CFG.agentDir }));

  /**
   * The outbound file tool is active iff the bot is paired AND the output level
   * is not mute — a mute bot must not stage attachments that would never be
   * visible (and a gallery the user can't see is a leaked affordance). Called
   * inside persist() (every config mutation) and right after the config is
   * (re)loaded in session_start; a no-op when the current list already matches.
   */
  const SEND_FILE_TOOL = "pi_tg_send_file";
  const syncToolVisibility = (): void => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const want = cfg.ownerId !== undefined && cfg.level !== "mute";
    const cur = pi.getActiveTools();
    const has = cur.includes(SEND_FILE_TOOL);
    if (want && !has) pi.setActiveTools([...cur, SEND_FILE_TOOL]);
    else if (!want && has) pi.setActiveTools(cur.filter((n) => n !== SEND_FILE_TOOL));
  };

  const persist = async (): Promise<void> => {
    // Sync the live state into cfg BEFORE saving: session_start rebuilds
    // TelegramState from cfg (restoreSentIds/restoreSeenIds) — without this
    // sync the sent ids are never actually persisted, and a session
    // replacement (/new, switch) restores an empty list: "Clear chat"
    // could only delete the messages sent AFTER the replacement.
    if (state) {
      cfg.sentMessageIds = state.sentIds();
      cfg.seenUpdateIds = state.seenIds();
    }
    await saveConfig(cfg, CFG);
    syncToolVisibility(); // the visibility gate follows the persisted config
  };

  const ui = (text: string, level: "info" | "warning" | "error" = "info"): void => {
    // During the teardown→replacement window both captured ctxs can be stale;
    // a stale notify would throw, and if it happens inside a .catch callback it
    // becomes an unhandled rejection (process crash). Probe before notifying.
    const c = ctxIsAlive(sessionCtx) ? sessionCtx : ctxIsAlive(cmdCtx) ? cmdCtx : undefined;
    c?.ui.notify(text, level);
  };

  // mirror handlers are fire-and-forget: a transient Telegram error must not
  // become an unhandled rejection (Node ≥15 default = crash the pi process);
  // sync handlers must not throw into pi's emitter at all
  const safe = (p: Promise<unknown> | undefined): void => {
    void p?.catch((err) => ui(`pi-tg mirror error: ${String(err)}`, "error"));
  };
  const safeCall = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      ui(`pi-tg mirror error: ${String(err)}`, "error");
    }
  };

  async function startPolling(): Promise<number> {
    const gen = ++pollGen;
    stopping = false;
    const aborter = new AbortController();
    pollAbort = aborter;
    if (!state) return gen;
    const token = getBotToken(cfg, CFG);
    client = new TelegramClient(token ?? "", {});
    const outAdapter = makeOut(client, state, persist);
    out = outAdapter;
    dialogs = new PendingDialogs({
      out: outAdapter,
      getChatId: () => ownerChatId,
      // Dialogs follow the output level: mute suppresses them (mute = commands
      // in, command responses out — a phone that only gets /reload ✔️ must not
      // also get ❓ dialogs it cannot contextually understand); minimal and
      // full both mirror (otherwise the owner is blocked on a TUI prompt with
      // no idea how to proceed). Live re-read: /level_* takes effect on the
      // very next dialog; already-shown dialogs stay answerable (answering is
      // never gated).
      enabled: () => cfg.mirrorDialogs && cfg.level !== "mute",
      notify: (m, l) => ui(m, l),
      // The mirror's live draft is finalized as a persistent segment BEFORE
      // the dialog message lands, so the dialog + the post-answer draft sit
      // in chronological order (a pre-dialog draft would otherwise keep its
      // original position while streaming — above/below the dialog per client).
      onShown: () => currentMirror?.pauseForDialog(),
    });
    piAdapter = makeTelegramPi({
      pi,
      getCmdCtx: () => cmdCtx,
      getSessionCtx: () => sessionCtx,
      listSessions: listSessionsImpl,
      // The bridge calls this to close the pairing selector on pairing
      // completion. qrAbort is set while the select is up and is idempotent, so
      // a stale/absent selector (non-tui, already dismissed) is a safe no-op.
      uiCloseQr: () => {
        qrAbort?.();
      },
    });
    // Checked on every session-card render (on-demand delta — see src/sys.ts).
    const sysSampler = new SysSampler();
    const deps = {
      pi: piAdapter,
      out: outAdapter,
      state,
      cfg,
      botUsername: undefined as string | undefined,
      persist,
      sleep,
      probeGpu,
      probeSys: () => sysSampler.sample(),
      probeBranch: (cwd: string) => probeGitBranch(cwd),
      dialogs,
      // T6 early draft: the run's draft (spinner) goes out when the prompt is
      // dispatched, before pi's agent_start.
      onPromptAccepted: () => safeCall(() => currentMirror?.onPromptAccepted()),
      onDraftStopped: (draftId: number) => safeCall(() => currentMirror?.onDraftStopped(draftId)),
      onPreflightAbort: () => safeCall(() => currentMirror?.cancelEarlyDraft()),
      // The prompt queue (event-driven): isFinalizing() is polled by the
      // bridge — a prompt arriving while m1→m2→m3 is in flight dispatches
      // IMMEDIATELY ("now"; pi is idle, so Run 2 starts at once — it is the
      // mirror's finalizeChain that keeps the outputs in order) but still
      // acks and re-raises the upload draft. onQueuedAckSent fires after
      // every plain control send that could dismiss the ephemeral 📤 draft.
      isFinalizing: () => currentMirror?.isFinalizing() ?? false,
      onQueuedAckSent: () => safeCall(() => currentMirror?.reRaiseUploadDraft()),
      onCancelUpload: () => currentMirror?.cancelUpload() ?? false,
      // Inbound media: pre-check the size (Telegram's 20 MB bot download
      // cap), resolve the file_id to a path, download the bytes, and persist
      // the file (mode 0600) — the bridge turns the path/mimeType/base64 into
      // the literal attachment lines + optional image parts.
      downloadAttachment: async (item: InboundMediaItem, chatId: number) => {
        debugLog("media.download.start", { item });
        if (item.fileSize !== undefined && item.fileSize > TG_MAX_DOWNLOAD_BYTES)
          throw new Error("exceeds Telegram's 20 MB bot download limit");
        const f = await client!.getFile(item.fileId);
        if (!f.file_path) throw new Error("Telegram did not return a file_path (file may exceed the 20 MB bot download limit)");
        const bytes = await client!.downloadFile(f.file_path);
        debugLog("media.download.done", { itemId: item.fileId, bytes: bytes.byteLength });
        return saveInboundAttachment(getTempDir(), chatId, item.messageId, bytes, item);
      },
    };
    // A stale bridge/collector must never dispatch — dispose them before the
    // new instance replaces them (cancels the queue, the fallback timer, any
    // pending drain, and the open coalescing batches).
    bridge?.dispose();
    mediaCollector?.dispose();
    bridge = new SessionBridge(deps);
    // Inbound media coalescer: the per-chat 1.5 s rolling window that merges
    // a multi-file upload into ONE prompt. Real (unref'd) timers — a pending
    // batch must never hold the process open.
    // The generation's bridge is captured in the closure: a stale collector
    // (e.g. one that outlived a torn-down generation) can never dispatch
    // into a newer generation's bridge.
    const generationBridge = bridge;
    mediaCollector = new InboundMediaCollector({
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.(); // don't hold the process open if pi exits mid-upload
        return t;
      },
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      // dispatch() never rejects (it catches and posts ⚠️ itself) — returning
      // the promise is what lets flushChat() AWAIT the dispatch, so a
      // follow-up text message lands after the batch (chronological order).
      onFlush: (batch) => generationBridge.dispatch({ kind: "mediaBatchPrompt", ...batch }),
    });
    if (!token) {
      ui("pi-tg: no bot token — run /tg:config <bot_token>", "warning");
      return gen;
    }
    let username: string | undefined;
    try {
      const me = await client.getMe();
      username = me.username;
      // The flag drives the /help card (button + footer) — re-learned on
      // every poller start. NO TUI warning here (2026-10-11): the warning is
      // event-driven — pairing completion and /tg:config only.
      bridge.setInlineModeEnabled(me.supports_inline_queries !== false);
    } catch (err) {
      ui(`pi-tg: getMe failed: ${String(err)}`, "error");
      return gen;
    }
    deps.botUsername = username;
    botUsername = username; // outer-scope mirror (route() opts)
    // Set the bot menu (self-healing: runs on every poller start). Best-effort:
    // a failure logs a TUI warning and must never block or stop polling.
    void client.setMyCommands().catch((err) => ui(`pi-tg: setMyCommands failed: ${String(err)}`, "warning"));
    const mirror = new Mirror({
      out: outAdapter,
      state,
      cfg,
      getChatId: () => ownerChatId,
      now: () => Date.now(),
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.(); // don't hold the process open if pi exits mid-turn
        return t;
      },
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      notify: (msg, level) => ui(msg, level ?? "error"),
    });
    currentMirror = mirror;
    // The bridge's compact/stop flows await pi.waitForIdle() — extend it so
    // the wait ALSO covers the mirror's run finalization (all persistent
    // sends delivered). pi's extension runner does not await the mirror's
    // fire-and-forget handlers, so the bare wait would resolve before e.g.
    // the aborted run's "⚠️ error: Request was aborted" reached Telegram —
    // and the /compact draft sent in between would be cleared by it.
    wrapWaitForIdle(piAdapter, () => mirror.whenSettled());
    await pollLoop({
      client,
      getOffset: () => state!.getOffset(),
      setOffset: (n) => {
        state!.setOffset(n);
        cfg.lastOffset = n;
        cfg.seenUpdateIds = state!.seenIds(); // persisted with the offset (replay guard)
        void persist();
      },
      onUpdate: (u: TgUpdate) => handleUpdate(u),
      isSeen: (id) => state!.isSeen(id),
      markSeen: (id) => state!.markSeen(id),
      onError: (err) => ui(`pi-tg poll error: ${String(err)}`, "error"),
      onConflict: () => ui("pi-tg: another client is polling this bot token (409 Conflict) — backing off and retrying", "warning"),
      shouldStop: () => stopping || gen !== pollGen,
      sleep,
      signal: aborter.signal,
    });
    return gen;
  }

  async function handleUpdate(update: TgUpdate): Promise<void> {
    // DEBUG (silent-drop investigation): record every update's shape BEFORE
    // any gating, so a message that never becomes a prompt is still visible.
    try {
      const m = update.message;
      debugLog("update.received", {
        updateId: update.update_id,
        keys: Object.keys(update).filter((k) => k !== "update_id"),
        ...(m
          ? {
              messageId: m.message_id,
              fromId: m.from?.id,
              chatId: m.chat?.id,
              msgKeys: Object.keys(m),
              ...(m.document ? { document: { file_name: m.document.file_name, mime_type: m.document.mime_type, file_size: m.document.file_size } } : {}),
              ...(m.photo ? { photoSizes: m.photo.length } : {}),
              ...(m.media_group_id ? { mediaGroupId: m.media_group_id } : {}),
              ...(m.text || m.caption ? { textHead: (m.text ?? m.caption ?? "").slice(0, 40) } : {}),
            }
          : {}),
      });
    } catch {
      /* debug only */
    }
    if (!bridge || !out || !state) return;
    // Inline picker: the owner's inline search — answer with the (filtered)
    // session-command table. No action here: execution arrives LATER as
    // chosen_inline_result (the tapped card).
    if (update.inline_query) {
      await handleInlineQuery(update.inline_query);
      return;
    }
    // Answer EVERY callback query (silent, no toast): Telegram keeps a loading
    // animation on a tapped button until the callback is answered. Best-effort
    // — a failure must never block the action itself (the button just animates
    // a bit longer).
    const cbId = update.callback_query?.id;
    if (cbId && client) void client.answerCallbackQuery(cbId).catch(() => {});
    const action = route(
      update,
      cfg.ownerId,
      {
        isDialogMessage: (id) => dialogs?.isDialogMessage(id) ?? false,
        plainAnswer: (t) => dialogs?.plainAnswerFor(t),
        ownerChatId,
        // Typed `@bot /<name> args` for a name the TG switch doesn't know:
        // consult the LIVE session-command table (only its names are legal —
        // an unknown name keeps the old unknown/prompt behavior).
        sessionCommand: (name, rest, chatId) => {
          const d = dispatchFor(name, rest, mergeCommands(piAdapter?.getCommands() ?? []));
          return d ? actionForDecision(d, chatId) : undefined;
        },
        // The ⌨️ entry button inserts "@<bot> /…" into the input field — text
        // sent from inline mode carries the mention; the router strips it so
        // `@pi-tg /mcp serve …` routes like `/mcp serve …`.
        botUsername,
      },
    );
    debugLog("route.result", {
      updateId: update.update_id,
      kind: action.kind,
      ...(action.kind === "mediaPrompt" ? { item: action.item } : {}),
    });
    if (action.kind === "ignore") return;
    const msg = update.message;
    if (msg && msg.from && cfg.ownerId !== undefined && msg.from.id === cfg.ownerId) {
      if (ownerChatId !== msg.chat.id) {
        ownerChatId = msg.chat.id;
        cfg.ownerChatId = msg.chat.id;
        void persist(); // survive the next reload/restart
        // A run that started while the chat was unknown (fresh generation +
        // TUI prompt) never spawned its draft — spawn it now.
        safeCall(() => currentMirror?.onChatLearned());
      }
    }
    if (action.kind === "notAuthorized") {
      await out.sendRich(action.chatId, notAuthorizedBlocks(false));
      return;
    }
    if (action.kind === "unknown") {
      await out.send(action.chatId, `I didn’t understand that — send /help for the command list.`, { parseMode: null });
      return;
    }
    if (action.kind === "mediaPrompt") {
      // Inbound media: hand it to the coalescer — standalone singles flush
      // at 0 ms; album/overflow items wait for the 1.5 s rolling window.
      // The standalone path RETURNS the dispatch promise — await it so a
      // follow-up message can't overtake the file (chronological order).
      await mediaCollector?.push(action.chatId, action.item);
      return;
    }
    if (action.kind === "uploadCancel") {
      // Cancel an in-flight upload immediately — bypasses Pi's command queue so
      // it works even while Run 2 is actively streaming.
      await bridge.dispatch(action);
      return;
    }
    if (action.kind === "stop") {
      // /stop ALWAYS discards the pending media batch — it must never be
      // flushed/dispatched right before the stop. Then: if the bridge has
      // anything to stop (active run, preflight, manual compaction, queued
      // prompts, or an active m3 upload) the stop FORWARDS to the bridge — a
      // queued prompt, active run, or active upload must not be left behind.
      // Only an idle bridge with nothing queued gets the early "Cleared" reply.
      const clearedMedia = mediaCollector?.clearChat(action.chatId) ?? false;
      const bridgeHasWork =
        !piAdapter?.isIdle() ||
        bridge.isCompacting() ||
        bridge.hasPendingPrompts() ||
        bridge.isPreflightInFlight() ||
        (currentMirror?.isUploading() ?? false);
      if (!bridgeHasWork && clearedMedia) {
        await out.send(action.chatId, "⏹️ Cleared queued message(s).");
        safeCall(() => currentMirror?.reRaiseUploadDraft()); // the plain send may have dismissed the 📤 draft
        return;
      }
      if (action.draftId === undefined && currentMirror?.isUploading()) {
        // Cancel the active upload immediately without going through Pi's queue
        // (and without stopping a concurrent Run 2 — a second /stop stops Run 2).
        await bridge.dispatch(action);
        return;
      }
      // Otherwise the stop falls through to the common path (encodeInternal →
      // the bridge) without any flushChat — the pending batch stays dropped.
    } else if ("chatId" in action) {
      // A media batch may be open in the coalescing window — flush it and
      // AWAIT the dispatch so the batch lands BEFORE this message
      // (chronological order: the files arrived first).
      await mediaCollector?.flushChat(action.chatId);
      if (action.kind === "prompt") {
        await bridge.dispatch(action);
        return;
      }
    }
    const encoded = encodeInternal(action);
    if (encoded === null) return;
    pi.sendUserMessage(`/tg ${encoded}`, { expandPromptTemplates: true });
  }

  /**
   * The inline command picker (Bot API inline_query): the owner searches the
   * session-command table (built-ins + extension commands + prompt templates
   * + skills). Each result's id is `c<nonce>` — the nonce is registered in
   * the bridge's pending-runs map (32 entries, oldest evicts; an evicted tap
   * is a silent no-op), so a later chosen_inline_result executes this
   * result. Non-owner: an empty answer (nothing leaks — the table is the
   * session's command menu).
   */
  async function handleInlineQuery(q: TgInlineQuery): Promise<void> {
    if (!client) return;
    const isOwner = cfg.ownerId !== undefined && q.from.id === cfg.ownerId;
    const c = client; // stable binding for the answer closure (narrowing)
    // The client spins a loader until the query is answered — and blocks the
    // input field while it does. So if the primary answer fails, an EMPTY
    // fallback answer MUST still be attempted: it is the API's "no results"
    // signal, it clears the spinner, and it lets the user press Enter and
    // send the raw text (e.g. "/mcp serve …") as an ordinary message.
    const answer = async (results: unknown[]): Promise<void> => {
      try {
        // is_personal: the table is THIS session's command menu — a shared
        // server-side cache (the default) could serve it to a non-owner who
        // types the same query in any chat, without us ever seeing their query.
        await c.answerInlineQuery(q.id, results, { isPersonal: true });
      } catch (err) {
        ui(`pi-tg: answerInlineQuery failed: ${String(err)}`, "error");
        // ALWAYS retry an empty answer — even when the primary was already
        // empty: a rejected call means Telegram never received ANY answer,
        // so the client's spinner is still spinning and only another
        // (empty) answer can clear it. One cheap extra call in a rare path.
        try {
          await c.answerInlineQuery(q.id, [], { isPersonal: true });
        } catch (err2) {
          ui(`pi-tg: empty fallback answerInlineQuery also failed: ${String(err2)}`, "error");
        }
      }
    };
    if (!isOwner) {
      await answer([]); // nothing leaks — the table is the session's command menu
      return;
    }
    const table = mergeCommands(piAdapter?.getCommands() ?? []);
    // "<command> <args>" while typing arguments → a SINGLE run-as-typed
    // result: the tap/Enter auto-sends the full text, the router executes it.
    // t-id: NOT registered in pendingRuns (the chosen update is ignored —
    // the auto-sent message is the execution, exactly once).
    const custom = customCommandMatch(table, q.query);
    if (custom) {
      const base = Date.now().toString(36);
      await answer([toCustomResult(custom, () => base + "a")]);
      return;
    }
    // Pre-filter to what is LISTABLE so results[i] and listable[i] stay
    // 1:1 aligned — the nonce→name registration below depends on it
    // (toInlineResults would drop terminal-only/duplicate rows internally
    // and desynchronize the two arrays).
    const listable = filterCommands(table, q.query).filter(isListable);
    // base36 timestamp + per-answer counter: unique ≤10-char nonces
    // (result_id `c<nonce>` fits 64 bytes).
    let n = 0;
    const base = Date.now().toString(36);
    const results = toInlineResults(listable, () => `${base}${(n++).toString(36)}`, q.query);
    for (let i = 0; i < results.length; i++) bridge?.registerRun(results[i]!.id.slice(1), listable[i]!.name);
    await answer(results);
  }

  async function showQr(ctx: ExtensionCommandContext): Promise<void> {
    const token = getBotToken(cfg, CFG);
    if (!token) {
      ctx.ui.notify("pi-tg: no token yet — run /tg:config <bot_token>", "warning");
      return;
    }
    const c = client ?? new TelegramClient(token, {});
    try {
      const me = await c.getMe();
      if (!ctxIsAlive(ctx)) return; // session replaced mid-flight → ctx is stale
      const url = `https://t.me/${me.username}`;
      if (ctx.mode === "tui" && ctx.hasUI) await showPairingSelect(ctx, url);
      else ctx.ui.notify(`Pair: open ${url} in Telegram, then press Start.`, "info");
    } catch (err) {
      ui(`pi-tg: getMe failed: ${String(err)}`, "error");
    }
  }

  /**
   * Show the pairing UI as a TUI selector (ctx.ui.select). The title carries
   * the instructions + clickable bot URL + QR; the options carry a real Cancel
   * button. It stays up until the user picks Cancel, presses Esc, the session
   * is replaced, or a Telegram account pairs (the bridge aborts it via
   * qrAbort). select is TUI-only, so non-tui modes use the notify fallback in
   * showQr.
   */
  async function showPairingSelect(ctx: ExtensionCommandContext, url: string): Promise<void> {
    const controller = new AbortController();
    let paired = false;
    // The bridge calls this the instant pairing lands → abort the selector.
    qrAbort = () => {
      paired = true;
      controller.abort();
    };
    try {
      // Resolves "Cancel" (picked), undefined (Esc), or undefined (our abort
      // on pairing). `paired` distinguishes the auto-close from a dismissal.
      await ctx.ui.select(buildPairingTitle(url), ["Cancel"], { signal: controller.signal });
      if (!paired) {
        // Use the live ctx (this handler's ctx may be stale if the session was
        // replaced while the selector was up).
        ui("pi-tg: pairing QR dismissed. Run /tg:pair to show it again.", "info");
      }
    } finally {
      qrAbort = undefined;
    }
  }

  // ── terminal commands ──

  // Drain a bot's existing update backlog: advance lastOffset past every queued
  // update and mark each seen, WITHOUT processing it. Used on a token change (a
  // new bot must not re-answer its old queue) and on an unpaired startup (a
  // burst of messages that piled up while the bot was offline must not spam
  // "not paired"). Best effort: a bad token / network error just leaves the
  // offset low; the poller surfaces API failures itself.
  async function drainBacklog(token: string): Promise<void> {
    if (!state) return;
    state.restoreSeenIds([], 0); // drop the previous bot's / stale seen ids
    state.setOffset(0);          // drain from the very beginning
    let off = 0;
    let guard = 0;
    try {
      const drainClient = new TelegramClient(token, {});
      for (;;) {
        // Per-call abort so a stalled getUpdates can't hang the drain forever
        // (the API's long-poll timeout is 1s; this is a safety net and lets
        // tests' fake wires resolve it).
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2000);
        let batch: TgUpdate[];
        try {
          batch = await drainClient.getUpdates(off, 1, ac.signal);
        } finally {
          clearTimeout(timer);
        }
        if (batch.length === 0) break;
        for (const u of batch) state.markSeen(u.update_id);
        off = Math.max(off, ...batch.map((u) => u.update_id)) + 1;
        state.setOffset(off);
        if (++guard >= 100) break; // safety cap
      }
    } catch {
      off = state.getOffset(); // keep wherever we advanced past
    }
    cfg.lastOffset = off === 0 ? undefined : off;
    cfg.seenUpdateIds = state.seenIds();
    await persist();
  }

  async function runConfig(token: string, ctx: ExtensionCommandContext): Promise<void> {
    if (!tokenLooksValid(token)) {
      ctx.ui.notify("pi-tg: invalid token (expected <digits>:<alnum/ -_>, e.g. 123456:AAH…)", "error");
      return;
    }
    // A different EFFECTIVE token = a DIFFERENT bot. The stored pairing
    // (ownerId/ownerChatId) belongs to the previous bot and must not carry
    // over: ownerId is the global Telegram user id (identical across bots),
    // and the router authorizes EVERY update from it — so a stale pairing
    // would let the new bot accept the old owner's account with no fresh
    // /start. Re-saving the SAME token keeps the pairing intact.
    const prevToken = getBotToken(cfg, CFG);
    cfg.botToken = token;
    const tokenChanged = getBotToken(cfg, CFG) !== prevToken;
    if (tokenChanged) {
      // Pairing is bot-scoped: the new bot was never /start-ed, so the old
      // owner (a global Telegram id the router trusts outright) must not carry
      // over. Reset the pairing…
      cfg.ownerId = undefined;
      cfg.ownerChatId = undefined;
      ownerChatId = undefined; // Mirror must stop posting to the stale chat
      // …and the chat-scoped sent ids (a new bot = a new chat context).
      // lastOffset/seenUpdateIds are handled by the DRAIN below (after the old
      // poller stops): we must not let the new poller re-read the bot's backlog
      // (an unpaired bot would reply "not paired" to every stale message, and a
      // stale /start in it would auto-pair the new bot to the wrong account).
      if (state) {
        state.restoreSentIds([]);
      } else {
        cfg.lastOffset = undefined;
        cfg.seenUpdateIds = [];
      }
      cfg.sentMessageIds = [];
    }
    await persist();
    const old = pollPromise;
    stopping = true;
    pollAbort?.abort(); // end the old in-flight long poll at once
    bridge?.dispose(); // a stale bridge must never dispatch — before the old poller settles
    mediaCollector?.dispose(); // drop any open coalescing batches (stale generation)
    if (old) await old.catch(() => {});
    // A session replacement can happen while we were waiting above — in that
    // case this handler's ctx is stale and must not be used any more.
    if (!ctxIsAlive(ctx)) return;
    if (tokenChanged && state) {
      await drainBacklog(token);
      if (!ctxIsAlive(ctx)) return;
    }
    pollPromise = startPolling().catch((err) => ui(`pi-tg: ${String(err)}`, "error"));
    void pollPromise;
    // Event-driven (2026-10-11): key configuration is one of the two moments
    // the inline-mode-off warning may fire. One-shot probe with the new
    // token (the poller restart is fire-and-forget — waiting on its flag
    // would be racy).
    try {
      const me = await new TelegramClient(token, {}).getMe();
      if (me.supports_inline_queries === false) ctx.ui.notify(INLINE_MODE_OFF_WARNING, "warning");
    } catch {
      // getMe failed — the poller surfaces API failures itself; no warning.
    }
    ctx.ui.notify("pi-tg: token saved, poller restarted. Run /tg:pair to show the QR.", "info");
  }

  async function runPair(ctx: ExtensionCommandContext): Promise<void> {
    if (cfg.ownerId) {
      ctx.ui.notify(`pi-tg: already paired with owner ${cfg.ownerId}. Run /tg:unpair to unpair.`, "info");
      return;
    }
    // The QR is a dismissible overlay: it closes on Esc / click, when the
    // session is replaced, or as soon as a Telegram account pairs.
    await showQr(ctx);
  }

  async function runUnpair(ctx: ExtensionCommandContext): Promise<void> {
    if (!cfg.ownerId) {
      ctx.ui.notify("pi-tg: not paired — nothing to unpair.", "info");
      return;
    }
    cfg.ownerId = undefined;
    cfg.ownerChatId = undefined;
    ownerChatId = undefined; // Mirror must stop posting to the stale chat
    // Drop any open coalescing batches — an album that arrived < 1.5 s before
    // this unpair must never flush now (the owner is gone; the batch would
    // dispatch into an unpaired session). Use clearAll(), NOT dispose(): the
    // /tg:unpair handler deliberately keeps the live pollLoop + mediaCollector
    // alive waiting for a new /start — the collector must remain usable after
    // re-pairing.
    mediaCollector?.clearAll();
    // sentMessageIds are CHAT-scoped (message_id is per-chat; "Clear chat"
    // deletes them against the current chatId). The chat is going away, so drop
    // the ids — reset the LIVE tracker too, since persist() re-syncs
    // cfg.sentMessageIds from it. (restoreSentIds, not drainSent: we are NOT
    // deleting these messages, just resetting the record.) lastOffset/
    // seenUpdateIds are bot-scoped and stay (same bot, same update stream).
    if (state) state.restoreSentIds([]);
    cfg.sentMessageIds = [];
    await persist();
    if (!ctxIsAlive(ctx)) return; // session replaced while persisting
    ctx.ui.notify("pi-tg: unpaired. Bot is silent until a new account presses /start (/tg:pair shows the QR).", "info");
  }

  // ── the outbound file tool (pi_tg_send_file) ──
  // Registered unconditionally — its visibility is gated at runtime by
  // syncToolVisibility() (paired && level !== "mute"). execute() NEVER fails
  // the LLM call (isError stays unset): a skipped/invalid file logs a ⚠️
  // warning in m1 AND is summarized in the tool text so the model knows not to
  // claim delivery succeeded (and can ask the user before any split).
  if (typeof pi.registerTool === "function")
    pi.registerTool({
      name: "pi_tg_send_file",
      label: "Pi-Tg: Send File to Telegram",
      description: "Attach one or more local files as-is to send to the user in Telegram.",
      promptSnippet: "Send local files or screenshots to the user in Telegram",
      promptGuidelines: [
        "When the user asks to receive or view local or generated files, images, or screenshots, call pi_tg_send_file with their paths.",
        "Send existing files as-is: never modify, compress, or re-encode originals to send them, and never split files unless the user approves (keeping the original intact).",
      ],
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" }, minItems: 1, description: "Local file paths (absolute or relative to cwd)." },
        },
        required: ["paths"],
      } as unknown as Parameters<ExtensionAPI["registerTool"]>[0]["parameters"],
      execute: async (_toolCallId, params, _signal, _onUpdate, toolCtx) => {
        const cwd = toolCtx?.cwd || sessionCtx?.cwd || cmdCtx?.cwd || process.cwd();
        const paths = (params as { paths?: unknown }).paths;
        let queued = 0;
        const skipped: { displayPath: string; reason: string }[] = [];
        if (Array.isArray(paths)) {
          for (const p of paths) {
            if (typeof p !== "string" || !p.trim()) {
              const displayPath = String(p ?? "");
              currentMirror?.warnFileSkipped(displayPath, "empty path");
              skipped.push({ displayPath, reason: "empty path" });
              continue;
            }
            const r = stageLocalFile(p, cwd, cfg.maxFileBytes);
            if (r.ok) {
              currentMirror?.stageFile(r.file, r.resolvedPath);
              queued++;
            } else {
              currentMirror?.warnFileSkipped(r.displayPath, r.reason);
              skipped.push({ displayPath: r.displayPath, reason: r.reason });
            }
          }
        }
        return { content: [{ type: "text", text: formatSendFileToolResult(queued, skipped) }], details: {} };
      },
    });

  // One entry per command in pi's `/` completion list (see pi extensions docs).
  // `tg:config` / `tg:pair` use colon names the same way skills use /skill:name.
  // `tg` is reserved for machine dispatch: the Telegram poller injects
  // `/tg internal …` user messages. Typed by hand it only says so (pi offers
  // no way to hide a registered command from the completion list).
  pi.registerCommand("tg", {
    description: "Reserved for pi-tg internal dispatch. Use /tg:* commands instead",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      cmdCtx = ctx;
      const action = parseInternal(args);
      if (action && bridge) {
        await bridge.dispatch(action);
        return;
      }
      ctx.ui.notify(
        "pi-tg: /tg is a reserved internal command. Use /tg:config, /tg:pair or /tg:unpair.",
        "info",
      );
    },
  });

  pi.registerCommand("tg:config", {
    // Format matches pi's built-in completion lines, e.g. /thinking:
    // `<args> — Description` (the extension API exposes no argumentHint).
    description: "<bot_token> — Save Telegram bot token, restart poller",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      cmdCtx = ctx;
      await runConfig(args.trim(), ctx);
    },
  });

  pi.registerCommand("tg:pair", {
    description: "Show pairing QR (only while unpaired)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      cmdCtx = ctx;
      await runPair(ctx);
    },
  });

  pi.registerCommand("tg:unpair", {
    description: "Unpair the phone (bot silent until a new /start)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      cmdCtx = ctx;
      await runUnpair(ctx);
    },
  });

  // ── lifecycle ──

  pi.on("session_start", (event, ctx) => {
    sessionCtx = ctx;
    // Every previously captured ctx belongs to the torn-down session (pi caches
    // extension instances across replacements but invalidates the old
    // ExtensionRunner) — drop the command ctx so nothing stale can shadow the
    // fresh sessionCtx. See pi docs: “reestablish any in-memory state in session_start”.
    cmdCtx = undefined;
    autoCompactLane = undefined; // the old instance's lane choice is stale
    qrAbort = undefined; // the old instance's pairing selector is gone — never abort it
    cfg = loadConfig(CFG);
    syncToolVisibility(); // the visibility gate follows the freshly loaded config
    state = new TelegramState(cfg.lastOffset ?? 0);
    state.restoreSentIds(cfg.sentMessageIds ?? []);
    state.restoreSeenIds(cfg.seenUpdateIds ?? [], cfg.lastOffset ?? 0);
    // In-process generation swaps ("reload") restore the persisted owner chat
    // so the mirror keeps working seamlessly. A fresh process ("startup") must
    // NOT: after a pi restart the bot stays silent on Telegram until the owner
    // sends a message first (the learn path then sets + persists the chat).
    if (event.reason === "reload")
      ownerChatId = cfg.ownerId !== undefined ? cfg.ownerChatId : undefined;
    // A failure here (e.g. in onSessionReplaced) must surface as a TUI notice,
    // never as an unhandled rejection that kills the pi process.
    pollPromise = (async () => {
      // Stop the previous generation BEFORE starting the new one. With its
      // long poll still in flight, the new poller's first getUpdates would
      // 409 (one poller per token) — and on pre-fix code that killed the NEW
      // loop while the old one died on its generation check: no poller left,
      // bot deaf. abort() is synchronous (the in-flight fetch rejects and the
      // old loop's shouldStop flag is set), so the old loop can never issue
      // ANOTHER getUpdates — no overlap on the wire. We deliberately do NOT
      // await the old generation: it may be mid-update-batch (minutes), and
      // a late 409 (server still sees the dying connection) is survivable —
      // the loop backs off and retries instead of dying.
      stopping = true;
      pollAbort?.abort();
      bridge?.dispose(); // a stale bridge must never dispatch
      mediaCollector?.dispose(); // drop any open coalescing batches (stale generation)
      // Unpaired: drain any backlog that piled up while the bot was offline so
      // it doesn't spam one "not paired" reply per stale message on startup.
      // (A /start pressed while offline is skipped too — the user re-presses it.)
      if (cfg.ownerId === undefined) {
        const token = getBotToken(cfg, CFG);
        if (token) await drainBacklog(token);
      }
      // startPolling's sync setup (client/out/bridge) is done by the time this
      // line runs — only its long-poll loop is still pending.
      const loop = startPolling();
      // TUI dialog mirroring (Option A): patch the NEW runner's shared ctx.ui
      // object. Every runner swap (new session / reload) creates a fresh
      // wrapped object, so this re-runs each session_start; the marker makes a
      // repeat on the same object a no-op. Non-tui modes (rpc/print) have no
      // TUI dialogs to mirror.
      if (dialogs && ctx.mode === "tui" && ctx.hasUI) {
        try {
          installUiProxy(ctx.ui as unknown as Record<PropertyKey, unknown>, dialogs, (m) => ui(m, "warning"));
        } catch (err) {
          // installUiProxy is defensive and should never throw — this is the
          // final backstop: a hostile ctx.ui must not abort the rest of
          // session_start (pendingAction card, the poll loop await).
          ui(`pi-tg: dialog patch failed: ${String(err)}`, "warning");
        }
      }
      // Card + clear question AT arrival for /new and session switches (design
      // §8: "the NEW instance's session_start calls onSessionReplaced"). A
      // /reload posts nothing — the old instance's ✔️ stamp is the confirmation.
      const pa = cfg.pendingAction;
      if (pa && bridge) await bridge.onSessionReplaced(pa.chatId);
      await loop; // pollPromise lives for the loop's lifetime
    })().catch((err) => ui(`pi-tg: ${String(err)}`, "error"));
    void pollPromise;
  });

  pi.on("session_shutdown", () => {
    stopping = true;
    pollAbort?.abort(); // end the in-flight long poll at once (no 50 s wait)
    dialogs?.cancelAll(); // stamp + release any pending dialogs (their TUI twins die with the runner)
    bridge?.dispose(); // cancel any queued prompts + the pending drain — polling is over
    mediaCollector?.dispose(); // drop any open coalescing batches + cancel their timers
  });

  // ── mirror events ──

  pi.on("agent_start", () => {
    safeCall(() => bridge?.onAgentStart());
    safeCall(() => currentMirror?.onAgentStart());
  });
  pi.on("agent_end", (event) => {
    safe(currentMirror?.onAgentEnd(event.messages as unknown as MirrorMessage[]));
  });
  pi.on("agent_settled", () => {
    // The stream is really over (no auto-retry/compaction/continuation will
    // run) — NOT where error ends persist: the retry's agent_start arrives
    // right after this and carries the log over; the mirror's grace timer
    // persists an error log only if no continuation arrives.
    safe(currentMirror?.onAgentSettled());
    // A settlement before the run actually started (preflight failure) must
    // not leave the bridge's queue hanging — release its starting-run gap.
    safeCall(() => bridge?.onAgentSettled());
  });
  pi.on("message_start", (event) => {
    safeCall(() => currentMirror?.onAssistantStart(event.message as unknown as MirrorMessage));
  });
  pi.on("message_update", (event) => {
    safeCall(() => currentMirror?.onAssistantUpdate(event.message as unknown as MirrorMessage));
  });
  pi.on("message_end", (event) => {
    safe(currentMirror?.onAssistantEnd(event.message as unknown as MirrorMessage));
  });
  pi.on("tool_execution_start", (event) => {
    safeCall(() => currentMirror?.onToolStart(event.toolCallId, event.toolName, event.args));
  });
  pi.on("tool_execution_end", (event) => {
    safeCall(() => currentMirror?.onToolEnd(event.toolCallId, event.isError, event.result));
  });
  pi.on("ui_prompt_start", (event) => {
    // A mirrored dialog is the notification itself — the “⚠️ terminal prompt”
    // work-log line would be a redundant duplicate. TUI-only prompts (custom,
    // mirroring disabled, send failed) keep the line.
    const title = typeof event.title === "string" ? event.title : undefined;
    if (title && dialogs?.hasActive(title)) return;
    safeCall(() => currentMirror?.onUiPromptStart(event.title));
  });

  // ── stoppable manual compaction ──
  // pi runs ctx.compact()'s summarization with an internal abort controller
  // that is NOT exposed to extensions (checked 0.84.4: no abortCompaction,
  // no isCompacting on the context) — a Telegram Stop button could never
  // cancel it. So for TG-initiated /compact the bridge calls ctx.compact()
  // (which aborts any in-flight run and fires THIS hook) and replays pi's
  // default summarization here — with the bridge's own AbortController, so
  // the Stop button (session-bridge case "stop") cancels the in-flight LLM
  // call and the hook returns {cancel: true} ("Compaction cancelled").
  // Auto-compaction (threshold/overflow) and TUI /compact keep pi's default.
  pi.on("session_before_compact", (event, ctx) => {
    if (event.reason !== "manual") {
      // AUTO-compaction (0.84.4: "threshold" | "overflow"; 0.85.0: "auto") →
      // pi's default path runs; we only CHOOSE THE LANE for the result
      // events: lane 2 = the live run's draft renders the status inside it
      // (the mirror), lane 1 = a standalone draft (the bridge). Muted /
      // unpaired → no messaging at all (lane undefined → the results no-op).
      if (cfg.level === "mute" || ownerChatId === undefined) return;
      autoCompactLane = currentMirror?.hasLiveDraft() ? "mirror" : "bridge";
      if (autoCompactLane === "mirror") safeCall(() => currentMirror?.onAutoCompactStart());
      else bridge?.autoCompactStart(ownerChatId);
      return;
    }
    autoCompactLane = undefined; // a manual compact owns its own result path (onDone)
    const handle = bridge?.manualCompact();
    if (!handle) return; // not TG-initiated (e.g. TUI /compact) → pi's default
    const model = ctx.model;
    if (!model) return; // no model → let pi's default report the failure
    return (async () => {
      if (handle.stopRequested || handle.controller.signal.aborted) return { cancel: true };
      try {
        const result = await runTgCompaction({
          preparation: {
            ...event.preparation,
            // src/compact.ts is pi-free (tests/boundary.test.ts) — convert the
            // session messages here with pi's own converter, and pass the
            // already-converted LLM messages in.
            messagesToSummarize: convertToLlm(event.preparation.messagesToSummarize),
            turnPrefixMessages: convertToLlm(event.preparation.turnPrefixMessages),
          },
          model,
          thinkingLevel: ctx.thinkingLevel,
          customInstructions: event.customInstructions,
          signal: handle.controller.signal,
          complete: (model, context, options) =>
            ctx.modelRegistry.complete(
              model as Parameters<typeof ctx.modelRegistry.complete>[0],
              context as Parameters<typeof ctx.modelRegistry.complete>[1],
              options as Parameters<typeof ctx.modelRegistry.complete>[2],
            ),
        });
        if ("aborted" in result) return { cancel: true };
        return { compaction: result.compaction };
      } catch (err) {
        if (handle.stopRequested || handle.controller.signal.aborted) return { cancel: true };
        throw err; // the runner catches it → pi's default compaction runs as a fallback
      }
    })();
  });

  // ── auto-compaction results (T6 lanes) ──
  // pi emits session_compact / session_compact_failed for EVERY compaction
  // (manual included). Manual results are already reported by the bridge's
  // compact onDone callback (ctx.compact) — only the AUTO lane chosen above
  // is handled here. The auto detail is `before → after tokens`: pi does
  // not pass the "after" number on the event, so it is re-derived from the
  // public API (estimatePostCompactTokens) — before-only when unavailable.
  pi.on("session_compact", (event) => {
    if (event.reason === "manual") return;
    const tokensBefore = event.compactionEntry?.tokensBefore;
    const detail = compactTokenDetail(tokensBefore, estimatePostCompactTokens(sessionCtx));
    if (autoCompactLane === "mirror") safeCall(() => currentMirror?.onAutoCompactDone(detail));
    else if (autoCompactLane === "bridge")
      // Await the bridge's stamp + persistent send BEFORE respawning the
      // live run's spinner — the persistent send clears every ephemeral
      // draft in the chat, so a spinner sent first would be wiped.
      void (async () => {
        try {
          if (bridge) await bridge.autoCompactFinish(true, detail);
          safeCall(() => currentMirror?.onLane1CompactDone());
        } catch (err) {
          ui(`pi-tg mirror error: ${String(err)}`, "error");
        }
      })();
    autoCompactLane = undefined;
  });

  pi.on("session_compact_failed", (event) => {
    if (event.reason === "manual") return;
    if (event.aborted && !event.errorMessage) {
      autoCompactLane = undefined; // teardown / cancel — nothing to report
      return;
    }
    const msg = event.errorMessage ?? "compaction failed";
    if (autoCompactLane === "mirror") {
      // C3: the live draft carries on (spinner / error line) — the failure
      // is a standalone notification. pi already prefixes errorMessage
      // ("Auto-compaction failed: …") — verbatim, plain text (no double ⚠️).
      safeCall(() => currentMirror?.onAutoCompactFailed());
      if (out && ownerChatId !== undefined) void out.send(ownerChatId, `⚠️ ${msg}`, { parseMode: null }).catch(() => {});
    } else if (autoCompactLane === "bridge") {
      void (async () => {
        try {
          if (bridge) await bridge.autoCompactFinish(false, msg);
          safeCall(() => currentMirror?.onLane1CompactDone());
        } catch (err) {
          ui(`pi-tg mirror error: ${String(err)}`, "error");
        }
      })();
    }
    autoCompactLane = undefined;
  });
}
