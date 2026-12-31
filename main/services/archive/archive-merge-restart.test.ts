// An import of an archive from before a History merge, stopped anywhere and then run
// again: both the merged-away service and the one it went into end as an import that was
// never stopped leaves them, in each mode.
//
// A stop is one file call failing, before it acts or after, with the import going on; or
// every call and every record save failing from there on, which leaves on disk what a kill
// at that call leaves. Real files, real stores, the marks file included.
import assert from "node:assert/strict";
import { test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-restart-", { home: true });

const { WRITES, at, dirOf, errno, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { exportArchive, importArchive } = await import("./archive-bundle.js");
const { holdLimits } = await import("./sample-archive.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const fsp = (await import("node:fs/promises")).default;

const stores = [attendanceStore, splHistoryStore, serviceTimelineStore];
const raw = (key: string, min: number) => ({ "spl.csv": `at,itemId,item,dbA\n${at(min)},${key},x,80\n${at(3)},,x,70\n${at(3)},,x,70\n`, "attendance.csv": `at,attendance\n${at(min)},${min}\n` });

/** Two services recorded and exported, then the first merged into the second. `a` sorts before t in the archive, `z` after it. */
async function merged(a: string, into: string, intoRaw = raw(into, 0)): Promise<Uint8Array> {
  await clear("a", "z", "t");
  await recorded(into, 0, { raw: intoRaw, title: "Into" });
  await recorded(a, 20, { raw: raw(a, 20), title: "Away" });
  const { zip } = await exportArchive();
  assert.equal((await merge(a, into)).status, 200);
  return zip;
}
async function clear(...keys: string[]) {
  for (const key of keys) {
    for (const store of stores) await store.delete(key);
    await fsp.rm(dirOf(key), { recursive: true, force: true });
  }
}
const ended = async (a: string, into: string) => ({
  records: [await recordsOf(a), await recordsOf(into)],
  items: (await serviceTimelineStore.get(into))?.items.map((i) => i.itemId),
  a: await rowsIn(a),
  into: await rowsIn(into),
});

for (const mode of ["skip", "merge", "replace"] as const) {
  for (const a of mode === "replace" ? ["a", "z"] : ["z"]) {
    test(`${mode}, the merged-away service ${a === "a" ? "before" : "after"} its target in the archive: stopped at any file call or record save, the next import ends as one never stopped`, { timeout: 240_000 }, async (t) => {
      const said = recordConsole(t);
      const zip = await merged(a, "t");
      const calls: string[] = [];
      /** One import. Call number `n` (a record save counts) fails, before or after acting; `dead`: so does everything after it. */
      const run = async (n: number, land: boolean, dead: boolean) => {
        let seen = 0;
        const step = async (text: string, act: () => Promise<unknown>) => {
          const here = seen++;
          if (n < 0) calls.push(text);
          if (n < 0 || here < n || (here > n && !dead)) return act();
          if (here === n && land) await act().then((r) => (r as { close?: () => Promise<void> } | undefined)?.close?.());
          throw errno("EIO");
        };
        const mocks = stores.map((store) => {
          const real = store.upsert.bind(store) as (r: unknown) => Promise<void>;
          return t.mock.method(store, "upsert", ((r: { serviceKey: string }) => step(`save ${r.serviceKey}`, () => real(r))) as never);
        });
        try {
          return await onFsCall(WRITES, [a, "t"], (call) => step(call.text, call.act), () => importArchive(zip, { mode })).then(() => "done", () => "threw");
        } finally {
          for (const m of mocks) m.mock.restore();
        }
      };
      await run(-1, false, false);
      const want = await ended(a, "t");
      const own = { a: Object.keys(raw(a, 20)).length + 2, t: 4 };
      // Written out: A's four rows, T's four, and under Replace A's in both until its files are taken from T.
      assert.deepEqual([want.a.length, want.into.length], mode === "replace" ? [own.a, own.t + own.a] : [0, own.t + own.a]);
      assert.deepEqual(want.items, mode === "replace" ? ["t0"] : ["t0", `${a}0`]);
      assert.ok(mode === "skip" ? calls.length === 0 : calls.length > 8, calls.join("\n"));

      let threw = 0;
      for (let n = 0; n < calls.length; n++) {
        for (const [land, dead] of [[false, false], [true, false], [false, true]] as const) {
          await merged(a, "t");
          if ((await run(n, land, dead)) === "threw") threw++;
          said.lines.length = 0;
          await importArchive(zip, { mode });
          assert.deepEqual(await ended(a, "t"), want, `${calls[n]} ${land ? "made, then failed" : "failed"}${dead ? ", and all after it" : ""}`);
        }
      }
      assert.ok(mode === "skip" || threw > 0, "no stop ended an import");
      assert.deepEqual((await marksOnDisk()).filter((m) => m.endsWith("started")), []);
    });
  }
}

// The deadline stops the raw files alone, and a service with none in the archive has its
// records written all the same. Set back without the one that comes back, it would be the
// archive's already on the next import, and that one left out for good.
test("replace, stopped at its deadline on the service that comes back: its target, with no raw file in the archive, waits for the next import too", async (t) => {
  recordConsole(t);
  const zip = await merged("a", "t", {} as never);
  const saved = holdLimits.importServiceMs;
  t.after(() => void (holdLimits.importServiceMs = saved));
  holdLimits.importServiceMs = 50;
  let waited = 0;
  const first = await onFsCall(["mkdir"], ["a"], async (call) => {
    if (waited++ === 0) await new Promise((resolve) => setTimeout(resolve, 200));
    return call.act();
  }, () => importArchive(zip, { mode: "replace" }));
  assert.deepEqual([waited > 0, first.added, first.replaced, first.stoppedServices.sort()], [true, [], [], ["a", "t"]]);
  assert.deepEqual((await serviceTimelineStore.get("t"))?.items.map((i) => i.itemId), ["t0", "a0"], "T was set back without A");
  holdLimits.importServiceMs = saved;
  const next = await importArchive(zip, { mode: "replace" });
  assert.deepEqual([next.added, next.replaced], [["a"], ["t"]]);
  assert.equal((await rowsIn("a")).length, 4);
});
