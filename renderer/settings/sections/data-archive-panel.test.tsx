// "Replace mine" in the archive panel discards this machine's recorded copy of
// every service that differs, so it asks first and says what goes. Keep mine and
// Merge lose nothing and do not ask. The dialog is Radix, driven here through the
// real ConfirmHost; how it looks is verified in a browser, not in jsdom.

import { strict as assert } from "node:assert";
import { after, beforeEach, test } from "node:test";

import { installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, screen, fireEvent, within } = await appProviders();
const { DataArchivePanel } = await import("./data-archive-panel.js");

after(teardown);

const PLAN = {
  newServices: [],
  identicalServices: [],
  differingServices: [
    { serviceKey: "a", serviceDate: "2026-01-04", label: "Morning" },
    { serviceKey: "b", serviceDate: "2026-01-11", label: null },
  ],
  newBaptismSessions: 0,
};

/** What the inspect and import routes answer. A test that needs another answer sets it. */
let plan: unknown = PLAN;
let splOnlyServices: string[] = [];
const defaultOutcome = () => ({ added: [], merged: [], replaced: PLAN.differingServices, gapsRepaired: [], gapRepairFailed: null, splOnlyServices });
let outcome: () => unknown = defaultOutcome;

const net = fakeNetwork({
  "POST /api/archive/inspect": () => plan,
  "POST /api/archive/import": () => outcome(),
});
/** The mode of each import sent, in order. */
const imports = () => net.sent("POST /api/archive/import").map((r) => r.headers.get("X-Archive-Mode") ?? "");

beforeEach(() => {
  plan = PLAN;
  splOnlyServices = [];
  outcome = defaultOutcome;
  net.requests.length = 0;
});

/** The panel of the latest mount: its notes and buttons are looked for inside it. The confirm and the
 *  "Import done" toasts are drawn into the body, and what must not be said anywhere is looked for there. */
let page: HTMLElement;
const pageText = () => page.textContent ?? "";
const bodyText = () => document.body.textContent ?? "";
/** The open confirm's text and buttons: a toast can say or carry the same. */
const confirmDialog = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[role="alertdialog"]');
  assert.ok(el, "no confirm is open");
  return el;
};

async function pickFile() {
  page = render(<DataArchivePanel />).container;
  const file = new File(["x"], "archive.zip", { type: "application/zip" });
  // jsdom's File has no arrayBuffer().
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
  fireEvent.change(page.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
  await settle();
  await settle();
}

test("Replace mine asks first, names what is discarded, and imports only on yes", async () => {
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  fireEvent.click(within(page).getByRole("button", { name: "Replace 2" }));
  await settle();
  const text = confirmDialog().textContent ?? "";
  assert.match(text, /discard/i, "no confirm said what is discarded");
  assert.match(text, /2026-01-04/, "the confirm did not name the services");
  assert.deepEqual(imports(), [], "imported before anyone said yes");

  fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Replace" }));
  await settle();
  await settle();
  assert.deepEqual(imports(), ["replace"]);
});

test("cancelling the Replace confirm imports nothing", async () => {
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  fireEvent.click(within(page).getByRole("button", { name: "Replace 2" }));
  await settle();
  fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Cancel" }));
  await settle();
  assert.deepEqual(imports(), []);
});

test("Merge loses nothing and imports without asking", async () => {
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Merge" }));
  fireEvent.click(within(page).getByRole("button", { name: "Merge 2" }));
  await settle();
  await settle();
  assert.deepEqual(imports(), ["merge"]);
});

async function mergeAll() {
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Merge" }));
  fireEvent.click(within(page).getByRole("button", { name: "Merge 2" }));
  await settle();
  await settle();
}

test("the done message says how many services only have sound-level readings", async () => {
  splOnlyServices = ["a", "b"];
  await mergeAll();
  assert.match(bodyText(), /2 services have only sound-level readings, so they won't appear in History\./);
});

test("one such service reads in the singular", async () => {
  splOnlyServices = ["a"];
  await mergeAll();
  assert.match(bodyText(), /1 service has only sound-level readings, so it won't appear in History\./);
});

test("the done message says nothing about History when no service is sound-level-only", async () => {
  await mergeAll();
  const text = bodyText();
  assert.match(text, /Import done/);
  assert.doesNotMatch(text, /sound-level|History/);
});

/** Import with this answer's raw-file list, as Merge does. */
async function mergeWith(rawFilesFailed: { file: string; reason: string; stopped?: true; keptHere?: true }[]) {
  outcome = () => ({ added: [], merged: PLAN.differingServices, replaced: [], gapsRepaired: [], gapRepairFailed: null, splOnlyServices: [], rawFilesFailed });
  await mergeAll();
  return bodyText();
}

// The server marks a file the import left out when it stopped (`stopped`), so
// the panel tells that from a failed write by the field, not by the reason's text.
const STOPPED_REASON = "Not imported: the disk was too slow to answer, so the import stopped before this file.";

test("files left out by a stopped import read as that, without the disk-space advice for a failed write", async () => {
  const text = await mergeWith([
    { file: "2026-01-04_a/spl.csv", reason: STOPPED_REASON, stopped: true },
    { file: "2026-01-04_a/events.csv", reason: STOPPED_REASON, stopped: true },
  ]);
  assert.match(
    text,
    /Import done: merged 2, but 2 raw sample files were not imported: the disk was too slow to answer, so the import stopped\. Nothing recorded was lost; import the archive again to bring them in\./,
  );
  assert.doesNotMatch(text, /could not be written|Check disk space|their samples are not/);
});

test("a failed write and a stopped import together each say their own", async () => {
  const text = await mergeWith([
    { file: "2026-01-04_a/spl.csv", reason: "no space left on the disk" },
    { file: "2026-01-11_b/spl.csv", reason: STOPPED_REASON, stopped: true },
  ]);
  assert.match(text, /Import finished, but 1 raw sample file could not be written \(no space left on the disk\)\. The services are here; their samples are not\. Check disk space/);
  assert.match(text, /1 other raw sample file was not imported: the disk was too slow to answer, so the import stopped\. Nothing recorded was lost; import the archive again to bring it in\./);
});

// A service recording now is left out of an import whole (recordingOpen in
// history-edit.ts). The panel says so before the press, counting only what the
// chosen mode would have written, and after it, naming the reason.
const OPEN_PLAN = {
  ...PLAN,
  newServices: [{ serviceKey: "c", serviceDate: "2026-01-18", label: "Evening" }],
  openServices: [
    { serviceKey: "a", serviceDate: "2026-01-04", label: "Morning", reason: "recording", inEveryMode: false },
    { serviceKey: "c", serviceDate: "2026-01-18", label: "Evening", reason: "baptism", inEveryMode: true },
  ],
};

function stubWith(inspected: unknown, answer: unknown) {
  plan = inspected;
  outcome = () => answer;
}

test("before the import, the services recording now are counted as left out, and not as added or replaced", async () => {
  stubWith(OPEN_PLAN, { added: [], merged: [], replaced: ["b"], gapsRepaired: [], gapRepairFailed: null, leftOut: [] });
  await pickFile();
  let text = pageText();
  // Keep mine: only the new one would have been written.
  assert.match(text, /1 service would be left out: a baptism session for it is in progress; import again after the session is finished\./);
  assert.doesNotMatch(bodyText(), /recording right now/);
  assert.doesNotMatch(bodyText(), /would be added|No services in that file are new/);

  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  text = pageText();
  assert.match(text, /1 service would be left out: it is recording right now; import again after it ends\./);
  fireEvent.click(within(page).getByRole("button", { name: "Replace 1" }));
  await settle();
  text = confirmDialog().textContent ?? "";
  assert.match(text, /recorded copy of 2026-01-11 \(items/, "the confirm did not name only the service it replaces");
  assert.doesNotMatch(bodyText(), /recorded copy of 2026-01-04/);
});

test("after the import, a service left out because it is recording is named with when to import again", async () => {
  stubWith(PLAN, {
    added: [],
    merged: [],
    replaced: [],
    gapsRepaired: [],
    gapRepairFailed: null,
    leftOut: [{ serviceKey: "a", serviceDate: "2026-01-04", label: "Morning", reason: "recording" }],
  });
  await mergeAll();
  const text = bodyText();
  assert.match(text, /Import done\. Left out 1 service: it is recording right now; import again after it ends\./);
  assert.doesNotMatch(text, /Nothing changed/);
});

const { setDisplayHourCycle, setDisplayTimeZone } = await import("../../lib/clock-format.js");

/** The import's answer leaves out these services; the text the panel shows after. */
async function leftOutAfterImport(leftOut: unknown[]): Promise<string> {
  stubWith(PLAN, { added: [], merged: [], replaced: [], gapsRepaired: [], gapRepairFailed: null, leftOut });
  await mergeAll();
  return bodyText();
}

const TAPER = {
  serviceKey: "a",
  serviceDate: "2026-01-04",
  label: "Morning",
  reason: "taper",
  endedAt: "2026-01-04T17:02:00.000Z",
  countingUntil: "2026-01-04T18:02:00.000Z",
};

test("a service left out in its attendance taper names when it ended and when the count stops, in the app's zone", async (t) => {
  // A zone that is not the host's, so a host-clock format reads wrong here.
  setDisplayTimeZone({ timezone: "Pacific/Kiritimati" });
  setDisplayHourCycle("24h");
  t.after(() => setDisplayTimeZone(null));
  const text = await leftOutAfterImport([TAPER]);
  // 17:02Z is 07:02 the next day on Kiritimati (UTC+14).
  assert.match(text, /Left out 1 service: the service ended at 07:02 and is still counting attendance until 08:02; import again after that\./);
});

test("a service left out for its baptism session says so in plain words", async () => {
  const text = await leftOutAfterImport([{ serviceKey: "a", serviceDate: "2026-01-04", label: null, reason: "baptism" }]);
  assert.match(text, /Left out 1 service: a baptism session for it is in progress; import again after the session is finished\./);
});

test("several services left out for different reasons get one sentence per reason, counted, in the plural where it is", async (t) => {
  setDisplayTimeZone({ timezone: "UTC" });
  setDisplayHourCycle("24h");
  t.after(() => setDisplayTimeZone(null));
  const text = await leftOutAfterImport([
    { serviceKey: "r1", serviceDate: "2026-01-04", label: null, reason: "recording" },
    { serviceKey: "b1", serviceDate: "2026-01-04", label: null, reason: "baptism" },
    TAPER,
    { serviceKey: "r2", serviceDate: "2026-01-11", label: null, reason: "recording" },
    { serviceKey: "b2", serviceDate: "2026-01-11", label: null, reason: "baptism" },
    { serviceKey: "m1", serviceDate: "2026-01-11", label: null, reason: "merging" },
    { serviceKey: "m2", serviceDate: "2026-01-11", label: null, reason: "merging" },
  ]);
  assert.match(
    text,
    /Import done\. Left out 2 services: they are recording right now; import again after they end\. Left out 1 service: the service ended at 17:02 and is still counting attendance until 18:02; import again after that\. Left out 2 services: a baptism session for each is in progress; import again after the sessions are finished\. Left out 2 services: they are in a merge that has not finished; finish it in History, then import again\./,
  );
});

test("before the import, a service in a merge that has not finished is counted as left out, whatever the choice", async () => {
  stubWith(
    { ...PLAN, openServices: [{ serviceKey: "a", serviceDate: "2026-01-04", label: "Morning", reason: "merging", newBaptismSessions: 0, inEveryMode: true }] },
    { added: [], merged: [], replaced: [], gapsRepaired: [], gapRepairFailed: null, leftOut: [] },
  );
  await pickFile();
  const said = /1 service would be left out: it is in a merge that has not finished; finish it in History, then import again\./;
  assert.match(pageText(), said);
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  assert.match(pageText(), said);
});

const mergedAway = (key: string, into: string, notHere: number | null) => ({ serviceKey: key, serviceDate: "2026-01-04", label: "Fragment", reason: "merged", into: { serviceKey: into, label: into === "t" ? "Morning" : null }, notHere });

for (const [what, services, said] of [
  ["one, with nothing the machine lacks", [mergedAway("a", "t", 0)], 'Left out 1 service: it was merged into "Morning" on this machine.'],
  ["one, and its readings that are not here", [mergedAway("a", "t", 12)], 'Left out 1 service: it was merged into "Morning" on this machine. The archive holds 12 readings of it that are not here.'],
  ["one that could not be compared", [mergedAway("a", "u", null)], 'Left out 1 service: it was merged into "u" on this machine. Whether the archive holds readings of it that are not here is not known.'],
  ["several into several", [mergedAway("a", "t", 1), mergedAway("b", "u", null)], "Left out 2 services: they were merged into other services (the server log names each) on this machine. The archive holds 1 reading of them that is not here. Whether it holds more is not known."],
] as const) {
  test(`services merged away here are said as left out: ${what}`, async () => {
    const text = await leftOutAfterImport([...services]);
    assert.ok(text.includes(`Import done. ${said}`), text);
  });
}

const SAME = { ...PLAN, newServices: [], differingServices: [], identicalServices: PLAN.differingServices };
const DONE = { added: [], merged: [], replaced: [], gapsRepaired: [], gapRepairFailed: null, leftOut: [] };
const copy = (label: string | null, heldBy = "Fragment") => ({ file: "x/spl.101.csv", serviceKey: "k", label, rows: 3, heldBy: { serviceKey: "a", label: heldBy } });
const keptFile = (label: string | null, twice: number | null, why: string) => ({ file: "x/spl.101.csv", serviceKey: "k", label, twice, why, reason: "in the log" });

for (const [what, extraCopies, line, outcome, said] of [
  [
    "removed", 1,
    "An earlier import or merge may have left readings that show twice. Importing this file again removes the extra copies.",
    { mergedFilesRemoved: [copy("Morning"), copy("Morning")] },
    'Import done: removed 2 files of extra copies from "Morning", whose readings are still in "Fragment".',
  ],
  [
    "in two recordings, removed", 2,
    "An earlier import or merge may have left readings that show twice in 2 recordings. Importing this file again removes the extra copies.",
    { mergedFilesRemoved: [copy("Morning"), copy("Evening", "Late")] },
    'Import done: removed 2 files of extra copies from "Morning" and "Evening", whose readings are still in "Fragment" and "Late".',
  ],
  [
    "gone since", 1,
    "An earlier import or merge may have left readings that show twice. Importing this file again removes the extra copies.",
    { mergedFilesRemoved: [], mergedFilesKept: [] },
    "Import done: found no extra copies to remove.",
  ],
  [
    "kept after all", 1,
    "An earlier import or merge may have left readings that show twice. Importing this file again removes the extra copies.",
    { mergedFilesKept: [keptFile("Morning", null, "failed")] },
    'Import done. Kept 1 file of readings merged into "Morning" earlier: it could not be checked or removed; import this archive again. Some readings may show twice.',
  ],
] as const) {
  test(`extra copies of readings are offered for removal though every service is here and unchanged, and the result says what became of them: ${what}`, async () => {
    stubWith({ ...SAME, extraCopies }, { ...DONE, ...outcome });
    await pickFile();
    assert.ok(pageText().includes(line), pageText());
    fireEvent.click(within(page).getByRole("button", { name: "Remove extra copies" }));
    await settle();
    await settle();
    assert.deepEqual(imports(), ["skip"]);
    assert.ok(bodyText().includes(said), bodyText());
  });
}

test("with services to add too, the button names both", async () => {
  const added = [{ serviceKey: "x", serviceDate: "2026-02-01", label: null }, { serviceKey: "y", serviceDate: "2026-02-08", label: null }];
  stubWith({ ...SAME, newServices: added, extraCopies: 1 }, DONE);
  await pickFile();
  assert.ok(within(page).getByRole("button", { name: "Add 2, remove extra copies" }));
});

test("with no extra copy to remove there is no line and no button", async () => {
  stubWith({ ...SAME, extraCopies: 0 }, DONE);
  await pickFile();
  assert.doesNotMatch(pageText(), /show twice|extra copies/);
  assert.equal(within(page).queryByRole("button", { name: /extra copies/i }), null);
});

for (const [what, mergedFilesKept, said] of [
  ["it has readings of its own", [keptFile("Morning", 12, "own-rows")], 'Kept 1 file of readings merged into "Morning" earlier: it also holds readings that the service it came from does not. 12 readings may show twice.'],
  ["several lean on one copy", [keptFile("Morning", 1, "one-copy"), keptFile("Morning", 0, "one-copy")], 'Kept 2 files of readings merged into "Morning" earlier: they hold the same readings, and the service they came from has them only once. 1 reading may show twice.'],
  ["its readings are nowhere else", [keptFile("Morning", 0, "nowhere-else")], 'Kept 1 file of readings merged into "Morning" earlier: its readings are nowhere else.'],
  ["they are of no service that came back", [keptFile("Morning", 0, "other-rows")], 'Kept 1 file of readings merged into "Morning" earlier: its readings are in none of the services that came back.'],
  [
    "two reasons, in two services",
    [keptFile("Morning", 3, "own-rows"), keptFile(null, null, "unknown")],
    'Kept 1 file of readings merged into "Morning" earlier: it also holds readings that the service it came from does not. 3 readings may show twice. Kept 1 file of readings merged into "k" earlier: the service it came from is not known, or is not here as this archive has it. Some readings may show twice.',
  ],
] as const) {
  test(`files merged in earlier that an import kept are said, with why and how many readings may show twice: ${what}`, async () => {
    stubWith(PLAN, { ...DONE, added: ["a"], mergedFilesKept });
    await mergeAll();
    assert.ok(bodyText().includes(`Import done: added 1 service. ${said}`), bodyText());
  });
}

test("before the import, a merged-away service that Replace would bring back is left out under the other two choices, and counted as added under it", async () => {
  stubWith(
    { ...PLAN, newServices: [{ serviceKey: "z", serviceDate: "2026-01-04", label: "Fragment" }], openServices: [{ ...mergedAway("z", "t", 0), newBaptismSessions: 0, inEveryMode: false }] },
    { added: [], merged: [], replaced: [], gapsRepaired: [], gapRepairFailed: null, leftOut: [] },
  );
  await pickFile();
  const said = '1 service would be left out: it was merged into "Morning" on this machine.';
  assert.deepEqual([pageText().includes(said), pageText().includes("1 service would be added.")], [true, false], pageText());
  fireEvent.click(within(page).getByRole("button", { name: "Merge" }));
  assert.deepEqual([pageText().includes(said), pageText().includes("1 service would be added.")], [true, false], pageText());
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  assert.deepEqual([pageText().includes(said), pageText().includes("1 service would be added.")], [false, true], pageText());
});

// A left-out service's baptism sessions are left out with it, and a service
// with sessions to add is left out in every mode (inEveryMode): the count
// before the import leaves them out under each choice.
test("the baptism sessions of a service that would be left out are not counted as added, in any mode", async () => {
  stubWith(
    {
      ...OPEN_PLAN,
      differingServices: [...PLAN.differingServices, { serviceKey: "d", serviceDate: "2026-01-25", label: null }],
      newBaptismSessions: 5,
      openServices: [
        OPEN_PLAN.openServices[0],
        { ...OPEN_PLAN.openServices[1], newBaptismSessions: 2 },
        { serviceKey: "d", serviceDate: "2026-01-25", label: null, reason: "recording", newBaptismSessions: 1, inEveryMode: true },
      ],
    },
    { added: [], merged: [], replaced: [], gapsRepaired: [], gapRepairFailed: null, leftOut: [] },
  );
  await pickFile();
  // Keep mine: the new service and the differing one with a session are left out.
  let text = pageText();
  assert.match(text, /2 baptism sessions would be added\./);
  assert.match(text, /1 service would be left out: it is recording right now/);
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  // Replace mine: the differing one with no sessions too, which takes none off.
  text = pageText();
  assert.match(text, /2 baptism sessions would be added\./);
  assert.match(text, /2 services would be left out: they are recording right now/);
});

test("a stopped replace that left services unwritten says to choose Replace mine again", async () => {
  stubWith(PLAN, {
    added: [],
    merged: [],
    replaced: ["a"],
    gapsRepaired: [],
    gapRepairFailed: null,
    rawFilesFailed: [{ file: "2026-01-11_b/spl.csv", reason: STOPPED_REASON, stopped: true }],
    stoppedServices: ["b"],
  });
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  fireEvent.click(within(page).getByRole("button", { name: "Replace 2" }));
  await settle();
  fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Replace" }));
  await settle();
  await settle();
  assert.match(
    bodyText(),
    /Import done: replaced 1, but 1 raw sample file was not imported, nor the records of 1 service: the disk was too slow to answer, so the import stopped\. Nothing recorded was lost; import the archive again and choose Replace mine again to bring them in\./,
  );
});

// A failed write under Replace mine over a file this machine had leaves its own
// copy, and the retry takes the service for identical (archive-bundle.test.ts).
test("a failed write under Replace mine says a file this machine had keeps its own copy", async () => {
  stubWith(PLAN, {
    added: [],
    merged: [],
    replaced: ["a", "b"],
    gapsRepaired: [],
    gapRepairFailed: null,
    rawFilesFailed: [{ file: "2026-01-04_a/spl.csv", reason: "no space left on the disk", keptHere: true }],
  });
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  fireEvent.click(within(page).getByRole("button", { name: "Replace 2" }));
  await settle();
  fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Replace" }));
  await settle();
  await settle();
  assert.match(
    bodyText(),
    /Check disk space, then import again — keep the file\. A file this machine already had keeps its own copy; importing again brings in only the files missing here\./,
  );
});

// Under Merge the records land merged while the file that failed holds this
// machine's rows only; a retry whose merged record equals the archive's only
// fills missing files, so it is not promised to fix that file.
test("a failed write under Merge says the file holds this machine's rows only, and what Rebuild from raw would do", async () => {
  const text = await mergeWith([
    { file: "2026-01-11_b/spl.csv", reason: "no space left on the disk" },
    { file: "2026-01-04_a/spl.csv", reason: "no space left on the disk", keptHere: true },
  ]);
  assert.match(
    text,
    /Check disk space, then import again — keep the file\. A file that failed holds this machine's rows only: the archive's rows for it are still in the archive file, and Rebuild from raw for that service would drop them from its record\./,
  );
  assert.doesNotMatch(text, /keeps its own copy/);
});

// The panel offers an import only when it would add or change a service
// (willChange). Keep mine over services that only differ has nothing to do, so
// its retry of a stopped Replace cannot be started here, and the "Nothing
// changed — everything in that file was already here." toast is not reached
// that way.
test("Keep mine with only services that differ offers no import and sends nothing", async () => {
  await pickFile();
  assert.equal(screen.queryByRole("button", { name: /^(Add|Merge|Replace) \d/ }), null);
  assert.ok(within(page).getByRole("button", { name: "Close" }));
  assert.deepEqual(imports(), []);
});

// Identical services with nothing missing have nothing to import.
test("a file of only identical services offers no import", async () => {
  stubWith({ ...PLAN, differingServices: [], identicalServices: PLAN.differingServices }, {});
  await pickFile();
  assert.match(pageText(), /2 services already here and unchanged\./);
  assert.equal(screen.queryByRole("button", { name: /^(Add|Merge|Replace) \d/ }), null);
  assert.ok(within(page).getByRole("button", { name: "Close" }));
});

// After a failed raw write the service is here and identical, with a file
// missing: the preview counts such services, offers the import, and the
// import says what it brought in.
test("a file whose identical services are missing raw files offers the import that brings them in", async () => {
  stubWith(
    { ...PLAN, differingServices: [], identicalServices: PLAN.differingServices, identicalMissingFiles: 2 },
    { added: [], merged: [], replaced: [], filled: ["a", "b"], gapsRepaired: [], gapRepairFailed: null, leftOut: [] },
  );
  await pickFile();
  assert.match(pageText(), /2 services here are missing raw files; importing brings them in\./);
  fireEvent.click(within(page).getByRole("button", { name: "Fill in 2" }));
  await settle();
  await settle();
  assert.deepEqual(imports(), ["skip"]);
  assert.match(bodyText(), /Import done: brought in the missing raw files of 2 services\./);
});

test("one identical service missing a raw file reads in the singular", async () => {
  stubWith({ ...PLAN, differingServices: [], identicalServices: PLAN.differingServices, identicalMissingFiles: 1 }, {});
  await pickFile();
  assert.match(pageText(), /1 service here is missing raw files; importing brings them in\./);
  assert.ok(within(page).getByRole("button", { name: "Fill in 1" }));
});

// An archive whose only news is baptism sessions said they would be added and
// offered no import to add them.
test("a file whose only news is baptism sessions offers the import, and says what it added", async () => {
  stubWith(
    { ...PLAN, differingServices: [], identicalServices: PLAN.differingServices, newBaptismSessions: 3 },
    { added: [], merged: [], replaced: [], baptismSessionsAdded: 3, gapsRepaired: [], gapRepairFailed: null, leftOut: [] },
  );
  await pickFile();
  assert.match(pageText(), /3 baptism sessions would be added\./);
  fireEvent.click(within(page).getByRole("button", { name: "Add 3 baptism sessions" }));
  await settle();
  await settle();
  assert.deepEqual(imports(), ["skip"]);
  const text = bodyText();
  assert.match(text, /Import done: added 3 baptism sessions\./);
  assert.doesNotMatch(text, /Nothing changed/);
});

test("baptism sessions beside a new service are named after it on the button", async () => {
  stubWith({ ...PLAN, newServices: [{ serviceKey: "n", serviceDate: "2026-02-01", label: null }], newBaptismSessions: 1 }, {});
  await pickFile();
  assert.ok(within(page).getByRole("button", { name: "Add 1, 1 baptism session" }));
});

// A failed write of a file that was not here leaves it missing, and importing
// again fills it: neither "keeps its own copy" nor "holds this machine's rows".
test("a failed write of a file that was not here gets only the import-again advice, under Merge", async () => {
  const text = await mergeWith([{ file: "2026-01-04_a/spl.csv", reason: "no space left on the disk" }]);
  assert.match(text, /Check disk space, then import again — keep the file\./);
  assert.doesNotMatch(text, /keeps its own copy|holds this machine's rows/);
});

test("a failed write of a file that was not here gets only the import-again advice, under Replace mine", async () => {
  stubWith(PLAN, {
    added: [],
    merged: [],
    replaced: ["a", "b"],
    gapsRepaired: [],
    gapRepairFailed: null,
    rawFilesFailed: [{ file: "2026-01-04_a/spl.csv", reason: "no space left on the disk" }],
  });
  await pickFile();
  fireEvent.click(within(page).getByRole("button", { name: "Replace mine" }));
  fireEvent.click(within(page).getByRole("button", { name: "Replace 2" }));
  await settle();
  fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Replace" }));
  await settle();
  await settle();
  const text = bodyText();
  assert.match(text, /Check disk space, then import again — keep the file\./);
  assert.doesNotMatch(text, /keeps its own copy|holds this machine's rows/);
});

// Keep mine writes over a file that was here only for a service new to this
// machine's records (a raw folder left behind); a failed write there keeps
// this machine's copy, and the retry, finding the records identical, fills
// only missing files.
for (const keptHere of [true, false]) {
  test(`a failed write under Keep mine ${keptHere ? "over a file that was here says it keeps its own copy" : "of a file that was not here gets only the import-again advice"}`, async () => {
    stubWith(
      { ...PLAN, newServices: [{ serviceKey: "n", serviceDate: "2026-02-01", label: null }] },
      {
        added: ["n"],
        merged: [],
        replaced: [],
        gapsRepaired: [],
        gapRepairFailed: null,
        rawFilesFailed: [{ file: "2026-02-01_n/spl.csv", reason: "no space left on the disk", ...(keptHere ? { keptHere: true } : {}) }],
      },
    );
    await pickFile();
    fireEvent.click(within(page).getByRole("button", { name: "Add 1" }));
    await settle();
    await settle();
    assert.deepEqual(imports(), ["skip"]);
    const text = bodyText();
    const sentence = /Check disk space, then import again — keep the file\. A file this machine already had keeps its own copy; importing again brings in only the files missing here\./;
    if (keptHere) assert.match(text, sentence);
    else assert.doesNotMatch(text, /keeps its own copy|holds this machine's rows/);
  });
}

/** Import with these corrections left out, and optionally a reader not told, as Merge does. */
async function mergeLeavingOut(body: { itemTimeEditsDropped?: { runs: string[] }[]; ownItemTimeEditsDropped?: { runs: string[] }[]; readersNotTold?: string[]; itemTimeEditsCheckFailed?: string | null }) {
  outcome = () => ({ added: [], merged: PLAN.differingServices, replaced: [], gapsRepaired: [], gapRepairFailed: null, splOnlyServices: [], rawFilesFailed: [], ...body });
  await mergeAll();
  return bodyText();
}

test("the done message says a correction in the archive was not applied, and where its times are", async () => {
  const text = await mergeLeavingOut({ itemTimeEditsDropped: [{ runs: ["song#0"] }] });
  assert.match(text, /Import done: merged 2\. 1 time correction in the archive was not applied; its times are in the server log\./);
});

test("and this machine's own it removed, joined as History joins them", async () => {
  const text = await mergeLeavingOut({ itemTimeEditsDropped: [{ runs: ["a#0", "b#1"] }], ownItemTimeEditsDropped: [{ runs: ["c#2"] }] });
  assert.match(
    text,
    /2 time corrections in the archive were not applied, and 1 time correction on this machine no longer fits the imported record and was removed; their times are in the server log\./,
  );
});

test("after a reader not told, as the last sentence", async () => {
  const text = await mergeLeavingOut({ itemTimeEditsDropped: [{ runs: ["a#0"] }], readersNotTold: ["x (baptism)"] });
  assert.match(text, /may be out of date until it is reloaded\. The server log says which\. 1 time correction in the archive was not applied; its times are in the server log\./);
});

test("a check of corrections that could not finish says so, and that they are kept as they came", async () => {
  const text = await mergeLeavingOut({ itemTimeEditsCheckFailed: "disk full" });
  assert.match(text, /Import done: merged 2\. Its time corrections could not all be checked once the import finished, so they are kept as they came; the server log says which\./);
});
