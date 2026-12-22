// Which message groups a screen belongs to has to survive a restart and reach the
// kiosk, the same two ways allowHls does (output-allow-hls.test.ts):
//
//  1. set on the in-memory Output but never written, so a restart forgets that
//     the stage wall is in the Stage group and a message to it reaches no one;
//  2. stored fine but never copied onto ResolvedOutput, the descriptor the
//     kiosk reads.
//
// Plus what is new here: the ids are checked against the messaging config, a
// deleted group comes off every screen in ONE write, and a screen never takes
// another screen's groups. These drive the REAL controller against a real data
// directory, so both ends are read back: what landed in settings.json, and what
// a kiosk would be handed.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { Output, View } from "../types/views.js";

const TMP = tempDataDir("stage-output-groups-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { settingsStore } = await import("./settings-store.js");
const { messagingStore } = await import("./messaging-store.js");

type Mutable = {
  state: { views: View[]; outputs: Output[]; [k: string]: unknown };
  broadcast: () => void;
};

const ctl = stageController as unknown as Mutable;
let broadcasts = 0;
/** The wall screen's groups in each broadcast, as the screens were told them. */
let announced: (string[] | undefined)[] = [];
ctl.broadcast = () => {
  broadcasts++;
  announced.push(ctl.state.outputs.find((o) => o.id === "wall")?.groups);
};

const recompute = () =>
  (stageController as unknown as { recomputeResolved: () => void }).recomputeResolved();

let green = "";
let stage = "";
let booth = "";

beforeEach(async () => {
  // Three groups, in the order the config holds them. The ids are issued by the
  // store, so they are read back rather than invented.
  const { config } = await messagingStore.replace({
    version: messagingStore.get().version,
    groups: [{ name: "Green room" }, { name: "Stage" }, { name: "Booth" }],
    quickMessages: [],
    quickReplies: [],
  });
  [green, stage, booth] = config.groups.map((g) => g.id);
  ctl.state = {
    ...ctl.state,
    views: [{ id: "v1", name: "Mic board", kind: "slots", createdAt: "" }] as View[],
    outputs: [
      { id: "wall", name: "Stage wall", viewId: "v1" },
      { id: "lobby", name: "Lobby", viewId: "v1" },
      { id: "foh", name: "FOH", viewId: "v1" },
    ] as Output[],
  };
  recompute();
  broadcasts = 0;
});

/** The outputs as they are actually on disk, read back rather than trusted. */
async function storedOutputs(): Promise<Output[]> {
  const raw = await fs.readFile(path.join(TMP, "settings.json"), "utf8");
  return (JSON.parse(raw) as { outputs?: Output[] }).outputs ?? [];
}

const resolvedFor = (id: string) => (stageController.getState().resolvedByOutput ?? {})[id];

describe("putting a screen in message groups", () => {
  it("defaults to none, and reaches the descriptor the kiosk reads", async () => {
    assert.deepEqual(resolvedFor("wall")?.groups, [], "a screen with no groups must resolve to []");
    await stageController.setOutputGroups("wall", [stage]);
    assert.deepEqual(
      resolvedFor("wall")?.groups,
      [stage],
      "the groups never reached ResolvedOutput — the kiosk would not know which messages are for it",
    );
  });

  it("survives a restart, because it is on disk and not just in memory", async () => {
    await stageController.setOutputGroups("wall", [green, stage]);
    const stored = await storedOutputs();
    assert.deepEqual(stored.find((o) => o.id === "wall")?.groups, [green, stage], "the groups were not persisted");

    // A restart is the stored outputs read back into a controller that knows
    // nothing; recomputing from them is what the boot path does.
    ctl.state = { ...ctl.state, outputs: stored };
    recompute();
    assert.deepEqual(resolvedFor("wall")?.groups, [green, stage], "the stored groups did not come back");
  });

  it("is per screen: giving one a group leaves the others with none", async () => {
    await stageController.setOutputGroups("wall", [stage]);
    assert.deepEqual(resolvedFor("lobby")?.groups, [], "one screen's group bled onto another");
    assert.deepEqual(resolvedFor("foh")?.groups, []);
    const stored = await storedOutputs();
    assert.equal(stored.find((o) => o.id === "lobby")?.groups, undefined);
  });

  it("refuses a group that does not exist, naming it, and writes nothing", async () => {
    await stageController.setOutputGroups("wall", [green]);
    const before = JSON.stringify(await storedOutputs());
    await assert.rejects(
      () => stageController.setOutputGroups("wall", [green, "g-00000000"]),
      /no message group has the id g-00000000/,
    );
    assert.equal(JSON.stringify(await storedOutputs()), before, "a refused request changed what is stored");
    assert.deepEqual(resolvedFor("wall")?.groups, [green]);
  });

  it("refuses anything that is not a list of group ids", async () => {
    for (const bad of ["g-00000000", { 0: green }, [5], null, undefined]) {
      await assert.rejects(
        () => stageController.setOutputGroups("wall", bad),
        /groups must be an array of group ids/,
        `accepted ${JSON.stringify(bad)}`,
      );
    }
  });

  it("deduplicates, and keeps the config's order rather than the order it was asked in", async () => {
    await stageController.setOutputGroups("wall", [booth, green, booth, green]);
    assert.deepEqual(
      resolvedFor("wall")?.groups,
      [green, booth],
      "expected the config's order (Green room, Stage, Booth) with each id once",
    );
  });

  it("takes an empty list as leaving every group", async () => {
    await stageController.setOutputGroups("wall", [green]);
    await stageController.setOutputGroups("wall", []);
    assert.deepEqual(resolvedFor("wall")?.groups, []);
  });

  it("refuses an output that does not exist rather than writing a ghost, whatever else is wrong", async () => {
    await assert.rejects(() => stageController.setOutputGroups("display-nowhere", [green]), /not found/i);
    await assert.rejects(() => stageController.setOutputGroups("display-nowhere", ["g-00000000"]), /not found/i);
    await assert.rejects(() => stageController.setOutputGroups("display-nowhere", "x"), /not found/i);
  });
});

describe("taking deleted groups off every screen", () => {
  /** Counts what reaches settings.json, so "one write" is read rather than assumed. */
  function countPatches(): { count: () => number; restore: () => void } {
    const real = settingsStore.patch.bind(settingsStore);
    let n = 0;
    settingsStore.patch = ((...args: Parameters<typeof real>) => {
      n++;
      return real(...args);
    }) as typeof settingsStore.patch;
    return { count: () => n, restore: () => void (settingsStore.patch = real) };
  }

  async function seedGroups() {
    await stageController.setOutputGroups("wall", [green, stage]);
    await stageController.setOutputGroups("lobby", [stage, booth]);
    await stageController.setOutputGroups("foh", [booth]);
    broadcasts = 0;
  }

  it("removes them from every screen that had them in ONE settings write, and says how many changed", async () => {
    await seedGroups();
    const spy = countPatches();
    try {
      // Booth is the only group left in the config; Green room and Stage are gone.
      const stripped = await stageController.stripUnknownOutputGroups(new Set([booth]));
      assert.deepEqual(
        [...stripped].sort(),
        [[green, 1], [stage, 2]].sort(),
        "counted per group, inside the write: green was on wall, stage on wall and lobby",
      );
      assert.equal(spy.count(), 1, "one settings write per screen is the loop this exists to avoid");
    } finally {
      spy.restore();
    }
    assert.deepEqual(resolvedFor("wall")?.groups, []);
    assert.deepEqual(resolvedFor("lobby")?.groups, [booth], "a group that was NOT deleted must stay");
    assert.deepEqual(resolvedFor("foh")?.groups, [booth]);
    const stored = await storedOutputs();
    assert.deepEqual(stored.find((o) => o.id === "wall")?.groups, []);
    assert.deepEqual(stored.find((o) => o.id === "lobby")?.groups, [booth]);
    assert.equal(broadcasts, 1, "every connected client is told once, not once per screen");
  });

  it("writes and broadcasts nothing when no screen had one of them", async () => {
    await seedGroups();
    const spy = countPatches();
    try {
      assert.equal((await stageController.stripUnknownOutputGroups(new Set([green, stage, booth]))).size, 0);
      assert.equal(spy.count(), 0, "a deletion that touched no screen still rewrote settings.json");
    } finally {
      spy.restore();
    }
    assert.equal(broadcasts, 0);
  });

  it("takes off a group the config never had, not only ones somebody says were deleted", async () => {
    await stageController.setOutputGroups("wall", [green]);
    // A settings file edited by hand, or a deletion that never reached the screens.
    ctl.state = {
      ...ctl.state,
      outputs: ctl.state.outputs.map((o) => (o.id === "wall" ? { ...o, groups: [green, "g-deadbeef"] } : o)),
    };
    const stripped = await stageController.stripUnknownOutputGroups(new Set([green, stage, booth]));
    assert.deepEqual([...stripped], [["g-deadbeef", 1]]);
    assert.deepEqual(ctl.state.outputs.find((o) => o.id === "wall")?.groups, [green]);
    assert.deepEqual((await storedOutputs()).find((o) => o.id === "wall")?.groups, [green]);
  });

  it("when the write fails it throws, puts the screens back as they were, and the next call does the job", async () => {
    await seedGroups();
    const real = settingsStore.patch.bind(settingsStore);
    let fail = true;
    settingsStore.patch = (async (...args: Parameters<typeof real>) => {
      if (fail) throw new Error("ENOSPC");
      return real(...args);
    }) as typeof settingsStore.patch;
    try {
      const known = new Set([booth]);
      announced = [];
      await assert.rejects(() => stageController.stripUnknownOutputGroups(known), /ENOSPC/);
      assert.deepEqual(ctl.state.outputs.find((o) => o.id === "wall")?.groups, [green, stage], "memory says the job is done; the file says it is not");
      // The rollback resends the state, as every failed save does; what it says is
      // the groups the file still holds.
      for (const groups of announced) assert.deepEqual(groups, [green, stage], "a failed strip was announced");
      fail = false;
      const stripped = await stageController.stripUnknownOutputGroups(known);
      assert.equal(stripped.size, 2, "the retry found nothing to do");
      assert.deepEqual((await storedOutputs()).find((o) => o.id === "wall")?.groups, []);
    } finally {
      settingsStore.patch = real;
    }
  });
});

// The ids were checked against the messaging config before the write joined the
// outputs queue. A group deleted while the write waited its turn was written onto
// the screen anyway, dangling, after the strip that runs on a delete had already
// found nothing to take off. Checked in the write's own turn, it is refused.
describe("a group deleted while a screen's groups wait to be written", () => {
  it("is refused, and the screen keeps none of it", async () => {
    // Hold the outputs queue, so the groups write waits behind it.
    let release!: () => void;
    const holding = (ctl as unknown as { outputWrites: { enqueue: (fn: () => Promise<void>) => Promise<void> } }).outputWrites.enqueue(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const writing = stageController.setOutputGroups("wall", [booth]);
    await new Promise((resolve) => setImmediate(resolve));
    const kept = messagingStore.get().groups.filter((g) => g.id !== booth);
    await messagingStore.replace({ version: messagingStore.get().version, groups: kept, quickMessages: [], quickReplies: [] });
    release();
    await holding;
    await assert.rejects(writing, /no message group has the id/, "a group deleted while the write waited was written onto the screen");
    assert.deepEqual((await storedOutputs()).find((o) => o.id === "wall")?.groups ?? [], []);
  });
});
