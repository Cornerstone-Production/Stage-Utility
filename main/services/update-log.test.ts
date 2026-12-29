// The persisted update log, driven through the real file: what a restart replays into /log.
//
// An update's output reaches update.log two ways: logUpdateEvent, one timestamped
// line per call, and scripts/update.sh, which appends the tail of its own output
// as it is, with no timestamp. A message of several lines, or a tail, must replay
// as the lines it was, at the time it happened. A write that fails is said once per
// outage, not once per line.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { beforeEach, describe, test } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-utility-update-log-");

const { getLogLines } = await import("./log-buffer.js");
const { initUpdateLog, logUpdateEvent, readUpdateLogTail, updateLogPath } = await import("./update-log.js");

beforeEach(() => fs.rmSync(updateLogPath(), { force: true }));

describe("replaying update.log into /log", () => {
  test("a message of several lines replays as the same lines, each at the time it was logged", (t) => {
    recordConsole(t);
    const before = getLogLines().length;
    logUpdateEvent("git pull failed:\nfatal: unable to access the remote\nhint: check the network");
    // The restart: a later boot replays the file.
    const stamps = fs.readFileSync(updateLogPath(), "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[0]);
    assert.equal(stamps.length, 3, "each line of the message is its own timestamped line of the file");
    initUpdateLog();
    const got = getLogLines().slice(before).filter((l) => !l.msg.includes("----"));
    assert.deepEqual(got.map((l) => l.msg), [
      "[last-update] [updater] git pull failed:",
      "[last-update] fatal: unable to access the remote",
      "[last-update] hint: check the network",
    ]);
    assert.deepEqual(got.map((l) => l.t), stamps, "a continuation line replayed at the boot time, not the time it happened");
  });

  test("a line the update script appended with no timestamp keeps its whole text and the time of the line before", () => {
    fs.writeFileSync(
      updateLogPath(),
      "2026-01-02T03:04:05.000Z [update.sh] ==== update on beta finished: ok ====\nAlready up to date.\nadded 3 packages\n",
    );
    const before = getLogLines().length;
    initUpdateLog();
    const got = getLogLines().slice(before).filter((l) => !l.msg.includes("----"));
    assert.deepEqual(got.map((l) => l.msg), [
      "[last-update] [update.sh] ==== update on beta finished: ok ====",
      "[last-update] Already up to date.",
      "[last-update] added 3 packages",
    ]);
    assert.deepEqual(got.map((l) => l.t), Array(3).fill("2026-01-02T03:04:05.000Z"));
  });
});

test("an update line that cannot be written is reported once per outage, then recovered", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 8, 20, 15) });
  const said = recordConsole(t);
  // A directory where the file should be: the append fails with EISDIR.
  fs.rmSync(updateLogPath(), { force: true });
  fs.mkdirSync(updateLogPath());
  try {
    logUpdateEvent("one");
    logUpdateEvent("two");
    logUpdateEvent("three");
  } finally {
    fs.rmdirSync(updateLogPath());
  }
  const outage = said.text("error", "log").filter((l) => l.includes("[update-log] could not write update.log:"));
  assert.equal(outage.length, 1, `once per outage: ${said.text("error", "log").join(" | ")}`);
  assert.match(outage[0]!, /EISDIR/, "the cause is named");

  t.mock.timers.tick(3 * 60_000);
  logUpdateEvent("four");
  assert.match(readUpdateLogTail().join("\n"), /four/, "writes resume");
  assert.equal(
    said.text("error", "log").filter((l) => l.includes("[update-log] could not write update.log: recovered")).length,
    1,
    `no recovery line: ${said.text("error", "log").join(" | ")}`,
  );
});

// update.sh appends the tail of each run's log (`tail -c 8000`) under its header line,
// so a run's first line in update.log can start in the middle of a URL's userinfo:
// the end of a credential with nothing before it to recognise. The replay drops it.
describe("the replay of a run whose log was cut", () => {
  test("drops a first line cut through a credential, and keeps one that starts whole", () => {
    fs.writeFileSync(
      updateLogPath(),
      [
        "2026-12-23T10:00:00Z [update.sh] ==== update on main finished: FAILED ====",
        "TOKEN_123@example.com/o/r.git/': Could not resolve host",
        "[update] git fetch failed (offline?)",
        "2026-12-23T11:00:00Z [update.sh] ==== update on main finished: FAILED ====",
        "[update] git fetch --tags --force origin main",
      ].join("\n") + "\n",
    );
    initUpdateLog();
    const replayed = getLogLines().map((l) => l.msg).filter((m) => m.startsWith("[last-update]"));
    assert.ok(!replayed.some((m) => m.includes("TOKEN_123")), JSON.stringify(replayed));
    assert.ok(replayed.includes("[last-update] [update] git fetch --tags --force origin main"), "a whole first line was dropped");
  });
});

// The replay shows the last 150 lines. When a run's header falls just outside that window
// the window's first line is the run's cut first line, with no header before it to say
// so: the first line of the window is always read as possibly cut.
describe("the replay window's first line", () => {
  const FAKE = "FAKE_PW_S3C";
  const URL = `https://er:${FAKE}@example.com/o/r.git/': The requested URL returned error: 403`;
  for (const tailLines of [149, 150, 151]) {
    for (const offset of [9, 12, 16]) {
      test(`a run of ${tailLines} lines whose cut first line starts ${offset} characters into a URL leaks no piece of the secret`, () => {
        const lines = ["2026-12-23T10:00:00Z [update.sh] ==== update on beta finished: FAILED ====", URL.slice(offset)];
        for (let i = lines.length; i < tailLines + 1; i++) lines.push(`npm notice line ${i}`);
        fs.writeFileSync(updateLogPath(), lines.join("\n") + "\n");
        const before = getLogLines().length;
        initUpdateLog();
        const replayed = getLogLines().slice(before).map((l) => l.msg);
        for (let k = 0; k + 3 <= FAKE.length; k++) {
          const piece = FAKE.slice(k, k + 3);
          assert.ok(!replayed.some((m) => m.includes(piece)), `${piece} replayed: ${JSON.stringify(replayed.filter((m) => m.includes(piece)))}`);
        }
      });
    }
  }
});
