// A patch sheet's structure, read by one reader (patch-shape.ts): what POST /api/patch refuses,
// what patch.json is cleaned of on load, and what resolvePatch, /patch, the export and stage
// plots then read. Each case here once threw in one of them, or was read two ways.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("patch-shape-", { home: true });
// patch.json as an older build, a hand edit or a restore might have left it, there before the store first reads it.
await fs.writeFile(
  path.join(TMP, "patch.json"),
  JSON.stringify({
    updatedAt: "",
    sheets: [
      {
        id: "s1",
        name: "Analog",
        kind: "analog",
        devices: [],
        endpoints: [{ rackId: "r1", dir: "in", index: 1, label: "Kick" }],
        variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": null } }],
        assignments: { byServiceType: {}, byPlan: { p1: null } },
      },
    ],
  }),
);

const { normalizePatch, patchShapeProblem } = await import("./patch-shape.js");
const { mergeOverrides, resolvePatch } = await import("./patch-resolve.js");
const { exportRows } = await import("./patch-export.js");
const { callRoute } = await import("./routes/route-harness.js");
const { serviceCueRoutes } = await import("./routes/servicecue-routes.js");
const { patchStore } = await import("./patch-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");

import type { PatchEndpoint, PatchFile, PatchSheet } from "../types/patch.js";

const endpoint = (index: number, label: string) => ({ rackId: "r1", dir: "in", index, label }) as PatchEndpoint;

/** A sheet the editor would write, with `over` laid on it. */
function sheet(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "s1",
    name: "Analog",
    kind: "analog",
    devices: [{ id: "r1", name: "Stage rack", kind: "rack", inputs: 8, outputs: 0 }],
    endpoints: [endpoint(1, "Kick"), endpoint(2, "Snare")],
    variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": { label: "Kick In" } } }],
    assignments: { byServiceType: { st1: "v1" }, byPlan: { p1: { variantId: "v1", tweaks: { "r1:in:2": { label: "Snare Top" } } } } },
    ...over,
  };
}
const file = (...sheets: Record<string, unknown>[]) => ({ sheets, updatedAt: "" }) as unknown as PatchFile;

/** Every way a sheet's structure has been seen wrong, by what it is. */
const MALFORMED: [string, Record<string, unknown>][] = [
  ["assignments null", { assignments: null }],
  ["byPlan null", { assignments: { byServiceType: {}, byPlan: null } }],
  ["byServiceType null", { assignments: { byServiceType: null, byPlan: {} } }],
  ["a plan entry null", { assignments: { byServiceType: {}, byPlan: { p1: null } } }],
  ["variants null", { variants: null }],
  ["a variant null", { variants: [null] }],
  ["a variant's overrides null", { variants: [{ id: "v1", name: "Week", overrides: null }] }],
  ["an override null", { variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": null } }] }],
  ["an override a list", { variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": ["x", "y"] } }] }],
  ["a tweak a list", { assignments: { byServiceType: {}, byPlan: { p1: { tweaks: { "r1:in:2": ["x"] } } } } }],
  ["devices null", { devices: null }],
  // A stored endpoint field the readers take as text, holding something that is not: each was
  // trimmed, searched or sorted, and threw in the export and on /patch alike. A number is read as
  // its digits instead (below).
  ["an endpoint's console channel true", { endpoints: [{ ...endpoint(1, "Kick"), consoleChannel: true }] }],
  ["an endpoint's label an object", { endpoints: [{ ...endpoint(1, "Kick"), label: {} }] }],
  ["an endpoint's mic a list", { endpoints: [{ ...endpoint(1, "Kick"), mic: ["SM58"] }] }],
  ["an endpoint's feed type an object", { endpoints: [{ rackId: "r1", dir: "out", index: 1, label: "Wedge", feedType: { t: 5 } }] }],
  ["an endpoint's notes true", { endpoints: [{ ...endpoint(1, "Kick"), notes: true }] }],
  ["an endpoint's owner a list", { endpoints: [{ ...endpoint(1, "Kick"), owner: ["FOH"] }] }],
  ["an endpoint's rack id a list", { endpoints: [{ ...endpoint(1, "Kick"), rackId: ["r1"] }, { ...endpoint(2, "Snare"), rackId: {} }] }],
  ["an override's owner an object", { variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": { owner: {} } } }] }],
  ["an override's rack id a list", { variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": { rackId: ["r2"] }, "r1:in:2": { rackId: {} } } }] }],
  ["a tweak's label true", { assignments: { byServiceType: {}, byPlan: { p1: { variantId: "v1", tweaks: { "r1:in:2": { label: true } } } } } }],
];

describe("patch.json on disk", () => {
  test("is read clean, each value left out said once on [patch], however often it is read", async (t) => {
    const said = recordConsole(t);
    const read = await patchStore.load();
    await patchStore.load();
    await patchStore.loadStrict();
    const s = read.sheets[0]!;
    assert.deepEqual(s.assignments.byPlan, {});
    assert.deepEqual(s.variants[0]!.overrides, {});
    const lines = said.text("warn").filter((l) => l.startsWith("[patch] patch.json:"));
    assert.equal(lines.length, 2, lines.join(" / "));
    resolvePatch(s, { serviceTypeId: "st1", planId: "p1" });
  });
});

describe("the one reader", () => {
  test("leaves a sheet the editor writes exactly as it was", () => {
    const clean = file(sheet());
    const { file: read, dropped } = normalizePatch(clean);
    assert.deepEqual(dropped, []);
    assert.deepEqual(read, clean);
    assert.equal(patchShapeProblem(clean), null);
  });

  for (const [what, over] of MALFORMED) {
    test(`${what}: named, and every reader after it reads the rest`, () => {
      const bad = file(sheet(over));
      assert.ok(patchShapeProblem(bad), `${what} was not seen`);
      const read = normalizePatch(bad).file.sheets[0] as PatchSheet;
      // Every consumer, on what the reader leaves: none throws.
      resolvePatch(read, { serviceTypeId: "st1", planId: "p1" });
      exportRows(read, "v1", { plan: { serviceTypeId: "st1", planId: "p1" } });
      exportRows(read, "v1");
      assert.equal(normalizePatch(file(read as unknown as Record<string, unknown>)).dropped.length, 0, "what the reader leaves is not clean");
    });
  }

  test("a text field left out takes only that field: the rest of the endpoint stays, and null is still unset", () => {
    const read = normalizePatch(file(sheet({ endpoints: [{ ...endpoint(1, "Kick"), owner: ["FOH"], mic: "SM58", notes: null }] }))).file.sheets[0]!;
    assert.deepEqual(read.endpoints, [{ ...endpoint(1, "Kick"), mic: "SM58", notes: null }]);
    assert.deepEqual(normalizePatch(file(sheet({ endpoints: [{ ...endpoint(1, "Kick"), notes: null }] }))).dropped, []);
  });

  test("a number where text belongs reads as its digits, unsaid, and every reader takes it", () => {
    // Two rack ids that are numbers, so the rack sort compares one with the other rather than with text it coerces.
    const odd = sheet({
      endpoints: [
        { rackId: 9, dir: "in", index: 1, consoleChannel: 3, label: 7, owner: 1 },
        { rackId: 7, dir: "in", index: 2, label: "Snare" },
      ],
      variants: [{ id: "v1", name: "Week", overrides: { "9:in:1": { owner: 2, rackId: 8 } } }],
    });
    const { file: read, dropped } = normalizePatch(file(odd));
    assert.deepEqual(dropped, []);
    const s = read.sheets[0]!;
    assert.deepEqual(s.endpoints[0], { rackId: "9", dir: "in", index: 1, consoleChannel: "3", label: "7", owner: "1" });
    assert.deepEqual(s.variants[0]!.overrides, { "9:in:1": { owner: "2", rackId: "8" } });
    assert.deepEqual(exportRows(s).map((r) => [r.console, r.label, r.owner]), [["", "Snare", ""], ["3", "7", "1"]]);
    exportRows(s, "v1");
    resolvePatch(s, { serviceTypeId: "st1", planId: "p1" });
  });

  test("two sheets with one name are still read whole, and are not a shape problem", () => {
    const twice = file(sheet(), sheet({ id: "s2", name: " Analog" }));
    assert.equal(normalizePatch(twice).file.sheets.length, 2, "a file already holding them must still load whole");
    assert.equal(patchShapeProblem(twice), null, "a kept duplicate must not block a save");
  });

  test("an override that is a list is left out, not spread as fields 0 and 1", () => {
    const merged = mergeOverrides([endpoint(1, "Kick")], { "r1:in:1": ["x", "y"] } as never);
    assert.deepEqual(merged, [endpoint(1, "Kick")]);
  });
});

describe("POST /api/patch", () => {
  test("refuses a sheet the readers cannot take, says why on [patch], and saves nothing", async (t) => {
    const said = recordConsole(t);
    const before = await patchStore.load();
    const r = await callRoute(serviceCueRoutes, "/api/patch", { method: "POST", body: { file: file(sheet({ variants: [{ id: "v1", name: "Week", overrides: { "r1:in:1": null } }] })) } });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /"r1:in:1" is not an object/);
    assert.deepEqual(await patchStore.load(), before, "a refused patch was saved");
    const warned = said.text("warn");
    assert.ok(warned.some((l) => l.startsWith("[patch] save refused:")), warned.join(" / "));
    const ok = await callRoute(serviceCueRoutes, "/api/patch", { method: "POST", body: { file: file(sheet()) } });
    assert.equal(ok.status, 200, "a sheet the editor writes was refused");
  });
});


describe("a save that sends a number where text belongs", () => {
  // POST /api/patch takes a number (it reads as its digits), so the file the save stores, answers and broadcasts on
  // patch:updated must already be the read one: every open /patch page runs trim() on the broadcast as it arrives.
  test("stores, answers and broadcasts text, so the export and the /patch headings cannot throw", async () => {
    const heard: unknown[] = [];
    addBroadcastListener((channel, payload) => {
      if (channel === "patch:updated") heard.push(payload);
    });
    {
      const odd = file(sheet({ endpoints: [{ rackId: 9, dir: "in", index: 1, consoleChannel: 3, label: 7, owner: 1 }] as never }));
      const r = await callRoute(serviceCueRoutes, "/api/patch", { method: "POST", body: { file: odd } });
      assert.equal(r.status, 200);
      const want = { rackId: "9", dir: "in", index: 1, consoleChannel: "3", label: "7", owner: "1" };
      const answered = r.json as PatchFile;
      assert.deepEqual(answered.sheets[0]!.endpoints[0], want, "the save answered the number");
      assert.deepEqual((heard.at(-1) as PatchFile).sheets[0]!.endpoints[0], want, "the broadcast carried the number");
      assert.deepEqual((await patchStore.load()).sheets[0]!.endpoints[0], want);
      exportRows(answered.sheets[0]!);
      exportRows((heard.at(-1) as PatchFile).sheets[0]!);
    }
  });
});
