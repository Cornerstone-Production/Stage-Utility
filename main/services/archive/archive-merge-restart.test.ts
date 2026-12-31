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
const { exportArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { setMark } = await import("./merge-marks.js");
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
    await setMark(key, () => undefined);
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
      await clear("a", "z", "t");
      await recorded("t", 0, { raw: raw("t", 0), title: "Into" });
      const without = (await exportArchive()).zip;
      await recorded(a, 20, { raw: { ...raw(a, 20), "spl.2.csv": `at,itemId,item,dbA\n${at(29)},${a},x,99\n` }, title: "Newer" });
      const newer = (await exportArchive()).zip;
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
      // Written out: A's four rows and T's four, each once.
      assert.deepEqual([want.a.length, want.into.length], mode === "replace" ? [own.a, own.t] : [0, own.t + own.a]);
      assert.deepEqual(want.items, mode === "replace" ? ["t0"] : ["t0", `${a}0`]);
      const marks = mode === "replace" ? [] : [`${a} into t: finished`];
      assert.deepEqual(await marksOnDisk(), marks);
      // The files go, then their folder is on disk, and only then the mark goes.
      if (mode === "replace") assert.deepEqual(calls.slice(-5).map((c) => c.replace(/tmp.*/, "tmp")), ["rm t/attendance.101.csv", `open ${a}`, "open t", "open .history-merges.json.tmp", "rename .history-merges.json.tmp"]);
      assert.ok(mode === "skip" ? calls.length === 0 : calls.length > 8, calls.join("\n"));

      let threw = 0;
      for (let n = 0; n < calls.length; n++) {
        for (const [land, dead] of a === "a" ? ([[false, true]] as const) : ([[false, false], [true, false], [false, true]] as const)) {
          await merged(a, "t");
          if ((await run(n, land, dead)) === "threw") threw++;
          // The page has an import to press unless every row is where it should be: with nothing
          // new, different or missing it shows none, and rows in both services would stay there.
          // The mark alone may be left; the next import that holds both services drops it.
          const plan = await inspectArchive(zip);
          const offered = plan.newServices.length + plan.differingServices.length + plan.identicalMissingFiles + plan.extraCopies;
          if (offered === 0) assert.deepEqual(await ended(a, "t"), want, `${calls[n]}: nothing to press`);
          said.lines.length = 0;
          await importArchive(zip, { mode });
          assert.deepEqual([await ended(a, "t"), await marksOnDisk()], [want, marks], `${calls[n]} ${land ? "made, then failed" : "failed"}${dead ? ", and all after it" : ""}`);
        }
      }
      assert.ok(mode === "skip" || threw > 0, "no stop ended an import");
      if (mode !== "replace" || a === "a") return;

      // Stopped among the last steps (the compare, each removal, the sync, the mark), then
      // something else first. No row may be gone after it, and this archive still ends the same.
      const answers = new Set<number>();
      const next: Record<string, () => Promise<unknown>> = {
        "an archive without the merged-away service": () => importArchive(without, { mode }),
        "an archive with a newer one": () => importArchive(newer, { mode }),
        "a new merge of it": async () => {
          // Refused, with nothing changed, while the target still has all of its readings.
          const { status, message = "" } = await merge(a, "t");
          assert.ok(status === 200 || /is already in "Into"/.test(message), message);
          answers.add(status);
        },
      };
      const from = calls.map((c) => c.startsWith("save ")).lastIndexOf(true) + 1;
      assert.ok(calls.slice(from).filter((c) => c.startsWith("rm ")).length === 2, calls.slice(from).join("\n"));
      for (let n = from; n <= calls.length; n++) {
        for (const [what, act] of Object.entries(next)) {
          await merged(a, "t");
          await run(n, false, true);
          await act();
          const [has, all] = [await rowsIn(a, "t"), [...want.a, ...want.into]];
          for (const row of all) assert.ok(has.filter((x) => x === row).length >= all.filter((x) => x === row).length, `${calls[n]}, then ${what}: ${row} is gone`);
          await importArchive(zip, { mode });
          assert.deepEqual(await marksOnDisk(), [], `${calls[n]}, then ${what}`);
          const { a: rowsA, into } = await ended(a, "t");
          // The newer one's own second file is this machine's: an import does not take it out.
          assert.deepEqual([rowsA.filter((x) => !x.includes(at(29))), into], [want.a, want.into], `${calls[n]}, then ${what}`);
        }
      }
      assert.deepEqual([...answers].sort(), [200, 409]);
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
