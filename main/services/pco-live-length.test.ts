// A live item's length changed in Planning Center Live, mid-item.
//
// Live's `length_offset` is how an operator shortens or stretches the item on air.
// Cutting a 5:00 item by 5:00 (or more) used to send `lengthSec: null`, which the
// timer reads as "an item with no length" and so counted UP from the item's start,
// under "PCO Live · elapsed", with no minus and no red. Planning Center shows it as
// over. Nothing was logged either, so the operator at the stage had nothing to read.
//
// Drives the real getLive over a fetch stub (two or three polls per case), then
// the real computePcoTimer a second apart, so a count-up shows as seconds rising.
// The dates are in 2099 and the clock is mocked: nothing here reads the real one.
//
// NOT covered here: what the stage display's caption says ("PCO Live · over" vs
// "· elapsed") and its red. stage-display-view.tsx has no test harness; that was
// driven in a browser. timer-render.test.tsx covers the layout Timer's value and
// colour for a zero-length item.

import assert from "node:assert/strict";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { fakeNetwork } from "./fixtures/fake-network.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { computePcoTimer } from "../../renderer/main/pco-timer.js";
import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { pcoHttp } from "./pco-http.js";
import { DEFAULT_RECONNECT_SCHEDULE, serviceWindow } from "./service-window.js";

setPcoAccount(pcoHttp, "app", "sec");

const SERVICE_START = "2099-12-13T15:00:00.000Z";
const LIVE_START = "2099-12-13T15:10:00.000Z";
const AT = Date.parse(LIVE_START) + 120_000; // 2:00 into the item

interface State {
  itemTimeId: string;
  liveStartAt: string;
  /** Seconds an operator added in Live; negative for a cut. */
  lengthOffset: number;
  /** Item.length on the plan rundown. */
  itemLength: number;
  title: string;
  /** The plan item Live is on. */
  liveItem: string;
}

let st: State;
let plan = 0;
let planId = "";

const PLANS = "https://api.planningcenteronline.com/services/v2/service_types/11/plans";
fakeNetwork({
  [`GET ${PLANS}/:plan/live?include`]: () => ({
    data: { id: "live-1", type: "Live", attributes: {}, relationships: { current_item_time: { data: { id: st.itemTimeId, type: "ItemTime" } } } },
    included: [
      {
        id: st.itemTimeId,
        type: "ItemTime",
        attributes: { length: 0, live_start_at: st.liveStartAt, length_offset: st.lengthOffset * 1000 }, // milliseconds, as PCO sends it
        relationships: { item: { data: { id: st.liveItem, type: "Item" } } },
      },
    ],
  }),
  [`GET ${PLANS}/:plan/plan_times?per_page`]: () => ({
    data: [{ id: "pt-1", type: "PlanTime", attributes: { time_type: "service", starts_at: SERVICE_START, ends_at: null } }],
  }),
  [`GET ${PLANS}/:plan/items?include&per_page`]: () => ({
    data: [
      { id: "item-1", type: "Item", attributes: { title: "Welcome", item_type: "item", length: 120, sequence: 0 } },
      { id: "item-2", type: "Item", attributes: { title: st.title, item_type: "item", length: st.itemLength, sequence: 1 } },
      { id: "item-3", type: "Item", attributes: { title: "Message", item_type: "item", length: 1800, sequence: 2 } },
    ],
    included: [],
  }),
});

let said: ConsoleRecord;

beforeEach((t) => {
  said = recordConsole(t);
  // The server's clock, 2:00 into the item: the [pco] line's pacing shift is
  // measured from it.
  mock.timers.enable({ apis: ["Date"], now: AT });
  serviceWindow.setWindows([]);
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  pcoServicesApi.clearCache();
  // A plan of its own per test, so no reading carries over between them.
  planId = String(9000 + ++plan);
  st = { itemTimeId: "it-77", liveStartAt: LIVE_START, lengthOffset: 0, itemLength: 300, title: "Announcements", liveItem: "item-2" };
});

afterEach(() => {
  mock.timers.reset();
  pcoServicesApi.clearCache();
});

/** One poll, read as the timer a second apart. */
async function poll() {
  const dto = await pcoLive.getLive("11", planId);
  const a = computePcoTimer(dto, AT);
  const b = computePcoTimer(dto, AT + 1000);
  assert.ok(a && b, "a live item has a timer");
  return { dto, a, b, rising: b.seconds > a.seconds };
}

const lengthLines = () => said.text().filter((l) => l.startsWith("[pco] live item"));

describe("a live item's length changed in Planning Center Live", () => {
  test("a cut to exactly 0:00 counts down into over, not up", async () => {
    await poll();
    st.lengthOffset = -300;
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, 0);
    assert.equal(a.countUp, false);
    assert.equal(rising, false, "the timer counted UP after the item's length was cut to 0");
    assert.equal(a.over, true);
    assert.equal(a.seconds, -120);
  });

  test("an offset past the plan length counts down into over, not up", async () => {
    await poll();
    st.lengthOffset = -330;
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, -30);
    assert.equal(a.countUp, false);
    assert.equal(rising, false);
    assert.equal(a.over, true);
    assert.equal(a.seconds, -150);
  });

  test("a cut below the time already run reads over", async () => {
    await poll();
    st.lengthOffset = -200; // 1:40 of a 5:00 item, 2:00 in
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, 100);
    assert.deepEqual([a.countUp, a.over, a.seconds, rising], [false, true, -20, false]);
  });

  test("lengthening keeps counting down, with the new time left", async () => {
    await poll();
    st.lengthOffset = 120;
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, 420);
    assert.deepEqual([a.countUp, a.over, a.seconds, rising], [false, false, 300, false]);
  });

  test("Planning Center's length_offset is milliseconds: two real edits of a 35:00 item", async () => {
    // Recorded from a live service as 243000, then 307000. Read as seconds they
    // made a 35:00 item 68 hours long, and the timer showed days, like the wait
    // for the next service.
    st.itemLength = 2100;
    await poll();
    st.lengthOffset = 243;
    const first = await poll();
    assert.deepEqual([first.dto.lengthSec, first.a.seconds, first.a.over], [2343, 2223, false]);
    st.lengthOffset = 307;
    const second = await poll();
    assert.deepEqual([second.dto.lengthSec, second.a.seconds, second.a.over], [2407, 2287, false]);
    assert.deepEqual(lengthLines(), [
      '[pco] live item "Announcements" length 35:00 -> 39:03 (Item.length 35:00, Live offset 0:00 -> +4:03); pacing +4:03',
      '[pco] live item "Announcements" length 39:03 -> 40:07 (Item.length 35:00, Live offset +4:03 -> +5:07); pacing +1:04',
    ]);
  });

  test("the common case: a 30:00 item cut again from -1:00 to -4:00 counts down from 25:00", async () => {
    // One minute in, Live offset -1:00 then -4:00: the offset is applied once,
    // to the plan length, and the countdown carries on from the new length.
    st.itemLength = 1800;
    st.lengthOffset = -60;
    st.liveStartAt = new Date(AT - 60_000).toISOString();
    const before = await poll();
    assert.equal(before.dto.lengthSec, 1740);
    assert.equal(before.a.seconds, 1680);
    st.lengthOffset = -240;
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, 1560);
    assert.deepEqual([a.countUp, a.over, a.seconds, rising], [false, false, 1500, false]);
    assert.deepEqual(lengthLines(), [
      '[pco] live item "Announcements" length 29:00 -> 26:00 (Item.length 30:00, Live offset −1:00 -> −4:00); pacing −3:00',
    ]);
  });

  test("an item with no length at all still counts up", async () => {
    st.itemLength = 0;
    const { dto, a, rising } = await poll();
    assert.equal(dto.lengthSec, null);
    assert.deepEqual([a.countUp, a.over, a.seconds, rising], [true, false, 120, true]);
  });

  test("a length given only by Live's offset counts down from it", async () => {
    st.itemLength = 0;
    st.lengthOffset = 180;
    const { dto, a } = await poll();
    assert.equal(dto.lengthSec, 180);
    assert.deepEqual([a.countUp, a.seconds], [false, 60]);
  });
});

describe("the [pco] line for a live length change", () => {
  test("one line per change, none on unchanged polls", async () => {
    await poll();
    await poll();
    assert.deepEqual(lengthLines(), [], "nothing changed, nothing to say");

    st.lengthOffset = -120;
    await poll();
    await poll();
    st.lengthOffset = -300;
    await poll();
    await poll();
    await poll();
    assert.deepEqual(lengthLines(), [
      '[pco] live item "Announcements" length 5:00 -> 3:00 (Item.length 5:00, Live offset 0:00 -> −2:00); pacing −2:00',
      '[pco] live item "Announcements" length 3:00 -> 0:00 (Item.length 5:00, Live offset −2:00 -> −5:00); pacing −1:00; no length left, the timer reads as over',
    ]);
  });

  test("an offset past the plan length says it is over, with the minus", async () => {
    await poll();
    st.lengthOffset = -330;
    await poll();
    assert.deepEqual(lengthLines(), [
      '[pco] live item "Announcements" length 5:00 -> −0:30 (Item.length 5:00, Live offset 0:00 -> −5:30); pacing −3:00; no length left, the timer reads as over',
    ]);
  });

  test("the next item going live is not a change", async () => {
    await poll();
    st.liveItem = "item-3"; // Message, 30:00, with the same airing start
    st.itemTimeId = "it-78";
    await poll();
    assert.deepEqual(lengthLines(), []);
  });

  test("the same item aired again is not a change", async () => {
    await poll();
    st.itemTimeId = "it-78";
    st.lengthOffset = -60;
    st.liveStartAt = "2099-12-13T15:20:00.000Z"; // the operator stepped back and on again
    await poll();
    assert.deepEqual(lengthLines(), []);
  });

  test("the title is scrubbed: a newline cannot forge a second log record", async () => {
    // The title is text an operator typed in Planning Center.
    st.title = "Announcements\n[pco] forged";
    await poll();
    st.lengthOffset = -60;
    await poll();
    assert.equal(lengthLines().length, 1);
    for (const l of said.text()) assert.ok(!l.includes("\n"), `a log line carried a raw newline: ${JSON.stringify(l)}`);
  });
});
