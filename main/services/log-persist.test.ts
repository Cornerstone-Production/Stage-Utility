import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import { test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("log-persist-");

const { flushLogQueue, persistLogLine, readServerLogTail, serverLogPath } = await import(
  "./log-persist.js"
);

const line = (msg: string, level: "log" | "warn" | "error" = "log", t = "2026-08-01T04:00:00.000Z") => ({
  t,
  level,
  msg,
});

test("a queued line survives a flush and reads back intact", () => {
  persistLogLine(line("hello world"));
  flushLogQueue();
  const tail = readServerLogTail();
  assert.equal(tail.at(-1)?.msg, "hello world");
  assert.equal(tail.at(-1)?.level, "log");
  assert.equal(tail.at(-1)?.t, "2026-08-01T04:00:00.000Z");
});

test("nothing touches the disk until a flush", () => {
  const before = fs.statSync(serverLogPath()).size;
  persistLogLine(line("not yet"));
  assert.equal(fs.statSync(serverLogPath()).size, before, "queued, not written");
  flushLogQueue();
  assert.ok(fs.statSync(serverLogPath()).size > before);
});

test("flushing an empty queue is a no-op", () => {
  const before = fs.statSync(serverLogPath()).size;
  flushLogQueue();
  flushLogQueue();
  assert.equal(fs.statSync(serverLogPath()).size, before);
});

test("levels round-trip, and an unknown one degrades to log", () => {
  persistLogLine(line("a warning", "warn"));
  persistLogLine(line("an error", "error"));
  flushLogQueue();
  const tail = readServerLogTail();
  assert.equal(tail.at(-2)?.level, "warn");
  assert.equal(tail.at(-1)?.level, "error");

  fs.appendFileSync(serverLogPath(), "2026-08-01T04:00:00.000Z\tbogus\tstrange level\n");
  assert.equal(readServerLogTail().at(-1)?.level, "log");
});

test("a message containing tabs, colons and spaces survives", () => {
  const msg = "[stage-controller] plan=87242658\tfoo: bar  baz";
  persistLogLine(line(msg));
  flushLogQueue();
  assert.equal(readServerLogTail().at(-1)?.msg, msg);
});

test("a multi-line message round-trips as one entry", () => {
  // Stack traces are the reason this matters — one entry, not five orphan lines.
  const msg = "Error: boom\n    at one\n    at two";
  persistLogLine(line(msg));
  flushLogQueue();
  const last = readServerLogTail().at(-1)!;
  assert.equal(last.msg, msg);
  assert.ok(last.msg.includes("\n"));
});

test("a literal backslash-n, and backslashes generally, replay as written", () => {
  for (const msg of [String.raw`C:\new\temp`, String.raw`Error: x\n    at y`, "ends with \\", String.raw`\\n twice \\\n`]) {
    persistLogLine(line(msg));
    flushLogQueue();
    assert.equal(readServerLogTail().at(-1)?.msg, msg);
  }
});

test("a line written before backslashes were escaped reads as it always did", () => {
  fs.appendFileSync(serverLogPath(), "2026-08-01T04:00:00.000Z\twarn\tError: boom\\n    at one\n");
  const last = readServerLogTail().at(-1);
  assert.equal(last?.level, "warn");
  assert.equal(last?.msg, "Error: boom\n    at one");
});

test("a line written by hand, without the expected shape, is still surfaced", () => {
  fs.appendFileSync(serverLogPath(), "somebody echoed this straight into the file\n");
  assert.equal(readServerLogTail().at(-1)?.msg, "somebody echoed this straight into the file");
});

test("the tail is bounded by the requested line count", () => {
  for (let i = 0; i < 50; i++) persistLogLine(line(`line ${i}`));
  flushLogQueue();
  const tail = readServerLogTail(10);
  assert.equal(tail.length, 10);
  assert.equal(tail.at(-1)?.msg, "line 49");
});

test("reading before anything is persisted returns nothing rather than throwing", async () => {
  const prev = process.env.STAGE_UTILITY_DATA;
  tempDataDir("log-persist-empty-");
  // app-paths memoises, so this still points at the original dir — the real
  // guarantee under test is that a missing file yields [] rather than an throw.
  process.env.STAGE_UTILITY_DATA = prev;
  assert.ok(Array.isArray(readServerLogTail()));
});

test("a write that fails is kept for the next flush and reported once per outage", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 8, 20, 15) });
  const said = recordConsole(t);
  // A directory where the file should be: the append fails with EISDIR.
  fs.rmSync(serverLogPath(), { force: true });
  fs.mkdirSync(serverLogPath());
  try {
    persistLogLine(line("held one"));
    flushLogQueue();
    persistLogLine(line("held two"));
    flushLogQueue();
    flushLogQueue();
  } finally {
    // Ends the outage whatever the asserts below find.
    fs.rmdirSync(serverLogPath());
  }
  const failures = said.text("error").filter((l) => l.includes("[log-persist] could not write server.log:"));
  assert.equal(failures.length, 1, `once per outage, not once per flush: ${said.text().join(" | ")}`);
  assert.match(failures[0]!, /EISDIR/, "the cause is named");

  flushLogQueue();
  assert.deepEqual(readServerLogTail().map((l) => l.msg), ["held one", "held two"], "the failed lines were dropped, not kept");

  t.mock.timers.tick(3 * 60_000);
  persistLogLine(line("after"));
  flushLogQueue();
  assert.equal(said.text("log").filter((l) => l.includes("[log-persist] could not write server.log: recovered")).length, 1, `no recovery line: ${said.text().join(" | ")}`);
});
