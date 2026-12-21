// A view import carries an NDI source of any length in the file; a view save holds it to one
// line of at most MAX_NDI_SOURCE. The import fits it and says so: not refused, not stored whole.

import assert from "node:assert/strict";
import { test } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("view-import-ndi-");

const { applyViewBundle } = await import("./view-import.js");
const { viewsStore } = await import("./views-store.js");
const { MAX_NDI_SOURCE } = await import("../types/views.js");

const file = (ndiSource: string) => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0", createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
  views: [{ id: "view-1", name: "Wall", kind: "custom", createdAt: 0, ndiSource, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } }],
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [] },
  targets: { osc: [], rosstalk: [] },
  images: {},
});

test("a source of 300,000 characters with a line break is cut to one line, and one line says so", async (t) => {
  const lines = captureConsole(t, "log");
  const report = await applyViewBundle(file(`BOOTH (cam)\n${"x".repeat(300_000)}`));
  const [view] = (await viewsStore.load()).filter((v) => v.name === "Wall");
  const ndi = (view as { ndiSource?: string | null }).ndiSource;
  assert.ok(typeof ndi === "string" && ndi.length <= MAX_NDI_SOURCE && !ndi.includes("\n"), `kept ${String(ndi).length} characters`);
  assert.ok(ndi!.startsWith("BOOTH (cam) xxx"));
  assert.ok(report.skipped.some((s) => /NDI source was not one line/.test(s)), JSON.stringify(report.skipped));
  const mine = lines.filter((l) => l.startsWith("[view-import]") && l.includes("NDI source"));
  assert.equal(mine.length, 1, JSON.stringify(lines));
  assert.ok(mine[0]!.length < 400 && !mine[0]!.includes("\n"));
});

test("a source that fits is imported as it is, with nothing said", async (t) => {
  const lines = captureConsole(t, "log");
  const report = await applyViewBundle(file("BOOTH (cam)"));
  const ndi = (await viewsStore.load()).map((v) => (v as { ndiSource?: string | null }).ndiSource);
  assert.ok(ndi.includes("BOOTH (cam)"));
  assert.ok(!report.skipped.some((s) => /NDI/.test(s)));
  assert.equal(lines.filter((l) => l.includes("NDI source")).length, 0);
});
