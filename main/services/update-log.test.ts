// The persisted update log, driven through the real file: what a restart replays into /log.
//
// An update's output reaches update.log two ways: logUpdateEvent, one timestamped
// line per call, and scripts/update.sh, which appends the tail of its own output
// as it is, with no timestamp. A message of several lines, or a tail, must replay
// as the lines it was, at the time it happened.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { beforeEach, describe, test } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-utility-update-log-");

const { getLogLines } = await import("./log-buffer.js");
const { initUpdateLog, logUpdateEvent, updateLogPath } = await import("./update-log.js");

beforeEach(() => fs.rmSync(updateLogPath(), { force: true }));

describe("replaying update.log into /log", () => {
  test("a message of several lines replays as the same lines, each at the time it was logged", (t) => {
    captureConsole(t, "log");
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
