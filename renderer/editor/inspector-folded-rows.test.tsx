// The inspector rows that were written out four and two times and now come from one
// place: the "Show label" switch with its Label field (integration status, wireless
// summary, people counter, people graph), and the Ahead and Behind colour rows of the
// service pacing object. Driven through the real Inspector, on what it writes.
//
// NOT covered: how the rows look. jsdom loads no stylesheet.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { settle, installRenderDom, unmountAndTeardown } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { Inspector } = await import("./inspector.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

async function mount(config: Record<string, unknown>) {
  const f = stubFetchWithLog((url) => (url.endsWith("/api/state") ? ok(DEFAULT_STAGE_STATE) : ok({})));
  const writes: Record<string, unknown>[] = [];
  const o = { id: "t1", x: 0.1, y: 0.1, w: 0.5, h: 0.5, z: 0, config } as LayoutObject;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const noop = () => {};
  const utils = render(
    React.createElement(QueryClientProvider, { client: qc },
      React.createElement(TooltipProvider, null,
        React.createElement(Inspector, {
          o, viewId: "v1", viewName: "Test",
          draftObjects: [], canvas: { width: 1920, height: 1080 }, parentW: 1920, parentH: 1080, nested: false, locked: false,
          onGeom: noop, onStyle: noop, onResetLook: noop,
          onConfig: (c: LayoutObjectConfig) => writes.push(c as unknown as Record<string, unknown>),
          onReorder: noop, onDuplicate: noop, onRemove: noop, onReparentOut: noop, onToggleLock: noop, onSaveGroup: noop, onSnapToGrid: noop, onBound: noop,
        }))),
  );
  await settle();
  await settle();
  return { ...utils, writes, restore: f.restore };
}

const labelField = (m: { queryByRole: (r: string, o: object) => HTMLElement | null }) => m.queryByRole("textbox", { name: "Label" }) as HTMLInputElement | null;

describe("Show label, with its Label field", () => {
  const CASES: { name: string; config: Record<string, unknown>; switchLabel: string; shownByDefault: boolean; placeholder: string }[] = [
    { name: "integration-status", config: { type: "integration-status" }, switchLabel: "Show label", shownByDefault: true, placeholder: "integration name" },
    { name: "wireless-summary", config: { type: "wireless-summary" }, switchLabel: "Show label", shownByDefault: false, placeholder: "Mics" },
    { name: "people-counter", config: { type: "people-counter", metric: "occupancy" }, switchLabel: "Show label", shownByDefault: true, placeholder: "in room" },
    { name: "people-graph", config: { type: "people-graph", metric: "attendance" }, switchLabel: "Show value", shownByDefault: true, placeholder: "Attendance" },
  ];
  for (const k of CASES) {
    test(`${k.name}: the field follows the switch, and each writes its own key`, async () => {
      const m = await mount(k.config);
      try {
        const sw = m.getByRole("switch", { name: k.switchLabel });
        assert.equal(sw.getAttribute("aria-checked"), String(k.shownByDefault));
        assert.equal(labelField(m) !== null, k.shownByDefault, "the Label field's presence does not follow the default");
        if (k.shownByDefault) assert.equal(labelField(m)!.placeholder, k.placeholder);

        fireEvent.click(sw);
        assert.equal(m.writes.at(-1)!.showLabel, !k.shownByDefault);
        assert.equal(m.writes.at(-1)!.type, k.config.type, "the write dropped the rest of the config");
      } finally {
        m.restore();
      }
    });

    test(`${k.name}: typing in Label writes label and keeps the config`, async () => {
      const m = await mount({ ...k.config, showLabel: true });
      try {
        fireEvent.change(labelField(m)!, { target: { value: "Front" } });
        assert.equal(m.writes.at(-1)!.label, "Front");
        assert.equal(m.writes.at(-1)!.showLabel, true);
        assert.equal(m.writes.at(-1)!.type, k.config.type);
      } finally {
        m.restore();
      }
    });
  }
});

describe("service pacing: Ahead color and Behind color", () => {
  for (const [name, key] of [["Ahead color", "aheadColor"], ["Behind color", "behindColor"]] as const) {
    test(`${name} offers Reset only once a colour is set, and Reset clears just that key`, async () => {
      const unset = await mount({ type: "service-pacing" });
      try {
        assert.equal(unset.queryAllByRole("button", { name: "Reset" }).length, 0);
        assert.ok(unset.getAllByText(name).length > 0);
      } finally {
        unset.restore();
        cleanup();
      }
      const set = await mount({ type: "service-pacing", [key]: "#123456" });
      try {
        const resets = set.getAllByRole("button", { name: "Reset" });
        assert.equal(resets.length, 1, `one Reset for the one colour set, got ${resets.length}`);
        fireEvent.click(resets[0]!);
        assert.equal(set.writes.at(-1)![key], null);
        assert.equal(set.writes.at(-1)!.type, "service-pacing");
      } finally {
        set.restore();
      }
    });
  }
});
