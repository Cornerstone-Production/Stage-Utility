// A patch save whose follower fails remembers what it replaced, so the next save hands it to the
// followers again. That memory held one whole PatchFile per failing save and every later save
// handed all of them to every hook: unbounded while a follower kept failing. It now holds what a
// retry stamps, folded once there are a few, and the retry still stamps a device removed long ago.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "patch-unfollowed-"));
process.env.STAGE_UTILITY_DATA = TMP;

const { patchStore } = await import("./patch-store.js");
type PatchFile = import("../types/patch.js").PatchFile;

const quiet = console.error;
console.error = () => undefined;
after(async () => {
  console.error = quiet;
  await fs.rm(TMP, { recursive: true, force: true });
});

const device = (id: string, name: string) => ({ id, name, kind: "snake" as const, inputs: 8, outputs: 0, color: "#112233" });
const file = (devices: ReturnType<typeof device>[]): PatchFile => ({
  updatedAt: "",
  sheets: [{ id: "main", name: "Main", kind: "analog", devices, endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } }],
});

let failing = false;
let handed: readonly PatchFile[] = [];
patchStore.onSaved(async (befores) => {
  handed = befores;
  if (failing) throw new Error("stageplots.json is damaged");
});

test("50 saves whose follower fails keep a bounded memory, and the retry still stamps the device the first one removed", async () => {
  await patchStore.save(file([device("gone", "Old name")]));
  failing = true;
  for (let i = 0; i < 50; i++) await assert.rejects(patchStore.save(file([device("a", `A ${i}`), device("b", `B ${i}`)])));
  assert.ok(handed.length <= 5, `a save was handed ${handed.length} patches`);

  failing = false;
  await patchStore.save(file([device("a", "A 50"), device("b", "B 50")]));
  const stamped = handed.flatMap((f) => f.sheets.flatMap((s) => s.devices));
  assert.ok(stamped.some((d) => d.id === "gone" && d.name === "Old name" && d.color === "#112233"), "the removed device is stamped from its last name and colour");
  assert.ok(stamped.length <= 5 * 3, `handed ${stamped.length} devices`);
});

test("folding keeps a device as the newer save had it, not as the older one did", async () => {
  failing = false;
  await patchStore.save(file([device("a", "A 0"), device("b", "B 0")]));
  failing = true;
  // "a" is renamed twice and then removed, all before the followers recover; the saves after it
  // push its entries into a fold.
  await assert.rejects(patchStore.save(file([device("a", "A 1"), device("b", "B 1")])));
  await assert.rejects(patchStore.save(file([device("a", "A 2"), device("b", "B 2")])));
  for (let i = 3; i <= 30; i++) await assert.rejects(patchStore.save(file([device("b", `B ${i}`)])));
  failing = false;
  await patchStore.save(file([device("b", "B 31")]));
  const a = handed.flatMap((f) => f.sheets.flatMap((s) => s.devices)).filter((d) => d.id === "a");
  assert.ok(a.length > 0, "the removed device is no longer handed to the followers");
  assert.equal(a.at(-1)!.name, "A 2", `the retry stamps "a" as ${a.at(-1)!.name}`);
});

test("a success clears only the entries it was handed, not one a late failure folded into since", async () => {
  type Internals = { unfollowed: Map<number, PatchFile>; remember(seq: number, f: PatchFile): void };
  const store = patchStore as unknown as Internals;
  store.unfollowed.clear();
  store.remember(1, file([device("a", "A 1")]));
  store.remember(2, file([device("a", "A 2")]));
  // While the save below is in its followers, a failure that landed late replaces entry 2 (as a fold does).
  const late = file([device("a", "A late")]);
  patchStore.onSaved(async () => {
    store.unfollowed.set(2, late);
  });
  failing = false;
  await patchStore.save(file([device("b", "B 40")]));
  assert.deepEqual([...store.unfollowed.keys()], [2], "the entry that changed during the save was cleared with the ones handed");
  assert.equal(store.unfollowed.get(2), late);
});
