// The armed half of the panel is what the operator actually touches — and it
// was untested. Reverting the `!state.armed` term on the Pause/Resume button's
// render gate left the whole suite green: nothing rendered would have told a
// reviewer the panel regressed to offering "Resume" on a segment that never
// started. (The OTHER `!state.armed` term, on the `paused` computation itself,
// is unreachable while armed — the gate hides the whole block that reads
// `paused` — so reverting it alone changes nothing this test or anything else
// can observe. Both terms stay, for the invariant they each document, but only
// the gate is what this test actually proves.)
//
// Driven through the real component with a route answering
// `GET /api/baptism` with an armed session — not a unit test of the boolean
// expressions in isolation, because the bug this guards is what the operator
// SEES, not what a helper returns.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { eventually, installRenderDom, readLedger, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { baptismState } from "../test-fixtures/baptism-state.js";

import { fakeNetwork, ok } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, within } = await appProviders();
const { BaptismOperator } = await import("./baptism-operator.js");

after(teardown);

const ARMED_STATE: BaptismState = baptismState({
  phase: "baptism",
  personNumber: 2,
  armed: true,
  sessionStartedAt: "2026-09-20T15:00:00.000Z",
  people: [
    { testimonyMs: 45_000, baptizeMs: 0 },
    { testimonyMs: 38_000, baptizeMs: 0 },
  ],
  serviceTitle: "9am",
  serviceTypeId: "svc-1",
  planId: "plan-1",
});

/** A read still on its way when the test ends lands after the DOM is gone. */
const reads = readLedger();

const counted = (url: string, body: unknown) => {
  reads.begin(url);
  return reads.answer(ok(body));
};

let state = ARMED_STATE;
fakeNetwork({
  "GET /api/baptism": (req) => counted(req.url, state),
  "GET /api/pco/plan-items": (req) => counted(req.url, { planId: null, items: [], noteCategories: [] }),
  "GET /api/state": (req) => counted(req.url, { baptismAutoStart: null }),
  "GET /api/service-timeline/current": (req) => counted(req.url, null),
  "GET /api/baptism/sessions": (req) => counted(req.url, []),
});

/** The page's own element: what the panel says is in it, and a toast is not. */
async function mount(answer: BaptismState = ARMED_STATE): Promise<HTMLElement> {
  state = answer;
  reads.reset();
  const { container } = render(<BaptismOperator />);
  await settle();
  // Wait for the panel to load before checking what it shows.
  await eventually(() => assert.ok(!(document.body.textContent ?? "").includes("Loading…"), "the panel never left Loading…"));
  // Wait until the panel has read every response before ending the test.
  await eventually(reads.landed);
  return container;
}

test("armed offers the arming press, not Resume", async () => {
  const page = await mount();

  // The primary button is the arming press, not one of the ordinary phase
  // actions a running or paused segment would offer.
  assert.equal(!!within(page).queryByText("First person in"), true, "expected the arming press as the primary action");

  // Nothing here may read as a paused clock. There is nothing banked to resume —
  // offering "Resume" is the regression this test exists to catch.
  assert.equal(!!within(page).queryByText("Resume"), false, "armed must not offer Resume — nothing has been paused");
  assert.equal(!!within(page).queryByText("Pause"), false, "armed must not offer Pause either — no clock is running to stop");
});

test("once the first press starts a real clock, Pause is offered again", async () => {
  const page = await mount({
    ...ARMED_STATE,
    armed: false,
    segmentStartedAt: "2026-09-20T15:10:00.000Z",
  });

  assert.equal(!!within(page).queryByText("First person in"), false, "the arming press must not linger once armed clears");
  assert.equal(!!within(page).queryByText("Pause"), true, "a running clock must offer Pause");
});

// The BEHAVIOR (frozen clock, no Pause) was already right — this is the panel
// finally SAYING it is armed, which is the whole point: without it, an armed
// baptism (clock at 0:00, "First person in") is indistinguishable from a
// baptism that just started and hasn't ticked yet.
test("armed readout says armed and tells the operator what it's waiting for", async () => {
  const page = await mount();

  assert.equal(!!within(page).queryByText(/armed/i), true, "expected the readout heading to say the phase is armed");
  assert.equal(
    !!within(page).queryByText("waiting for the first person to step in"),
    true,
    "expected the sub-line to say what the frozen clock is waiting for",
  );
});

test("a non-armed baptism phase shows neither the armed readout nor its sub-line", async () => {
  const page = await mount({
    ...ARMED_STATE,
    armed: false,
    segmentStartedAt: "2026-09-20T15:10:00.000Z",
  });

  assert.equal(!!within(page).queryByText(/armed/i), false, "a running baptism must not say armed");
  assert.equal(
    !!within(page).queryByText("waiting for the first person to step in"),
    false,
    "a running baptism has nothing to wait for",
  );
});

test("grouped baptism phase, once armed clears, reads Next person in / Last person out", async () => {
  // Second (last) of two people, not armed, clock running: the press that
  // ends this segment also finishes the session.
  const page = await mount({
    ...ARMED_STATE,
    armed: false,
    baptismIndex: 1,
    segmentStartedAt: "2026-09-20T15:10:00.000Z",
  });

  assert.equal(!!within(page).queryByText("Last person out"), true, "expected the final person's press to read Last person out");
  assert.equal(!!within(page).queryByText("Next person in"), false, "must not also show the non-final label");
});

test("grouped baptism phase, mid-list, reads Next person in — not the old 'Next baptism'/'Baptize' wording", async () => {
  const page = await mount({
    ...ARMED_STATE,
    armed: false,
    baptismIndex: 0,
    people: [
      { testimonyMs: 45_000, baptizeMs: 0 },
      { testimonyMs: 38_000, baptizeMs: 0 },
      { testimonyMs: 20_000, baptizeMs: 0 },
    ],
    segmentStartedAt: "2026-09-20T15:10:00.000Z",
  });

  assert.equal(!!within(page).queryByText("Next person in"), true, "expected the boundary-press wording for a non-final person");
  assert.equal(!!within(page).queryByText("Next baptism"), false, "old wording must not linger");
  assert.equal(!!within(page).queryByText("Last person out"), false, "must not show the final-person label mid-list");
});
