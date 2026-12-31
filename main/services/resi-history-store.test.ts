// What the Resi history keeps, for how long, and what it answers when a file will not read.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { ResiDecoderDevice, ResiEncoderDevice } from "../types/resi.js";

const dir = path.join(tempDataDir("stage-utility-resi-history-"), "resi-history");
const { ResiHistoryStore, pruneResiHistory } = await import("./resi-history-store.js");

const { statusRoutes } = await import("./routes/status-routes.js");
const { callRoute } = await import("./routes/route-harness.js");

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOON = Date.parse("2026-03-08T12:00:00.000Z");

const slate: ResiEncoderDevice = {
  kind: "encoder", id: "slate", name: "Slate Encoder", site: "Larkspur Hall", state: "live", startedAt: "2026-03-08T11:00:00.000Z",
  mbps: 19.5, version: "6.14.2", input: "SDI", inputFormat: "1080p59.94", inputPresent: true, cpu: 41, tempC: 62, memUsed: 4_000, memTotal: 16_000, linkUp: true, problems: [],
  stream: { video: null, audio: { codec: "AAC", sampleRate: 48_000, channels: 8, kbps: 1_024 } },
};
const quill: ResiDecoderDevice = {
  kind: "decoder", id: "juniper", name: "Quill Decoder", site: "Juniper Room", state: "playing", reported: "playing", event: "Morning service",
  positionSec: 600, bufferSec: 25, mbps: 7.9, model: "M1", version: "2.1", lanMode: false, stream: null, problems: [],
};
const nothingRead: ResiEncoderDevice = { ...slate, id: "basalt", mbps: null, cpu: null, tempC: null, memUsed: null, memTotal: null, inputPresent: null, stream: null };

function recorder() {
  const store = new ResiHistoryStore();
  store.setRecording(true);
  return store;
}
const times = (dto: Awaited<ReturnType<InstanceType<typeof ResiHistoryStore>["read"]>>, id = "slate") =>
  dto.devices.find((d) => d.id === id)?.samples.map((s) => s.at.slice(11, 19)) ?? [];

beforeEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("what is kept", () => {
  test("every reading comes back as it was recorded, and a device with none has no sample", async () => {
    const store = recorder();
    store.record([slate, quill, nothingRead], NOON);
    const none = { mbps: null, cpu: null, tempC: null, memUsed: null, memTotal: null, bufferSec: null, inputPresent: null, channels: null };
    assert.deepEqual(await store.read(15, NOON), {
      sampleSec: 60,
      devices: [
        { id: "slate", samples: [{ ...none, at: "2026-03-08T12:00:00.000Z", mbps: 19.5, cpu: 41, tempC: 62, memUsed: 4_000, memTotal: 16_000, inputPresent: true, channels: 8 }] },
        { id: "juniper", samples: [{ ...none, at: "2026-03-08T12:00:00.000Z", mbps: 7.9, bufferSec: 25 }] },
      ],
      unreadable: [],
    });
  });

  test("a lost input is a no, not a blank", async () => {
    const store = recorder();
    store.record([{ ...slate, inputPresent: false }], NOON);
    assert.equal((await store.read(15, NOON)).devices[0]!.samples[0]!.inputPresent, false);
  });

  test("no name, site or event reaches the file", async () => {
    const store = recorder();
    store.record([slate, quill], NOON);
    await store.read(1, NOON);
    assert.doesNotMatch(await fs.readFile(path.join(dir, "2026-03-08.csv"), "utf8"), /Slate|Larkspur|Quill|Juniper|Morning|SDI/);
  });

  test("one sample a minute, however often it is read, and a missed minute stays missing", async () => {
    const store = recorder();
    for (const at of [0, 15_000, 45_000, MIN, 4 * MIN]) store.record([slate], NOON + at);
    assert.deepEqual(times(await store.read(15, NOON + 4 * MIN)), ["12:00:00", "12:01:00", "12:04:00"]);
  });

  test("a clock set back does not stop it until the old time comes round", async () => {
    const store = recorder();
    store.record([slate], NOON + 60 * MIN);
    store.record([slate], NOON);
    assert.deepEqual(times(await store.read(15, NOON)), ["12:00:00", "13:00:00"]);
  });

  test("nothing while it is not recording", async () => {
    const store = new ResiHistoryStore();
    store.record([slate], NOON);
    assert.deepEqual((await store.read(15, NOON)).devices, []);
  });

  test("a restart carries on in the day's file", async () => {
    const before = recorder();
    before.record([slate], NOON);
    await before.read(1, NOON);
    const after = recorder();
    after.record([slate], NOON + 2 * MIN);
    assert.deepEqual(times(await after.read(15, NOON + 2 * MIN)), ["12:00:00", "12:02:00"]);
    assert.deepEqual(await fs.readdir(dir), ["2026-03-08.csv"]);
  });

  test("a read across midnight takes both days, and only the minutes asked for", async () => {
    const store = recorder();
    const midnight = Date.parse("2026-03-09T00:00:00.000Z");
    for (const at of [-20 * MIN, -MIN, MIN]) store.record([slate], midnight + at);
    assert.deepEqual(times(await store.read(15, midnight + MIN)), ["23:59:00", "00:01:00"]);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["2026-03-08.csv", "2026-03-09.csv"]);
  });
});

test("starting and stopping are each said once, and a sample never is", async (t) => {
  const said = recordConsole(t);
  const store = new ResiHistoryStore();
  store.setRecording(false);
  store.setRecording(true);
  store.setRecording(true);
  store.record([slate], NOON);
  store.setRecording(false);
  store.setRecording(false);
  // Its write lands before the next test removes the folder.
  await store.read(1, NOON);
  assert.deepEqual(said.text("log", "warn", "error"), ["[resi] history: recording, one reading a minute", "[resi] history: recording stopped"]);
});

test("a day that will not read is named, left alone, and the other days still answer", async () => {
  const store = recorder();
  store.record([slate], NOON);
  await store.read(1, NOON);
  await fs.mkdir(path.join(dir, "2026-03-07.csv"));
  const dto = await store.read(2 * 24 * 60, NOON);
  assert.deepEqual(dto.unreadable, ["2026-03-07"]);
  assert.deepEqual(times(dto), ["12:00:00"]);
});

test("readings that cannot be saved are said once, as Resi's", async (t) => {
  const store = recorder();
  await fs.writeFile(dir, "a file where the folder goes");
  const said = recordConsole(t);
  for (let i = 0; i < 3; i++) store.record([slate, quill], NOON + i * MIN);
  await store.read(1, NOON + 2 * MIN).catch(() => undefined);
  const lines = said.text("log", "warn", "error");
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /^\[resi\] history: a reading could not be saved \(/);
});

test("a reading whose write does not answer is said as Resi's, and so is the answer", { timeout: 10_000 }, async (t) => {
  const store = recorder();
  store.record([slate], NOON);
  await store.read(1, NOON); // the day's file is open
  const said = recordConsole(t);
  const real = fsp.appendFile;
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const out = new Promise<void>((reached) => {
    t.mock.method(fsp, "appendFile", (async (...args: Parameters<typeof real>) => {
      reached();
      await answered;
      return real(...args);
    }) as never);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  store.record([slate], NOON + MIN);
  await out;
  t.mock.timers.tick(40_000);
  answer();
  await store.read(1, NOON + MIN);
  assert.deepEqual(said.text(), [
    "[resi] history: a write to 2026-03-08.csv has not answered for 30 s. Its rows wait in memory; nothing else writes that file. Check the disk, and do not restart the server until it answers: a restart waits on the same file.",
    "[resi] history: the write to 2026-03-08.csv answered after 40 s.",
  ]);
});

test("a day goes once its last sample is more than 30 days old", async (t) => {
  const said = recordConsole(t);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, age] of [["gone.csv", 30 * DAY + MIN], ["kept.csv", 30 * DAY - MIN]] as const) {
    await fs.writeFile(path.join(dir, name), "at\n");
    const at = new Date(Date.now() - age);
    await fs.utimes(path.join(dir, name), at, at);
  }
  // No size makes a day go early.
  await fs.truncate(path.join(dir, "kept.csv"), 64 * 1024 * 1024);
  await fs.utimes(path.join(dir, "kept.csv"), new Date(), new Date(Date.now() - 30 * DAY + MIN));
  await pruneResiHistory();
  assert.deepEqual(await fs.readdir(dir), ["kept.csv"]);
  await pruneResiHistory();
  assert.deepEqual(said.text("log", "warn", "error"), ["[resi] history: removed 1 day past 30 days old"]);
});

test("GET /api/resi/history takes a whole number of minutes up to 30 days, and 15 when not told", async () => {
  const ask = async (query: string) => (await callRoute(statusRoutes, `/api/resi/history${query}`)).status;
  assert.deepEqual(await Promise.all(["", "?minutes=1", "?minutes=43200"].map(ask)), [200, 200, 200]);
  assert.deepEqual(await Promise.all(["?minutes=", "?minutes=0", "?minutes=1.5", "?minutes=43201", "?minutes=x"].map(ask)), [400, 400, 400, 400, 400]);
});
