// A view whose stored layout holds an entry that is not a layout object (a
// hand-edited or restored views.json: `null`, or an object with no config) is
// drawn with the rest of its objects. The server keeps such an entry in the
// file (views-store.ts, keepUnreadableObjects) and sends it as it is; the page
// used to read `.hidden` and `.config` off it and replace the whole console
// with "Display error — please reload". use-stage-state.ts leaves it out.
//
// Run through the real console route against a stubbed /api/state, so what is
// asserted is what the page draws. NOT asserted: where the text sits or how
// large it is (jsdom lays nothing out); that was driven in a browser.
//
// Every id and name is invented.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installDom, resetClientCaches } from "../test-dom.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });

/** api.ts opens an SSE stream on first use; nothing here pushes on it. */
class FakeEventSource {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, screen } = await appProviders();
const React = (await import("react")).default;
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { ConsoleRoute } = await import("./console-route.js");

afterEach(resetClientCaches);
after(teardown);

const text = (id: string, words: string) => ({ id, x: 0, y: 0, w: 0.2, h: 0.2, z: 1, config: { type: "text", text: words }, style: {} });

const PAD = {
  id: "pad-console",
  name: "Booth pad",
  kind: "custom",
  surface: "console",
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    version: 1,
    canvas: { width: 1920, height: 1080, background: null },
    objects: [
      null,
      { id: "no-config", x: 0, y: 0, w: 0.1, h: 0.1, z: 2, config: null },
      text("top", "Walk in"),
      { ...text("group", ""), config: { type: "container" }, children: [null, text("inner", "Band ready")] },
    ],
  },
};

describe("a console whose stored layout holds an entry that is not a layout object", () => {
  test("draws the objects it can, and no display error", async (t) => {
    fakeNetwork(
      {
        "GET /api/state": { views: [PAD], outputs: [], appName: "Stage Utility", pcoConfigured: true },
        "GET /api/cues/manifest": { version: 1, switches: [], buttons: [] },
        "GET /api/layout-groups": [],
        // Planning Center is on, so the settings hook lists its service types, and the page
        // hydrates the live plan; neither is under test, so each is empty.
        "GET /api/service-types": [],
        "GET /api/pco/live": null,
        // What the settings hook reads on mount; none of it is under test, so each is empty.
        "GET /api/integrations/wireless/channels": [],
        "GET /api/layout-templates": [],
        "GET /api/presets": [],
        "GET /api/update/status": {
          isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
          latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
        },
      },
      t,
    );
    const rootRoute = createRootRoute();
    const route = createRoute({ getParentRoute: () => rootRoute, path: "/consoles/$viewId", component: ConsoleRoute });
    const router = createRouter({
      routeTree: rootRoute.addChildren([route]),
      history: createMemoryHistory({ initialEntries: [`/consoles/${PAD.id}`] }),
    });
    render(React.createElement(RouterProvider, { router }));
    await eventually(() => {
      assert.equal(screen.queryByText(/Display error/), null, "the console was replaced by a display error");
      assert.ok(screen.queryByText("Walk in"), "the readable top-level object was not drawn");
    });
    assert.ok(screen.queryByText("Band ready"), "the readable object inside the container was not drawn");
  });
});
