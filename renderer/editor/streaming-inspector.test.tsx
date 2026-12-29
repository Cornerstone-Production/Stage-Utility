// The Streaming object's inspector: a Source picker on both streaming objects,
// built from STREAMER_FOR, writing the `platform` the renderer reads.
//
// Driven through the real Inspector. The Home Streaming object carried a
// `platform` the card menu could set, but the inspector only drew the picker for
// the wall `stream-status`, so on a layout the Home one had no way to choose.
//
// NOT covered: the segmented control's look. jsdom loads no stylesheet.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import type { ResiDevice } from "@main/types/resi";
import { settle, installRenderDom, mountInAct, resetClientCaches } from "../test-dom.js";
import { decoder, encoder } from "../test-fixtures/resi-devices.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, fireEvent } = await appProviders();
const React = await import("react");
const { Inspector } = await import("./inspector.js");
const { STREAMER_FOR } = await import("../app/recording-status.js");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");

after(teardown);

let devices: ResiDevice[] | null;
let unread: boolean;
beforeEach(async () => {
  unread = false;
  devices = [encoder(), decoder({ site: "" })];
  await resetClientCaches();
});
const net = fakeNetwork({
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/resi/devices": () => {
    if (unread) throw new TypeError("fetch failed");
    return { rev: 1, connected: true, updatedAt: null, devices };
  },
});

/** Mounts the Inspector on one object and returns what it is asked to write. */
async function mount(config: Record<string, unknown>) {
  const writes: LayoutObjectConfig[] = [];
  const o = { id: "t1", x: 0.1, y: 0.1, w: 0.5, h: 0.5, z: 0, config } as LayoutObject;
  const noop = () => {};
  const utils = await mountInAct(
    render,
    React.createElement(Inspector, {
      o, viewId: "v1", viewName: "Test",
      draftObjects: [], canvas: { width: 1920, height: 1080 }, parentW: 1920, parentH: 1080, nested: false, locked: false,
      onGeom: noop, onStyle: noop, onResetLook: noop,
      onConfig: (c: LayoutObjectConfig) => writes.push(c),
      onReorder: noop, onDuplicate: noop, onRemove: noop, onReparentOut: noop, onToggleLock: noop, onSaveGroup: noop, onSnapToGrid: noop, onBound: noop,
    }),
  );
  await settle();
  await settle();
  return { ...utils, writes };
}

describe("Streaming: Source", () => {
  for (const type of ["home-streaming", "stream-status"]) {
    test(`${type} offers every platform STREAMER_FOR names, and writes the one picked`, async () => {
      const m = await mount({ type, platform: "any" });
      const group = m.getByRole("group", { name: "Source" });
      const offered = [...group.querySelectorAll("button")].map((b) => b.textContent);
      // Exact and in the table's order, so a platform added to the table
      // reaches this picker without a second list to remember.
      assert.deepEqual(offered, Object.values(STREAMER_FOR).map((n) => n ?? "Any"));
      assert.ok(offered.includes("OBS"), "OBS is not offered");
      fireEvent.click(m.getByRole("button", { name: "OBS" }));
      assert.equal((m.writes.at(-1) as { platform?: string }).platform, "obs");
      // Not styling-only any more: it has options.
      assert.doesNotMatch(m.container.textContent ?? "", /Updates automatically/);
    });
  }
});

describe("Streaming: a Resi device", () => {
  const select = (m: Awaited<ReturnType<typeof mount>>, name: string) => m.getByRole("combobox", { name }) as HTMLSelectElement;

  for (const type of ["home-streaming", "stream-status"]) {
    test(`${type} offers the watched devices by kind, and stores the one picked`, async () => {
      const m = await mount({ type, platform: "resi" });
      const device = select(m, "Device");
      assert.deepEqual([...device.querySelectorAll("optgroup")].map((g) => [g.label, ...[...g.children].map((o) => o.textContent)]), [
        ["Encoders", "Slate Encoder \u00b7 Larkspur Hall"],
        ["Decoders", "Quill Decoder"],
      ]);
      assert.equal(device.selectedOptions[0].textContent, "Any");
      fireEvent.change(device, { target: { value: "decoder:ven-juniper" } });
      assert.deepEqual(m.writes.at(-1), { type, platform: "resi", deviceId: "decoder:ven-juniper" });
      fireEvent.change(select(m, "Appearance"), { target: { value: "compact" } });
      assert.deepEqual(m.writes.at(-1), { type, platform: "resi", appearance: "compact" });
    });
  }

  test("one no longer watched stays selected and says so, once the devices are known", async () => {
    const config = { type: "stream-status", platform: "resi", deviceId: "encoder:gone" };
    const chosen = async () => {
      const m = await mount(config);
      const text = select(m, "Device").selectedOptions[0].textContent;
      // Last, and under neither kind.
      assert.equal([...select(m, "Device").children].at(-1)!.textContent, text);
      m.unmount();
      await resetClientCaches();
      return text;
    };
    assert.equal(await chosen(), "Device no longer watched");
    devices = null;
    assert.equal(await chosen(), "Waiting for Resi");
  });

  test("a list that could not be read says so in the picker's place, and Retry brings the picker back", async () => {
    unread = true;
    const m = await mount({ type: "stream-status", platform: "resi", deviceId: "encoder:enc-slate" });
    assert.equal(m.queryByRole("combobox", { name: "Device" }) === null, true);
    assert.match(m.container.textContent ?? "", /Couldn’t load the Resi devices/);
    unread = false;
    fireEvent.click(m.getByRole("button", { name: "Retry" }));
    await settle();
    await settle();
    assert.match(select(m, "Device").selectedOptions[0].textContent ?? "", /Slate Encoder/);
  });

  test("a switch the object does not draw is disabled", async () => {
    const cases = [
      [{ appearance: "status" }, false, false],
      [{ appearance: "compact" }, true, true],
      [{ appearance: "compact", deviceId: "encoder:enc-slate" }, true, false],
      [{ deviceId: "decoder:ven-juniper" }, false, true],
    ] as const;
    for (const [config, fill, elapsed] of cases) {
      const m = await mount({ type: "stream-status", platform: "resi", ...config });
      const off = (name: string) => (m.getByRole("switch", { name }) as HTMLButtonElement).disabled;
      assert.deepEqual([off("Fill green when live"), off("Show elapsed")], [fill, elapsed], JSON.stringify(config));
      m.unmount();
    }
  });

  test("another platform has neither row, and no device read", async () => {
    net.requests.length = 0;
    const m = await mount({ type: "stream-status", platform: "youtube", appearance: "compact" });
    assert.equal(m.queryByRole("combobox", { name: "Device" }) === null, true);
    assert.equal((m.getByRole("switch", { name: "Fill green when live" }) as HTMLButtonElement).disabled, false);
    assert.deepEqual(net.sent("GET /api/resi/devices"), []);
  });
});
