// A home-snoozes.json whose `snoozes` is not a list (a hand edit, a bad merge).
// Its own file because the store reads the data dir once per process.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-home-snoozes-nolist-");
await fs.writeFile(path.join(TMP, "home-snoozes.json"), JSON.stringify({ snoozes: { key: "screen:x" } }));
const { HomeSnoozes } = await import("./home-snoozes.js");

it("start() holds none, says so, and does not throw", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const h = new HomeSnoozes();
  await h.start();
  assert.deepEqual(h.state().snoozes, []);
  assert.ok(warn.mock.calls.some((c) => /does not hold a list/.test(String(c.arguments[0]))));
});
