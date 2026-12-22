// Who is told about an update: the operator's shell, and nobody else.
//
// UpdateNotices spends the server's one update announcement (the toast is
// delivered once) and its dialog's Dismiss clears the release notice for every
// browser. The shared read-only pages (/history, a ServiceCue rundown, a venue's
// stage plots) are links handed to volunteers, so a volunteer's tab on one could
// spend the announcement before an operator saw it, and dismiss the release
// dialog for the whole building. Driven through the real Shell on a memory
// router; what is asserted is the request the page makes and the dialog it draws.
//
// NOT asserted: how the dialog looks. That is update-notice-omissions.test.tsx's
// and a browser's.
//
// Every version string is invented.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });

class FakeEventSource {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../components/ui/index.js");
const { Shell } = await import("./shell.js");

let restoreFetch = () => {};
afterEach(async () => {
  cleanup();
  restoreFetch();
  await resetClientCaches();
});
after(() => unmountAndTeardown(cleanup, teardown));

const NOTICE = { version: "v9.9.0", fromVersion: "9.8.1", notes: [], lines: ["a change"], at: "2020-01-01T00:00:00.000Z" };

/** Open the shell at `path`; resolves with every URL the page asked the server for. */
async function open(path: string): Promise<string[]> {
  const asked: string[] = [];
  const f = stubFetchWithLog((u) => {
    asked.push(u);
    if (u.includes("/api/update/notices")) return ok({ justUpdated: NOTICE });
    if (u.includes("/api/state")) return ok({ views: [], outputs: [], appName: "Stage Utility", pcoConfigured: false });
    return ok({});
  });
  restoreFetch = f.restore;
  const rootRoute = createRootRoute({ component: Shell });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => null });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(TooltipProvider, null, React.createElement(RouterProvider, { router })),
    ),
  );
  await settle();
  await settle();
  return asked;
}

describe("the update announcement", () => {
  test("the operator's shell reads it and shows the release dialog", async () => {
    // The control: without it the tests below pass on a shell that never mounts the notices at all.
    const asked = await open("/patch/edit");
    await eventually(() => assert.ok(screen.queryByText(/Updated to v9\.9\.0/), "the release dialog never drew"));
    assert.ok(asked.some((u) => u.includes("/api/update/notices")));
  });

  for (const path of ["/history", "/stageplots/main-hall", "/servicecue", "/servicecue/weekend/audio"]) {
    test(`${path}, a link handed to a volunteer, neither reads nor shows it`, async () => {
      const asked = await open(path);
      assert.equal(asked.some((u) => u.includes("/api/update/notices")), false, `${path} fetched the release notice`);
      assert.equal(screen.queryByText(/Updated to v9\.9\.0/), null, `${path} drew the release dialog`);
    });
  }
});
