// What this file guards.
//
// A REFRESH THAT FINDS NOTHING NEW BROADCASTS NOTHING. This is the whole reason
// the calendar moved from a per-client poll to a pushed channel: the data changes
// maybe twice a week, and a frame every three minutes to every tile of a nine-tile
// multiview is the arithmetic the house SSE rule exists to prevent.
//
// The failure is not hypothetical and not obvious. It arrives two ways:
//
//   - a per-fetch value in the payload (fetchedAt, requestId, duration) makes
//     every refresh look like a change while every other test stays green;
//   - a SHALLOW compare over a payload whose `days` is a fresh array each build
//     sees a new reference every time and does the same thing from the other
//     direction, which is why this does not use StatusIntegration.emitIfChanged.
//
// Proven red in the session that wrote it: a fetch timestamp was added to the
// grid and the no-change test emitted a frame.
//
// Every id and name below is INVENTED. This is a public repository.

import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";

import type { CalendarGrid } from "../types/calendar.js";
import type { View } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { setPcoAccount } from "./fixtures/pco-request.js";

tempDataDir("stage-cal-cast-", { home: true });

const { calendarBroadcaster, CALENDAR_CHANNEL } = await import("./calendar-broadcaster.js");
const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { addBroadcastListener, setSubscriberCheck } = await import("./broadcaster.js");
const { settingsStore } = await import("./settings-store.js");

/** Every frame that actually went out, in order. */
let frames: { channel: string; payload: unknown }[] = [];

/** What getCalendarGrid will answer with next, by view id. */
let answer: (viewId: string | null) => CalendarGrid | Promise<CalendarGrid> = () => grid([]);

/** Called on every frame, for a test that acts the moment one goes out. */
let onFrame: ((channel: string) => void) | null = null;

/** How many times Planning Center was actually asked. */
let reads = 0;

function grid(names: string[], monthLabel = "August 2026"): CalendarGrid {
  return {
    monthLabel,
    zone: "America/Chicago",
    unplaceable: 0,
    days: Array.from({ length: 42 }, (_, i) => ({
      date: `2026-08-${String((i % 28) + 1).padStart(2, "0")}`,
      inMonth: true,
      // Every event on the first square, so a changed list is a changed payload
      // nested two deep — which is exactly what a shallow compare cannot see.
      events:
        i === 0
          ? names.map((n) => ({
              id: n,
              name: n,
              startsAt: "2026-08-01T14:00:00Z",
              endsAt: "2026-08-01T15:00:00Z",
              allDay: false,
              location: null,
              churchCenterUrl: null,
              tags: [],
            }))
          : [],
    })),
  };
}

before(() => {
  addBroadcastListener((channel: string, payload: unknown) => {
    frames.push({ channel, payload });
    onFrame?.(channel);
  });
  // Pretend a display is watching, so the demand gate is not what makes these
  // pass — the gate has its own test below.
  setSubscriberCheck(() => true);
  // Installed ONCE. A test that swaps this out and forgets to put it back
  // leaves every later test reading a stub that ignores `answer`.
  (stageController as unknown as { getCalendarGrid: unknown }).getCalendarGrid = async (viewId: string | null) => {
    reads++;
    // `answer` may hand back a promise, which is how the overlapping-refresh
    // test holds one read open while a second arrives.
    return await answer(viewId);
  };
});

beforeEach(() => {
  frames = [];
  reads = 0;
  answer = () => grid([]);
  (stageController as unknown as { state: { views: View[] } }).state = {
    ...stageController.getState(),
    views: [{ id: "v-cal", name: "Office Calendar", kind: "calendar", createdAt: "" }] as View[],
  };
  // Each test starts from a known broadcast history.
  (calendarBroadcaster as unknown as { signature: string; latest: unknown }).signature = "";
  (calendarBroadcaster as unknown as { signature: string; latest: unknown }).latest = {};
});

describe("a frame goes out only when the grid is not what it was", () => {
  it("broadcasts the first read", async () => {
    await calendarBroadcaster.refresh();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].channel, CALENDAR_CHANNEL);
  });

  it("broadcasts NOTHING when a refresh returns identical data", async () => {
    // THE guard. Planning Center is read on a timer; almost every read finds the
    // same month it found last time, and each of those must be silent.
    //
    // The clock is MOVED between refreshes, and that is the whole point. The
    // first version of this test ran three refreshes back to back, which took
    // under a millisecond — so when the mutation was applied (a Date.now() in
    // the broadcast payload) every refresh produced the SAME timestamp and the
    // test stayed green on the exact bug it was written for. Real refreshes are
    // three minutes apart. Anything per-fetch in the payload differs here.
    const realNow = Date.now;
    let fake = realNow();
    Date.now = () => {
      fake += 3 * 60_000;
      return fake;
    };
    try {
      await calendarBroadcaster.refresh();
      frames = [];
      await calendarBroadcaster.refresh();
      await calendarBroadcaster.refresh();
      await calendarBroadcaster.refresh();
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(frames, [], "an unchanged month was broadcast anyway");
  });

  it("broadcasts when an event is added, which a shallow compare would miss", async () => {
    // The change is two levels down — days[0].events — so this fails if the
    // change test ever becomes a shallow key compare over the grid.
    await calendarBroadcaster.refresh();
    frames = [];
    answer = () => grid(["Elders Meeting"]);
    await calendarBroadcaster.refresh();
    assert.equal(frames.length, 1);
  });

  it("broadcasts when the month rolls over", async () => {
    await calendarBroadcaster.refresh();
    frames = [];
    answer = () => grid([], "September 2026");
    await calendarBroadcaster.refresh();
    assert.equal(frames.length, 1);
  });

  it("broadcasts when a calendar view is deleted", async () => {
    await calendarBroadcaster.refresh();
    frames = [];
    (stageController as unknown as { state: { views: View[] } }).state = {
      ...stageController.getState(),
      views: [] as View[],
    };
    await calendarBroadcaster.refresh();
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].payload, {});
  });

  it("carries a grid per view, because two views can filter to two departments", async () => {
    (stageController as unknown as { state: { views: View[] } }).state = {
      ...stageController.getState(),
      views: [
        { id: "v-a", name: "A", kind: "calendar", createdAt: "" },
        { id: "v-b", name: "B", kind: "calendar", createdAt: "" },
      ] as View[],
    };
    answer = (viewId) => grid(viewId === "v-a" ? ["Alpha"] : ["Beta"]);
    await calendarBroadcaster.refresh();
    const payload = frames[0].payload as Record<string, CalendarGrid>;
    assert.deepEqual(Object.keys(payload).sort(), ["v-a", "v-b"]);
    assert.equal(payload["v-a"].days[0].events[0].name, "Alpha");
    assert.equal(payload["v-b"].days[0].events[0].name, "Beta");
  });
});

describe("reading Planning Center at all", () => {
  it("does not read when nothing is subscribed", async () => {
    // A building with no calendar on any wall must not be asking PCO every three
    // minutes on its behalf.
    setSubscriberCheck(() => false);
    await calendarBroadcaster.refresh();
    setSubscriberCheck(() => true);
    assert.equal(reads, 0);
    assert.deepEqual(frames, []);
  });

  it("reads anyway when forced, so a filter change applies at once", async () => {
    // The operator who just picked a tag is looking at the screen. Waiting up to
    // three minutes for the gate to open reads as the setting not working.
    setSubscriberCheck(() => false);
    await calendarBroadcaster.refresh(true);
    setSubscriberCheck(() => true);
    assert.equal(reads, 1);
  });
});

describe("a view that could not be read", () => {
  it("returns the failure rather than swallowing it", async () => {
    answer = () => {
      throw new Error("planning center unreachable");
    };
    const failed = await calendarBroadcaster.refresh();
    assert.equal(failed.length, 1);
    assert.equal(failed[0].viewId, "v-cal");
    assert.match(failed[0].message, /unreachable/);
  });

  it("keeps that view's last good month instead of blanking it", async () => {
    answer = () => grid(["Elders Meeting"]);
    await calendarBroadcaster.refresh();
    frames = [];
    answer = () => {
      throw new Error("planning center unreachable");
    };
    await calendarBroadcaster.refresh();
    // Unchanged, so silent — and still the good month underneath.
    assert.deepEqual(frames, []);
    assert.equal(calendarBroadcaster.getLatest()["v-cal"].days[0].events[0].name, "Elders Meeting");
  });

  it("does not let one failing view blank the others", async () => {
    (stageController as unknown as { state: { views: View[] } }).state = {
      ...stageController.getState(),
      views: [
        { id: "v-good", name: "A", kind: "calendar", createdAt: "" },
        { id: "v-bad", name: "B", kind: "calendar", createdAt: "" },
      ] as View[],
    };
    answer = (viewId) => {
      if (viewId === "v-bad") throw new Error("nope");
      return grid(["Alpha"]);
    };
    const failed = await calendarBroadcaster.refresh();
    assert.deepEqual(failed.map((f) => f.viewId), ["v-bad"]);
    assert.equal(calendarBroadcaster.getLatest()["v-good"].days[0].events[0].name, "Alpha");
  });
});

describe("a view that keeps failing", () => {
  /** One background tick: its read, then the report that follows it. */
  async function tick(): Promise<void> {
    calendarBroadcaster.refreshInBackground("timer");
    await (calendarBroadcaster as unknown as { inFlight: Promise<unknown> | null }).inFlight;
    await new Promise((resolve) => setImmediate(resolve));
  }

  it("says so once per outage and again when it reads, not on every tick", async (t) => {
    const heard = recordConsole(t);
    // Its own view id: the broadcaster is a singleton and earlier tests failed v-cal.
    (stageController as unknown as { state: { views: View[] } }).state = {
      ...stageController.getState(),
      views: [{ id: "v-flaky", name: "Flaky", kind: "calendar", createdAt: "" }] as View[],
    };
    answer = () => {
      throw new Error("planning center unreachable");
    };
    for (let i = 0; i < 5; i++) await tick();
    const said = heard.text("log", "warn").filter((l) => l.includes("could not be refreshed"));
    assert.equal(said.length, 1, `five failing ticks wrote ${said.length} lines: ${JSON.stringify(said)}`);

    // The outage settles over two ticks, so move the clock past that before the view reads again.
    answer = () => grid([]);
    t.mock.method(Date, "now", (() => {
      const real = Date.now();
      return () => real + 10 * 60_000;
    })());
    await tick();
    const back = heard.text("log", "warn").filter((l) => l.includes("refreshes again"));
    assert.equal(back.length, 1, `recovery lines: ${JSON.stringify(back)}`);
    assert.match(back[0], /after 5 failed attempts/);
  });
});

describe("a view's outage record", () => {
  async function tick(): Promise<void> {
    calendarBroadcaster.refreshInBackground("timer");
    await (calendarBroadcaster as unknown as { inFlight: Promise<unknown> | null }).inFlight;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const setViews = (views: View[]): void => {
    (stageController as unknown as { state: { views: View[] } }).state = { ...stageController.getState(), views };
  };

  it("is dropped with the view, so one switched back to a calendar starts a new outage", async (t) => {
    const heard = recordConsole(t);
    const calendar = { id: "v-switched", name: "Switched", kind: "calendar", createdAt: "" } as View;
    answer = () => {
      throw new Error("planning center unreachable");
    };
    setViews([calendar]);
    await tick();
    setViews([]);
    await tick();
    setViews([calendar]);
    await tick();
    const said = heard.text("log", "warn").filter((l) => l.includes("v-switched") && l.includes("could not be refreshed"));
    assert.equal(said.length, 2, `a returning view's first failure was hidden by its old outage: ${JSON.stringify(said)}`);
    assert.ok(!said.some((l) => l.includes("still failing")), `a returning view read as a continuing outage: ${JSON.stringify(said)}`);
  });

  it("is written once when two refreshes fold into one pass", async (t) => {
    const heard = recordConsole(t);
    setViews([{ id: "v-folded", name: "Folded", kind: "calendar", createdAt: "" } as View]);
    // The first pass reads, the folded one fails: both callers get that pass's failures.
    let pass = 0;
    answer = () => {
      if (pass++ === 0) return grid([]);
      throw new Error("planning center unreachable");
    };
    calendarBroadcaster.refreshInBackground("one");
    calendarBroadcaster.refreshInBackground("two");
    await (calendarBroadcaster as unknown as { inFlight: Promise<unknown> | null }).inFlight;
    await new Promise((resolve) => setImmediate(resolve));
    const said = heard.text("log", "warn").filter((l) => l.includes("v-folded") && l.includes("could not be refreshed"));
    assert.equal(said.length, 1, `folded callers wrote ${said.length} lines: ${JSON.stringify(said)}`);
  });
});

describe("an outage that spans folded passes", () => {
  it("is written at least once, not swallowed by the pass that is not returned", async (t) => {
    const heard = recordConsole(t);
    (stageController as unknown as { state: { views: View[] } }).state = {
      ...stageController.getState(),
      views: [{ id: "v-always", name: "Always", kind: "calendar", createdAt: "" }] as View[],
    };
    answer = () => {
      throw new Error("planning center unreachable");
    };
    calendarBroadcaster.refreshInBackground("one");
    calendarBroadcaster.refreshInBackground("two");
    await (calendarBroadcaster as unknown as { inFlight: Promise<unknown> | null }).inFlight;
    await new Promise((resolve) => setImmediate(resolve));
    const said = heard.text("log", "warn").filter((l) => l.includes("v-always") && l.includes("could not be refreshed"));
    assert.ok(said.length >= 1, "a view failing on both folded passes wrote nothing");
  });
});

describe("two refreshes at once", () => {
  it("THE GUARD: the wall does not revert to what the slower read saw", async () => {
    // The settings picker fires a forced refresh per toggle and does not wait
    // for it. Two clicks in quick succession therefore put two reads of Planning
    // Center in the air, and whichever finished LAST wrote `latest` and
    // broadcast — which is the FIRST one whenever it is the slower. The operator
    // watched the month they had just filtered revert in front of them, with
    // nothing failing and nothing logged.
    let releaseFirst!: (g: CalendarGrid) => void;
    let calls = 0;
    answer = () => {
      calls++;
      // The first read hangs until this test lets it go; the second is instant.
      if (calls === 1) return new Promise<CalendarGrid>((r) => (releaseFirst = r));
      return grid(["Fresh"]);
    };

    const first = calendarBroadcaster.refresh();
    const second = calendarBroadcaster.refresh(true);

    assert.equal(
      reads,
      1,
      `${reads} reads of Planning Center were in the air at once; a refresh must wait for the one already running`,
    );

    releaseFirst(grid(["Stale"]));
    await Promise.all([first, second]);

    assert.equal(reads, 2, `the trailing pass ran ${reads - 1} times, not once`);
    assert.equal(
      calendarBroadcaster.getLatest()["v-cal"].days[0].events[0].name,
      "Fresh",
      "the grid reverted to the month the slower, earlier read had seen",
    );
  });

  it("many arrivals during one read collapse into ONE trailing pass", async () => {
    // An exact count, not a ceiling: the coalesce is the whole point, and five
    // toggles must not become five reads of Planning Center.
    let releaseFirst!: (g: CalendarGrid) => void;
    let calls = 0;
    answer = () => {
      calls++;
      if (calls === 1) return new Promise<CalendarGrid>((r) => (releaseFirst = r));
      return grid(["Fresh"]);
    };

    const waiting = [
      calendarBroadcaster.refresh(),
      calendarBroadcaster.refresh(true),
      calendarBroadcaster.refresh(),
      calendarBroadcaster.refresh(true),
      calendarBroadcaster.refresh(),
    ];
    releaseFirst(grid(["Stale"]));
    await Promise.all(waiting);

    assert.equal(reads, 2, `five overlapping refreshes read Planning Center ${reads} times`);
    assert.equal(calendarBroadcaster.getLatest()["v-cal"].days[0].events[0].name, "Fresh");
  });

  // A refresh landing in the microtasks between the last pass's trailing check
  // and the clearing of the in-flight mark joined a pass that had finished:
  // no read happened, and a filter change resolved with the old grid. Every
  // depth from the broadcast on is tried, since which one is the gap depends
  // on how many awaits sit between the broadcast and the return.
  for (let depth = 0; depth <= 6; depth++) {
    it(`a refresh ${depth} microtasks after a broadcast still reads (no gap after the last pass)`, async () => {
      answer = () => grid(["Before"]);
      let late: Promise<unknown> | null = null;
      onFrame = (channel) => {
        if (channel !== CALENDAR_CHANNEL || late) return;
        answer = () => grid(["After"]);
        let hop = () => {
          late = calendarBroadcaster.refresh(true);
        };
        for (let i = 0; i < depth; i++) {
          const next = hop;
          hop = () => queueMicrotask(next);
        }
        queueMicrotask(hop);
      };
      try {
        await calendarBroadcaster.refresh(true);
        for (let i = 0; i < 20 && !late; i++) await Promise.resolve();
        assert.ok(late, "precondition: the late refresh was made");
        await late;
      } finally {
        onFrame = null;
      }
      assert.equal(reads, 2, `the late refresh joined a finished pass and read nothing (${reads} reads)`);
      assert.equal(calendarBroadcaster.getLatest()["v-cal"].days[0].events[0].name, "After");
    });
  }

  it("a forced arrival still forces the pass it is folded into", async () => {
    // The gate is shut, so only `force` can make the trailing pass read at all.
    // Losing the flag on the way through the coalesce would leave the operator's
    // filter change unapplied on an unwatched building.
    setSubscriberCheck(() => false);
    try {
      let releaseFirst!: (g: CalendarGrid) => void;
      let calls = 0;
      answer = () => {
        calls++;
        if (calls === 1) return new Promise<CalendarGrid>((r) => (releaseFirst = r));
        return grid(["Fresh"]);
      };

      const first = calendarBroadcaster.refresh(true);
      const second = calendarBroadcaster.refresh(true);
      releaseFirst(grid(["Stale"]));
      await Promise.all([first, second]);

      assert.equal(reads, 2, `the forced trailing pass was gated out (${reads} reads)`);
      assert.equal(calendarBroadcaster.getLatest()["v-cal"].days[0].events[0].name, "Fresh");
    } finally {
      setSubscriberCheck(() => true);
    }
  });
});

describe("what the grid is built from changing", () => {
  // The grid is built under one Planning Center organization and one zone's day
  // buckets. Connecting or clearing credentials, or moving the app time zone,
  // left the walls on the old grid for up to three minutes. Driven through the
  // real controller setters; only the read of Planning Center is replaced.
  const ctl = stageController as unknown as {
    refreshServiceWindows: () => Promise<void>;
  };

  /** The read a change started, if one did. refresh() sets inFlight synchronously. */
  /** Waits out a pass still running and says whether Planning Center was read
   *  since `reads` was last reset. A pass can finish before the caller looks,
   *  so the in-flight mark alone cannot say a read happened. */
  async function startedRead(): Promise<boolean> {
    const running = (calendarBroadcaster as unknown as { inFlight: Promise<unknown> | null }).inFlight;
    if (running) await running;
    return reads > 0;
  }

  beforeEach(() => {
    ctl.refreshServiceWindows = async () => {};
    setPcoAccount(pcoHttp, null, null);
  });

  it("connecting credentials refreshes the grid once", async () => {
    pcoHttp.configure("app-1", "secret-1");
    assert.equal(await startedRead(), true);
    assert.equal(reads, 1);
    assert.equal(frames.length, 1);
  });

  it("clearing credentials refreshes the grid once", async () => {
    pcoHttp.configure("app-1", "secret-1");
    await startedRead();
    reads = 0;
    pcoHttp.configure(null, null);
    assert.equal(await startedRead(), true);
    assert.equal(reads, 1);
  });

  it("applying the same credentials again refreshes nothing", async () => {
    pcoHttp.configure("app-1", "secret-1");
    await startedRead();
    reads = 0;
    pcoLive.setCountdownTarget("service-time");
    pcoHttp.configure("app-1", "secret-1");
    assert.equal(await startedRead(), false);
    assert.equal(reads, 0);
  });

  it("changing the app time zone refreshes the grid once; saving the same zone again does not", async () => {
    await stageController.setTimezone("America/Chicago");
    await startedRead();
    reads = 0;
    await stageController.setTimezone("America/New_York");
    assert.equal(await startedRead(), true);
    assert.equal(reads, 1);
    reads = 0;
    await stageController.setTimezone("America/New_York");
    assert.equal(await startedRead(), false);
    assert.equal(reads, 0);
  });

  it("a change does not force past the subscriber gate", async () => {
    setSubscriberCheck(() => false);
    pcoHttp.configure("app-2", "secret-2");
    await startedRead();
    setSubscriberCheck(() => true);
    assert.equal(reads, 0);
  });

  it("a secret rotated under the same app id refreshes the grid", async () => {
    pcoHttp.configure("app-1", "secret-1");
    await startedRead();
    reads = 0;
    pcoHttp.configure("app-1", "secret-2");
    assert.equal(await startedRead(), true);
    assert.equal(reads, 1);
  });

  it("Refresh now refreshes the grid; the unattended tick does not", async (t) => {
    recordConsole(t);
    (stageController as unknown as { state: Record<string, unknown> }).state = {
      ...stageController.getState(),
      planMode: "manual",
      planId: null,
      serviceTypeId: null,
      views: [{ id: "v-cal", name: "Office Calendar", kind: "calendar", createdAt: "" }],
    };
    await stageController.refresh(false);
    assert.equal(await startedRead(), false);
    await stageController.refresh(true);
    await startedRead();
    assert.equal(reads, 1);
  });

  it("Refresh now's wall refresh reads after the calendar cache was cleared", async (t) => {
    recordConsole(t);
    (stageController as unknown as { state: Record<string, unknown> }).state = {
      ...stageController.getState(),
      planMode: "manual",
      planId: null,
      serviceTypeId: null,
      views: [{ id: "v-cal", name: "Office Calendar", kind: "calendar", createdAt: "" }],
    };
    const { pcoCalendarService } = await import("./pco-calendar-service.js");
    let cleared = false;
    const realClear = pcoCalendarService.clearCache.bind(pcoCalendarService);
    pcoCalendarService.clearCache = () => {
      cleared = true;
      realClear();
    };
    let clearedAtRead: boolean | null = null;
    answer = () => {
      clearedAtRead ??= cleared;
      return grid([]);
    };
    try {
      await stageController.refresh(true);
      await startedRead();
    } finally {
      pcoCalendarService.clearCache = realClear;
    }
    assert.equal(clearedAtRead, true, "the walls read the calendar client's stale cache");
  });

  it("any settings write that moves the zone refreshes the grid, not only the zone route", async () => {
    // Every path in and out of settings funnels through syncTimeZone. A restore is
    // not driven here: it writes the file and the process exits about a second
    // later, so there is no live grid left to tell.
    await settingsStore.patch({ timezone: "America/Chicago" });
    await startedRead();
    reads = 0;
    await settingsStore.patch({ timezone: "Pacific/Auckland" });
    assert.equal(await startedRead(), true);
    assert.equal(reads, 1);
    reads = 0;
    await settingsStore.patch({ timezone: "Pacific/Auckland" });
    assert.equal(await startedRead(), false);
  });
});
