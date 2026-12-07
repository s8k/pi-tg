import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugLog } from "../src/debug-log.ts";

/** Run fn with PI_TG_DEBUG=<flag> and HOME/USERPROFILE pointed at a temp dir.
 *  Returns the temp dir (the log lands at <dir>/.pi/agent/pi-tg-debug.log). */
function withDebug(flag: string | undefined, fn: (dir: string, logPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-tg-debug-"));
  mkdirSync(join(dir, ".pi", "agent"), { recursive: true }); // the real ~/.pi/agent always exists; appendFileSync won't create parents
  const saved = { debug: process.env.PI_TG_DEBUG, home: process.env.HOME, up: process.env.USERPROFILE };
  try {
    if (flag === undefined) delete process.env.PI_TG_DEBUG;
    else process.env.PI_TG_DEBUG = flag;
    process.env.HOME = dir;
    process.env.USERPROFILE = dir; // os.homedir() prefers USERPROFILE on Windows
    fn(dir, join(dir, ".pi", "agent", "pi-tg-debug.log"));
  } finally {
    for (const [k, v] of [["PI_TG_DEBUG", saved.debug], ["HOME", saved.home], ["USERPROFILE", saved.up]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("debugLog: PI_TG_DEBUG unset → no log file is written", () => {
  withDebug(undefined, (_dir, logPath) => {
    debugLog("some.event", { a: 1 });
    assert.ok(!existsSync(logPath), "nothing written without the flag");
  });
});

test("debugLog: PI_TG_DEBUG=1 → JSONL line with event + data", () => {
  withDebug("1", (_dir, logPath) => {
    debugLog("some.event", { a: 1 });
    assert.ok(existsSync(logPath), "the flag turns logging on");
    const line = JSON.parse(readFileSync(logPath, "utf8").trim());
    assert.equal(line.event, "some.event");
    assert.equal(line.a, 1);
    assert.ok(typeof line.t === "string", "timestamp present");
  });
});

test("debugLog: PI_TG_DEBUG=0 → off (the obvious 'explicitly disable' value)", () => {
  withDebug("0", (_dir, logPath) => {
    debugLog("some.event");
    assert.ok(!existsSync(logPath), "0 must not enable logging");
  });
});

test("debugLog: PI_TG_DEBUG empty → off", () => {
  withDebug("", (_dir, logPath) => {
    debugLog("some.event");
    assert.ok(!existsSync(logPath), "empty string must not enable logging");
  });
});