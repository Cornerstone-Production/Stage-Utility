// The two panels that buffer rows for the dialog's Save: Ross TSL feeds and the
// extra ProPresenter instances. Add, edit, remove and Save, driven through the real
// panels over the fake network.
//
// Pins what both did before they shared one repeater hook, so the move is provably
// only a move: the row a new feed or instance is born as, the exact body a Save
// sends, the toast, and what a refusal does (no state change, a [tag] log line,
// the Save button usable again). The unsaved-work reporting is pinned in
// integration-dialog-dismiss.test.tsx and not repeated here.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installDom, settle } from "../test-dom.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, screen } = await appProviders();
const { blankState, PanelHost } = await import("../test-fixtures/integrations-harness.js");
const { RossTslFeedsPanel } = await import("./ross-tsl-feeds-panel.js");
const { ProPresenterInstancesPanel } = await import("./propresenter-instances-panel.js");

/** What the server answers a Save with; the saved state until a test sets a refusal. */
let refusal: string | null = null;
const saved = (id: string) => (req: { body: unknown }) =>
  refusal ? reply(500, { error: refusal }) : blankState(id, { configured: true, config: (req.body as { config: Record<string, unknown> }).config });
const net = fakeNetwork({
  ...idleReads("GET /api/people/count"),
  // The fresh install's one instance, which the ProPresenter panel lists its rows beside.
  "GET /api/propresenter/instances": { list: [{ id: "default", name: "Main" }], status: {}, conn: {} },
  "POST /api/integrations/ross-tsl/config": saved("ross-tsl"),
  "POST /api/integrations/propresenter/config": saved("propresenter"),
});
beforeEach(() => {
  net.requests.length = 0;
  refusal = null;
});
after(teardown);

const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const button = (label: string) => screen.getByRole("button", { name: label }) as HTMLButtonElement;

async function mountTsl(feeds: unknown[], onStateChange: (s: IntegrationState) => void = () => {}) {
  render(<PanelHost><RossTslFeedsPanel state={blankState("ross-tsl", { config: { feeds } })} onStateChange={onStateChange} /></PanelHost>);
  await settle();
}
async function mountProp(instances: unknown[], onStateChange: (s: IntegrationState) => void = () => {}) {
  render(<PanelHost><ProPresenterInstancesPanel state={blankState("propresenter", { config: { instances } })} onStateChange={onStateChange} /></PanelHost>);
  await settle();
}

const savedBody = (id: string) => net.sent(`POST /api/integrations/${id}/config`).at(-1)?.body as { config: Record<string, unknown[]> } | undefined;

describe("the Ross TSL feeds panel", () => {
  test("a new feed is born with every key, an edit lands in the Save body, and the toast says so", async () => {
    const states: IntegrationState[] = [];
    await mountTsl([], (s) => states.push(s));
    assert.match(text(), /Add a feed to drive a multiviewer tile/);
    fireEvent.click(button("Add feed"));
    fireEvent.click(button("Add feed"));
    await settle();
    fireEvent.change(screen.getAllByPlaceholderText("prefix")[1], { target: { value: "In room: " } });
    fireEvent.click(button("Save"));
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
    fireEvent.click(button("Save"));
    await settle();
    assert.deepEqual(savedBody("ross-tsl")!.config.feeds, []);
  });

  test("Discard puts the rows back", async () => {
    await mountTsl([{ id: "f1", metric: "occupancy", zoneId: null, displayIndex: 4 }]);
    fireEvent.click(button("Remove feed"));
    await settle();
    fireEvent.click(button("Discard"));
    await settle();
    assert.ok(button("Remove feed"));
    assert.equal(button("Save").disabled, true);
  });
});

describe("the ProPresenter instances panel", () => {
  test("a new instance is born with a free name, and port 1025, and Save sends it", async () => {
    await mountProp([{ id: "i1", name: "Auditorium 2", host: "192.0.2.40", port: 1025 }]);
    fireEvent.click(button("Add instance"));
    await settle();
    fireEvent.click(button("Save"));
    await settle();
    const rows = savedBody("propresenter")!.config.instances as Record<string, unknown>[];
    assert.deepEqual(rows.map(({ id: _id, ...rest }) => rest), [
      { name: "Auditorium 2", host: "192.0.2.40", port: 1025 },
      { name: "Auditorium 3", host: "", port: 1025 },
    ]);
    assert.match(text(), /ProPresenter instances saved\./);
  });

  test("a row never saved says Not saved, and a saved one has the live badge slot", async () => {
    await mountProp([{ id: "i1", name: "Overflow", host: "192.0.2.40", port: 1025 }]);
    fireEvent.click(button("Add instance"));
    await settle();
    assert.equal((text().match(/Not saved/g) ?? []).length, 2, "the saved row has no live status yet and the new one is unsaved");
  });
});

describe("a refused Save", () => {
  for (const panel of [
    { name: "feeds", tag: "ross-tsl", logTag: "tsl", add: "Add feed", mount: (cb: () => void) => mountTsl([{ id: "f1", metric: "attendance", zoneId: null, displayIndex: 0 }], cb) },
    { name: "instances", tag: "propresenter", logTag: "propresenter", add: "Add instance", mount: (cb: () => void) => mountProp([{ id: "i1", name: "A", host: "h", port: 1025 }], cb) },
  ]) {
    test(`on the ${panel.name} panel toasts the reason, hands up no state, and leaves the button usable`, async () => {
      refusal = "Disk is full";
      let handedUp = 0;
      await panel.mount(() => handedUp++);
      assert.equal(button("Save").disabled, true, "nothing has changed yet");
      fireEvent.click(button(panel.add));
      await settle();
      fireEvent.click(button("Save"));
      await settle();
      await settle();
      assert.match(text(), new RegExp(`Could not save ${panel.name}: Disk is full`));
      assert.ok(net.logs.some((l) => l.tag === panel.logTag), `no [${panel.logTag}] line reached /log`);
      assert.equal(handedUp, 0, "a refused save handed new state up");
      assert.equal(button("Save").disabled, false, "Save stayed disabled after the refusal");
    });
  }
});
