// New server id on the Server id row: offered only while another server answers
// with this id, behind a confirm, and it really sends the request.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import type { SectionHandlers } from "../types.js";
import type { ServerIdentity } from "@main/types/kiosk";
import type { UpdateStatus } from "@main/types/state";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom();

const { render, screen, fireEvent, within } = await appProviders();
const React = await import("react");
const { AdvancedSection } = await import("./advanced-section.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");

const OWN = "3f2a9c1e-5b7d-4e21-9a0c-6d8e2f41b7a3";
const IDLE_STATUS: UpdateStatus = {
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

const net = fakeNetwork({
  "POST /api/server-id/new": DEFAULT_STAGE_STATE,
  "GET /api/update/status": IDLE_STATUS,
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
});
const newIdPosts = () => net.sent("POST /api/server-id/new").length;

after(teardown);
afterEach(() => {
  __resetReplayCacheForTests();
  net.requests.length = 0;
});

function mount(serverIdentity: ServerIdentity) {
  return render(
    React.createElement(AdvancedSection, {
      tab: "network",
      stageState: { kioskDiscovery: true, serverIdentity, timezone: "UTC" } as unknown as StageState,
      updateStatus: null,
      handlers: {} as unknown as SectionHandlers,
    }),
  );
}

const NAME = "New server id…";
/** The button as the page draws it, and not as a toast could. */
const offered = (page: ReturnType<typeof mount>) => within(page.container).queryByRole("button", { name: NAME });
/** Any button of that name on the screen: the check that it is not offered. */
const anywhere = () => screen.queryByRole("button", { name: NAME });

describe("New server id", () => {
  test("is not offered while no other server answers with this id", async () => {
    const page = mount({ id: OWN, check: { state: "ok", at: 1 }, duplicates: [] });
    await settle();
    await eventually(() => assert.ok(page.container.querySelector('[data-setting-id="server-id"]')));
    assert.equal(anywhere() === null, true);
  });

  test("WHILE ONE DOES: offered, confirmed, and sent", async () => {
    const page = mount({ id: OWN, check: { state: "ok", at: 1 }, duplicates: [{ address: "192.168.1.60", since: 1 }] });
    await settle();
    fireEvent.click(await eventually(() => {
      const b = offered(page);
      assert.ok(b, "no New server id button while another server has this id");
      return b;
    }));
    const dialog = await screen.findByRole("alertdialog");
    const said = (dialog.textContent ?? "").replace(/\s+/g, " ");
    assert.match(said, /Give this server a new id\?/);
    assert.match(said, /The server at 192\.168\.1\.60 keeps the current id/);
    fireEvent.click(within(dialog).getByRole("button", { name: "New id" }));
    await eventually(() => assert.equal(newIdPosts(), 1));
  });

  test("cancelled, sends nothing", async () => {
    const page = mount({ id: OWN, check: { state: "ok", at: 1 }, duplicates: [{ address: "192.168.1.60", since: 1 }] });
    await settle();
    fireEvent.click(await eventually(() => offered(page)!));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await settle();
    assert.equal(newIdPosts(), 0);
  });
});
