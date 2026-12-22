// patch-table.test.tsx — two edits made before the page re-renders both land, in
// the table and in the Devices card beside it.
//
// The table's edits used to build the new endpoint list from the render's own
// `endpoints` prop, and the editor replaced the sheet's whole list with it. Two
// edits before a re-render (an input and a 48V switch in one tick, a paste's
// autofill) each started from the same list, and the second erased the first.
//
// Rendered with an onChange that never feeds back, as a parent that has not
// re-rendered yet: each call is applied to the list the way the editor applies it.
// The editor's own variant and This week branches (patch-section.tsx onTableChange)
// are not tested this way: through the real page, React renders between two
// change events even inside one act(), so a two-edit test there passed on the
// unfixed code. They take the same updater, which the type holds them to.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { PatchTable } = await import("./patch-table.js");
const { DEFAULT_RIPPLE } = await import("./patch-ripple-bar.js");
const { PatchDeviceManager } = await import("./patch-device-manager.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const RACK: PatchDevice = { id: "rack", name: "Rack", kind: "rack", inputs: 2, outputs: 0 } as PatchDevice;

type Change = PatchEndpoint[] | ((prev: PatchEndpoint[]) => PatchEndpoint[]);
/** What the editor holds after these calls: a list replaces it, an updater is applied to it. */
const applied = (calls: Change[], start: PatchEndpoint[]) => calls.reduce<PatchEndpoint[]>((acc, c) => (typeof c === "function" ? c(acc) : c), start);

function mount(endpoints: PatchEndpoint[], calls: Change[]) {
  render(
    React.createElement(PatchTable, {
      dir: "in",
      group: "rack",
      racks: [RACK],
      stageDevices: [],
      endpoints,
      onChange: ((c: Change) => void calls.push(c)) as never,
      ripple: DEFAULT_RIPPLE,
      setRipple: () => undefined,
    }),
  );
}

test("two edits before a re-render both land", async () => {
  const calls: Change[] = [];
  mount([], calls);
  const sources = screen.getAllByLabelText("Source");
  await act(async () => {
    fireEvent.change(sources[0]!, { target: { value: "Kick" } });
    fireEvent.change(sources[1]!, { target: { value: "Snare" } });
  });
  assert.equal(calls.length, 2);
  const labels = applied(calls, []).map((e) => `${e.index}:${e.label}`).sort();
  assert.deepEqual(labels, ["1:Kick", "2:Snare"], "the second edit erased the first");
});

test("an edit keeps the endpoint where it was in the list", async () => {
  const calls: Change[] = [];
  const start: PatchEndpoint[] = [
    { rackId: "rack", dir: "in", index: 1, label: "Kick" },
    { rackId: "rack", dir: "in", index: 2, label: "Snare" },
  ];
  mount(start, calls);
  await act(async () => {
    fireEvent.change(screen.getAllByLabelText("Source")[0]!, { target: { value: "Kick In" } });
  });
  assert.deepEqual(applied(calls, start).map((e) => e.label), ["Kick In", "Snare"]);
});

test("the Devices card: two devices added before a re-render are both kept, under different names", async () => {
  type DevChange = PatchDevice[] | ((prev: PatchDevice[]) => PatchDevice[]);
  const calls: DevChange[] = [];
  render(React.createElement(PatchDeviceManager, { devices: [RACK], onChange: ((c: DevChange) => void calls.push(c)) as never, onRemove: async () => false }));
  const add = screen.getByRole("button", { name: /Add device/ });
  await act(async () => {
    fireEvent.click(add);
    fireEvent.click(add);
  });
  const devices = calls.reduce<PatchDevice[]>((acc, c) => (typeof c === "function" ? c(acc) : c), [RACK]);
  assert.deepEqual(devices.map((d) => d.name), ["Rack", "Device 2", "Device 3"], "the second add erased the first");
});
