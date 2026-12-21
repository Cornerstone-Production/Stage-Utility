// servicecue-landing-types.test.tsx — the landing page's service-type ticks against a
// server that takes its time, and can refuse.
//
// A tick used to draw first and save after, with no way back: a refused save left the box
// ticked, so the page offered a type the public page did not; two quick ticks went out
// together and whichever answered last won; and every tick rebuilt the list from the types
// Planning Center lists today, dropping saved ids it no longer lists.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND (see servicecue-section-reads.test.tsx).

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, mountInAct, resetClientCaches } from "../../test-dom.js";
import { alerts, ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
// The Landing page row opens on this address, so the ticks are on the page.
window.location.hash = "#landing";

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const TYPES = [
  { id: "11", name: "Weekend" },
  { id: "22", name: "Youth" },
  { id: "33", name: "Kids" },
];

/** A config server. Each save is held until released, then applied to what it holds. */
function fakeServer(initial: string[], opts: { refuse?: boolean } = {}) {
  let stored = initial;
  const posts: string[][] = [];
  const held: (() => void)[] = [];
  const f = stubFetchWithLog(async (url, init) => {
    if (init?.method === "POST" && url.includes("/api/servicecue/config")) {
      const body = JSON.parse(String(init.body)) as { serviceTypeIds: string[] };
      posts.push(body.serviceTypeIds);
      await new Promise<void>((r) => held.push(r));
      if (opts.refuse) return reply(500, { error: "disk full" });
      stored = body.serviceTypeIds;
      return ok({ serviceTypeIds: stored });
    }
    if (url.includes("/api/state")) return ok({ pcoConfigured: true, views: [] });
    if (url.includes("/api/service-types")) return ok(TYPES);
    if (url.includes("/api/servicecue/config")) return ok({ serviceTypeIds: stored });
    if (url.includes("/api/servicecue/layouts")) return ok([]);
    if (url.includes("/api/servicecue/roles")) return ok([]);
    if (url.includes("/api/servicecue/note-categories")) return ok([]);
    return ok({});
  });
  return {
    posts,
    stored: () => stored,
    /** Answer saves, newest first, until none is waiting: the order a slow first save loses. */
    drain: async () => {
      for (let quiet = 0; quiet < 4; quiet++) {
        await settle();
        const r = held.pop();
        if (!r) continue;
        quiet = -1;
        await act(async () => r());
      }
    },
    restore: f.restore,
  };
}

async function mount(): Promise<void> {
  await mountInAct(
    render,
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCueSection)),
    ),
  );
  for (let i = 0; i < 4; i++) await settle();
}

const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLElement;
const ticked = (name: string) => box(name).getAttribute("aria-checked") === "true";

test("a refused tick is rolled back and says so", async () => {
  const server = fakeServer(["11"], { refuse: true });
  try {
    await mount();
    await eventually(() => assert.equal(ticked("Weekend"), true));
    fireEvent.click(box("Youth"));
    await settle();
    assert.equal(ticked("Youth"), true, "a tick draws at once");
    await server.drain();
    await eventually(() => assert.equal(ticked("Youth"), false, "the box stayed ticked after the server refused"));
    assert.equal(ticked("Weekend"), true);
    assert.match(alerts(), /Couldn't save which service types the landing page shows/);
  } finally {
    server.restore();
  }
});

test("two quick ticks both land, whichever save answers first", async () => {
  const server = fakeServer(["11"]);
  try {
    await mount();
    await eventually(() => assert.equal(ticked("Weekend"), true));
    fireEvent.click(box("Youth"));
    fireEvent.click(box("Kids"));
    await settle();
    await server.drain();
    await eventually(() => assert.deepEqual(server.stored(), ["11", "22", "33"], "a tick was lost on the server"));
    assert.deepEqual(["Weekend", "Youth", "Kids"].map(ticked), [true, true, true]);
    assert.equal(alerts(), "");
  } finally {
    server.restore();
  }
});

test("a saved id Planning Center no longer lists survives a tick of another type", async () => {
  const server = fakeServer(["99", "11"]);
  try {
    await mount();
    await eventually(() => assert.equal(ticked("Weekend"), true));
    fireEvent.click(box("Youth"));
    await server.drain();
    await eventually(() => assert.deepEqual(server.stored(), ["99", "11", "22"], "the unlisted id was dropped"));
    fireEvent.click(box("Youth"));
    await server.drain();
    await eventually(() => assert.deepEqual(server.stored(), ["99", "11"]));
  } finally {
    server.restore();
  }
});
