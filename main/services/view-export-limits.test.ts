// What a view export may carry, and what an import will take back.
//
// Two promises hold the file to the rest of the app. It carries no host address:
// the targets in it are the source's rig, and a box that took an address from a file
// would dial a device nobody there chose. And every export can be imported: the
// import reads at most MAX_CONFIG_BODY_BYTES, so an export past it was a file that
// downloaded fine and was then refused with a 413.

import assert from "node:assert/strict";
import type * as http from "node:http";
import { Readable } from "node:stream";
import { after, beforeEach, describe, test } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("su-export-limits-");

const { viewsStore } = await import("./views-store.js");
const { oscStore } = await import("./osc-store.js");
const { rosstalkTargets } = await import("./rosstalk-store.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");
const { stageController } = await import("./stage-controller.js");
const { saveLayoutImage } = await import("./layout-image-store.js");
const { applyViewBundle } = await import("./view-import.js");
const { BUNDLE_BYTES_MAX, buildViewBundle, withinImportLimit } = await import("./view-export.js");
const { buildPlanBundle } = await import("./plan-export.js");
const { slotsStore } = await import("./slots-store.js");
const { MAX_CONFIG_BODY_BYTES, readJsonObject } = await import("./routes/context.js");

const HOST = "192.168.1.50";
const MIB = 1024 * 1024;

const custom = (id: string, objects: unknown[]) => ({
  id, name: id, kind: "custom", createdAt: 0,
  layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
});
const obj = (id: string, config: unknown) => ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config });

beforeEach(async () => {
  await viewsStore.save([] as never);
  await stageController.reloadViews();
  for (const t of oscManager.listTargets()) await oscManager.removeTarget({ id: t.id });
  for (const t of rosstalkManager.listTargets()) await rosstalkManager.removeTarget({ id: t.id });
});
after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

describe("the targets in a file carry no host", () => {
  test("an export holds the targets' names and ports and not their addresses", async () => {
    await oscStore.save([{ id: "osc-1", name: "Lights", enabled: true, config: { host: HOST, port: 8000 } }]);
    await rosstalkTargets.save([{ id: "rt-1", name: "Switcher", enabled: true, config: { host: HOST, port: 7788, family: "carbonite" } }]);
    await viewsStore.save([custom("view-1", [
      obj("b1", { type: "osc-button", targetId: "osc-1" }),
      obj("b2", { type: "rosstalk-button", targetId: "rt-1" }),
    ])] as never);
    const b = await buildViewBundle("view-1");
    assert.equal(b.targets.osc.length, 1, "the target was left out altogether");
    assert.equal(b.targets.rosstalk.length, 1);
    assert.deepEqual(b.targets.osc[0]!.config, { port: 8000 });
    assert.deepEqual(b.targets.rosstalk[0]!.config, { port: 7788, family: "carbonite" });
    assert.ok(!JSON.stringify(b).includes(HOST), "an address reached the file");
    // The stored targets are untouched: only the copy in the file lost its host.
    assert.equal((await oscStore.load())[0]!.config.host, HOST);
  });

  test("an import adds a file's targets with no host, whatever the file holds", async () => {
    const file = {
      kind: "stage-utility-view", version: 1, appVersion: "1.0.0", createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
      views: [custom("view-1", [])],
      sideData: { slots: {}, notes: {}, serviceCueLayouts: [] },
      targets: {
        osc: [{ id: "osc-in", name: "Lights", enabled: true, config: { host: HOST, port: 8000 } }],
        rosstalk: [{ id: "rt-in", name: "Switcher", enabled: true, config: { host: HOST, port: 7788, family: "carbonite" } }],
      },
      images: {},
    };
    const report = await applyViewBundle(file);
    assert.equal(report.targetsAdded.length, 2);
    assert.deepEqual(oscManager.listTargets().find((t) => t.id === "osc-in")!.config, { port: 8000 });
    assert.deepEqual(rosstalkManager.listTargets().find((t) => t.id === "rt-in")!.config, { port: 7788, family: "carbonite" });
    assert.ok(!JSON.stringify(await oscStore.load()).includes(HOST), "the address was saved");
    assert.ok(!JSON.stringify(await rosstalkTargets.load()).includes(HOST), "the address was saved");
  });
});

describe("an export fits what an import reads", () => {
  test("images past the limit are left out, largest first, and named", (t) => {
    const warns = captureConsole(t, "warn");
    const bundle = {
      kind: "stage-utility-view", version: 1, appVersion: "1.0.0", createdAt: "x", source: { server: "s" },
      views: [], sideData: { slots: {}, notes: {}, serviceCueLayouts: [] }, targets: { osc: [], rosstalk: [] },
      images: { "layout-images/a.png": "A".repeat(100), "layout-images/b.png": "B".repeat(5000), "layout-images/c.png": "C".repeat(300) },
    } as never as Parameters<typeof withinImportLimit>[0];
    const bare = Buffer.byteLength(JSON.stringify({ ...bundle, images: {} }, null, 2));
    const fitted = withinImportLimit(bundle, bare + 1000);
    assert.deepEqual(Object.keys(fitted.images), ["layout-images/a.png", "layout-images/c.png"]);
    assert.deepEqual(fitted.omittedImages, ["layout-images/b.png"]);
    assert.ok(Buffer.byteLength(JSON.stringify(fitted, null, 2)) <= bare + 1000 + Buffer.byteLength(JSON.stringify(fitted.omittedImages)) + 100);
    assert.equal(warns.length, 1);
    assert.match(warns[0]!, /^\[view-export\] left 1 image\(s\) out of the file/);
    assert.equal(withinImportLimit(bundle, bare + 10_000), bundle, "a bundle that fits was rebuilt");
  });

  test("an export of images past the import's body limit is imported whole, with the images it kept", async (t) => {
    captureConsole(t, "warn");
    // Six images of 11 MiB are 88 MiB as base64: past the 64 MiB an import reads.
    const files: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const ref = await saveLayoutImage(`data:image/png;base64,${Buffer.alloc(11 * MIB, i).toString("base64")}`);
      files.push(ref);
    }
    await viewsStore.save([custom("view-1", files.map((src, i) => obj(`img${i}`, { type: "image", src })))] as never);

    const exported = JSON.stringify(await buildViewBundle("view-1"), null, 2);
    assert.ok(
      Buffer.byteLength(exported) <= MAX_CONFIG_BODY_BYTES,
      `the export is ${Buffer.byteLength(exported)} bytes, past the ${MAX_CONFIG_BODY_BYTES} an import reads`,
    );
    assert.ok(Buffer.byteLength(exported) <= BUNDLE_BYTES_MAX);

    // The real reader the import route uses, on the real export.
    const req = Object.assign(Readable.from([Buffer.from(exported)]), { headers: {} }) as unknown as http.IncomingMessage;
    const body = await readJsonObject(req, MAX_CONFIG_BODY_BYTES);
    const sent = body as { images: Record<string, string>; omittedImages?: string[] };
    const omitted = sent.omittedImages ?? [];
    assert.ok(omitted.length > 0, "nothing was left out of an 88 MiB export");
    assert.equal(Object.keys(sent.images).length + omitted.length, 6, "an image is neither in the file nor named");

    const report = await applyViewBundle(body);
    for (const ref of omitted) assert.ok(report.skipped.some((s) => s.startsWith(ref)), `the import did not name ${ref}`);
  });

  test("a plan export of images past the import's body limit fits it too", async (t) => {
    captureConsole(t, "warn");
    captureConsole(t, "log");
    // The plan export is built on its own path (buildPlanBundle), so it holds the limit separately.
    const files: string[] = [];
    for (let i = 1; i <= 6; i++) files.push(await saveLayoutImage(`data:image/png;base64,${Buffer.alloc(11 * MIB, 20 + i).toString("base64")}`));
    // A slots widget makes the view a root of the service type's export.
    await slotsStore.deleteBoard("obj-grid");
    await slotsStore.createBoard("obj-grid", { name: "Pads", columnWidthIn: null, createdAt: "" });
    await slotsStore.setDefault("obj-grid", "st-1", [{ id: "r1", link: { kind: "static", label: "r1", color: "#334455" } }] as never);
    await viewsStore.save([custom("view-plan", [
      obj("obj-grid", { type: "slots-grid", boardId: "obj-grid" }),
      ...files.map((src, i) => obj(`img${i}`, { type: "image", src })),
    ])] as never);
    const bundle = await buildPlanBundle(
      { serviceTypeId: "st-1", slots: "type", patch: false, presets: false },
      { listServiceTypes: async () => [{ id: "st-1", name: "Sunday AM" }] },
    );
    assert.ok(bundle.views.some((v) => v.id === "view-plan"), "the view with the images is not in the plan export");
    const size = Buffer.byteLength(JSON.stringify(bundle, null, 2));
    assert.ok(size <= BUNDLE_BYTES_MAX, `the plan export is ${size} bytes, past the ${BUNDLE_BYTES_MAX} an import reads`);
    assert.ok((bundle.omittedImages ?? []).length > 0, "nothing was named as left out");
  });
});
