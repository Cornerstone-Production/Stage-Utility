// The two panels that buffer rows behind a Save button: Ross TSL feeds and the
// extra ProPresenter instances. Add, edit, remove and Save, driven through the real
// panels over a fake server.
//
// Pins what both did before they shared one repeater hook, so the move is provably
// only a move: the row a new feed or instance is born as, the exact body a Save
// sends, the toast, and what a refusal does (no state change, a [tag] log line,
// the Save button usable again). The unsaved-work reporting is pinned in
// integration-dialog-dismiss.test.tsx and not repeated here.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { installDom, settle, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { installFakeServer, withQueryClient, blankState } = await import("../test-fixtures/integrations-harness.js");
const { RossTslFeedsPanel } = await import("./ross-tsl-feeds-panel.js");
const { ProPresenterInstancesPanel } = await import("./propresenter-instances-panel.js");
const { Toaster } = await import("./ui/index.js");

let server = installFakeServer();
beforeEach(() => {
  cleanup();
  server.restore();
  server = installFakeServer();
});
after(() =>
  unmountAndTeardown(cleanup, () => {
    server.restore();
    teardown();
  }),
);

const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const button = (label: string) => screen.getByRole("button", { name: label }) as HTMLButtonElement;

async function mountTsl(feeds: unknown[], onStateChange: (s: IntegrationState) => void = () => {}) {
  render(withQueryClient(<><RossTslFeedsPanel state={blankState("ross-tsl", { config: { feeds } })} onStateChange={onStateChange} /><Toaster /></>));
  await settle();
}
async function mountProp(instances: unknown[], onStateChange: (s: IntegrationState) => void = () => {}) {
  render(withQueryClient(<><ProPresenterInstancesPanel state={blankState("propresenter", { config: { instances } })} onStateChange={onStateChange} /><Toaster /></>));
  await settle();
}

const savedBody = (id: string) => server.posts.filter((p) => p.path === `/api/integrations/${id}/config`).at(-1)?.body as { config: Record<string, unknown[]> } | undefined;

describe("the Ross TSL feeds panel", () => {
  test("a new feed is born with every key, an edit lands in the Save body, and the toast says so", async () => {
    const states: IntegrationState[] = [];
    await mountTsl([], (s) => states.push(s));
    assert.match(text(), /Add a feed to drive a multiviewer tile/);
    fireEvent.click(button("Add feed"));
    fireEvent.click(button("Add feed"));
    await settle();
    fireEvent.change(screen.getAllByPlaceholderText("prefix")[1], { target: { value: "In room: " } });
    fireEvent.click(button("Save feeds"));
    await settle();
    const feeds = savedBody("ross-tsl")!.config.feeds as Record<string, unknown>[];
    assert.equal(feeds.length, 2);
    assert.deepEqual(feeds.map(({ id: _id, ...rest }) => rest), [
      { metric: "attendance", zoneId: null, displayIndex: 0, prefix: "", suffix: "" },
      { metric: "attendance", zoneId: null, displayIndex: 1, prefix: "In room: ", suffix: "" },
    ]);
    assert.notEqual(feeds[0]!.id, feeds[1]!.id, "two new feeds shared a row id");
    assert.equal(states.length, 1, "Save did not hand the new state up");
    assert.match(text(), /TSL feeds saved\./);
  });

  test("Remove drops the row with no confirm", async () => {
    await mountTsl([{ id: "f1", metric: "occupancy", zoneId: null, displayIndex: 4 }]);
    fireEvent.click(button("Remove feed"));
    await settle();
    assert.equal(screen.queryAllByRole("button", { name: "Remove feed" }).length, 0);
    fireEvent.click(button("Save feeds"));
    await settle();
    assert.deepEqual(savedBody("ross-tsl")!.config.feeds, []);
  });
});

describe("the ProPresenter instances panel", () => {
  test("a new instance is born with a free name, port 1025 and poll 500, and Save sends it", async () => {
    await mountProp([{ id: "i1", name: "Auditorium 2", host: "192.0.2.40", port: 1025 }]);
    fireEvent.click(button("Add instance"));
    await settle();
    fireEvent.click(button("Save instances"));
    await settle();
    const rows = savedBody("propresenter")!.config.instances as Record<string, unknown>[];
    assert.deepEqual(rows.map(({ id: _id, ...rest }) => rest), [
      { name: "Auditorium 2", host: "192.0.2.40", port: 1025, pollMs: 500 },
      { name: "Auditorium 3", host: "", port: 1025, pollMs: 500 },
    ]);
    assert.match(text(), /ProPresenter instances saved\./);
  });

  test("a row never saved says Not saved, and a saved one has the live badge slot", async () => {
    await mountProp([{ id: "i1", name: "Overflow", host: "192.0.2.40", port: 1025, pollMs: 500 }]);
    fireEvent.click(button("Add instance"));
    await settle();
    assert.equal((text().match(/Not saved/g) ?? []).length, 2, "the saved row has no live status yet and the new one is unsaved");
  });
});

describe("a refused Save", () => {
  for (const panel of [
    { name: "feeds", tag: "ross-tsl", logTag: "tsl", save: "Save feeds", mount: (cb: () => void) => mountTsl([{ id: "f1", metric: "attendance", zoneId: null, displayIndex: 0 }], cb) },
    { name: "instances", tag: "propresenter", logTag: "propresenter", save: "Save instances", mount: (cb: () => void) => mountProp([{ id: "i1", name: "A", host: "h", port: 1025, pollMs: 500 }], cb) },
  ]) {
    test(`on the ${panel.name} panel toasts the reason, hands up no state, and leaves the button usable`, async () => {
      const g = globalThis as unknown as { fetch: typeof fetch };
      const inner = g.fetch;
      g.fetch = (async (input: unknown, init?: { method?: string }) => {
        if (String(input).endsWith(`/api/integrations/${panel.tag}/config`) && init?.method === "POST") {
          return { ok: false, status: 500, statusText: "Error", json: async () => ({ error: "Disk is full" }) } as unknown as Response;
        }
        return inner(input as string, init as RequestInit);
      }) as typeof fetch;
      let handedUp = 0;
      await panel.mount(() => handedUp++);
      fireEvent.click(button(panel.save));
      await settle();
      await settle();
      assert.match(text(), new RegExp(`Could not save ${panel.name}: Disk is full`));
      assert.ok(server.posts.some((p) => p.path.endsWith("/api/log/client") && (p.body as { tag?: string }).tag === panel.logTag), `no [${panel.logTag}] line reached /log`);
      assert.equal(handedUp, 0, "a refused save handed new state up");
      assert.equal(button(panel.save).disabled, false, "Save stayed disabled after the refusal");
    });
  }
});
