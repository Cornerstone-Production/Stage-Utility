// What start() does with a file written by an earlier run: a snooze that has
// already lapsed is not brought back, a line that is not a snooze is skipped,
// and an expiry no snooze could have been given is not one its timer runs on.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { it, mock } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-home-snoozes-load-");
const now = Date.now();
const DAY = 24 * 60 * 60 * 1000;
await fs.writeFile(
  path.join(TMP, "home-snoozes.json"),
  JSON.stringify({
    snoozes: [
      { key: "screen:expired", severity: "warn", at: now - 99_999, expiresAt: now - 1 },
      { key: "screen:live", severity: "warn", at: now, expiresAt: now + 60_000 },
      { key: "no spaces allowed", severity: "warn", at: now, expiresAt: null },
      { key: "screen:badsev", severity: "meh", at: now, expiresAt: null },
      // A hand edit. Math.min over it is NaN, which Node runs as a 1 ms timer.
      { key: "screen:garbled", severity: "warn", at: now, expiresAt: "soon" },
      // Further off than any snooze is given: a clock that ran a year ahead.
      { key: "screen:far", severity: "warn", at: now, expiresAt: now + 400 * DAY },
    ],
  }),
);

const { HomeSnoozes } = await import("./home-snoozes.js");
const { SNOOZE_BACKSTOP_MS } = await import("../types/home-snoozes.js");

it("start() keeps an unexpired snooze and skips an expired one and malformed ones", async () => {
  const h = new HomeSnoozes();
  await h.start();
  assert.deepEqual(h.state().snoozes.map((s) => s.key), ["screen:far", "screen:live"]);
  const far = h.state().snoozes.find((s) => s.key === "screen:far");
  assert.ok(far?.expiresAt !== null && far!.expiresAt! <= Date.now() + SNOOZE_BACKSTOP_MS, "a snooze kept past the 7-day backstop");
});

it("the expiry timer over that file is armed once, not every millisecond", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const arms = t.mock.method(globalThis, "setTimeout");
  const h = new HomeSnoozes();
  await h.start();
  // One millisecond per tick, with a turn between for lapse()'s await: a timer
  // armed inside a tick runs only once in it.
  for (let i = 0; i < 200; i++) {
    mock.timers.tick(1);
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(arms.mock.callCount() < 5, `the expiry timer was armed ${arms.mock.callCount()} times in 200 ms`);
});

it("start() says on /log which rows it skipped as not snoozes, and not the ones that merely lapsed", async (t) => {
  const said = recordConsole(t);
  await new HomeSnoozes().start();
  const lines = said.text("warn").filter((l) => l.startsWith("[home] skipped"));
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /skipped 3 snoozes/);
  for (const key of ["no spaces allowed", "screen:badsev", "screen:garbled"]) assert.ok(lines[0]!.includes(key), `${key} not named: ${lines[0]}`);
  assert.ok(!lines[0]!.includes("screen:expired"), "a lapsed snooze is not a bad row");
});
