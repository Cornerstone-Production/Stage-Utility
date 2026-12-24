// history-milestones-shared.test.tsx — the milestones panel and the Trends card, mounted
// together, read one list.
//
// A milestone saved or deleted in the panel shows on the card at once, with no remount.
// The card used to read the list once when it mounted, so it drew the list as it stood
// then and the panel's later writes never reached it.
//
// NOT UNIT-TESTED: where each sits in the app. The panel is Settings → Advanced → Data and
// the card is on History, two routes; here they share a page only so a write by one can be
// seen by the other without a navigation in between.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { HistoryMilestonesPanel } = await import("./history-milestones-panel.js");
const { TrendsCard } = await import("./history-trends/trends-card.js");
const { ConfirmHost } = await import("../../components/ui/index.js");
const { TooltipProvider } = await import("../../test-fixtures/tooltip-with-queries.js");
type TrendRecording = import("./history-trends/trends.js").TrendRecording;
type StoredMilestone = import("./history-trends/trends.js").StoredMilestone;

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

/** Sixteen Sundays of one service type. */
function recordings(): TrendRecording[] {
  const start = Date.parse("2026-01-04T15:00:00Z");
  const WEEK = 7 * 24 * 60 * 60_000;
  return Array.from({ length: 16 }, (_, i) => ({
    serviceKey: `weekend:${i}`,
    serviceTypeId: "weekend",
    serviceTypeName: "Weekend",
    serviceDate: new Date(start + i * WEEK).toISOString().slice(0, 10),
    t: start + i * WEEK,
    seriesTitle: null,
    peakOccupancy: 1000,
    peakDb: 95,
    complete: true,
  }));
}

/** A milestones route that keeps what it is sent, as the server does, and answers with the whole list. */
function fakeServer() {
  let stored: StoredMilestone[] = [];
  return stubFetchWithLog((url, init) => {
    if (!url.startsWith("/api/history/milestones")) return ok([]);
    const method = init?.method ?? "GET";
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as Omit<StoredMilestone, "id">;
      stored = [...stored, { id: `m${stored.length + 1}`, ...body }];
    } else if (method === "DELETE") {
      stored = stored.filter((m) => m.id !== url.split("/").pop());
    }
    return ok(stored);
  });
}

const marks = () => [...document.querySelectorAll("[data-milestone]")].map((g) => g.querySelector("title")?.textContent ?? "");

test("a milestone saved in the panel is drawn by the Trends card without a remount, and removed with it", async () => {
  const recs = recordings();
  const f = fakeServer();
  try {
    render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ConfirmHost, null),
        React.createElement(HistoryMilestonesPanel),
        React.createElement(TrendsCard, { recordings: recs }),
      ),
    );
    await settle();
    await settle();
    assert.deepEqual(marks(), [], "nothing is stored yet, so nothing is drawn");

    fireEvent.change(screen.getByLabelText("Milestone date"), { target: { value: recs[10].serviceDate } });
    fireEvent.change(screen.getByLabelText("Milestone label"), { target: { value: "Youth moved" } });
    fireEvent.click(screen.getByRole("button", { name: /Add/ }));
    await eventually(() => assert.equal(marks().length, 1, "the card did not draw the milestone the panel saved"));
    assert.match(marks()[0], /Youth moved/);

    fireEvent.click(screen.getByLabelText("Delete milestone Youth moved"));
    await settle();
    const confirms = screen.getAllByRole("button", { name: "Delete" });
    fireEvent.click(confirms[confirms.length - 1]);
    await eventually(() => assert.deepEqual(marks(), [], "the card still draws a milestone the panel deleted"));
  } finally {
    f.restore();
  }
});
