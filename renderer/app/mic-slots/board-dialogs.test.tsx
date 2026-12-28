// The Copy from dialog's plan list, rendered over a stubbed server: each plan is
// named by its date, and that date is the server's, as the switcher's is.
//
// The copy itself, and every other source, is driven through the page in
// mic-slots-page.test.tsx.

import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

import { installRenderDom, resetClientCaches, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const PLAN = { serviceTypeId: "st-sun", serviceTypeName: "Sunday", planId: "p1", title: "Sunday", sortDate: "2026-09-13T14:00:00Z", dates: "September 13, 2026", isCurrent: true };

/** What GET /api/state answers: the app's zone and the server clock's. */
let stageState: { timezone: string | null; hostTimezone: string } = { timezone: null, hostTimezone: "UTC" };

fakeNetwork({
  "GET /api/plans/upcoming?days": { plans: [PLAN], cacheAgeMs: 0 },
  "GET /api/state": () => stageState,
});

const { render, act, fireEvent, screen } = await appProviders();
const { CopyFromDialog } = await import("./board-dialogs.js");
const { planLabel } = await import("../../settings/sections/plan-date-label.js");
const { serverZoneApartFromBrowser } = await import("../../test-fixtures/zones.js");

function mount() {
  return render(<CopyFromDialog title="Copy every board" description="From where" boards={[]} onClose={() => {}} onCopy={async () => true} />);
}

/** Every label the dialog's source list offers, as strings. */
function offered(): string[] {
  const select = screen.getAllByLabelText("Copy from").find((el) => el.tagName === "SELECT") as HTMLSelectElement | undefined;
  return select ? [...select.options].map((o) => o.textContent ?? "") : [];
}

beforeEach(() => resetClientCaches());
after(teardown);

test("with no app time zone set, a plan is named by its date on the server's clock", async () => {
  const host = serverZoneApartFromBrowser(PLAN.sortDate);
  stageState = { timezone: null, hostTimezone: host };
  mount();
  await settle();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "A plan" }));
  });
  await settle();
  const want = `${planLabel(PLAN.sortDate, null, host)} · Sunday`;
  assert.ok(offered().includes(want), `want "${want}" among ${JSON.stringify(offered())}`);
});
