// advanced-tab-routes.test.tsx — Settings > Advanced, from the URL to the tab.
//
// Mounts the real Advanced routes, through the real stage-settings hook and
// api.ts, against the network stood in for, inside a real router.
//
// Bare /settings/advanced replaces itself with the General tab's URL, a tab click
// is a navigation, a URL for a tab that does not exist shows General, and the
// search query outlives a move between tabs because the page is not remounted by
// the move.
//
// NOT covered here, driven in a browser instead: the rail's highlight (resolvePage
// is asserted in active-page.test.tsx; the paint is not) and the two-column grid.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import type { UpdateStatus } from "@main/types/state";
import { DEFAULT_VIDEO_PORTS, type FfmpegStatus, type VideoState } from "@main/types/video";
import { eventually, installRenderDom, settle } from "../test-dom.js";

const teardown = installRenderDom();

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, screen, fireEvent, act } = await appProviders();
const React = (await import("react")).default;
const { RouterProvider, createRootRoute, createRoute, createRouter, createMemoryHistory, Outlet } = await import("@tanstack/react-router");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");
const { AdvancedRoute, AdvancedTabRoute } = await import("./settings-routes.js");
const { ALL_DESTINATIONS, NESTED_ROUTES } = await import("./destinations.js");

after(teardown);

const IDLE_STATUS: UpdateStatus = {
  isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
  latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null, error: null,
};
const VIDEO: VideoState = { rev: 1, relay: { state: "off" }, kinds: ["embed", "external"], ports: DEFAULT_VIDEO_PORTS, binaryPresent: true, archivePresent: true, feeds: [], screens: [] };
const FFMPEG: FfmpegStatus = { ok: true, version: "6.0", source: "automatic" };

fakeNetwork({
  "GET /api/state": () => DEFAULT_STAGE_STATE,
  // What the settings hook reads on mount, and what the tabs read as they draw. Only
  // which tab is selected is under test, so each is an idle server's.
  "GET /api/integrations/wireless/channels": [],
  "GET /api/layout-templates": [],
  "GET /api/presets": [],
  "GET /api/update/status": IDLE_STATUS,
  "GET /api/backup/schedule": { enabled: false, intervalDays: 7, keep: 5, includeArchive: false, destination: "" },
  "GET /api/config/snapshots": [],
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
  "GET /api/video/state": VIDEO,
  "GET /api/video/ffmpeg": { path: "", status: FFMPEG },
});
afterEach(__resetReplayCacheForTests);

async function mountAt(path: string) {
  const root = createRootRoute({ component: () => React.createElement(Outlet) });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/settings/advanced", component: AdvancedRoute }),
      createRoute({ getParentRoute: () => root, path: "/settings/advanced/$tab", component: AdvancedTabRoute }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(React.createElement(RouterProvider, { router }));
  await act(async () => {
    await settle();
    await settle();
  });
  return router;
}

const selectedTab = () => (screen.getByRole("tab", { selected: true }).textContent ?? "").trim();
const here = (router: { state: { location: { pathname: string } } }) => router.state.location.pathname;

describe("Advanced's URLs", () => {
  test("the app registers the tab route, nested and untitled, beside the destination", () => {
    assert.ok(ALL_DESTINATIONS.some((d) => d.path === "/settings/advanced"));
    assert.ok(NESTED_ROUTES.some((r) => r.path === "/settings/advanced/$tab" && r.label === undefined));
  });

  test("bare /settings/advanced lands on the General tab's own URL", async () => {
    const router = await mountAt("/settings/advanced");
    await eventually(() => assert.equal(here(router), "/settings/advanced/general"));
    await eventually(() => assert.equal(selectedTab(), "General"));
  });

  test("each tab's URL opens that tab", async () => {
    const router = await mountAt("/settings/advanced/schedule");
    await eventually(() => assert.equal(selectedTab(), "Schedule"));
    assert.equal(here(router), "/settings/advanced/schedule");
  });

  test("a segment that is not a tab shows General", async () => {
    await mountAt("/settings/advanced/nonsense");
    await eventually(() => assert.equal(selectedTab(), "General"));
  });

  test("picking a tab navigates to its URL", async () => {
    const router = await mountAt("/settings/advanced/general");
    await eventually(() => assert.equal(selectedTab(), "General"));
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Video relay" }));
      await settle();
    });
    assert.equal(here(router), "/settings/advanced/video");
    await eventually(() => assert.equal(selectedTab(), "Video relay"));
  });

  test("the query outlives a move between tabs: the page is not remounted", async () => {
    const router = await mountAt("/settings/advanced/search");
    const box = await eventually(() => screen.getByRole("searchbox") as HTMLInputElement);
    fireEvent.change(box, { target: { value: "snapshot" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Network" }));
      await settle();
    });
    assert.equal(here(router), "/settings/advanced/network");
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Search" }));
      await settle();
    });
    await eventually(() => assert.equal((screen.getByRole("searchbox") as HTMLInputElement).value, "snapshot"));
  });
});
