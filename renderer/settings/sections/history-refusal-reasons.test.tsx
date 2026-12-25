// History → Edit times: Recalculate and the per-item counted checkbox.
//
// The server refuses an edit to a service that is still recording (409 "live"),
// whose record a recorder could not save yet (409 "unsaved"), or whose stored
// record cannot be read (503). Each answers with a reason the operator can act
// on. These two handlers used to catch the failure and show a fixed string, so
// the reason never reached the screen.
//
// Driven through the real renderer/lib/api.ts, which turns the response's
// `error` field into the thrown message: the assertion is on the toast the
// operator would read, after pressing the real control.

import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import { eventually, installDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DATE = "2026-09-17";
const KEY = "st1:plan-1:t-1";

function timeline() {
  return {
    serviceKey: KEY,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: "plan-1",
    planTitle: "Sunday Gathering",
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: "t-1",
    serviceTimeStartsAt: `${DATE}T23:00:00.000Z`,
    startedAt: `${DATE}T23:23:48.789Z`,
    endedAt: "2026-09-18T00:43:15.189Z",
    items: [
      {
        itemId: "pco-1",
        title: "Doors",
        sequence: 0,
        plannedLengthSec: 900,
        startedAt: `${DATE}T23:23:48.789Z`,
        endedAt: "2026-09-18T00:43:15.189Z",
        actualDurationSec: 4766,
        preService: true,
      },
    ],
  };
}

interface Refusal {
  status: number;
  /** Sent by the server for a refusal of its own; a 503 carries none. */
  code?: string;
  error: string;
}

let refusal: Refusal;

const net = fakeNetwork({
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
  "GET /api/service-timeline": [timeline()],
  "GET /api/attendance/history?summary": [],
  "GET /api/spl/summary": [],
  "GET /api/baptism/sessions": [],
  "GET /api/service-timeline/:key": () => timeline(),
  "GET /api/attendance/history/:key": null,
  "GET /api/spl/history/:key": null,
  // The recalc and counted routes answer with `refusal`; every read answers as a quiet record.
  "POST /api/history/recalc": () => reply(refusal.status, refusal.code ? { error: refusal.error, code: refusal.code } : { error: refusal.error }),
  "POST /api/history/item-counted": () => reply(refusal.status, refusal.code ? { error: refusal.error, code: refusal.code } : { error: refusal.error }),
});

afterEach(() => {
  for (const read of net.sent("GET /api/attendance/history?summary")) assert.equal(read.query.get("summary"), "1", "the list read must ask for the summaries");
});

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TooltipProvider, Toaster } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));

const text = (el: HTMLElement) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** The NEWEST toast only: toasts linger across tests in one jsdom document. */
const lastToast = () => {
  const all = [...document.querySelectorAll(".text-footnote")];
  return all.length ? text(all[all.length - 1] as HTMLElement) : "NO TOAST";
};

const buttonLater = (root: HTMLElement, label: string, why: string) =>
  eventually(() => {
    const found = [...root.querySelectorAll("button")].find((b) => text(b as HTMLElement).includes(label));
    assert.ok(found, why);
    return found as HTMLElement;
  });

describe("History: a refused edit says why", () => {
  let ServiceHistorySection: typeof import("./service-history-section.js").ServiceHistorySection;

  before(async () => {
    ({ ServiceHistorySection } = await import("./service-history-section.js"));
  });

  beforeEach(() => cleanup());

  /** Mount, open the one recording and enter Edit times. */
  async function openEditing(answer: Refusal) {
    refusal = answer;
    net.requests.length = 0;
    const view = render(
      React.createElement(TooltipProvider, null, React.createElement(ServiceHistorySection), React.createElement(Toaster)),
    );
    await settle();
    await settle();
    fireEvent.click(await buttonLater(view.container, "Sunday Gathering", "the recording's row never rendered"));
    await settle();
    fireEvent.click(await buttonLater(view.container, "Edit times", "the recording never opened"));
    await settle();
    return view;
  }

  /** Wait for a toast that was not on screen when `act` began. */
  async function toastAfter(act: () => unknown) {
    const before = document.querySelectorAll(".text-footnote").length;
    const newest = lastToast();
    await act();
    await settle();
    await eventually(() =>
      assert.ok(document.querySelectorAll(".text-footnote").length > before || lastToast() !== newest, "no toast followed the press"),
    );
    return lastToast();
  }

  /** What each route sends, word for word as the server writes it (history-edit.ts, reply-error.ts), and whether the page shows it alone. */
  const REFUSALS: [string, { recalc: Refusal; counted: Refusal; alone: boolean }][] = [
    [
      "live (409)",
      {
        recalc: { status: 409, code: "live", error: "That service is recording right now — it cannot be recalculated until it ends." },
        counted: { status: 409, code: "live", error: "That service is recording right now — it cannot be edited until it ends." },
        alone: true,
      },
    ],
    [
      "unsaved (409)",
      {
        recalc: {
          status: 409,
          code: "unsaved",
          error: `The service ${KEY} has not been saved yet — the disk refused its last save, which keeps being retried. It cannot be recalculated until it is saved.`,
        },
        counted: {
          status: 409,
          code: "unsaved",
          error: `The service ${KEY} has not been saved yet — the disk refused its last save, which keeps being retried. It cannot be edited until it is saved.`,
        },
        alone: false,
      },
    ],
    [
      "unreadable (503)",
      {
        recalc: { status: 503, error: "st1-plan-1-t-1.json in attendance-history could not be read (EACCES)" },
        counted: { status: 503, error: "st1-plan-1-t-1.json in attendance-history could not be read (EACCES)" },
        alone: false,
      },
    ],
  ];

  for (const [name, row] of REFUSALS) {
    test(`Recalculate shows the server's reason: ${name}`, async (t) => {
      const view = await openEditing(row.recalc);
      t.after(() => cleanup());
      const recalc = await buttonLater(view.container, "Recalculate", "Edit times never showed Recalculate");
      const shown = await toastAfter(() => fireEvent.click(recalc));
      // A live service's refusal is the sentence alone; any other wears the failure prefix.
      assert.equal(shown, row.alone ? row.recalc.error : `Recalculate failed: ${row.recalc.error}`, `the toast: ${shown}`);
    });

    test(`the counted checkbox shows the server's reason: ${name}`, async (t) => {
      const view = await openEditing(row.counted);
      t.after(() => cleanup());
      const box = await eventually(() => {
        const found = view.container.querySelector('[aria-label$="the service timers"]');
        assert.ok(found, "Edit times never showed the counted checkbox");
        return found as HTMLElement;
      });
      const shown = await toastAfter(() => fireEvent.click(box));
      assert.equal(shown, row.alone ? row.counted.error : `Couldn't update: ${row.counted.error}`, `the toast: ${shown}`);
    });
  }
});
