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
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });

class FakeEventSource {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, screen } = await appProviders();
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { Shell } = await import("./shell.js");

afterEach(resetClientCaches);
after(() => unmountAndTeardown(cleanup, teardown));

const NOTICE = { version: "v9.9.0", fromVersion: "9.8.1", notes: [], lines: ["a change"], at: "2020-01-01T00:00:00.000Z" };

const IDLE_STATUS: UpdateStatus = {
  isGitRepo: false,
  branch: null,
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: null,
  currentDate: null,
  behind: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  lastCheckedAt: null,
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
};

// The shell's rail and bar read what they show as the page mounts; none of it is what this file is about.
const net = fakeNetwork({
  ...idleReads("GET /api/integrations", "GET /api/obs/status", "GET /api/pco/live", "GET /api/reaper/status", "GET /api/resi/status", "GET /api/scores/status", "GET /api/youtube/status"),
  "GET /api/devices": { scanning: false, bound: [], seen: [], health: [], updates: [], updatesListeningFor: 0, matches: {} },
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
  "GET /api/state": { ...DEFAULT_STAGE_STATE, appName: "Stage Utility" },
  "GET /api/update/notices": { justUpdated: NOTICE },
  "GET /api/update/status": IDLE_STATUS,
});

/** Open the shell at `path`. */
async function open(path: string): Promise<void> {
  net.requests.length = 0;
  const rootRoute = createRootRoute({ component: Shell });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => null });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />);
  await settle();
  await settle();
}

describe("the update announcement", () => {
  test("the operator's shell reads it and shows the release dialog", async () => {
    // The control: without it the tests below pass on a shell that never mounts the notices at all.
    await open("/patch/edit");
    await eventually(() => assert.ok(screen.queryByText(/Updated to v9\.9\.0/), "the release dialog never drew"));
    assert.equal(net.sent("GET /api/update/notices").length > 0, true);
  });

  for (const path of ["/history", "/stageplots/main-hall", "/servicecue", "/servicecue/weekend/audio"]) {
    test(`${path}, a link handed to a volunteer, neither reads nor shows it`, async () => {
      await open(path);
      assert.equal(net.sent("GET /api/update/notices").length, 0, `${path} fetched the release notice`);
      assert.equal(screen.queryByText(/Updated to v9\.9\.0/), null, `${path} drew the release dialog`);
    });
  }
});
