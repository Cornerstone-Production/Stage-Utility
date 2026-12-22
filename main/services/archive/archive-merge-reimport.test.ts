// An archive import that merges into a service this server recorded must not add
// rows the server already holds, whatever a History merge did to them since: a row
// an older build glued onto a torn line is cut to the header's width by the merge,
// and re-importing the archive from before that merge counted the cut row as new.
import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("probe-1364-");
const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { sampleArchive } = await import("./sample-archive.js");
const { parseRows } = await import("../csv.js");

function record(serviceKey: string, serviceDate: string, planTitle = "Plan") {
  return { serviceKey, serviceTypeId: "st1", serviceTypeName: "Sunday", planId: "p1", planTitle, seriesTitle: null,
    serviceDate, serviceTimeId: "t9", serviceTimeStartsAt: null, meterId: null, metricKey: null,
    startedAt: `${serviceDate}T09:00:00.000Z`, endedAt: `${serviceDate}T10:15:00.000Z`, items: [] } as never;
}
async function writeRaw(dir: string, body: string) {
  const full = path.join(dataDir, "archive", dir);
  await fs.mkdir(full, { recursive: true });
  await fs.writeFile(path.join(full, "spl.csv"), body);
  return full;
}

test("re-importing this server's own archive three times adds no rows (a real duplicate stays two)", async () => {
  await splHistoryStore.upsert(record("st1:pA:t1", "2026-10-01"));
  const body = "at,itemId,item,db\r\n2026-10-01T09:00:00.000Z,i1,\"Song\",80\n2026-10-01T09:00:00.000Z,i1,Song,80\n2026-10-01T09:00:01.000Z,i1,\"A, b\",81.5\n";
  const dir = await writeRaw("2026-10-01_st1-pA-t1", body);
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pA:t1", "2026-10-01", "Edited"));
  for (let i = 0; i < 3; i++) await importArchive(zip, { mode: "merge" });
  const rows = parseRows(await fs.readFile(path.join(dir, "spl.csv"), "utf8"));
  assert.equal(rows.length - 1, 3);
});

test("after a History merge, re-importing the archive from before it adds no rows", async () => {
  const T = "st1:pT:t1", S = "st1:pS:t1", d = "2026-10-02";
  await splHistoryStore.upsert(record(T, d));
  await splHistoryStore.upsert(record(S, d));
  // An older build glued a row onto a torn line: 6 cells under a 4-column header.
  const tBody = "at,itemId,item,db\n2026-10-02T09:00:00.000Z,i1,Song,80\n2026-10-02T09:00:01.000Z,i1,So2026-10-02T09:00:02.000Z,i1,Song,81\n2026-10-02T09:00:03.000Z,i1,Song,82\n";
  const tDir = await writeRaw(`${d}_st1-pT-t1`, tBody);
  await writeRaw(`${d}_st1-pS-t1`, "at,itemId,item,db\n2026-10-02T09:30:00.000Z,i2,Talk,70\n");
  const zip = await buildArchive();
  await sampleArchive.mergeInto({ serviceKey: S, serviceDate: d }, { serviceKey: T, serviceDate: d });
  await splHistoryStore.delete(S);
  await splHistoryStore.upsert(record(T, d, "Merged"));
  const before = parseRows(await fs.readFile(path.join(tDir, "spl.csv"), "utf8")).length - 1;
  const res = await importArchive(zip, { mode: "merge" });
  assert.ok(res, "the import answered");
  const after = parseRows(await fs.readFile(path.join(tDir, "spl.csv"), "utf8")).length - 1;
  assert.equal(after, before, "re-importing the archive from before the merge added rows to the merged service");
  assert.equal(after, 4);
});
