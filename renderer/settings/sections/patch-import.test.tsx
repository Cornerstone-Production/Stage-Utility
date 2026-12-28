// patch-import.test.tsx — a channel cell is one whole number on the rack, or the row is
// flagged and left out.
//
// The importer used to join every digit in the cell: "1-2" imported as channel 12 and
// overwrote what was there, and a channel past the rack's last one made an endpoint no
// row shows. The preview printed the raw cell, so neither was visible before Apply.
//
// Rendered with an onChange that records the updater the editor would run.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { PatchImport } = await import("./patch-import.js");
const { Toaster } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const RACK = { id: "rack", name: "Rack", kind: "rack", inputs: 16, outputs: 0 } as PatchDevice;

type Change = PatchEndpoint[] | ((prev: PatchEndpoint[]) => PatchEndpoint[]);

async function importCsv(csv: string, rack: PatchDevice = RACK) {
  const calls: Change[] = [];
  const { container } = render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(PatchImport, { devices: [rack], dir: "in", onChange: ((c: Change) => void calls.push(c)) as never, onClose: () => undefined }),
      React.createElement(Toaster),
    ),
  );
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [new File([csv], "patch.csv", { type: "text/csv" })] } });
  });
  await settle();
  await settle();
  return calls;
}

const CSV = ["Ch,Source", "1,Kick", "1-2,Bad", "3,Snare", "99,Too high", "Ch 4,Tom"].join("\n");

test("a channel that is not one whole number on the rack is flagged before Apply and not imported", async () => {
  const calls = await importCsv(CSV);
  const text = document.body.textContent ?? "";
  assert.match(text, /2 rows are skipped/, `the preview did not flag the unusable channels: ${text}`);
  assert.match(text, /"1-2"/);
  assert.match(text, /"99"/);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));
  });
  assert.equal(calls.length, 1);
  const start: PatchEndpoint[] = [{ rackId: "rack", dir: "in", index: 12, label: "Keep me" }];
  const after = calls.reduce<PatchEndpoint[]>((acc, c) => (typeof c === "function" ? c(acc) : c), start);
  const byIndex = new Map(after.map((e) => [e.index, e.label]));
  assert.equal(byIndex.get(12), "Keep me", '"1-2" overwrote channel 12');
  assert.equal(byIndex.has(99), false, "a channel past the rack's last one was imported");
  assert.deepEqual([...byIndex.keys()].sort((a, b) => a - b), [1, 3, 4, 12]);
  assert.equal(byIndex.get(4), "Tom", "a label around one number still names that channel");
});

test("Apply updates the endpoint already at that rack, side and channel in place, keeping its other fields", async () => {
  const calls = await importCsv(["Ch,Source", "3,Snare"].join("\n"));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));
  });
  const start: PatchEndpoint[] = [
    { rackId: "rack", dir: "out", index: 3, label: "Other side" },
    { rackId: "rack", dir: "in", index: 3, label: "Old", notes: "keep me" },
  ];
  const after = calls.reduce<PatchEndpoint[]>((acc, c) => (typeof c === "function" ? c(acc) : c), start);
  assert.equal(after.length, 2, "the same channel was added twice");
  const inputs = after.filter((e) => e.dir === "in");
  assert.deepEqual(inputs.map((e) => [e.label, e.notes]), [["Snare", "keep me"]]);
  assert.equal(after.find((e) => e.dir === "out")?.label, "Other side");
});

test("control: a file whose channels are all usable flags nothing", async () => {
  await importCsv(["Ch,Source", "1,Kick", "2,Snare"].join("\n"));
  assert.doesNotMatch(document.body.textContent ?? "", /skipped/);
});

test("a rack with no channels on this side says so, rather than blaming the channel column", async () => {
  const calls = await importCsv(["Ch,Source", "1,Kick", ",Blank"].join("\n"), { ...RACK, inputs: 0 });
  assert.match(document.body.textContent ?? "", /Rack has no inputs to import into/);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));
  });
  assert.equal(calls.length, 0);
  assert.match(document.body.textContent ?? "", /Rack has no inputs, so nothing was imported/);
  assert.doesNotMatch(document.body.textContent ?? "", /check the Channel # column/);
});

test("a blank channel cell is named as blank in the skipped list", async () => {
  await importCsv(["Ch,Source", "1,Kick", ",Nothing"].join("\n"));
  assert.match(document.body.textContent ?? "", /1 row is skipped: .*\(blank\)/);
});
