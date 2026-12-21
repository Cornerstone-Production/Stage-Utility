// pco:live and propresenter:instances against the race between their hydrate
// read and their pushes.
//
// Neither carries a rev, so the only ordering there is is when things happened:
// a read answers with what the server held when it was asked, and a live push
// that lands after the read went out is at least as new. That push must not be
// painted over by the read landing late; a countdown would show the older frame
// until the next push, which on a quiet channel is the next item.
//
// A REPLAY is different: it is the page's cached copy of an older frame, handed
// over as the hook subscribes, before its read goes out. The read is newer and
// still lands.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, settle, resetClientCaches } from "../test-dom.js";

const teardown = installRenderDom();

const { FakeEventSource } = await import("../test-fixtures/fake-event-source.js");
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

/** Reads by path, in the order they went out, answered when the test says. */
const reads = new Map<string, ((body: unknown) => void)[]>();

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
  const url = String(input);
  if (url === "/api/pco/live" || url === "/api/propresenter/instances") {
    const body = await new Promise<unknown>((resolve) => {
      const list = reads.get(url) ?? [];
      list.push(resolve);
      reads.set(url, list);
    });
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
};

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { useDashboardState, usePropInstances } = await import("./use-dashboard-state.js");
const { __resetForTests } = await import("./use-stage-state.js");

after(async () => {
  cleanup();
  await settle();
  teardown();
});
beforeEach(async () => {
  cleanup();
  await resetClientCaches();
  __resetForTests();
  reads.clear();
});
afterEach(async () => {
  cleanup();
  await settle();
});

function LiveProbe() {
  const { pcoLive } = useDashboardState();
  return React.createElement("p", null, pcoLive ? `live:${(pcoLive as { itemTitle?: string }).itemTitle}` : "live:none");
}

function InstancesProbe() {
  const list = usePropInstances(true);
  return React.createElement("p", null, list ? `instances:${(list as unknown as { tag: string }).tag}` : "instances:none");
}

async function mount(el: React.ReactElement, path: string): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    container = render(el).container;
    await settle();
  });
  await eventually(() => assert.equal(reads.get(path)?.length, 1, `the ${path} read never went out`));
  return container;
}

async function push(channel: string, body: unknown): Promise<void> {
  await act(async () => {
    FakeEventSource.last!.push(channel, body);
    await settle();
  });
}

async function answer(path: string, body: unknown): Promise<void> {
  await act(async () => {
    reads.get(path)![0](body);
    await settle();
  });
}

const shows = (c: HTMLElement) => c.textContent ?? "";

test("a pco:live push that lands before the read answers is not painted over by it", async () => {
  const c = await mount(React.createElement(LiveProbe), "/api/pco/live");
  await push("pco:live", { itemTitle: "Sermon" });
  await answer("/api/pco/live", { itemTitle: "Welcome" });
  await settle();
  assert.equal(shows(c), "live:Sermon", "the older read replaced the newer push");
});

test("a pco:live push of null (the service ended) is not painted over by the read either", async () => {
  const c = await mount(React.createElement(LiveProbe), "/api/pco/live");
  await push("pco:live", null);
  await answer("/api/pco/live", { itemTitle: "Welcome" });
  await settle();
  assert.equal(shows(c), "live:none", "the older read replaced the newer push");
});

test("control: with no push, the pco:live read lands", async () => {
  const c = await mount(React.createElement(LiveProbe), "/api/pco/live");
  await answer("/api/pco/live", { itemTitle: "Welcome" });
  await eventually(() => assert.equal(shows(c), "live:Welcome"));
});

test("a replayed pco:live frame does not keep the newer read out", async () => {
  // A first consumer hears a frame, which the page caches; a second mounting
  // later is handed that frame as a replay as it subscribes, then reads.
  const first = await mount(React.createElement(LiveProbe), "/api/pco/live");
  await push("pco:live", { itemTitle: "Cached" });
  await answer("/api/pco/live", null);
  await eventually(() => assert.equal(shows(first), "live:Cached"));
  cleanup();
  let c!: HTMLElement;
  await act(async () => {
    c = render(React.createElement(LiveProbe)).container;
    await settle();
  });
  await eventually(() => assert.equal(reads.get("/api/pco/live")?.length, 2, "the second consumer's read never went out"));
  assert.equal(shows(c), "live:Cached", "no replay reached the second consumer, so this case proves nothing");
  await act(async () => {
    reads.get("/api/pco/live")![1]({ itemTitle: "Fresh" });
    await settle();
  });
  await eventually(() => assert.equal(shows(c), "live:Fresh", "a replay was taken for a live push"));
});

test("a propresenter:instances push that lands before the read answers is not painted over by it", async () => {
  const c = await mount(React.createElement(InstancesProbe), "/api/propresenter/instances");
  await push("propresenter:instances", { tag: "newer" });
  await answer("/api/propresenter/instances", { tag: "older" });
  await settle();
  assert.equal(shows(c), "instances:newer", "the older read replaced the newer push");
});

test("control: with no push, the propresenter:instances read lands", async () => {
  const c = await mount(React.createElement(InstancesProbe), "/api/propresenter/instances");
  await answer("/api/propresenter/instances", { tag: "older" });
  await eventually(() => assert.equal(shows(c), "instances:older"));
});
