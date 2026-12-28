// advanced-section-writes.test.tsx — the "Answer devices looking for a
// server" switch, which used to be `void invoke("stage:setKioskDiscovery",
// …)` with no `.catch`. A rejected POST reached neither the screen nor /log,
// and the switch just silently did nothing (its `checked` comes from
// `stageState.kioskDiscovery`, a prop, so it snaps back with no explanation).
//
// Driven through the real component with the network stood in for and a real
// query client — two of AdvancedSection's always-mounted panels
// (AutoBackupPanel, ConfigSnapshotPanel) read through react-query. The switch
// and the box are looked for inside the page; a toast is looked for in the
// toast viewport.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import type { SectionHandlers } from "../types.js";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom();

const { render, within, fireEvent } = await appProviders();
const { AdvancedSection } = await import("./advanced-section.js");

after(teardown);
afterEach(() => {
  net.requests.length = 0;
});

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
/** The newest toast only, scoped to the Toast viewport (`.fixed.bottom-4.right-4`
 *  in toast.tsx) — AdvancedSection's own fields carry `.text-footnote` too, and a
 *  document-wide query picked one of those up instead of "NO TOAST". */
const lastToast = () => {
  const viewport = document.querySelector(".fixed.bottom-4.right-4");
  const all = viewport ? [...viewport.querySelectorAll(".text-footnote")] : [];
  return all.length ? text(all[all.length - 1]) : "NO TOAST";
};

const STATUS = {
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

/** Whether the switch's own write fails. The two reads are what the Network tab makes on its own,
 *  so only the kiosk-discovery write is under test. */
let kioskDiscoveryFails = false;
const net = fakeNetwork({
  "POST /api/kiosk-discovery": () => (kioskDiscoveryFails ? reply(500, { error: "boom" }) : { ...DEFAULT_STAGE_STATE, kioskDiscovery: true }),
  "GET /api/update/status": STATUS,
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
});
/** How many times the switch's own write reached the server. */
const kioskWrites = () => net.sent("POST /api/kiosk-discovery").length;

function mount() {
  return render(<AdvancedSection tab="network" stageState={{ kioskDiscovery: false } as unknown as StageState} updateStatus={null} handlers={{} as unknown as SectionHandlers} />);
}

test("a failed kiosk-discovery toggle toasts, rather than doing nothing silently", async () => {
  kioskDiscoveryFails = true;
  const { container } = mount();
  await settle();
  fireEvent.click(await eventually(() => within(container).getByRole("switch", { name: "Answer kiosk devices looking for a server" })));
  await settle();
  await eventually(() => assert.match(lastToast(), /Could not change this setting/i));
});

test("control: a successful toggle does not toast", async () => {
  kioskDiscoveryFails = false;
  const { container } = mount();
  await settle();
  fireEvent.click(await eventually(() => within(container).getByRole("switch", { name: "Answer kiosk devices looking for a server" })));
  await settle();
  // "No toast" is only worth reading once the write has gone out and been answered.
  await eventually(() => assert.ok(kioskWrites() > 0, "the switch sent no write"));
  await settle();
  assert.equal(lastToast(), "NO TOAST");
});

// The Public address box is a draft committed on blur. It used to be seeded once
// from stageState and never again, so a restore, another operator's save or the
// server's normalized form left it showing stale text, and the next blur sent
// that text back over the newer address.
test("the public address follows the stored address, and a blur without typing writes nothing", async () => {
  const sent: (string | null)[] = [];
  const handlers = { handleSetPublicUrl: (url: string | null) => void sent.push(url) } as unknown as SectionHandlers;
  const page = (publicUrl: string) => (
    <AdvancedSection tab="network" stageState={{ kioskDiscovery: false, publicUrl } as unknown as StageState} updateStatus={null} handlers={handlers} />
  );
  const ui = render(page("http://first.example"));
  const box = () => within(ui.container).getByRole("textbox", { name: "Public address (DNS)" }) as HTMLInputElement;
  await settle();
  ui.rerender(page("http://second.example"));
  await settle();
  assert.equal(box().value, "http://second.example", `the stored address changed and the box still shows ${box().value}`);
  fireEvent.focus(box());
  fireEvent.blur(box());
  assert.deepEqual(sent, [], `a blur with nothing typed sent ${JSON.stringify(sent)}`);
});
