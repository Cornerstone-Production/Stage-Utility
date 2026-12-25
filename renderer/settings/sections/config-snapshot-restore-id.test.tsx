// The restore dialog asks about the server id, and sends the answer.
//
// A config carries the id of the server it was saved on; screens bind to it.
// Restoring it onto a second box that keeps running must not take that id, so the
// dialog asks, unticked, whenever the config's id is not this server's. The
// answer only matters if it reaches the server: these drive the real panel, read
// the request body it sent, and check the dialog stays as it was when there is
// nothing to ask.
//
// Nothing below passes a DOM node to assert: every query is coerced first (see
// advanced-section-writes.test.tsx for why).

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import type { UpdateStatus } from "@main/types/state";
import type { SectionHandlers } from "../types.js";
import type { ClearedCredential } from "../../../main/services/restore-credentials.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, within } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AdvancedSection } = await import("./advanced-section.js");
const { TooltipProvider, Toaster } = await import("../../components/ui/index.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { __resetToastsForTests, toast } = await import("../../components/ui/toast.js");

const OWN = "3f2a9c1e-5b7d-4e21-9a0c-6d8e2f41b7a3";
const OTHER = "7c1e04ab-92f3-4d6a-b1e8-0f5c3a9d2e64";

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  __resetReplayCacheForTests();
});

/** Every restore request the panel sent: the path and its JSON body. */
let restores: () => { url: string; body: Record<string, unknown> }[] = () => [];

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

function stubFetch(t: TestContext, snapshotServerId: string | null, opts: { bound?: number; snapshotCarriesBindings?: boolean; locked?: boolean; leftOut?: string[]; kept?: string[]; credentialsCleared?: ClearedCredential[] } = {}) {
  const restore = (req: FakeRequest) => {
    // The server's update lock: a service under way refuses a restore without override.
    if (opts.locked && (req.body as Record<string, unknown>).override !== true) return reply(409, { error: "locked", locked: true, reasons: ["A PCO service is live"] });
    return { ok: true, applied: [], restarting: true, ...(opts.leftOut ? { leftOut: opts.leftOut } : {}), ...(opts.kept ? { kept: opts.kept } : {}), ...(opts.credentialsCleared ? { credentialsCleared: opts.credentialsCleared } : {}) };
  };
  const net = fakeNetwork(
    {
      "POST /api/config/import": restore,
      "POST /api/config/snapshots/:id/recall": restore,
      "GET /api/config/snapshots": [
        {
          id: "snap-1", name: "Sunday AM", createdAt: "2026-11-08T07:42:00.000Z", appVersion: "1.28.2", fileCount: 31,
          serverId: snapshotServerId, carriesScreens: true, carriesBindings: opts.snapshotCarriesBindings ?? true,
        },
      ],
      // How many screens are set up here.
      "GET /api/devices": { scanning: false, bound: Array.from({ length: opts.bound ?? 0 }, (_, i) => ({ id: `pi-${i}` })), seen: [] },
      "GET /api/update/status": STATUS,
      "GET /api/backup/schedule": SCHEDULE,
      "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
      "GET /api/service-timeline": [],
      "GET /api/history/milestones": [],
    },
    t,
  );
  restores = () => net.requests.filter((r) => r.route === "POST /api/config/import" || r.route === "POST /api/config/snapshots/:id/recall").map((r) => ({ url: r.url, body: r.body as Record<string, unknown> }));
}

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
          stageState: { kioskDiscovery: true, serverIdentity: { id: OWN } } as unknown as StageState,
          updateStatus: null,
          handlers: {} as unknown as SectionHandlers,
        }),
        React.createElement(ConfirmHost),
        React.createElement(Toaster),
      ),
    ),
  );
}

/** Pick a config file in the hidden input, as Upload & restore does. */
async function upload(serverId: string | null, opts: { bindings?: boolean } = {}) {
  const settings = serverId ? { appName: "There", serverId } : { appName: "There" };
  const files: Record<string, unknown> = { "settings.json": settings };
  if (opts.bindings) files["kiosk-devices.json"] = [{ id: "pi-theirs", token: "", outputId: "display-2", macs: [] }];
  const json = JSON.stringify({ kind: "stage-utility-config", version: 1, files });
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([json], "stage-utility-config-2026-11-08.json", { type: "application/json" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
  return screen.findByRole("alertdialog");
}

const hasCheckbox = (dialog: HTMLElement) => within(dialog).queryAllByRole("checkbox").length > 0;
const dialogText = (dialog: HTMLElement) => (dialog.textContent ?? "").replace(/\s+/g, " ");

describe("Upload & restore", () => {
  test("a config from another server asks, unticked, and sends replacesOriginal: false", async (t) => {
    stubFetch(t, null);
    mount();
    await settle();
    const dialog = await upload(OTHER);
    assert.equal(hasCheckbox(dialog), true, "no question was asked about another server's id");
    assert.match(dialogText(dialog), /This config was saved on another server\./);
    assert.match(dialogText(dialog), /Use the config's server id/);
    assert.equal(within(dialog).getByRole("checkbox").getAttribute("aria-checked"), "false");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await eventually(() => assert.equal(restores().length, 1));
    assert.equal(restores()[0].body.replacesOriginal, false);
  });

  test("ticked, it says so on the button and sends replacesOriginal: true", async (t) => {
    stubFetch(t, null);
    mount();
    await settle();
    const dialog = await upload(OTHER);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await settle();
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore as replacement" }));
    await eventually(() => assert.equal(restores().length, 1));
    assert.equal(restores()[0].body.replacesOriginal, true);
  });

  test("this server's own config asks nothing", async (t) => {
    stubFetch(t, null);
    mount();
    await settle();
    const dialog = await upload(OWN);
    assert.equal(hasCheckbox(dialog), false);
    assert.doesNotMatch(dialogText(dialog), /another server/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await eventually(() => assert.equal(restores().length, 1));
    assert.notEqual(restores()[0].body.replacesOriginal, true);
  });

  test("a config with no server id asks nothing", async (t) => {
    stubFetch(t, null);
    mount();
    await settle();
    const dialog = await upload(null);
    assert.equal(hasCheckbox(dialog), false);
  });
});

describe("what a restore left out", () => {
  const LEFT = `Left out view "Odd kind": this version does not know its kind. It is still in the backup file.`;
  const shown = () => (document.body.textContent ?? "").includes(LEFT);
  // Shown on a toast that stays until dismissed: the server restarts under it.
  // Spied and passed through, so it is drawn as well.
  const realError = toast.error;
  let sticky: boolean | undefined;
  // The toast store outlives a mount: an earlier test's toast must not answer for this one.
  beforeEach(() => {
    __resetToastsForTests();
    sticky = undefined;
    toast.error = (message, opts) => {
      if (message === LEFT) sticky = opts?.sticky;
      realError(message, opts);
    };
  });
  afterEach(() => {
    toast.error = realError;
  });

  test("Upload & restore shows the reply's left-out view", async (t) => {
    stubFetch(t, null, { leftOut: [LEFT] });
    mount();
    await settle();
    const dialog = await upload(OWN);
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await eventually(() => assert.equal(shown(), true, "the left-out view is not on screen"));
    assert.equal(sticky, true, "the left-out view is on a toast that runs out");
  });

  test("Recall shows it too", async (t) => {
    stubFetch(t, OWN, { leftOut: [LEFT] });
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Recall" }));
    await eventually(() => assert.equal(shown(), true, "the left-out view is not on screen"));
    assert.equal(sticky, true, "the left-out view is on a toast that runs out");
  });
});

describe("what a restore kept as it is", () => {
  // Not left out: restored as it was in the backup, and read by nothing until it
  // is fixed. A notice that stays until it is read, apart from the red left-out list.
  const LEFT = `Left out view "Odd kind": this version does not know its kind. It is still in the backup file.`;
  const KEPT = `osc-targets.json: kept as it is, and read by nothing until it is fixed or removed: entry 2 (id "o2", "Lectern"): no config.`;
  const realError = toast.error;
  const realInfo = toast.info;
  let errors: { message: string; sticky?: boolean }[] = [];
  let infos: { message: string; sticky?: boolean }[] = [];
  beforeEach(() => {
    __resetToastsForTests();
    errors = [];
    infos = [];
    toast.error = (message, opts) => {
      errors.push({ message: String(message), sticky: opts?.sticky });
      realError(message, opts);
    };
    toast.info = (message, opts) => {
      infos.push({ message: String(message), sticky: opts?.sticky });
      realInfo(message, opts);
    };
  });
  afterEach(() => {
    toast.error = realError;
    toast.info = realInfo;
  });

  test("a reply with one of each shows the kept entry on a sticky notice and the left-out view on a red toast", async (t) => {
    stubFetch(t, null, { leftOut: [LEFT], kept: [KEPT] });
    mount();
    await settle();
    const dialog = await upload(OWN);
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await eventually(() => assert.ok((document.body.textContent ?? "").includes(KEPT), "the kept entry is not on screen"));
    assert.deepEqual(infos, [{ message: KEPT, sticky: true }]);
    assert.deepEqual(errors, [{ message: LEFT, sticky: true }]);
  });
});

describe("the credentials a restore cleared", () => {
  // Names only, from the reply: a backup carries no secrets, so one whose address
  // the restore changed was cleared, and the operator has to type it again. On a
  // toast of its own that stays until dismissed, as the left-out views are.
  const realError = toast.error;
  let said: { message: string; sticky?: boolean }[] = [];
  beforeEach(() => {
    __resetToastsForTests();
    said = [];
    toast.error = (message, opts) => {
      said.push({ message: String(message), sticky: opts?.sticky });
      realError(message, opts);
    };
  });
  afterEach(() => {
    toast.error = realError;
  });
  const onScreen = (text: string) => (document.body.textContent ?? "").includes(text);

  const moved = (...names: string[]) => names.map((name) => ({ name, reason: "moved" as const }));
  const unreadable = (...names: string[]) => names.map((name) => ({ name, reason: "unreadable" as const }));
  const certificate = (...names: string[]) => names.map((name) => ({ name, reason: "certificate" as const }));
  const cases: [string, ClearedCredential[], string][] = [
    ["one moved", moved("OBS"), "Enter the password or key for OBS again. The restore cleared it so it could not be sent to a different address."],
    [
      "three moved",
      moved("OBS", "ProPresenter", 'Shure connection "Stage"'),
      'Enter the passwords or keys for OBS, ProPresenter and Shure connection "Stage" again. The restore cleared them so they could not be sent to a different address.',
    ],
    [
      "seven moved",
      moved("A", "B", "C", "D", "E", "F", "G"),
      "Enter the passwords or keys for A, B, C, D, E and 2 more again. The restore cleared them so they could not be sent to a different address.",
    ],
    ["one unreadable", unreadable("OBS Studio"), "The saved settings for OBS Studio could not be read, so its password or key was cleared; enter it again."],
    [
      "two unreadable",
      unreadable("OBS Studio", "ProdCom"),
      "The saved settings for OBS Studio and ProdCom could not be read, so their passwords or keys were cleared; enter them again.",
    ],
    [
      "one certificate",
      certificate('Sennheiser Spectera connection "Base"'),
      'The certificate for Sennheiser Spectera connection "Base" changed, so its password was cleared; enter it again.',
    ],
    [
      "all three, each naming only its own",
      [...unreadable("OBS Studio"), ...moved('video feed "Lobby"', 'video feed "Stage"'), ...certificate('Sennheiser Spectera connection "Base"')],
      'Enter the passwords or keys for video feed "Lobby" and video feed "Stage" again. The restore cleared them so they could not be sent to a different address. ' +
        "The saved settings for OBS Studio could not be read, so its password or key was cleared; enter it again. " +
        'The certificate for Sennheiser Spectera connection "Base" changed, so its password was cleared; enter it again.',
    ],
  ];
  for (const [what, cleared, text] of cases) {
    test(`Upload & restore says why on a toast that stays: ${what}`, async (t) => {
      stubFetch(t, null, { credentialsCleared: cleared });
      mount();
      await settle();
      const dialog = await upload(OWN);
      fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
      await eventually(() => assert.equal(onScreen(text), true, `not on screen: ${text}\n${said.map((s) => s.message).join("\n")}`));
      assert.deepEqual(said.filter((s) => s.message === text), [{ message: text, sticky: true }], "said once, on a toast that runs out");
    });
  }

  test("Recall names them too", async (t) => {
    stubFetch(t, OWN, { credentialsCleared: moved("OBS") });
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Recall" }));
    await eventually(() => assert.equal(onScreen(cases[0][2]), true, "the cleared credential is not on screen"));
    assert.equal(said.find((s) => s.message === cases[0][2])?.sticky, true);
  });

  test("a restore that cleared none says nothing about credentials", async (t) => {
    stubFetch(t, null);
    mount();
    await settle();
    const dialog = await upload(OWN);
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await eventually(() => assert.equal(onScreen("Restored."), true));
    assert.equal(onScreen("Enter the password"), false);
  });
});

describe("Recall", () => {
  test("a snapshot saved under another server's id asks, and sends the answer", async (t) => {
    stubFetch(t, OTHER);
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    const dialog = await screen.findByRole("alertdialog");
    assert.equal(hasCheckbox(dialog), true);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await settle();
    fireEvent.click(within(dialog).getByRole("button", { name: "Recall as replacement" }));
    await eventually(() => assert.equal(restores().length, 1));
    assert.match(restores()[0].url, /\/api\/config\/snapshots\/snap-1\/recall$/);
    assert.equal(restores()[0].body.replacesOriginal, true);
  });

  test("a snapshot saved on this server asks nothing", async (t) => {
    stubFetch(t, OWN);
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    const dialog = await screen.findByRole("alertdialog");
    assert.equal(hasCheckbox(dialog), false);
    assert.equal(dialogText(dialog).includes("Recall \"Sunday AM\"?"), true);
  });
});

describe("the release line: said exactly when this server's screens will be released", () => {
  const LINE = /Screens set up on this server will be released and need setting up again\./;

  test("ANOTHER SERVER'S CONFIG, UNTICKED, releases: said; ticked, its bindings replace these: not said", async (t) => {
    stubFetch(t, null, { bound: 1 });
    mount();
    await settle();
    const dialog = await upload(OTHER, { bindings: true });
    await eventually(() => assert.match(dialogText(dialog), LINE));
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await settle();
    assert.doesNotMatch(dialogText(dialog), LINE);
  });

  test("ticked, from a server that set up no screens: still released, still said", async (t) => {
    stubFetch(t, null, { bound: 1 });
    mount();
    await settle();
    const dialog = await upload(OTHER);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await settle();
    assert.match(dialogText(dialog), LINE);
  });

  test("A CONFIG WITH NO SERVER ID asks nothing, but says the release", async (t) => {
    stubFetch(t, null, { bound: 2 });
    mount();
    await settle();
    const dialog = await upload(null);
    assert.equal(hasCheckbox(dialog), false);
    assert.match(dialogText(dialog), LINE);
  });

  test("no screens set up here: nothing to release, nothing said", async (t) => {
    stubFetch(t, null, { bound: 0 });
    mount();
    await settle();
    const dialog = await upload(null);
    assert.doesNotMatch(dialogText(dialog), LINE);
  });

  test("this server's own config: nothing released, nothing said", async (t) => {
    stubFetch(t, null, { bound: 2 });
    mount();
    await settle();
    const dialog = await upload(OWN);
    assert.doesNotMatch(dialogText(dialog), LINE);
  });

  test("recall of another server's snapshot with no bindings, ticked: said", async (t) => {
    stubFetch(t, OTHER, { bound: 1, snapshotCarriesBindings: false });
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await settle();
    assert.match(dialogText(dialog), LINE);
  });
});

// A restore restarts the server, so the server refuses one while a service is under
// way (409 locked). The panel asks the same override question Restart asks, and sends
// override only once it is confirmed.
describe("a restore during a service", () => {
  async function refused(t: TestContext, confirm: boolean) {
    stubFetch(t, OWN, { locked: true });
    mount();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Recall/ })));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Recall" }));
    const ask = await eventually(() => {
      const d = screen.getByRole("alertdialog");
      assert.match(dialogText(d), /Service in progress/);
      assert.match(dialogText(d), /A PCO service is live/);
      return d;
    });
    fireEvent.click(within(ask).getByRole("button", { name: confirm ? "Override & restore anyway" : "Cancel" }));
    await settle();
  }

  test("asks after the 409, and confirmed, sends the restore again with override: true", async (t) => {
    await refused(t, true);
    await eventually(() => assert.equal(restores().length, 2));
    assert.equal(restores()[0].body.override, false);
    assert.equal(restores()[1].body.override, true);
  });

  test("declined, sends nothing more", async (t) => {
    await refused(t, false);
    await settle();
    assert.equal(restores().length, 1);
  });
});
