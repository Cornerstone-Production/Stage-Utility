// A ServiceCue layout save takes only the fields a layout has, each of its type, and a bad
// entry already on disk neither stops the list being read and saved nor is lost.
//
// The file is written before any store loads, so the first read is the one a restart makes.
// Driven through the real routes and the real store over that file.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dir = tempDataDir("stage-servicecue-layout-shape-", { home: true });
const file = join(dir, "servicecue-layouts.json");
const JAMMED = { id: "bad", name: "Bad", order: 5, columns: "Audio" };
// "a" carries a field from before the publisher kept to an allowlist, as a file saved then can.
writeFileSync(file, JSON.stringify([{ id: "a", name: "A", order: 0, columnRoles: [], lanAddress: "192.0.2.10" }, JAMMED]));

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { appSource, servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { acceptedDoc, harness, installPublisherHooks, publishAll } = await import("../fixtures/publisher-harness.js");
installPublisherHooks();
const { callRoute } = await import("./route-harness.js");
const { stageController } = await import("../stage-controller.js");
const { applyViewBundle } = await import("../view-import.js");
servicecuePublisher.nudge = () => undefined;

const stored = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
const ids = (list: unknown) => (list as { id: string }[]).map((l) => l.id);
/** The layouts document as the real publisher sends it, reading the app's own store. */
async function published(): Promise<string> {
  const h = await harness();
  h.source.layouts = () => appSource.layouts();
  await publishAll(h);
  return acceptedDoc(h, "servicecue-layouts") ?? assert.fail("the page did not accept the layouts document");
}

describe("a ServiceCue layout already stored in a shape no reader takes", () => {
  it("is left out of the list, which still reads after a restart", async () => {
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
    assert.equal(got.status, 200, got.body);
    assert.deepEqual(ids(got.json), ["a"]);
    assert.doesNotMatch(await published(), /lanAddress|192\.0\.2\.10/, "a field already in the file reached the payload");
  });

  it("is kept on disk through a save of what the list returned", async () => {
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
    const saved = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts: got.json } });
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(stored().find((l) => l.id === "bad"), JAMMED, "the save dropped the operator's unreadable layout");
  });
});

describe("the line about a stored layout the reader skips", () => {
  it("is not written again when layouts are added ahead of it", async () => {
    // Runs after the first read, which wrote it once.
    const warn = mock.method(console, "warn", () => undefined);
    try {
      for (const n of [2, 3]) {
        const layouts = Array.from({ length: n }, (_, i) => ({ id: `ahead${i}`, name: `Ahead ${i}`, order: i, columnRoles: [] }));
        await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts } });
        await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
      }
      assert.deepEqual(warn.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("no reader takes")), []);
    } finally {
      warn.mock.restore();
    }
  });
});

describe("a view pinned to a stored layout the reader skips", () => {
  it("keeps its pin through a save of the layouts", async () => {
    await applyViewBundle({
      kind: "stage-utility-view", version: 1, appVersion: "1.0.0",
      createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
      views: [{ id: "view-1", name: "Pinned", kind: "script", createdAt: 0, serviceCueLayoutId: "bad" }],
      sideData: { slots: {}, notes: {} },
      targets: { osc: [], rosstalk: [] },
      images: {},
    } as never);
    const pinned = () => stageController.getState().views.find((v) => v.name === "Pinned")?.serviceCueLayoutId;
    assert.equal(pinned(), "bad", "the import did not keep the pin, so this test holds nothing");
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
    const saved = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts: got.json } });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(pinned(), "bad", "the save cleared a pin to a layout still on disk");
  });
});

describe("reading the layouts after a save", () => {
  it("writes nothing: a read rewrites the file only when a migration or a slug changed it", async () => {
    // Watched from before the save: the save's own orphan sweep reads the list, and a read that
    // rewrote the file would do it there, inside the POST, where a watch opened after it misses it.
    const log = mock.method(console, "log", () => undefined);
    try {
      const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", {
        method: "POST",
        body: { layouts: [{ id: "n1", name: "Layout 1", order: 0, columnRoles: [], showMaxSpl: false, autoNamed: true }] },
      });
      assert.equal(r.status, 200, r.body);
      const before = readFileSync(file, "utf8");
      await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
      await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
      assert.equal(readFileSync(file, "utf8"), before, "a read wrote the layouts file");
      assert.deepEqual(log.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("migrated")), [], "a read after a save rewrote the file");
    } finally {
      log.mock.restore();
    }
  });
});

describe("POST /api/servicecue/layouts", () => {
  const refused: [string, unknown][] = [
    ["columns that are not a list", { id: "x", name: "X", order: 1, columns: "Audio" }],
    ["a role id that is not text", { id: "x", name: "X", order: 1, columnRoles: [{}] }],
    ["an accent category that is not text", { id: "x", name: "X", order: 1, accentDepartment: 5 }],
    ["a row color it does not know", { id: "x", name: "X", order: 1, rowColor: "red" }],
    ["a toggle that is not true or false", { id: "x", name: "X", order: 1, showClock: "yes" }],
    ["an order that is not a number", { id: "x", name: "X", order: "1" }],
    ["a name past the limit", { id: "x", name: "N".repeat(201), order: 1 }],
  ];
  for (const [what, layout] of refused) {
    it(`refuses ${what} with a 400 and stores nothing`, async () => {
      const before = stored();
      const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts: [layout] } });
      assert.equal(r.status, 400, r.body);
      assert.deepEqual(stored(), before);
      const after = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
      assert.equal(after.status, 200, after.body);
    });
  }

  it("saves a layout carrying a field a layout does not have, without it, and it is never published", async () => {
    const layout = { id: "old", name: "Old", order: 3, columnRoles: [], lanAddress: "192.0.2.10", pcoSecret: "hunter2" };
    const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts: [layout] } });
    assert.equal(r.status, 200, r.body);
    assert.doesNotMatch(JSON.stringify(stored()), /lanAddress|pcoSecret|hunter2/, "the save stored a field a layout does not have");
    assert.doesNotMatch(r.body, /lanAddress|pcoSecret/);
    assert.doesNotMatch(await published(), /lanAddress|192\.0\.2\.10|pcoSecret|hunter2/, "a posted field reached the payload");
  });

  it("refuses more layouts than the limit", async () => {
    const layouts = Array.from({ length: 201 }, (_, i) => ({ id: `l${i}`, name: `L${i}`, order: i }));
    const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts } });
    assert.equal(r.status, 400, r.body);
  });

  it("takes every field the editor sends", async () => {
    const layout = {
      id: "full", name: "Full", order: 2, autoNamed: true, columnRoles: ["r1"], rowColor: "category", accentRole: "r1",
      showClock: false, showLength: true, showKey: true, showBpm: false, showMeter: true, showArrangement: false,
      showItemNotes: true, showTotalTime: false, showMaxSpl: true,
    };
    const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts: [layout] } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(ids(r.json), ["full"]);
  });
});

describe("two layouts with one id", () => {
  it("are refused with a 400 naming the id, and nothing is stored", async () => {
    const before = stored();
    const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", {
      method: "POST",
      body: { layouts: [{ id: "twin", name: "A", order: 0 }, { id: "twin", name: "B", order: 1 }] },
    });
    assert.equal(r.status, 400, r.body);
    assert.match(String((r.json as { error?: string }).error), /"twin"/);
    assert.deepEqual(stored(), before);
  });

  it("already stored, save back as they are: the save refuses only a repeat it adds", async () => {
    const { prepareLayoutsSave } = await import("../servicecue-slug.js");
    const twins = [{ id: "twin", name: "A", order: 0 }, { id: "twin", name: "B", order: 1 }];
    assert.equal(prepareLayoutsSave(twins, twins).length, 2);
    assert.throws(() => prepareLayoutsSave([...twins, { id: "twin", name: "C", order: 2 }], twins), /"twin"/);
  });
});
