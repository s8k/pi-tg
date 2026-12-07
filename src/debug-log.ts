// Temporary debug logging for the live silent-drop investigation (document
// messages delivered to the poller but producing no prompt/file/reply).
// Append-only JSONL, capped at ~5 MB. Every call is best-effort: logging
// must never break the bridge.
import { appendFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LOG_PATH = join(homedir(), ".pi", "agent", "pi-tg-debug.log");
const MAX_BYTES = 5 * 1024 * 1024;

export function debugLog(event: string, data?: Record<string, unknown>): void {
  try {
    try {
      if (statSync(LOG_PATH).size > MAX_BYTES) return;
    } catch {
      /* no file yet — fine */
    }
    appendFileSync(LOG_PATH, JSON.stringify({ t: new Date().toISOString(), event, ...(data ?? {}) }) + "\n");
  } catch {
    /* best effort */
  }
}