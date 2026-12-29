// Several files as one import, without a page: which are taken, what is counted, what the
// review says each feed and link becomes, what is sent and in which order, and one report.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { VideoFeed } from "@main/types/video";
import type { ImportReport, ViewBundle } from "@main/types/view-bundle";

import {
  contentsOf, feedOutcomes, isOpen, keptOf, linksLeftOff, mergeReports, needsHere, openFiles, sendFiles,
  type BatchFile, type OpenFile,
} from "./import-batch.js";
import { layoutView } from "../test-fixtures/layout-view.js";

const bundle = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.31.0", createdAt: "2026-12-20T00:00:00.000Z",
  source: { server: "Venue two" },
  views: [layoutView("view-1", "Clock wall")],
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [] }, targets: { osc: [], rosstalk: [] }, images: {},
  ...over,
});
const pull = (id: string, name: string, url: string, more: Record<string, unknown> = {}) => ({ id, name, source: { kind: "pull", url, username: "" }, ...more });
const VENUE_TWO = bundle({
  kind: "stage-utility-screens",
  roots: ["a", "b"],
  screens: [
    { id: "display-1", name: "Lobby TV", slug: "lobby", viewId: "a" },
    { id: "display-2", name: "Overflow left", slug: "overflow", viewId: "b" },
    { id: "display-3", name: "Overflow right", slug: "overflow", viewId: "b" },
  ],
  views: [
    layoutView("a", "Two big", { type: "video", feedId: "program" }, { type: "video", feedId: "wide" }, { type: "view-embed", viewId: "strip" }),
    layoutView("b", "Overflow", { type: "video", feedId: "foyer" }),
    layoutView("strip", "Lower strip", { type: "image", src: "/layout-images/a.png" }),
  ],
  images: { "layout-images/a.png": "AAAA" },
  feeds: [
    pull("program", "Program", "rtsp://192.0.2.121:554/PGM"),
    pull("wide", "Wide", "rtsp://192.0.2.22:554/WIDE"),
    pull("foyer", "Foyer camera", "rtsp://192.0.2.140:554/1", { needsPassword: true }),
  ],
});
const HERE: VideoFeed[] = [
  { id: "program", name: "Program", source: { kind: "pull", url: "rtsp://192.0.2.21:554/PGM", username: "" } },
  { id: "wide", name: "Wide", source: { kind: "pull", url: "rtsp://192.0.2.22:554/WIDE", username: "" } },
];

const file = (name: string, content: unknown): File => new File([typeof content === "string" ? content : JSON.stringify(content)], name);
const reasons = (files: BatchFile[]) => files.map((f) => (isOpen(f) ? null : f.refused));
async function opened(...contents: Record<string, unknown>[]): Promise<OpenFile[]> {
  const files = await openFiles(contents.map((c, i) => file(`${i + 1}.json`, c)));
  assert.deepEqual(reasons(files), contents.map(() => null));
  return files.filter(isOpen);
}

describe("openFiles", () => {
  test("one that cannot be used says why, and the others are taken in order", async () => {
    const files = await openFiles([
      file("clock.json", bundle()),
      file("backup.json", { kind: "stage-utility-config" }),
      file("plan.json", bundle({ plan: { serviceTypeId: "1", serviceTypeName: "Sunday", slotsScope: "type" } })),
      file("words.json", "hello"),
      file("empty.json", bundle({ views: [] })),
      file("screens.json", VENUE_TWO),
    ]);
    assert.deepEqual(files.map((f) => f.name), ["clock.json", "backup.json", "plan.json", "words.json", "empty.json", "screens.json"]);
    assert.deepEqual(reasons(files), [
      null,
      "This is a config snapshot, not a screens or view file. Restore it in Settings, Advanced, Data.",
      "This is a plan file. Import it on its own, so you can choose its service type.",
      "That file is not JSON, so it is not a screens or view file.",
      "That file has no views in it.",
      null,
    ]);
  });

  test("a plan file on its own is taken", async () => {
    const [plan] = await opened(bundle({ plan: { serviceTypeId: "1", serviceTypeName: "Sunday", slotsScope: "type" } }));
    assert.equal(plan!.bundle.plan?.serviceTypeName, "Sunday");
  });

  test("a file the review could not draw is refused, not thrown at the page", async () => {
    const odd = [
      { views: [null] },
      { views: [{ id: "a", name: { x: 1 } }] },
      { feeds: [{ id: "f", name: "F" }] },
      { kind: "stage-utility-screens" },
      { kind: "stage-utility-screens", screens: [{ id: "s", name: "S", viewId: "gone" }] },
      { sideData: { patchVariants: [{ sheetName: "A" }] } },
      { sideData: { patchVariants: [{ variant: { id: "v", name: "V" } }] } },
      { sideData: { patchVariants: 5 } },
      { views: [{ id: "a", name: "A", kind: "custom", layout: { objects: 5 } }], sideData: { serviceCueLayouts: 5 } },
    ];
    const files = await openFiles(odd.map((o, i) => file(`${i}.json`, bundle(o))));
    assert.deepEqual(files.map((f) => isOpen(f)), odd.map(() => false));
  });

  test("everything the file is about starts ticked, and an embedded view comes with its view", async () => {
    const [f] = await opened(VENUE_TWO);
    assert.deepEqual([...f!.include.screens], ["display-1", "display-2", "display-3"]);
    assert.deepEqual([...f!.include.views], ["a", "b"]);
    assert.deepEqual(keptOf(f!).views.map((v) => v.id), ["a", "b", "strip"]);
    // A view export of one view, from before `roots`.
    const [old] = await opened(bundle({ views: [layoutView("v", "V", { type: "view-embed", viewId: "w" }), layoutView("w", "W")] }));
    assert.deepEqual([...old!.include.views], ["v"]);
  });
});

test("contentsOf counts what is left once a view is unticked", async () => {
  const [f] = await opened(VENUE_TWO);
  assert.equal(contentsOf(keptOf(f!)).images, 1);
  assert.equal(contentsOf(keptOf({ ...f!, include: { screens: new Set(), views: new Set(["b"]) } })).images, 0);
});

describe("feedOutcomes", () => {
  const said = (bundles: ViewBundle[], bring: boolean) => feedOutcomes(bundles, HERE, bring).map((o) => [o.feed.name, o.text, o.warn]);

  test("both ways of the switch", async () => {
    const kept = (await opened(VENUE_TWO)).map(keptOf);
    assert.deepEqual(said(kept, true), [
      ["Program", "A different Program is here, so this one arrives as Program (imported)", true],
      ["Wide", "Already here at this address, so that one is used", false],
      ["Foyer camera", "New. Needs its password or address typed in", true],
    ]);
    assert.deepEqual(said(kept, false), [
      ["Program", "Its widgets will play the Program that is here", false],
      ["Wide", "Already here at this address", false],
      ["Foyer camera", "Not here. Its widgets will need a feed", true],
    ]);
  });

  test("a feed the file before adds is here for the next, as it is when they are sent", async () => {
    const cam = bundle({ views: [layoutView("a", "A", { type: "video", feedId: "cam" })], feeds: [pull("cam", "Cam", "rtsp://192.0.2.60/1")] });
    assert.deepEqual(said((await opened(cam, cam)).map(keptOf), true), [
      ["Cam", "New", false],
      ["Cam", "The same feed as Cam, so it comes in once", false],
    ]);
  });

  test("one this server cannot take says why, and what its widgets do then", async () => {
    const login = bundle({ views: [layoutView("a", "A", { type: "video", feedId: "x" })], feeds: [pull("x", "X", "rtsp://me:pw@192.0.2.61/1")] });
    const [only] = said((await opened(login)).map(keptOf), true);
    assert.match(String(only![1]), /^This server cannot take it: .+[^.]\. Its widgets will need a feed$/);
    assert.equal(only![2], true);
  });
});

test("needsHere: hardware, and a screen or feed that is neither here nor in that file", async () => {
  const wall = bundle({
    kind: "stage-utility-screens", roots: ["w"],
    screens: [{ id: "display-5", name: "Own", viewId: "w" }],
    views: [layoutView("w", "Wall",
      { type: "screen-embed", outputId: "display-1" }, { type: "screen-embed", outputId: "display-5" }, { type: "screen-embed", outputId: "display-9" },
      { type: "video", feedId: "program" }, { type: "video", feedId: "foyer" }, { type: "video", feedId: "gone" }, { type: "spl-meter", meterId: "m" })],
    feeds: [pull("foyer", "Foyer", "rtsp://192.0.2.140:554/1")],
  });
  const kept = (await opened(wall)).map(keptOf);
  const said = (feeds: VideoFeed[] | null) => needsHere(kept, [{ id: "display-1" }], feeds).map((u) => u.value);
  assert.deepEqual(said(HERE), ["display-9", "gone", "m"]);
  assert.deepEqual(said(null), ["display-9", "m"], "a feed is said to be missing before the feeds here are known");
});

test("linksLeftOff: in use here, one of the app's pages, and wanted twice, for ticked screens only", async () => {
  const pages = bundle({ kind: "stage-utility-screens", views: [], screens: [{ id: "s", name: "Old", slug: "history", viewId: null }] });
  const files = await opened(VENUE_TWO, pages);
  const said = (list: OpenFile[]) => [...linksLeftOff(list, [{ id: "display-3", slug: "lobby" }])].map(([s, first]) => [s.name, first]);
  assert.deepEqual(said(files), [["Lobby TV", null], ["Overflow right", "Overflow left"], ["Old", null]]);
  const without = { ...files[0]!, include: { ...files[0]!.include, screens: new Set(["display-3"]) } };
  assert.deepEqual(said([without]), []);
});

const report = (over: Partial<ImportReport> = {}): ImportReport => ({
  views: [], screens: [], linksLeftOff: [], groupsMissing: [],
  feeds: { added: [], used: [], needPassword: [], newPushPasswords: [] },
  targetsAdded: [], targetsKept: [], images: { written: 0, shared: 0, failed: [] }, skipped: [], rebind: [],
  slotBoards: 0, slotRows: 0, patchVariants: [], presets: { added: 0, kept: 0, replaced: 0 },
  ...over,
});

describe("sendFiles", () => {
  test("one at a time, in order, and the third of four failing still sends the fourth", async () => {
    const files = await openFiles(["one", "two", "three", "four"].map((name) => file(`${name}.json`, bundle({ views: [layoutView("v", name)] }))));
    let out = 0;
    const log: string[] = [];
    const results = await sendFiles(files, true, async (request) => {
      const { name } = request.bundle.views[0]!;
      out += 1;
      assert.equal(out, 1, "two files were on their way at once");
      log.push(name);
      await new Promise((r) => setTimeout(r, 1));
      out -= 1;
      if (name === "three") throw Object.assign(new Error("import — no room"), { status: 400 });
      return report({ views: [{ id: name, name }] });
    });
    assert.deepEqual(log, ["one", "two", "three", "four"]);
    const merged = mergeReports(results);
    assert.deepEqual(merged.views.map((v) => v.name), ["one", "two", "four"]);
    assert.deepEqual(merged.notImported, [{ name: "three.json", why: "import — no room" }]);
  });

  for (const [what, failure] of [
    ["out of time", new Error("timed out", { cause: new DOMException("", "TimeoutError") })],
    ["cut off", new TypeError("Failed to fetch")],
  ] as const) test(`one with no answer (${what}) may have come in, and stops the files after it`, async () => {
    const files = await openFiles([file("1.json", bundle()), file("2.json", bundle()), file("backup.json", { kind: "stage-utility-config" }), file("3.json", bundle())]);
    let sent = 0;
    const results = await sendFiles(files, true, async () => {
      sent += 1;
      if (sent === 2) throw failure;
      return report();
    });
    assert.equal(sent, 2);
    const merged = mergeReports(results);
    assert.deepEqual(merged.unsure, ["2.json"]);
    assert.deepEqual(merged.notImported, [
      { name: "backup.json", why: "This is a config snapshot, not a screens or view file. Restore it in Settings, Advanced, Data." },
      { name: "3.json", why: "Not sent, because the server did not answer about 2.json." },
    ]);
  });

  test("sends what is ticked and the feeds switch, and skips a file with nothing ticked", async () => {
    const [f, g] = await opened(VENUE_TWO, bundle());
    const none = { ...g!, include: { screens: new Set<string>(), views: new Set<string>() } };
    const sent: unknown[] = [];
    const send = async ({ bundle: _bundle, ...rest }: Record<string, unknown>) => { sent.push(rest); return report(); };
    const some = { ...f!, include: { screens: new Set(["display-1"]), views: new Set(["b"]) } };
    assert.equal((await sendFiles([some, none], true, send)).length, 1);
    await sendFiles([some], false, send);
    assert.deepEqual(sent, [
      { include: { screens: ["display-1"], views: ["b"] }, feeds: true },
      { include: { screens: ["display-1"], views: ["b"] }, feeds: false },
    ]);
  });
});

test("mergeReports: a skip names its file, a target added is not also kept, and a feed a later file brought is not work", () => {
  const need = (value: string, kind: "video-feed" | "spl" = "video-feed") =>
    ({ kind, viewId: "v", viewName: "V", objectId: value, objectType: "video", label: "", value }) as ImportReport["rebind"][number];
  const target = { kind: "osc" as const, id: "t", name: "Desk" };
  const merged = mergeReports([
    { name: "a.json", report: report({ rebind: [need("cam"), need("other"), need("m", "spl")], targetsAdded: [target], slotRows: 2 }) },
    { name: "b.json", report: report({ feeds: { added: [{ id: "cam", name: "Cam" }], used: [], needPassword: [], newPushPasswords: [] }, targetsKept: [target], skipped: ["the notes"], slotRows: 3 }) },
  ]);
  assert.deepEqual(merged.rebind.map((u) => u.value), ["other", "m"]);
  assert.deepEqual(merged.targetsAdded, [target]);
  assert.deepEqual(merged.targetsKept, []);
  assert.deepEqual(merged.skipped, [{ text: "the notes", file: "b.json" }]);
  assert.equal(merged.slotRows, 5);
  assert.deepEqual(mergeReports([{ name: "a.json", report: report({ skipped: ["the notes"] }) }]).skipped, [{ text: "the notes" }]);
});
