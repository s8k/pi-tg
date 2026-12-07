// Temporary debug logging for the live silent-drop investigation (document
// messages delivered to the poller but producing no prompt/file/reply).
// Append-only JSONL, capped at ~5 MB. Every call is best-effort: logging
// must never break the bridge.
//
// OFF by default. Enable with PI_TG_DEBUG=1 (any non-empty value except
// "0"). The flag and the log path are resolved per call so tests (and a
// restarted bot) pick changes up without a reload.
import { appendFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;

function debugEnabled(): boolean {
  const flag = process.env.PI_TG_DEBUG;
  return flag !== undefined && flag !== "" && flag !== "0";
}

export function debugLog(event: string, data?: Record<string, unknown>): void {
  if (!debugEnabled()) return;
  try {
    const logPath = join(homedir(), ".pi", "agent", "pi-tg-debug.log");
    try {
      if (statSync(logPath).size > MAX_BYTES) return;
    } catch {
      /* no file yet — fine */
    }
    appendFileSync(logPath, JSON.stringify({ t: new Date().toISOString(), event, ...(data ?? {}) }) + "\n");
  } catch {
    /* best effort */
  }
}