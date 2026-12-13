// Two screens removed at once leave one of them.
//
// removeOutput refused the last screen, and a screen that does not exist, before
// it joined the outputs write queue. Two removes on a two-screen install both
// asked while both screens were there, both passed, and the second write found
// one screen left and took it: zero screens, in memory and in settings.json.
// Judged in the queue, against the screens as they are when the write runs, the
// second is refused with the same "cannot remove the last output" as one alone.
//
// Driven through the real controller and asserted against settings.json,
// because the file is what a restart reads.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-out-remove-race-", { home: true });

const { stageController } = await import("./stage-controller.js");

type Mutable = {
  state: { views: unknown[]; outputs: { id: string; name: string; viewId: string | null }[]; [k: string]: unknown };
  broadcast: () => void;
  recomputeResolved: () => void;
};
const ctl = stageController as unknown as Mutable;
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};

async function outputIdsOnDisk(): Promise<string[]> {
  const raw = JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")) as {
    outputs?: { id: string }[];
  };
  return (raw.outputs ?? []).map((o) => o.id);
}

describe("two screens removed at once", () => {
  it("keeps one: the second remove is refused as the last output", async () => {
    ctl.state = {
      ...ctl.state,
      views: [],
      outputs: [
        { id: "display-1", name: "Primary", viewId: null },
        { id: "display-2", name: "Lobby", viewId: null },
      ],
    };

    const [first, second] = await Promise.allSettled([
      stageController.removeOutput("display-1"),
      stageController.removeOutput("display-2"),
    ]);

    assert.equal(first.status, "fulfilled", "the first remove should land");
    assert.equal(second.status, "rejected", "both removes landed: the install has no screens left");
    assert.match(String((second as PromiseRejectedResult).reason), /cannot remove the last output/);
    assert.deepEqual(ctl.state.outputs.map((o) => o.id), ["display-2"]);
    assert.deepEqual(await outputIdsOnDisk(), ["display-2"], "settings.json disagrees with memory");
  });
});
