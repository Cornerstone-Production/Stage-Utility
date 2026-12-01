// The Advanced row's count of host names waiting for a decision, through the
// real Rail and the real data path: GET /api/security/host-names on arrival,
// then a refetch on every `security:host-names` frame the server pushes.
//
// Every name below is INVENTED. This is a public repository.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installDom, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Rail } = await import("./rail.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { __resetHostNamesForTests: resetHostNamesLog } = await import("./host-names-query.js");

const APP = "Rail host names test app";
const waitingName = (name: string) => ({ name, firstSeen: "", lastSeen: "", count: 1, lastFrom: "192.0.2.10", client: "Chrome" });

let waiting: ReturnType<typeof waitingName>[];
/** What the server answers the host names read with; null is the well-formed answer. */
let malformed: unknown;
/** What the server answers the update status read with. */
let updateStatus: unknown;
/** The serverIdentity the state carries; undefined is a server older than the field. */
let serverIdentity: unknown;
let routerSeen: { state: { location: { pathname: string } } } | null;
let fetchStub: ReturnType<typeof stubFetchWithLog>;

beforeEach(() => {
  waiting = [];
  malformed = null;
  updateStatus = {};
  serverIdentity = undefined;
  routerSeen = null;
  resetHostNamesLog();
  fetchStub = stubFetchWithLog((url) => {
    if (url.includes("/api/state")) return ok({ views: [], outputs: [], appName: APP, serverIdentity });
    if (url.startsWith("/api/update/status")) return ok(updateStatus);
    if (url.startsWith("/api/security/host-names")) {
      return ok(malformed ?? { enforce: false, automatic: [], accepted: [], waiting, dismissed: [] });
    }
    return ok({});
  });
});
afterEach(async () => {
  cleanup();
  fetchStub.restore();
  await resetClientCaches();
});
after(() => unmountAndTeardown(cleanup, teardown));

async function renderRail(): Promise<HTMLElement> {
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
        // The footer's version label is a Tooltip, drawn once an update status has arrived.
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(Rail, { onToggleCollapsed() {}, dragging: false, onStartResize() {}, onResetWidth() {} }),
        ),
      ),
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/"] }) });
  routerSeen = router;
  const { container } = render(React.createElement(RouterProvider, { router }));
  await eventually(() => assert.ok((container.textContent ?? "").includes(APP), "the rail never read the state"));
  return container;
}

const advancedRow = (c: HTMLElement): HTMLButtonElement => {
  const row = [...c.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").startsWith("Advanced"));
  assert.ok(row, "the Advanced row is not in the rail");
  return row;
};
const countOn = (c: HTMLElement): string | null => advancedRow(c).querySelector(".tabular-nums")?.textContent ?? null;

describe("the Advanced row's count of host names", () => {
  test("is absent when nothing is waiting", async () => {
    const c = await renderRail();
    assert.equal(countOn(c), null);
  });

  test("counts the names waiting, and says so to a screen reader", async () => {
    waiting = [waitingName("stage.example.org"), waitingName("panel-2.example.org")];
    const c = await renderRail();
    await eventually(() => assert.equal(countOn(c), "2"));
    assert.equal(advancedRow(c).getAttribute("aria-label"), "Advanced, 2 host names waiting");
  });

  test("follows the server's pushes: a name arriving, and the last one decided", async () => {
    const c = await renderRail();
    const es = FakeEventSource.last;
    assert.ok(es, "the rail never opened the event stream");

    waiting = [waitingName("stage.example.org")];
    await act(async () => {
      es.push("security:host-names", { waiting: 1, enforce: false });
      await settle();
    });
    await eventually(() => assert.equal(countOn(c), "1", "a name arriving after the page loaded never reached the count"));

    waiting = [];
    await act(async () => {
      es.push("security:host-names", { waiting: 0, enforce: false });
      await settle();
    });
    await eventually(() => assert.equal(countOn(c), null, "the count outlived the name"));
  });

  const readFailures = () => fetchStub.logs.filter((l) => l.tag === "security" && /could not read the host names/.test(l.message));

  test("an answer with no lists is a failed read on /log, not an empty count", async () => {
    malformed = { enforce: false };
    const c = await renderRail();
    await eventually(() => assert.equal(readFailures().length, 1, JSON.stringify(fetchStub.logs)));
    assert.equal(countOn(c), null);
  });

  test("a read that fails after names were waiting keeps the count, and is logged once per run", async () => {
    waiting = [waitingName("stage.example.org"), waitingName("panel-2.example.org")];
    const c = await renderRail();
    await eventually(() => assert.equal(countOn(c), "2"));
    const es = FakeEventSource.last;
    assert.ok(es, "the rail never opened the event stream");

    malformed = { enforce: false, waiting: "none" };
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        es.push("security:host-names", { waiting: 0, enforce: false });
        await settle();
      });
    }
    await eventually(() => assert.equal(readFailures().length, 1, "a run of failures was not one line"));
    assert.equal(countOn(c), "2", "a failed read took the count away");
  });
});

describe("the Advanced row leads to the tab its mark is about", () => {
  // tagBased with releasesBehind > 0 is what availableCount reads as an update waiting.
  const UPDATE_WAITING = { tagBased: true, releasesBehind: 1, version: "1.0.0" };
  const clickAdvanced = async (c: HTMLElement) => {
    await act(async () => {
      advancedRow(c).click();
      await settle();
    });
    return routerSeen!.state.location.pathname;
  };

  test("an update waiting opens the Updates tab", async () => {
    updateStatus = UPDATE_WAITING;
    const c = await renderRail();
    await eventually(() => assert.equal(advancedRow(c).getAttribute("aria-label"), "Advanced, update available"));
    assert.equal(await clickAdvanced(c), "/settings/advanced/updates");
  });

  test("names waiting open the Network tab", async () => {
    waiting = [waitingName("stage.example.org")];
    const c = await renderRail();
    await eventually(() => assert.equal(countOn(c), "1"));
    assert.equal(await clickAdvanced(c), "/settings/advanced/network");
  });

  test("both at once: the update wins, and the row still says both", async () => {
    updateStatus = UPDATE_WAITING;
    waiting = [waitingName("stage.example.org")];
    const c = await renderRail();
    await eventually(() => assert.equal(advancedRow(c).getAttribute("aria-label"), "Advanced, update available, 1 host name waiting"));
    assert.equal(await clickAdvanced(c), "/settings/advanced/updates");
  });

  test("another server with this server's id: a red mark, said first, and the Network tab over an update", async () => {
    updateStatus = UPDATE_WAITING;
    serverIdentity = { id: "srv", check: { state: "ok", at: 1 }, duplicates: [{ address: "192.0.2.60", since: 1 }] };
    const c = await renderRail();
    await eventually(() =>
      assert.equal(advancedRow(c).getAttribute("aria-label"), "Advanced, another server is using this server's id, update available"),
    );
    assert.ok(advancedRow(c).querySelector(".bg-danger-9"), "the row carries no red mark");
    assert.equal(await clickAdvanced(c), "/settings/advanced/network");
  });

  test("with nothing to say it goes to the page's own address, which opens General", async () => {
    const c = await renderRail();
    assert.equal(await clickAdvanced(c), "/settings/advanced");
  });
});

// A change's reply is the list as the write left it. The server pushes the change before it
// answers, and the push only triggers a refetch, so on a fast LAN the refetch can land first and
// the older reply was then set over it: the list went back to what it was before another
// window's change, until the next push.
describe("a host names change answered after a newer push", () => {
  const OLD = () => ({ enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] });

  /** Mount the hooks, send one change held at the server, run `between`, release, read the cache. */
  async function waitingAfter(between: (cached: () => string[]) => Promise<void>): Promise<string[]> {
    const { renderHook } = await import("@testing-library/react");
    const { useHostNames, useHostNamesChange } = await import("./host-names-query.js");
    const inner = globalThis.fetch;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith("/api/security/host-names") && init?.method === "POST") {
        await held;
        return ok(OLD());
      }
      return inner(input as RequestInfo, init);
    }) as typeof fetch;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const hook = renderHook(() => ({ q: useHostNames(), change: useHostNamesChange() }), {
      wrapper: ({ children }: { children: React.ReactNode }) => React.createElement(QueryClientProvider, { client }, children),
    });
    const cached = () => client.getQueryData<{ waiting: { name: string }[] }>(["security:host-names"])?.waiting.map((w) => w.name) ?? [];
    try {
      await eventually(() => assert.ok(hook.result.current.q.data, "the first read never landed"));
      let done!: Promise<unknown>;
      act(() => {
        done = hook.result.current.change({ accept: "x.example.org" });
      });
      await settle();
      await between(cached);
      await act(async () => release());
      await done;
      await settle();
      return cached();
    } finally {
      release();
      globalThis.fetch = inner;
      client.clear();
    }
  }

  test("does not paint over the list a push already refetched", async () => {
    const names = await waitingAfter(async (cached) => {
      waiting = [waitingName("newer.example.org")];
      await act(async () => FakeEventSource.last!.push("security:host-names", { waiting: 1, enforce: false }));
      await eventually(() => assert.deepEqual(cached(), ["newer.example.org"], "the refetch never landed"));
    });
    assert.deepEqual(names, ["newer.example.org"], "the reply's older list replaced the refetched one");
  });

  test("control: a reply with no push in the window is installed", async () => {
    waiting = [waitingName("newer.example.org")];
    const names = await waitingAfter(async () => {});
    assert.deepEqual(names, [], "the reply was not installed");
  });
});
