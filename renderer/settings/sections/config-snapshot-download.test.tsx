// Download config fetches the file rather than navigating to it.
//
// The export route refuses while a restore is landing (409) or a config file cannot
// be read (503). Navigated to, that refusal replaced the settings page with the
// route's raw JSON. Fetched, it is a toast with the server's reason, and a file
// that comes back is saved under the name the server gave it.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import type { UpdateStatus } from "@main/types/state";
import type { SectionHandlers } from "../types.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AdvancedSection } = await import("./advanced-section.js");
const { TooltipProvider, Toaster } = await import("../../components/ui/index.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  __resetReplayCacheForTests();
});

/** Answer every read the Data tab makes, and `exported` for the export route. */
function stubFetch(t: TestContext, exported: () => unknown) {
  const net = fakeNetwork(
    {
      "GET /api/config/export": exported,
      "GET /api/update/status": STATUS,
      "GET /api/backup/schedule": SCHEDULE,
      "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
      "GET /api/config/snapshots": [],
      "GET /api/service-timeline": [],
      "GET /api/history/milestones": [],
    },
    t,
  );
  return () => net.sent("GET /api/config/export").length;
}

const STATUS: UpdateStatus = {
  isGitRepo: false,
  branch: null,
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: null,
  currentDate: null,
  behind: 0,
  behindUserFacing: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  lastCheckedAt: null,
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
  canUpdate: false,
  selfRecovers: false,
};
const SCHEDULE = { enabled: false, intervalDays: 7, keep: 5, includeArchive: false, destination: "", lastRunAt: null, lastError: null };

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AdvancedSection, {
          tab: "data",
          stageState: { kioskDiscovery: true, serverIdentity: { id: "own" } } as unknown as StageState,
          updateStatus: null,
          handlers: {} as unknown as SectionHandlers,
        }),
        React.createElement(Toaster),
      ),
    ),
  );
}

/** Click Download config, with the anchor's click recorded. jsdom cannot spy on
 *  location.assign (it is unforgeable), so a navigation shows as no fetch of the route.
 *  `during` runs after the click, with the stubs still in place. */
async function clickDownload(during?: () => Promise<void>) {
  const saved: string[] = [];
  const revoked: string[] = [];
  const realClick = window.HTMLAnchorElement.prototype.click;
  const url = URL as unknown as { createObjectURL: unknown; revokeObjectURL: unknown };
  const realCreate = url.createObjectURL;
  const realRevoke = url.revokeObjectURL;
  window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    saved.push(this.download);
  };
  url.createObjectURL = () => "blob:config";
  url.revokeObjectURL = (u: string) => void revoked.push(u);
  try {
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Download config/ })));
    await settle();
    await during?.();
    return { saved, revoked };
  } finally {
    window.HTMLAnchorElement.prototype.click = realClick;
    url.createObjectURL = realCreate;
    url.revokeObjectURL = realRevoke;
  }
}

const attachment = (disposition?: string) => new Headers(disposition ? { "Content-Disposition": disposition } : {});

describe("Download config", () => {
  test("a refusal is a toast with the server's reason, and the page stays", async (t) => {
    const reason = "No backup is taken while a config restore is landing; take it once the server has restarted.";
    const exports = stubFetch(t, () => reply(409, { error: reason }));
    const { saved } = await clickDownload();
    assert.equal(exports(), 1, "the download did not fetch the route: a navigation replaces the page with its JSON");
    assert.deepEqual(saved, []);
    await eventually(() => assert.ok((document.body.textContent ?? "").includes(`Could not download the config: ${reason}`), "no toast said why"));
    assert.ok(screen.getByRole("button", { name: /Download config/ }), "the settings page is gone");
  });

  test("a file that comes back is saved under the name the server gave it", async (t) => {
    stubFetch(t, () => new Response("{}", { headers: attachment('attachment; filename="stage-utility-config-2026-12-16.json"') }));
    const { saved, revoked } = await clickDownload();
    await eventually(() => assert.deepEqual(saved, ["stage-utility-config-2026-12-16.json"]));
    assert.deepEqual(revoked, ["blob:config"], "the object URL was not revoked: every download would keep its file in memory");
  });

  test("the button is held, and says so, while the file is being fetched", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // The headers arrive at once; the file's body is still coming until released.
    const exports = stubFetch(t, () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await held;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      });
      return new Response(body, { headers: attachment() });
    });
    const { saved } = await clickDownload(async () => {
      const busy = await eventually(() => screen.getByRole("button", { name: /Downloading/ }));
      assert.equal((busy as HTMLButtonElement).disabled, true, "a second click could start a second download");
      fireEvent.click(busy);
      await settle();
      assert.equal(exports(), 1, "a click while it ran started another download");
      release();
      await eventually(() => assert.equal((screen.getByRole("button", { name: /Download config/ }) as HTMLButtonElement).disabled, false, "the button stayed held after the file came back"));
    });
    assert.deepEqual(saved, ["stage-utility-config.json"]);
  });

  test("the button is free again after a refusal", async (t) => {
    stubFetch(t, () => reply(503, { error: "unreadable" }));
    await clickDownload();
    await eventually(() => assert.equal((screen.getByRole("button", { name: /Download config/ }) as HTMLButtonElement).disabled, false));
  });
});
