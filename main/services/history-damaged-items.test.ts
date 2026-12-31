// A recorded service whose stored `items` list holds a value that is not an object:
// an archive can carry one, and an import stores it as it came. Every reader gets only
// the readable items, and every write puts the rest back where it was in the file.
//
// Driven through a real import, the real routes and the files on disk.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, beforeEach, describe, it, mock } from "node:test";
import { strToU8, zipSync } from "fflate";
import readXlsxFile from "read-excel-file/node";
import { recordConsole } from "./fixtures/console-record.js";
import { splItem, splRecord, timelineItem, timelineRecord, without } from "./fixtures/history-records.js";
import { feedLiveTick, loadLiveConsumers, makeLive } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const heard = recordConsole();
const DATA = tempDataDir("stage-damaged-items-", { home: true });

const { ARCHIVE_KIND, exportArchive, importArchive, inspectArchive } = await import("./archive/archive-bundle.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { buildHistoryWorkbook } = await import("./history-export.js");
const { reconcileOpenRecords } = await import("./reconcile-records.js");
const { historyRoutes } = await import("./routes/history-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { stageController } = await import("./stage-controller.js");
const { statusRoutes } = await import("./routes/status-routes.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
await loadLiveConsumers();
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");

const DATE = "2026-10-04";
const at = (clock: string) => `${DATE}T${clock}.000Z`;
const STORES = [
  { kind: "timeline", dir: "service-timeline", route: historyRoutes, list: "/api/service-timeline" },
  { kind: "spl", dir: "spl-history", route: statusRoutes, list: "/api/spl/history" },
] as const;

/** Two runs, five minutes each, as either record holds them. */
const RUNS = {
  song: { itemId: "song", title: "Song", sequence: 0, startedAt: at("14:00:00"), endedAt: at("14:05:00") },
  message: { itemId: "message", title: "Message", sequence: 1, startedAt: at("14:05:00"), endedAt: at("14:10:00") },
};
type Entry = keyof typeof RUNS | null | string | number;

/** A stored list with each named run as `make` builds it, and anything else as it is. */
const listOf = (entries: readonly Entry[], make: (run: (typeof RUNS)["song"]) => unknown) =>
  entries.map((e) => (e === "song" || e === "message" ? make(RUNS[e]) : e));

/** An archive of one service, both records holding `entries` (undefined: no list at all). */
function archiveOf(key: string, entries: readonly Entry[] | undefined, over: { startedAt?: string; endedAt?: string | null } = {}): Uint8Array {
  const head = { serviceKey: key, serviceDate: DATE, serviceTimeId: key.split(":")[2]!, ...over };
  const timeline = { ...timelineRecord(head), items: listOf(entries ?? [], (r) => timelineItem(r)) };
  const spl = { ...splRecord(head), items: listOf(entries ?? [], (r) => splItem(r)) };
  const file = (r: object) => strToU8(JSON.stringify({ services: { [key]: entries ? r : without(r as { items: unknown }, "items") } }));
  return zipSync({
    "manifest.json": strToU8(JSON.stringify({ kind: ARCHIVE_KIND, version: 1, appVersion: "0", createdAt: at("00:00:00"), services: [{ serviceKey: key, serviceDate: DATE, dir: null }] })),
    "stores/service-timeline.json": file(timeline),
    "stores/spl-history.json": file(spl),
  });
}

/** What the file on disk holds, each run by its id. */
async function onDisk(dir: string, key: string): Promise<unknown[]> {
  const rec = JSON.parse(await fs.readFile(path.join(DATA, dir, `${key.replaceAll(":", "-")}.json`), "utf8")) as { items: unknown[]; unreadableItems?: unknown };
  assert.equal(rec.unreadableItems, undefined, "the file keeps the shape it came in");
  return rec.items.map((i) => (i as { itemId?: string } | null)?.itemId ?? i);
}

type Read = { items: { itemId: string }[]; unreadableItems?: unknown[] };
const ids = (r: Read) => r.items.map((i) => i.itemId);

async function ok(route: typeof historyRoutes, url: string, body?: unknown): Promise<unknown> {
  const res = await callRoute(route, url, body === undefined ? {} : { method: "POST", body });
  assert.equal(res.status, 200, `${url}: ${res.body}`);
  return res.json;
}

const pushes: { channel: string; payload: unknown }[] = [];
addBroadcastListener((channel, payload) => pushes.push({ channel, payload }));

/** The stores as the next start finds them: nothing in memory. */
const restart = () => STORES.forEach(({ kind }) => (kind === "spl" ? splHistoryStore : serviceTimelineStore).invalidate());

let n = 0;
let key = "";
beforeEach(async () => {
  heard.lines.length = 0;
  pushes.length = 0;
  for (const { dir } of STORES) await fs.rm(path.join(DATA, dir), { recursive: true, force: true });
  restart();
  key = `st1:p1:t${++n}`;
});

const CASES: { name: string; entries: readonly Entry[] | undefined; reads: string[]; damaged: number }[] = [
  { name: "[null, song]", entries: [null, "song"], reads: ["song"], damaged: 1 },
  { name: "[song, null, message]", entries: ["song", null, "message"], reads: ["song", "message"], damaged: 1 },
  { name: '["x"]', entries: ["x"], reads: [], damaged: 1 },
  { name: "[7, song]", entries: [7, "song"], reads: ["song"], damaged: 1 },
  { name: "[]", entries: [], reads: [], damaged: 0 },
  { name: "no items list", entries: undefined, reads: [], damaged: 0 },
];

describe("a service whose stored items are not all objects", () => {
  for (const { name, entries, reads, damaged } of CASES) {
    for (const when of ["once imported", "after a restart"]) {
      it(`${name}: is listed, opened and exported ${when}`, async () => {
        await importArchive(archiveOf(key, entries));
        if (when === "after a restart") restart();
        for (const { kind, route, list, dir } of STORES) {
          const [listed] = (await ok(route, list)) as Read[];
          const opened = (await ok(route, `${list}/${encodeURIComponent(key)}`)) as Read;
          for (const r of [listed!, opened]) {
            assert.deepEqual(ids(r), reads, kind);
            assert.equal(r.unreadableItems?.length ?? 0, damaged, `${kind}: how many could not be read`);
          }
          assert.deepEqual(await onDisk(dir, key), entries ?? [], `${kind}: the file is as it came`);
        }
        const [summary] = (await ok(statusRoutes, "/api/spl/summary")) as { metrics: Record<string, { count: number }> }[];
        assert.equal(summary!.metrics["SPL A Slow"]?.count ?? 0, 10 * reads.length, "the trend counts the readable items");
        const book = await readXlsxFile(await buildHistoryWorkbook({ include: ["services", "items", "spl"] }));
        for (const sheet of ["PCO items", "SPL"]) {
          assert.equal(book.find((s) => s.sheet === sheet)!.data.length, 1 + reads.length, `${sheet}: a header and the readable items`);
        }
      });
    }
  }

  it("is said once per record, not on every read", async () => {
    await importArchive(archiveOf(key, [null, "song"]));
    for (let i = 0; i < 3; i++) {
      restart();
      for (const { route, list } of STORES) await ok(route, list);
    }
    assert.deepEqual(heard.matching("no reader can use").sort(), [
      `[service-timeline] the record of ${key}'s items: skipped 1 entry(s) no reader can use, and kept them in the file as they are: entry 1: not an object`,
      `[spl-history] the record of ${key}'s items: skipped 1 entry(s) no reader can use, and kept them in the file as they are: entry 1: not an object`,
    ]);
  });

  for (const { name, entries, damaged } of CASES) {
    it(`${name}: goes into a backup as it came, and neither copy reads as a changed service`, async () => {
      const came = archiveOf(key, entries);
      await importArchive(came);
      const { zip, findings } = await exportArchive();
      assert.equal(findings.length, 2 * damaged, findings.join("\n"));
      for (const archive of [came, zip]) {
        const plan = await inspectArchive(archive);
        assert.deepEqual([plan.newServices.length, plan.differingServices.length, plan.identicalServices.length], [0, 0, 1]);
      }
    });
  }
});

describe("an edit of a service with a damaged item keeps it in the file", () => {
  const edits: [string, string, () => Record<string, unknown>, string[]][] = [
    ["counting an item", "/api/history/item-counted", () => ({ itemId: "song", counted: false }), ["song", "message"]],
    ["an item's times", "/api/history/item-times", () => ({ itemId: "song", sequence: 0, endedAt: at("14:04:00") }), ["song", "message"]],
    ["the window", "/api/history/window", () => ({ endedAt: at("14:20:00") }), ["song", "message"]],
    ["a trim", "/api/history/window", () => ({ endedAt: at("14:04:00"), trim: true }), ["song"]],
  ];
  for (const [name, url, body, left] of edits) {
    it(name, async () => {
      await importArchive(archiveOf(key, [null, "song", "message"]));
      await ok(historyRoutes, url, { serviceKey: key, ...body() });
      assert.deepEqual(await onDisk("service-timeline", key), [null, ...left]);
      assert.deepEqual(await onDisk("spl-history", key), [null, ...left]);
      const pushed = pushes.find((p) => p.channel === "service-timeline:history")!.payload as Read;
      assert.deepEqual([ids(pushed), pushed.unreadableItems?.length], [left, 1]);
    });
  }

  it("a rebuild from raw", async () => {
    await importArchive(archiveOf(key, [null, "song"]));
    const dir = serviceDirPath(key, DATE);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "events.csv"), `at,source,kind,detail,itemId,plannedLengthSec,preService\n${at("14:00:00")},pco,item,Song,song,300,false\n`);
    const readings = Array.from({ length: 12 }, (_, i) => `${at(`14:00:${10 + i}`)},song,Song,90\n`).join("");
    await fs.writeFile(path.join(dir, "spl.csv"), `at,itemId,item,SPL A Slow\n${readings}`);
    const out = (await ok(historyRoutes, "/api/history/rebuild", { serviceKey: key })) as Record<string, { rebuilt: boolean; items: number }>;
    assert.deepEqual([out.timeline, out.spl].map((l) => [l!.rebuilt, l!.items]), [[true, 1], [true, 1]]);
    for (const { dir: store } of STORES) assert.deepEqual(await onDisk(store, key), [null, "song"]);
  });
});

describe("a merge of a service with a damaged item keeps it in the file", () => {
  it("History's merge, both sides holding one", async () => {
    const other = `${key}b`;
    await importArchive(archiveOf(key, [null, "song"]));
    await importArchive(archiveOf(other, ["message", "x"]));
    await ok(historyRoutes, "/api/history/merge", { sourceKey: other, targetKey: key });
    for (const { kind, dir } of STORES) {
      assert.deepEqual(await onDisk(dir, key), [null, "x", "song", "message"], kind);
    }
    const pushed = pushes.filter((p) => p.channel === "service-timeline:history").at(-1)!.payload as Read;
    assert.deepEqual([ids(pushed), pushed.unreadableItems?.length], [["song", "message"], 2]);
  });

  // The target is saved with both sides' values, and the merge then stops at the source.
  for (const [name, store] of [["sound", splHistoryStore], ["timeline", serviceTimelineStore]] as const) {
    it(`History's merge pressed again after it stopped with the ${name} record saved: each is there once`, async (t) => {
      const other = `${key}b`;
      await importArchive(archiveOf(key, [null, "song"]));
      await importArchive(archiveOf(other, ["message", "x"]));
      const failing = t.mock.method(store, "delete", () => Promise.reject(new Error("the disk refused")));
      const first = await callRoute(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: other, targetKey: key } }).catch((err: Error) => err);
      assert.match(String(first), /The merge stopped at the .* record/);
      failing.mock.restore();
      await ok(historyRoutes, "/api/history/merge", { sourceKey: other, targetKey: key });
      for (const { kind, dir } of STORES) assert.deepEqual(await onDisk(dir, key), [null, "x", "song", "message"], kind);
    });
  }

  it("History's merge into a service with no such record", async () => {
    const other = `${key}b`;
    await importArchive(archiveOf(key, ["song"]));
    await importArchive(archiveOf(other, [null, "message"]));
    await serviceTimelineStore.delete(key);
    await ok(historyRoutes, "/api/history/merge", { sourceKey: other, targetKey: key });
    assert.deepEqual(await onDisk("service-timeline", key), [null, "message"]);
  });

  it("an import that merges, which adds only what is not here yet", async () => {
    await importArchive(archiveOf(key, [null, "song"]));
    for (let i = 0; i < 2; i++) {
      await importArchive(archiveOf(key, [null, "x", "message"]), { mode: "merge" });
      for (const { kind, dir } of STORES) {
        assert.deepEqual((await onDisk(dir, key)).map(String).sort(), ["message", "null", "song", "x"], `${kind}, import ${i + 1}`);
      }
    }
  });
});

describe("an open record with a damaged item", () => {
  after(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  /** The files a stopped server left: both records open, a damaged item before the song. */
  async function leftOpen(): Promise<void> {
    const head = { serviceKey: key, serviceDate: DATE, serviceTimeId: key.split(":")[2]!, endedAt: null };
    const records = { "service-timeline": { ...timelineRecord(head), items: [null, timelineItem(RUNS.song)] }, "spl-history": { ...splRecord(head), items: [null, splItem(RUNS.song)] } };
    for (const [dir, record] of Object.entries(records)) {
      await fs.mkdir(path.join(DATA, dir), { recursive: true });
      await fs.writeFile(path.join(DATA, dir, `${key.replaceAll(":", "-")}.json`), JSON.stringify(record));
    }
    restart();
  }

  it("is closed at boot, its item kept", async () => {
    await leftOpen();
    await reconcileOpenRecords();
    for (const { dir, kind } of STORES) assert.deepEqual(await onDisk(dir, key), [null, "song"], kind);
    assert.deepEqual((await serviceTimelineStore.list()).map((r) => r.endedAt), [at("14:05:00")]);
  });

  it("is resumed, and the recording carries on into it", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(at("14:06:00")) });
    mock.method(stageController, "getState", () => ({ serviceTypeId: "st1", serviceTypeName: "Weekend", planId: "p1", planTitle: "Sunday", planSeriesTitle: null }));
    await leftOpen();

    await feedLiveTick(makeLive({ mode: "item", currentItemId: "message", label: "Message", liveStartAt: at("14:06:00"), serverNow: at("14:06:00"), serviceTimeId: key.split(":")[2]! }));

    for (const [recorder, store] of [[serviceTimelineRecorder, serviceTimelineStore], [splRecorder, splHistoryStore]] as const) {
      const current = recorder.getCurrent()!;
      assert.deepEqual(current.items.map((i) => [i.itemId, i.sequence]), [["song", 0], ["message", 1]]);
      await (store as { upsert(r: unknown): Promise<void> }).upsert(current);
    }
    for (const { dir, kind } of STORES) assert.deepEqual(await onDisk(dir, key), [null, "song", "message"], kind);
  });
});

// Last: a file that would not parse makes the store report its history incomplete until a restart.
describe("the store's other two ways in and out", () => {
  const damaged = () => ({ ...timelineRecord({ serviceKey: key }), items: [null, timelineItem(RUNS.song)] });

  it("the single file an older version kept, split into one file per service", async () => {
    await fs.writeFile(path.join(DATA, "service-timeline.json"), JSON.stringify({ services: { [key]: damaged() } }));
    const [listed] = (await ok(historyRoutes, "/api/service-timeline")) as Read[];
    assert.deepEqual([ids(listed!), listed!.unreadableItems?.length], [["song"], 1]);
    assert.deepEqual(await onDisk("service-timeline", key), [null, "song"]);
  });

  it("a save held beside a file that will not parse", async () => {
    const dir = path.join(DATA, "service-timeline");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${key.replaceAll(":", "-")}.json`), "{");
    await serviceTimelineStore.upsert(serviceTimelineStore.asRead(damaged() as never));
    const held = (await fs.readdir(dir)).find((f) => f.includes(".held-"))!;
    const { items } = JSON.parse(await fs.readFile(path.join(dir, held), "utf8")) as { items: unknown[] };
    assert.equal(items[0], null);
    assert.equal(items.length, 2);
  });
});
