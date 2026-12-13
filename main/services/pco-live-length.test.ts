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
// The dates are in 2099: nothing here reads the real clock.
//
// NOT covered here: what the stage display's caption says ("PCO Live · over" vs
// "· elapsed") and its red. stage-display-view.tsx has no test harness; that was
// driven in a browser. timer-render.test.tsx covers the layout Timer's value and
// colour for a zero-length item.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { computePcoTimer } from "../../renderer/main/pco-timer.js";
import { pcoService } from "./pco-service.js";
import { DEFAULT_RECONNECT_SCHEDULE, serviceWindow } from "./service-window.js";

const SERVICE_START = "2099-12-13T15:00:00.000Z";
const LIVE_START = "2099-12-13T15:10:00.000Z";
const AT = Date.parse(LIVE_START) + 120_000; // 2:00 into the item

interface State {
  itemTimeId: string;
  liveStartAt: string;
  lengthOffset: number;
  /** Item.length on the plan rundown. */
  itemLength: number;
  title: string;
}

let st: State;
const realFetch = globalThis.fetch;
let plan = 0;
let planId = "";

function body(url: string): unknown {
  if (url.includes("/live")) {
    return {
      data: { id: "live-1", type: "Live", attributes: {}, relationships: { current_item_time: { data: { id: st.itemTimeId, type: "ItemTime" } } } },
      included: [
        {
          id: st.itemTimeId,
          type: "ItemTime",
          attributes: { length: 0, live_start_at: st.liveStartAt, length_offset: st.lengthOffset },
          relationships: { item: { data: { id: "item-2", type: "Item" } } },
        },
      ],
    };
  }
  if (url.includes("/plan_times")) {
    return { data: [{ id: "pt-1", type: "PlanTime", attributes: { time_type: "service", starts_at: SERVICE_START, ends_at: null } }] };
  }
  if (url.includes("/items")) {
    return {
      data: [
        { id: "item-1", type: "Item", attributes: { title: "Welcome", item_type: "item", length: 120, sequence: 0 } },
        { id: "item-2", type: "Item", attributes: { title: st.title, item_type: "item", length: st.itemLength, sequence: 1 } },
        { id: "item-3", type: "Item", attributes: { title: "Message", item_type: "item", length: 1800, sequence: 2 } },
      ],
      included: [],
    };
  }
  return { data: [], included: [] };
}

let lines: string[] = [];
const orig = { log: console.log, warn: console.warn, error: console.error };

beforeEach(() => {
  serviceWindow.setWindows([]);
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  pcoService.clearCache();
  // A plan of its own per test, so no reading carries over between them.
  planId = String(9000 + ++plan);
  st = { itemTimeId: "it-77", liveStartAt: LIVE_START, lengthOffset: 0, itemLength: 300, title: "Announcements" };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const text = JSON.stringify(body(String(input)));
    return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  lines = [];
  const capture = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
});

afterEach(() => {
  console.log = orig.log;
  console.warn = orig.warn;
  console.error = orig.error;
  globalThis.fetch = realFetch;
  pcoService.clearCache();
});

/** One poll, read as the timer a second apart. */
async function poll() {
  const dto = await pcoService.getLive("app", "sec", "11", planId);
  const a = computePcoTimer(dto, AT);
  const b = computePcoTimer(dto, AT + 1000);
  assert.ok(a && b, "a live item has a timer");
  return { dto, a, b, rising: b.seconds > a.seconds };
}

const lengthLines = () => lines.filter((l) => l.startsWith("[pco] live item"));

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
      '[pco] live item "Announcements" length 5:00 -> 3:00 (Item.length 5:00 -> 5:00, Live offset 0:00 -> −2:00)',
      '[pco] live item "Announcements" length 3:00 -> 0:00 (Item.length 5:00 -> 5:00, Live offset −2:00 -> −5:00); no length left, the timer reads as over',
    ]);
  });

  test("an offset past the plan length says it is over, with the minus", async () => {
    await poll();
    st.lengthOffset = -330;
    await poll();
    assert.deepEqual(lengthLines(), [
      '[pco] live item "Announcements" length 5:00 -> −0:30 (Item.length 5:00 -> 5:00, Live offset 0:00 -> −5:30); no length left, the timer reads as over',
    ]);
  });

  test("a new item, or the same item aired again, is not a change", async () => {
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
    for (const l of lines) assert.ok(!l.includes("\n"), `a log line carried a raw newline: ${JSON.stringify(l)}`);
  });
});

// A live edit from 29:00 to 26:00, read 26:00 into the item, must read about 0:00.
// Which values Planning Center changes on that edit decides how the length is
// read: only Live's length_offset, only the item's length, or both (the item's
// length rewritten AND the offset reported, which getLive would count twice and
// draw as 3:00 over). The shape is not established yet, so every shape is a todo:
// reported, not failing. Set PCO_EDIT_SHAPE once it is, and that one becomes a
// test that must pass.
type EditShape = "offset only" | "length only" | "both";
const PCO_EDIT_SHAPE: EditShape | "unverified" = "unverified";

describe("a live edit from 29:00 to 26:00, read at 26:00", () => {
  const shapes: Record<EditShape, (s: State) => void> = {
    "offset only": (s) => { s.lengthOffset = -180; },
    "length only": (s) => { s.itemLength = 1560; },
    both: (s) => { s.itemLength = 1560; s.lengthOffset = -180; },
  };
  for (const [shape, edit] of Object.entries(shapes) as [EditShape, (s: State) => void][]) {
    const todo = PCO_EDIT_SHAPE === shape ? undefined : `${shape}: not the shape Planning Center is known to send`;
    test(`${shape} reads about 0:00, not 3:00 over`, { todo }, async () => {
      st.itemLength = 1740;
      st.liveStartAt = new Date(AT - 1560_000).toISOString();
      await poll();
      edit(st);
      pcoService.clearCache(); // the rundown re-read, as its TTL lapses
      const { a } = await poll();
      assert.equal(a.countUp, false);
      assert.ok(Math.abs(a.seconds) < 5, `${shape}: read ${a.seconds} s, expected about 0`);
      assert.equal(lengthLines().length, 1, "the edit is logged once");
    });
  }
});
