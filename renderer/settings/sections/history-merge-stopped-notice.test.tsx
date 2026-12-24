// A History merge that stopped part-way answers 500 with the code
// "merge-stopped-part-way", the kinds moved, in both folders and not moved, and
// the cause. The page says it in the names it shows for the two recordings (the
// merge picker's, a time added when both share one), in the server's own words
// (mergeStoppedSentence), and keeps it up until it is dismissed: it is read
// before acting, and the normal 4 s is too short for it. The server's sentence,
// keys and all, when the page cannot build its own. Every other merge failure
// still runs out as before.

import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test";

import { installDom, pinPageClock, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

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

const CAUSE = "The server is not allowed to use its data folder. The log page has the cause.";
/** The server's sentence for case A, keys and all, as the reply's `error` carries it. */
const SERVER_A =
  `The merge of "${SOURCE}" into "${TARGET}" stopped part-way. Moved to "${TARGET}": the sound levels. ` +
  `Not moved yet: the attendance counts, the item timings and the baptism timings. Press Merge again to finish it. ${CAUSE}`;
const replyA = { error: SERVER_A, code: "merge-stopped-part-way", moved: ["spl"], inBoth: [], notMoved: ["attendance", "events", "baptism"], cause: CAUSE };

/** The page's reads, and the merge failing with `reply` at `status`. Logs sent to /api/log are kept. */
function installFetch(status: number, reply: unknown, logged: string[], titles: [string, string] = ["Evening", "Early Service"]) {
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const answer = (s: number, body: unknown) => ({ ok: s < 400, status: s, statusText: "", json: async () => body, text: async () => JSON.stringify(body) });
    if (method === "POST" && url === "/api/history/merge") return answer(status, reply);
    if (method === "POST" && url.startsWith("/api/log")) {
      logged.push(String(init?.body ?? ""));
      return answer(200, { ok: true });
    }
    if (method !== "GET") return answer(200, { ok: true });
    if (url === "/api/baptism/sessions") return answer(200, []);
    const target = record(TARGET, titles[0], "20:15:00", "20:20:00");
    const source = record(SOURCE, titles[1], "18:00:00", "18:05:00");
    if (url === "/api/service-timeline") return answer(200, [target, source]);
    if (url === "/api/attendance/history?summary=1") return answer(200, []);
    if (url === "/api/spl/summary") return answer(200, []);
    if (/\/series\?/.test(url)) return answer(200, { metric: "SPL LAeq", bucketSec: 5, buckets: [] });
    if (url === `/api/service-timeline/${encodeURIComponent(SOURCE)}`) return answer(200, source);
    if (/^\/api\/service-timeline\/[^/]+$/.test(url)) return answer(200, target);
    if (/^\/api\/(attendance|spl)\/history\/[^/]+$/.test(url)) return answer(200, null);
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
}

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TooltipProvider, ConfirmHost } = await import("../../components/ui/index.js");
const { Toaster, __resetToastsForTests } = await import("../../components/ui/toast.js");

after(() => unmountAndTeardown(cleanup, teardown));

describe("what the History page shows when a merge fails", () => {
  let ServiceHistorySection: typeof import("./service-history-section.js").ServiceHistorySection;
  const logged: string[] = [];

  before(async () => {
    ({ ServiceHistorySection } = await import("./service-history-section.js"));
  });
  beforeEach(async () => {
    cleanup();
    __resetToastsForTests();
    logged.length = 0;
    await pinPageClock(Date.parse(iso("21:00:00")));
  });
  afterEach(() => {
    act(() => __resetToastsForTests());
    mock.timers.reset();
  });

  const present = (text: string) => document.body.textContent?.includes(text) ?? false;
  /** The toasts' own countdowns, moved on by hand; settle() keeps its real timer. */
  const advance = (ms: number) => act(() => void mock.timers.tick(ms));

  async function mergeTheEarlyServiceIn(sourceTitle = "Early Service"): Promise<void> {
    mock.timers.enable({ apis: ["setTimeout"] });
    const view = render(
      React.createElement(TooltipProvider, null, React.createElement(ServiceHistorySection), React.createElement(ConfirmHost), React.createElement(Toaster)),
    );
    for (let i = 0; i < 3; i++) await settle();
    const text = (el: Element) => el.textContent ?? "";
    // The source's row: the earlier one when both share a title.
    fireEvent.click([...view.container.querySelectorAll("button")].filter((b) => text(b).includes(sourceTitle)).at(-1)!);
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

  /** The text of the notice, without its "Merge failed: " prefix. */
  const notice = () => {
    const li = [...document.querySelectorAll("li")].find((el) => el.textContent?.includes("Merge failed: "));
    return li?.textContent?.slice(li.textContent.indexOf("Merge failed: ") + "Merge failed: ".length) ?? "";
  };

  test("a merge stopped part-way names the recordings as the page does, stays past the normal 4 s, is logged, and goes when dismissed", async () => {
    installFetch(500, replyA, logged);
    await mergeTheEarlyServiceIn();
    assert.equal(
      notice(),
      'The merge of "Early Service" into "Evening" stopped part-way. Moved to "Evening": the sound levels. ' +
        `Not moved yet: the attendance counts, the item timings and the baptism timings. Press Merge again to finish it. ${CAUSE}`,
    );
    assert.ok(!notice().includes(SOURCE) && !notice().includes(TARGET), "the notice names a recording by its key");
    advance(60_000);
    assert.ok(present("Merge failed: The merge of \"Early Service\""), "the notice ran out like any other");
    assert.equal(logged.filter((l) => l.includes("could not merge services") && l.includes("stopped part-way")).length, 1, logged.join("\n"));
    const li = [...document.querySelectorAll("li")].find((el) => el.textContent?.includes("stopped part-way"))!;
    fireEvent.click(li.querySelector('button[aria-label="Dismiss"]')!);
    advance(1_000);
    assert.equal(present("stopped part-way"), false, "the X did not dismiss it");
  });

  test("a kind left in both folders is said with the page's names", async () => {
    installFetch(500, { ...replyA, moved: ["spl", "attendance"], inBoth: ["events"], notMoved: ["baptism"] }, logged);
    await mergeTheEarlyServiceIn();
    assert.equal(
      notice(),
      'The merge of "Early Service" into "Evening" stopped part-way. Moved to "Evening": the sound levels and the attendance counts. ' +
        "In both: the item timings. Not moved yet: the baptism timings. Pressing Merge again finishes it but counts some or all of the item timings twice. " +
        CAUSE,
    );
  });

  test("two recordings with one title are told apart by their times, as the merge picker tells them apart", async () => {
    installFetch(500, replyA, logged, ["Sunday", "Sunday"]);
    await mergeTheEarlyServiceIn("Sunday");
    // The picker's option for the target: "<name> · <time> · <n> items".
    const option = [...document.querySelectorAll("option")].map((o) => o.textContent ?? "").find((t) => t.startsWith("Sunday · "))!;
    const targetTime = option.split(" · ")[1]!;
    const said = /^The merge of "Sunday · ([^"]+)" into "Sunday · ([^"]+)" stopped part-way\./.exec(notice());
    assert.ok(said, notice());
    assert.equal(said[2], targetTime, "the target's time is not the one its picker shows");
    assert.notEqual(said[1], said[2], "the two recordings still read the same");
  });

  test("a kind the page does not know shows the server's sentence as it came", async () => {
    installFetch(500, { ...replyA, notMoved: ["attendance", "events", "video"] }, logged);
    await mergeTheEarlyServiceIn();
    assert.equal(notice(), SERVER_A);
  });

  test("any other merge failure runs out after its 4 s as before", async () => {
    installFetch(500, { error: "The server's disk is full. The log page has the cause." }, logged);
    await mergeTheEarlyServiceIn();
    assert.ok(present("Merge failed: The server's disk is full."), document.body.textContent ?? "");
    advance(60_000);
    assert.equal(present("Merge failed: The server's disk is full."), false, "a plain merge failure stopped running out");
    assert.equal(logged.filter((l) => l.includes("could not merge services")).length, 1, logged.join("\n"));
  });
});

// The page reads its list when Merge is pressed, so a recording missing from it
// cannot be reached through the page today; the composer is asked directly.
describe("the notice when the page cannot name a recording", () => {
  test("a recording not in the list gives the server's sentence as it came", async () => {
    const { mergeStoppedNotice } = await import("./service-history-section.js");
    const err = Object.assign(new Error(SERVER_A), { status: 500, code: "merge-stopped-part-way", body: replyA });
    const target = record(TARGET, "Evening", "20:15:00", "20:20:00") as unknown as ServiceTimeline;
    assert.equal(mergeStoppedNotice(err, [target], SOURCE, TARGET), SERVER_A);
    assert.equal(mergeStoppedNotice(err, null, SOURCE, TARGET), SERVER_A);
  });
});
