// The Service type select of the "Service type is" condition, when the type a rule names is
// one Planning Center no longer lists.
//
// The generic fallback said "99 · not found" over "No longer offered by the target list ...
// The target may be off", which is about a device, and said "not found" while the list was
// still loading or could not be read. "(not in Planning Center)" is a claim: only a list
// that has been read makes it.
//
// NOT unit-tested here, and driven in a browser instead: how the select looks.

import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

import { AUTOMATION_CONDITIONS } from "@main/services/automation-conditions";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

import { eventually, installRenderDom, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const RULE = {
  id: "rule-1",
  name: "Dim the house",
  enabled: true,
  trigger: { id: "service.live", params: {} },
  conditions: [{ id: "service.type-is", params: { serviceTypeId: "99" } }],
  action: { id: "test.noop", params: {} },
  cooldownSec: 0,
  oncePerService: false,
  issues: [],
};

let serviceTypes: () => unknown;
let pcoConfigured: boolean;
beforeEach(() => {
  serviceTypes = () => [{ id: "11", name: "Weekend" }];
  pcoConfigured = true;
});

const net = fakeNetwork({
  "GET /api/automation/plan-items": { items: [] },
  "GET /api/automation/propresenter-instances": { items: [] },
  "GET /api/automation/propresenter-macros": { items: [] },
  "GET /api/automation/registry": {
    triggers: [{ id: "service.live", label: "Service goes live", channel: "pco:live", params: [] }],
    conditions: [AUTOMATION_CONDITIONS["service.type-is"]],
    actions: [{ id: "test.noop", label: "Do nothing", params: [] }],
  },
  "GET /api/automation/rules": { rules: [RULE], settings: { simulate: true, disarmed: false } },
  "PATCH /api/automation/rules/:id": (req) => ({ ...RULE, ...(req.body as object) }),
  "GET /api/cues/usage": {},
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/messaging": { version: 1, groups: [], quickMessages: [], quickReplies: [] },
  "GET /api/osc/targets": [],
  "GET /api/rosstalk/commands": [],
  "GET /api/rosstalk/targets": { targets: [] },
  "GET /api/service-types": () => serviceTypes(),
  "GET /api/state": () => ({ pcoConfigured, outputs: [] }),
});

const { render, fireEvent, screen, within, client, act } = await appProviders();
const { AutomationSection } = await import("./automation-section.js");
const { resetClientCaches } = await import("../../test-dom.js");

after(teardown);
beforeEach(() => resetClientCaches());

/** The rule's editor, open. */
async function open(): Promise<void> {
  const { container } = render(<AutomationSection tab="rules" />);
  await settle();
  fireEvent.click(within(container).getByText("Dim the house"));
  await settle();
}

const field = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Service type" });
/** The select's options, "value|label", the chosen one starred. */
const options = () => [...field().options].map((o) => `${o.selected ? "*" : ""}${o.value}|${o.textContent}`);
const says = (words: RegExp) => words.test(screen.getByRole("dialog").textContent ?? "");

test("a gone type reads as its id and (not in Planning Center), and another can be picked and saved", async () => {
  await open();
  await eventually(() => assert.deepEqual(options(), ["|Pick one…", "11|Weekend", "*99|99 (not in Planning Center)"]));
  assert.equal(says(/target/i), false, "a service type was described as a target");
  fireEvent.change(field(), { target: { value: "11" } });
  await settle();
  assert.deepEqual(options(), ["|Pick one…", "*11|Weekend"]);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await eventually(() => {
    const [saved] = net.sent("PATCH /api/automation/rules/:id");
    assert.deepEqual((saved?.body as typeof RULE | undefined)?.conditions, [{ id: "service.type-is", params: { serviceTypeId: "11" } }]);
  });
});

for (const [when, set] of [
  ["while the list is loading", () => void (serviceTypes = () => new Promise(() => {}))],
  ["after a failed read", () => void (serviceTypes = () => reply(502, { error: "Planning Center is down" }))],
  ["with Planning Center not set up", () => void (pcoConfigured = false)],
] as const) {
  test(`${when}, the saved type is only its id`, async () => {
    set();
    await open();
    assert.deepEqual(options(), ["|Pick one…", "*99|99"]);
    assert.equal(says(/not found|not in Planning Center/), false);
  });
}

test("after a failed read, the field says the types could not be loaded, and does not while they load or are not set up", async () => {
  serviceTypes = () => reply(502, { error: "Planning Center is down" });
  await open();
  await eventually(() => assert.equal(says(/Couldn.t load the service types\./), true, screen.getByRole("dialog").textContent ?? ""));
});

for (const [when, set] of [
  ["while the list is loading", () => void (serviceTypes = () => new Promise(() => {}))],
  ["with Planning Center not set up", () => void (pcoConfigured = false)],
] as const) {
  test(`${when}, the field does not say the types could not be loaded`, async () => {
    set();
    await open();
    await settle();
    assert.equal(says(/Couldn.t load the service types/), false);
  });
}

test("when the account changes, the saved type is only its id while the new list is read, and gone again only on a list that lacks it", async () => {
  await open();
  await eventually(() => assert.deepEqual(options(), ["|Pick one…", "11|Weekend", "*99|99 (not in Planning Center)"]));
  let land: (types: unknown) => void = () => {};
  serviceTypes = () => new Promise((resolve) => (land = resolve));
  await act(async () => void client().invalidateQueries({ queryKey: ["stage:listServiceTypes"] }));
  await settle();
  assert.deepEqual(options(), ["|Pick one…", "11|Weekend", "*99|99"], "a type was called gone on the last account's list");
  await act(async () => land([{ id: "12", name: "Youth" }]));
  await eventually(() => assert.deepEqual(options(), ["|Pick one…", "12|Youth", "*99|99 (not in Planning Center)"]));
});
