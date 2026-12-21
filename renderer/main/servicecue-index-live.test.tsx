// servicecue-index-live.test.tsx — the ServiceCue launcher recovers from a failed read
// and picks up a saved layout, without a reload and without a poll.
//
// Its reads went out once. A 502 or 429 at boot (Planning Center still waking, the LAN up
// before the WAN) left "Couldn't load" up until somebody reloaded the tablet, and a layout
// saved while it was open never appeared. Now the service types and landing-page settings
// are retried while they are failing, and the layouts come from useLiveServiceCueLists:
// read again on the server's `servicecue:lists` frame, and retried while failing.
//
// The interval is mocked, so a read seen here did not wait on a timer unless it ticked one.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { alerts, ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";
import { eventually, installRenderDom, isPlumbing, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCueIndex } = await import("./servicecue-index-view.js");
const { TooltipProvider } = await import("../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

type Read = "types" | "layouts" | "config";

/** Counts what the launcher asked for; `failing` and `layouts` are read at call time. */
function stubFetch(live: { failing: Read[]; layouts: { id: string; name: string; order: number }[] }) {
  const asked: Record<Read, number> = { types: 0, layouts: 0, config: 0 };
  const f = stubFetchWithLog((url) => {
    if (isPlumbing(url)) return ok({});
    const read = (name: Read, json: unknown) => {
      asked[name]++;
      if (live.failing.includes(name)) throw new TypeError("fetch failed");
      return ok(json);
    };
    if (url.includes("/api/state")) return ok({ pcoConfigured: true });
    if (url.includes("/api/service-types")) return read("types", [{ id: "st1", name: "Weekend" }]);
    if (url.includes("/api/servicecue/layouts")) return read("layouts", live.layouts);
    if (url.includes("/api/servicecue/config")) return read("config", { serviceTypeIds: ["st1"] });
    return ok({});
  });
  return { ...f, asked };
}

async function mount(): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    container = render(React.createElement(TooltipProvider, null, React.createElement(ServiceCueIndex))).container;
  });
  await settle();
  await settle();
  await settle();
  return container;
}

const text = (c: HTMLElement) => c.textContent ?? "";
const options = (c: HTMLElement) => [...c.querySelectorAll("option")].map((o) => o.textContent ?? "").join(",");

test("a service types read that failed at boot is tried again, and the rows replace the error", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = { failing: ["types"] as Read[], layouts: [] };
  const f = stubFetch(live);
  try {
    const c = await mount();
    await eventually(() => assert.match(alerts(), /Couldn't load ServiceCue's service types and layouts/i));
    assert.equal(f.asked.types, 1);
    live.failing = [];
    await act(async () => t.mock.timers.tick(60_000));
    await settle();
    await eventually(() => assert.equal(f.asked.types, 2, "the failed read was never tried again"));
    await eventually(() => assert.ok(text(c).includes("Weekend"), `expected the row, got ${JSON.stringify(text(c))}`));
    assert.equal(alerts(), "", "the error outlived the read that answered it");
  } finally {
    f.restore();
  }
});

test("a layouts read that failed at boot is tried again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = { failing: ["layouts"] as Read[], layouts: [{ id: "svl-a", name: "Audio", order: 0 }] };
  const f = stubFetch(live);
  try {
    const c = await mount();
    await eventually(() => assert.match(alerts(), /Couldn't load ServiceCue's service types and layouts/i));
    live.failing = [];
    await act(async () => t.mock.timers.tick(60_000));
    await settle();
    await eventually(() => assert.ok(options(c).includes("Audio"), `expected the layout offered, got ${options(c)}`));
    assert.equal(alerts(), "");
  } finally {
    f.restore();
  }
});

test("a layout saved while the launcher is open is offered on the server's frame", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = { failing: [] as Read[], layouts: [{ id: "svl-a", name: "Audio", order: 0 }] };
  const f = stubFetch(live);
  try {
    const c = await mount();
    await eventually(() => assert.ok(options(c).includes("Audio")));
    live.layouts = [...live.layouts, { id: "svl-b", name: "Lighting", order: 1 }];
    await act(async () => FakeEventSource.last?.push("servicecue:lists", { epoch: "e1", seq: 1 }));
    await settle();
    await eventually(() => assert.ok(options(c).includes("Lighting"), `the saved layout never appeared: ${options(c)}`));
  } finally {
    f.restore();
  }
});

test("a healthy launcher reads nothing on the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = { failing: [] as Read[], layouts: [{ id: "svl-a", name: "Audio", order: 0 }] };
  const f = stubFetch(live);
  try {
    const c = await mount();
    await eventually(() => assert.ok(text(c).includes("Weekend")));
    const before = { ...f.asked };
    for (let i = 0; i < 5; i++) await act(async () => t.mock.timers.tick(60_000));
    await settle();
    assert.deepEqual(f.asked, before, "a launcher that read fine polled anyway");
  } finally {
    f.restore();
  }
});
