// After a History merge, the operator is told when a time correction was not
// applied. The server names those corrections in its reply
// (`itemTimeEditsDropped`, the import's field and shape) and logs them; the page
// used to say "Merged" whatever the reply held, so the loss was on the log page
// only.

import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { installDom, pinPageClock, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

import { fakeNetwork, type FakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installDom(undefined, { intersectionObserver: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DAY = "2026-09-17";
const TARGET = "gathering:plan-1:evening";
const SOURCE = "gathering:plan-2:early";
const iso = (hhmmss: string) => new Date(`${DAY}T${hhmmss}`).toISOString();

const record = (serviceKey: string, planTitle: string, from: string, to: string) => ({
  serviceKey, serviceTypeId: "gathering", serviceTypeName: "Weekend", planId: serviceKey.split(":")[1], planTitle,
  seriesTitle: null, serviceDate: DAY, serviceTimeId: serviceKey.split(":")[2], serviceTimeStartsAt: iso(from),
  startedAt: iso(from), endedAt: iso(to),
  items: [{ itemId: "x", title: "Welcome", sequence: 0, plannedLengthSec: 300, startedAt: iso(from), endedAt: iso(to), actualDurationSec: 300 }],
});

const target = record(TARGET, "Evening", "20:15:00", "20:20:00");
const source = record(SOURCE, "Early Service", "18:00:00", "18:05:00");
const MERGE = "POST /api/history/merge";
const defaultOutcome = { readersNotTold: [], ownItemTimeEditsDropped: [] };
let mergeReply: Record<string, unknown>;

const net: FakeNetwork = fakeNetwork({
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/history/trends-prefs": { rev: 0, soundMetric: null },
  "GET /api/history/milestones": [],
  "GET /api/attendance/history?summary": [],
  "GET /api/spl/summary": [],
  "GET /api/baptism/sessions": [],
  "GET /api/attendance/history/:key": null,
  "GET /api/spl/history/:key": null,
  [`GET /api/service-timeline/${encodeURIComponent(SOURCE)}`]: () => source,
  [`GET /api/service-timeline/${encodeURIComponent(TARGET)}`]: target,
  "GET /api/service-timeline": () => net.sent(MERGE).length ? [target] : [target, source],
  [MERGE]: () => ({ ...defaultOutcome, ...mergeReply }),
});

// The route names `summary`, not its value; the server sends every sample of every record without "1".
afterEach(() => {
  for (const read of net.sent("GET /api/attendance/history?summary")) assert.equal(read.query.get("summary"), "1", "the list read must ask for the summaries");
});

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TooltipProvider, ConfirmHost } = await import("../../components/ui/index.js");
const { toast } = await import("../../components/ui/toast.js");

after(() => unmountAndTeardown(cleanup, teardown));

describe("what a History merge says when it is done", () => {
  let ServiceHistorySection: typeof import("./service-history-section.js").ServiceHistorySection;
  const said: string[] = [];
  const real = { success: toast.success, info: toast.info, error: toast.error };

  before(async () => {
    ({ ServiceHistorySection } = await import("./service-history-section.js"));
  });
  beforeEach(async () => {
    cleanup();
    said.length = 0;
    net.requests.length = 0;
    await pinPageClock(Date.parse(iso("21:00:00")));
  });
  after(() => {
    toast.success = real.success;
    toast.info = real.info;
    toast.error = real.error;
  });

  async function mergeTheEarlyServiceIn(): Promise<void> {
    toast.success = (m: string) => void said.push(`success ${m}`);
    toast.info = (m: string) => void said.push(`info ${m}`);
    toast.error = (m: string) => void said.push(`error ${m}`);
    const view = render(React.createElement(TooltipProvider, null, React.createElement(ServiceHistorySection), React.createElement(ConfirmHost)));
    for (let i = 0; i < 3; i++) await settle();
    const text = (el: Element) => el.textContent ?? "";
    fireEvent.click([...view.container.querySelectorAll("button")].find((b) => text(b).includes("Early Service"))!);
    await settle();
    await settle();
    fireEvent.click([...document.body.querySelectorAll("button")].find((b) => text(b).includes("Merge…"))!);
    await settle();
    fireEvent.change(document.querySelector("select")!, { target: { value: TARGET } });
    await settle();
    fireEvent.click([...document.body.querySelectorAll("button")].find((b) => text(b) === "Merge + delete this")!);
    await settle();
    const dialog = document.querySelector('[role="alertdialog"]')!;
    fireEvent.click([...dialog.querySelectorAll("button")].find((b) => text(b) === "Merge + delete this")!);
    for (let i = 0; i < 3; i++) await settle();
  }

  test("a merge that applied every correction says Merged", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, itemTimeEditsDropped: [] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ["success Merged"]);
  });

  test("a merge that did not apply a correction says so, naming the service it came from", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, itemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["x#0"] }] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ['info Merged. 1 time correction from "Early Service" was not applied; its times are in the server log.']);
  });

  test("and counts them", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, itemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["x#0", "y#2"] }] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ['info Merged. 2 time corrections from "Early Service" were not applied; their times are in the server log.']);
  });

  test("a correction of this service's that the merged record no longer fits is named as this service's, not the source's", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, itemTimeEditsDropped: [], ownItemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["x#0"] }] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ["info Merged. 1 time correction on this service no longer fits it and was removed; its times are in the server log."]);
  });

  test("a reader that could not be told comes first, the corrections after it, in one toast", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, readersNotTold: ["2026-09-17_x (baptism)"], itemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["y#1"] }], ownItemTimeEditsDropped: [] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, [
      'error Merged, but a page showing this service may be out of date until it is reloaded. The server log says which. Also, 1 time correction from "Early Service" was not applied; its times are in the server log.',
    ]);
  });

  test("a reader that could not be told, alone, is the whole toast", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, readersNotTold: ["2026-09-17_x (baptism)"], itemTimeEditsDropped: [], ownItemTimeEditsDropped: [] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ["error Merged, but a page showing this service may be out of date until it is reloaded. The server log says which."]);
  });

  test("and both, when both happened", async (t) => {
    mergeReply = { ok: true, merged: ["timeline"], moved: [], archivesMoved: true, itemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["y#1"] }], ownItemTimeEditsDropped: [{ serviceKey: TARGET, runs: ["x#0", "z#2"] }] };
    t.after(() => cleanup());
    await mergeTheEarlyServiceIn();
    assert.deepEqual(said, ['info Merged. 1 time correction from "Early Service" was not applied, and 2 time corrections on this service no longer fit it and were removed; their times are in the server log.']);
  });
});

