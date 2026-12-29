// history-milestones-reads.test.tsx — the Milestones panel, when its list
// cannot be read.
//
// The read used to toast once and then say "No milestones yet." for as long as
// the panel was open: a claim about the church's history, made because a
// request failed. It now says the list could not load, and a save — which the
// server answers with the whole list — settles it.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, screen, fireEvent, within } = await appProviders();
const { HistoryMilestonesPanel } = await import("./history-milestones-panel.js");
const { MAX_LABEL_LENGTH } = await import("@main/services/history-milestone-limits");

after(teardown);

const SAVED = [{ id: "m1", date: "2026-09-20", label: "Moved to two services", serviceTypeId: null }];

let listFails = false;
let typesFail = false;

function emptyList(fails: boolean) {
  if (fails) throw new TypeError("fetch failed");
  return [];
}

const net = fakeNetwork({
  "GET /api/history/milestones": () => emptyList(listFails),
  "GET /api/service-timeline": () => emptyList(typesFail),
  "POST /api/history/milestones": SAVED,
});

afterEach(() => {
  listFails = false;
  typesFail = false;
  net.requests.length = 0;
});

/** The panel of the latest mount: what it shows is looked for inside it, and what it must not show in the whole document. */
let page: HTMLElement;
/** The alerts the panel itself shows: `alerts()` reads the whole document, which is for "there is none". */
const panelAlerts = (): string => [...page.querySelectorAll('[role="alert"]')].map((n) => n.textContent ?? "").join(" | ");

async function mount(): Promise<void> {
  page = render(<HistoryMilestonesPanel />).container;
  await settle();
  await settle();
}

test("a failed list read says so, never 'No milestones yet', and reaches the log", async () => {
  listFails = true;
  await mount();
  assert.match(panelAlerts(), /Couldn't load the milestones/i);
  assert.equal(!!screen.queryByText(/No milestones yet/i), false, "a failed read is not an empty history");
  assert.ok(
    net.logs.some((l) => l.tag === "history" && /could not read the milestones/.test(l.message)),
    `expected a [history] line — got ${JSON.stringify(net.logs)}`,
  );
});

test("a save after a failed read shows the list it answered with, and stops alerting", async () => {
  listFails = true;
  await mount();
  fireEvent.change(within(page).getByLabelText("Milestone date"), { target: { value: "2026-09-20" } });
  fireEvent.change(within(page).getByLabelText("Milestone label"), { target: { value: "Moved to two services" } });
  fireEvent.click(within(page).getByRole("button", { name: /Add/ }));
  await settle();
  await settle();
  assert.equal(!!within(page).queryByText("Moved to two services"), true);
  assert.equal(alerts(), "", "the list is known now");
});

test("service type names that cannot be read are said to be missing, and reach the log", async () => {
  typesFail = true;
  await mount();
  assert.match(panelAlerts(), /Couldn't load the service type names/i);
  assert.ok(
    net.logs.some((l) => l.tag === "history" && /service types for the milestones/.test(l.message)),
    `expected a [history] line — got ${JSON.stringify(net.logs)}`,
  );
});

test("control: an empty list says there are none yet, with no alert", async () => {
  await mount();
  assert.equal(!!within(page).queryByText(/No milestones yet/i), true);
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});

test("two Enters in one tick save one milestone", async () => {
  await mount();
  fireEvent.change(within(page).getByLabelText("Milestone date"), { target: { value: "2026-09-20" } });
  const input = within(page).getByLabelText("Milestone label");
  fireEvent.change(input, { target: { value: "Moved to two services" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter" });
  await settle();
  await settle();
  assert.equal(net.sent("POST /api/history/milestones").length, 1, "a second Enter while the save was in flight posted again");
});

test("the label field carries the server's length cap", async () => {
  await mount();
  assert.equal(
    (within(page).getByLabelText("Milestone label") as HTMLInputElement).maxLength,
    MAX_LABEL_LENGTH,
  );
});
