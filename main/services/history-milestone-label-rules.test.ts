// A milestone label is one line drawn under the chart axis, and its id is the
// row's name in the file and in a DELETE. A save holds both; a file from before
// (a restore, a hand edit) is read and restored around, not refused.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("history-milestone-labels-");

const { historyMilestonesStore, partitionMilestones } = await import("./history-milestones-store.js");
const { restoreCheckFor } = await import("./stores.js");

describe("a save", () => {
  test("refuses a label with a line break or a direction override, and an id of the wrong shape or length", async () => {
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-01-04", label: "line1\nline2", serviceTypeId: null }),
      /a milestone label is one line/,
    );
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-01-04", label: "Pastor\u202e...", serviceTypeId: null }),
      /one line/,
    );
    await assert.rejects(
      () => historyMilestonesStore.save({ id: "x".repeat(65), date: "2026-01-04", label: "ok", serviceTypeId: null }),
      /a milestone id is 1 to 64/,
    );
    await assert.rejects(
      () => historyMilestonesStore.save({ id: "a/b c", date: "2026-01-04", label: "ok", serviceTypeId: null }),
      /a milestone id is 1 to 64/,
    );
    assert.equal(historyMilestonesStore.all().length, 0, "a refused save stored a row");
    const list = await historyMilestonesStore.save({ id: "abc-123_X", date: "2026-01-04", label: "ok", serviceTypeId: null });
    assert.equal(list[0]!.id, "abc-123_X");
  });
});

describe("a file from before the rule", () => {
  test("is read with the label on one line and a stranger's id replaced by a derived one", () => {
    const { valid } = partitionMilestones([
      { id: "i".repeat(200), date: "2026-01-04", label: "line1\nline2", serviceTypeId: null },
    ]);
    assert.equal(valid[0]!.label, "line1 line2");
    assert.match(valid[0]!.id, /^row-[0-9a-f]{16}$/);
  });

  test("leaves a label that is already one line exactly as stored", () => {
    const label = "Easter  (two services)  ";
    const { valid } = partitionMilestones([{ id: "m1", date: "2026-04-05", label, serviceTypeId: null }]);
    assert.equal(valid[0]!.label, label, "an ordinary label was changed on read");
  });

  test("restores around: not refused, each fit said once on a [config-snapshot] line, the rest kept", async () => {
    const rows = [
      { id: "a", date: "2026-01-04", label: "line1\nline2", serviceTypeId: null },
      { id: "i".repeat(200), date: "2026-02-01", label: "Fine", serviceTypeId: null },
      { id: "c", date: "2026-03-01", label: "Fine too", serviceTypeId: null },
    ];
    let result: Awaited<ReturnType<NonNullable<ReturnType<typeof restoreCheckFor>>>> | undefined;
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      result = await restoreCheckFor("history-milestones.json")!(rows);
    });
    assert.ok(result?.ok, "a backup with a two-line label was refused");
    const out = (result as { ok: true; value: Record<string, unknown>[] }).value;
    assert.equal(out.length, 3, "a row was dropped");
    assert.equal(out[0]!.label, "line1 line2");
    assert.equal(Object.hasOwn(out[1]!, "id"), false);
    assert.equal(out[2]!.id, "c");
    const mine = lines.filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.equal(mine.length, 2, JSON.stringify(lines));
    assert.ok(mine.every((l) => !l.includes("\n")));
  });
});
