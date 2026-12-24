// The Trends card's own behaviour: the sparkline's flat case, the percentage
// spelling, and what it says when the milestone list will not load.
//
// WHAT IS NOT ASSERTED HERE, AND WHY. jsdom lays nothing out and loads no
// stylesheet: the tile grid's wrap, the chart's measured width (every
// offsetWidth is 0, so it draws at its 640px default), and whether a milestone
// label collides with its neighbour are all invisible to it, and were driven in
// Chrome at 1280 and 600 in both themes against a real three-month archive. The
// arithmetic behind the tiles is in trends.test.ts.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle } from "../../../test-dom.js";

const teardown = installRenderDom();

// jsdom's getBoundingClientRect is all zeros, and the chart REFUSES to map a
// pointer against a zero-width box — it would map every x to NaN. Give every
// element a box so a pointer move over the plot means an instant. The chart's
// own WIDTH still comes from `clientWidth`, which jsdom leaves at 0, so it
// draws at its 640px default: SVG_W matches that on purpose.
const SVG_W = 640;
Object.defineProperty(Element.prototype, "getBoundingClientRect", {
  configurable: true,
  value() {
    return { left: 0, top: 0, right: SVG_W, bottom: 217, width: SVG_W, height: 217, x: 0, y: 0, toJSON() {} };
  },
});

const { render, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { Sparkline } = await import("./sparkline.js");
const { TrendsCard, pctChange, pctLabel, basisLabel, noPriorCaption } = await import("./trends-card.js");
type TrendClock = import("./trends.js").TrendClock;
const { TooltipProvider } = await import("../../../test-fixtures/tooltip-with-queries.js");
type TrendRecording = import("./trends.js").TrendRecording;

afterEach(() => {
  cleanup();
  // The series toggle is a localStorage preference; one test's untick would
  // otherwise be the next test's starting state.
  try { localStorage.clear(); } catch { /* jsdom always has one */ }
});
after(() => {
  cleanup();
  teardown();
});

/** The y of each point in a sparkline's `d`, in order. */
function ys(container: HTMLElement): number[] {
  const d = container.querySelector("[data-sparkline]")?.getAttribute("d") ?? "";
  return [...d.matchAll(/[ML][\d.]+,([\d.]+)/g)].map((m) => Number(m[1]));
}

describe("a sparkline that does not move", () => {
  test("one value draws down the middle", () => {
    const r = render(React.createElement(Sparkline, { values: [900], height: 28, label: "one" }));
    assert.deepEqual(ys(r.container), [14, 14], "a single reading is a flat rule at the middle");
    r.unmount();
  });

  test("eight identical values draw down the middle too", () => {
    // `span = hi - lo || 1` put a flat series on the FLOOR of the box, which
    // reads as the worst eight weeks on record rather than as eight weeks that
    // did not move. The comment already promised the middle; only the
    // single-value branch did it.
    const r = render(React.createElement(Sparkline, { values: Array(8).fill(1200), height: 28, label: "flat" }));
    assert.deepEqual(ys(r.container), Array(8).fill(14), "a flat series must not sit on the floor");
    r.unmount();
  });

  test("a series that DOES move still spans the box", () => {
    // The positive half: the fix must not flatten a real series to the middle.
    const r = render(React.createElement(Sparkline, { values: [100, 200, 300], height: 28, label: "rising" }));
    const seen = ys(r.container);
    assert.equal(seen[0], 26, "the lowest reading sits at the bottom, inside the 2px inset");
    assert.equal(seen[2], 2, "the highest sits at the top");
    r.unmount();
  });
});

describe("how a change reads", () => {
  test("it is a PERCENTAGE, and a zero carries no sign", () => {
    // Percentage, not an absolute figure — this card printed an absolute
    // change for a while; see pctChange's own comment for why it came back. A
    // sign in front of zero claims a direction the number denies, and which
    // of "+0%" and "−0%" you got depended on the sign of a difference too
    // small to print.
    // One case per line, so two branches adding different ones merge cleanly.
    assert.deepEqual(
      [
        [0, 0],
        [0.4, 0],
        [-0.4, 0],
        [8, 0],
        [-8, 0],
        [8.44, 1],
        [-8.44, 1],
        [0.04, 1],
      ].map(([pct, dp]) => [pct, pctLabel(pct as number, dp as number)]),
      [
        [0, "0%"],
        [0.4, "0%"],
        [-0.4, "0%"],
        [8, "+8%"],
        [-8, "−8%"],
        [8.44, "+8.4%"],
        [-8.44, "−8.4%"],
        [0.04, "0.0%"],
      ],
    );
  });

  test("a basis of zero or less produces no percentage", () => {
    // An absolute difference never had to guard this: 10 minus 0 is a fine
    // number. Dividing by it is not — a NEW failure mode this figure
    // introduces on top of it. Every basis that reaches here in production
    // already cleared trends.ts's COMPARABLE_ABOVE, so this is a second,
    // explicit floor rather than the only one.
    assert.deepEqual(
      [
        pctChange(110, 100, 0),
        pctChange(90, 0, 0),
        pctChange(90, -10, 0),
      ],
      [10, null, null],
    );
  });

  test("the percentage is taken from the tile's own two ROUNDED numbers", () => {
    // Taken from the raw figures, a percentage prints a residual beside two
    // numbers that read identically on screen. 99.6 and 100.4 both round to
    // 100 at whole-point precision — the tile must read 0% — while the RAW
    // ratio, (99.6 - 100.4) / 100.4, is a real −0.8% that would print "−1%"
    // at the same precision: a visible, wrongly-signed change beside two
    // numbers a reader cannot tell apart.
    assert.equal(pctChange(99.6, 100.4, 0), 0, "two figures that round to 100 must compare at exactly 0%");
  });

  test("the change is a percentage of the tile's own two ROUNDED numbers", async () => {
    // The rounding-order fix itself is proven at the unit level above. This is
    // the end-to-end sanity check, through the real render: two figures that
    // land on the SAME number print an unsigned 0%, not a signed residual.
    const view = await renderCard(straddlingRound());
    const tile = view.container.querySelector("[data-trend-tile]")!;
    const headline = tile.querySelector("[data-trend-latest]")!.textContent;
    const change = tile.querySelector("[data-trend-change]")!.textContent ?? "";
    view.unmount();
    assert.equal(headline, "1,000");
    assert.ok(
      change.startsWith("0% "),
      `two equal figures must read 0%, not "${change}"`,
    );
  });

  test("up is green and down is red — not the series colour", async () => {
    // The direction is the thing being read. The series colour is already on
    // the sparkline beside it, and spending it twice on one tile left the
    // direction with no colour at all.
    const up = await renderCard(longRun("weekend", 1000));
    const upClass = up.container.querySelector("[data-trend-change]")?.className ?? "";
    up.unmount();
    try { localStorage.clear(); } catch { /* jsdom always has one */ }

    // The same fixture reversed: sixteen weeks falling.
    const falling = longRun("weekend", 1000).map((r, i, a) => ({
      ...r,
      peakOccupancy: a[a.length - 1 - i].peakOccupancy,
    }));
    const down = await renderCard(falling);
    const downText = down.container.querySelector("[data-trend-change]")?.textContent ?? "";
    const downClass = down.container.querySelector("[data-trend-change]")?.className ?? "";
    down.unmount();

    assert.ok(upClass.includes("text-ok-11"), `a rise is not green: ${upClass}`);
    assert.ok(downText.startsWith("−"), `the fixture did not fall: ${downText}`);
    assert.ok(downClass.includes("text-danger-11"), `a fall is not red: ${downClass}`);
  });

  test("noPriorCaption tells a real zero apart from no prior window at all", () => {
    // Unreachable through this card's own tiles today (every basis that
    // reaches one already cleared COMPARABLE_ABOVE > 0), and reachable
    // through baptisms/trends-card.tsx's "Baptized per service" tile, which
    // shares this exact function. Unit-tested here regardless, since the
    // render path that would prove it cannot be driven with real data.
    assert.equal(noPriorCaption(true), "prior window averaged 0");
    assert.equal(noPriorCaption(false), "no prior window yet");
  });
});

describe("a day with three services", () => {
  /** The number of points a drawn line carries — one `M` or `L` each. */
  function nodesOn(view: ReturnType<typeof render>, id: string): number {
    const d = view.container.querySelector(`[data-series-line="${id}"]`)?.getAttribute("d") ?? "";
    return [...d.matchAll(/[ML]/g)].length;
  }

  /** The chart's y-axis labels, as numbers. */
  function axis(view: ReturnType<typeof render>): number[] {
    return [...view.container.querySelectorAll("text")]
      .map((n) => (n.textContent ?? "").replace(/,/g, ""))
      .filter((t) => /^\d+$/.test(t))
      .map(Number);
  }

  test("adds up into one point, on the tile AND on the line", async () => {
    // A church running a 9, an 11 and a 6 at 1,400 / 700 / 1,100 had 3,200
    // people that Sunday. The card used to print 1,400 — the busiest of the
    // three — on the tile and plot the same, so a day's second and third
    // services were nowhere on the page.
    //
    // WHAT THIS CANNOT SEE: the drawn pixels. jsdom loads no stylesheet, so the
    // chart falls back to its 640px default and the plot's real shape is
    // invisible. What it CAN read is what was handed to the SVG — how many
    // points the path carries and how high the axis had to reach — and those
    // are what a summed day changes. Driven in Chrome at 1440 as well.
    const view = await renderCard(threeServicesADay());
    const tile = view.container.querySelector('[data-trend-tile="weekend"]')!;
    assert.equal(
      tile.querySelector("[data-trend-latest]")?.textContent,
      "3,200",
      "the tile is still showing one service of the day",
    );
    assert.equal(nodesOn(view, "weekend"), 5, "the line drew a node per recording, not per day");
    // The axis had to make room for a summed day. A plot of the busiest service
    // alone tops out around 1,400 and could never reach here.
    assert.ok(
      Math.max(...axis(view)) >= 3200,
      `the line is not plotting day totals — the axis only reaches ${Math.max(...axis(view))}`,
    );
    // AND IT SAYS WHICH DAY. "latest day" is relative: a type that has not
    // recorded for three weeks shows a three-week-old figure, and without the
    // date nothing on screen says so. The fixture's last Sunday is the fifth
    // from 4 Jan 2026 — 1 Feb — and the tile must name it rather than any other
    // day in the window.
    const dated = tile.querySelector("[data-trend-latest-date]")?.textContent ?? "";
    assert.ok(dated, `the tile does not say which day it is showing: ${tile.textContent}`);
    assert.equal(
      dated,
      new Date("2026-02-01T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      "the tile is dated some other day than the one its figure came from",
    );
    view.unmount();
  });

  test("a level prints the tenth it has: 113.91 reads 113.9 dB, not 114.0 dB", async () => {
    const recs = threeServicesADay().map((r, i, all) => ({
      ...r,
      // The last Sunday's loudest service is 113.91; the earlier four peak at 111.73.
      peakDb: i >= all.length - 3 ? [96, 99, 113.91][i - (all.length - 3)] : [96, 99, 111.73][i % 3],
    }));
    const view = await renderCard(recs);
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-trend-measure="sound"]')!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(
      view.container.querySelector('[data-trend-tile="weekend"] [data-trend-latest]')?.textContent,
      "113.9 dB",
    );
    view.unmount();
  });

  test("but its LEVEL is one recording's, on the tile and on the line", async () => {
    // Decibels do not add. Three services at 96, 99 and 104 are a 104 dB day,
    // and summing them would put 299 dB on the card and an axis to match.
    const view = await renderCard(threeServicesADay());
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[data-trend-measure="sound"]')!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(
      view.container.querySelector('[data-trend-tile="weekend"] [data-trend-latest]')?.textContent,
      "104.0 dB",
    );
    assert.equal(nodesOn(view, "weekend"), 5, "the line drew a node per recording, not per day");
    assert.deepEqual(
      axis(view).filter((v) => v > 120),
      [],
      `the sound axis is framing summed levels: ${axis(view).join(", ")}`,
    );
    view.unmount();
  });

});

describe("a Sunday morning on the card", () => {
  const DAY = 24 * 60 * 60_000;
  const FIRST = Date.parse("2026-01-04T15:00:00Z");
  const GAP = 2 * 60 * 60_000;

  /**
   * Six finished Sundays of 1,000 + 500 + 800, then a seventh part way through:
   * `done` of its three ended, and the next one on air if `running`. Anything
   * after that has no record, because a service that has not started has not
   * recorded anything.
   *
   * The slices differ deliberately — first-one 1,000, first-two 1,500, whole day
   * 2,300 — so a comparison taken at the wrong one cannot come out right by
   * accident.
   */
  function partSunday(done: number, running: boolean): TrendRecording[] {
    const out: TrendRecording[] = [];
    for (let w = 0; w < 7; w++) {
      const day = FIRST + w * 7 * DAY;
      const peaks = w === 6 ? [1100, 600, 900] : [1000, 500, 800];
      const upTo = w < 6 ? 3 : Math.min(done + (running ? 1 : 0), 3);
      peaks.slice(0, upTo).forEach((peak, i) => {
        out.push({
          serviceKey: `weekend:${w}:${i}`,
          serviceTypeId: "weekend",
          serviceTypeName: "Weekend",
          serviceDate: new Date(day).toISOString().slice(0, 10),
          t: day + i * GAP,
          seriesTitle: null,
          peakOccupancy: peak,
          peakDb: null,
          complete: w < 6 || i < done,
        });
      });
    }
    return out;
  }

  /** That seventh Sunday's clock: three services on the plan, `at` running. */
  function clockAt(at: number): TrendClock {
    const day = FIRST + 6 * 7 * DAY;
    return {
      now: day + at * GAP + 30 * 60_000,
      today: new Date(day).toISOString().slice(0, 10),
      serviceTimesToday: [0, 1, 2].map((i) => day + i * GAP),
    };
  }

  const change = (view: ReturnType<typeof render>) =>
    (view.container.querySelector('[data-trend-tile="weekend"] [data-trend-change]')?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const figure = (view: ReturnType<typeof render>) =>
    view.container.querySelector('[data-trend-tile="weekend"] [data-trend-latest]')?.textContent;

  test("service two of three running: it counts, against prior first TWOs", async () => {
    // The defect this exists for: a Sunday morning reading against a basis of
    // 2,300 — the whole church appearing to halve, every week, until the
    // evening service ends. N is services STARTED, so the day climbs while the
    // second fills rather than sitting flat on the first.
    //
    // The basis reads 12, not 6: the SAME six prior Sundays as the whole-day
    // case below, but a first-two slice of them is 12 services, not 18 — a
    // count of DAYS could not tell the two bases apart, and used to read 6
    // for both.
    const view = await renderCard(partSunday(1, true), { clock: clockAt(1) });
    assert.equal(figure(view), "1,700", "1,100 finished plus the 600 in the room now");
    assert.equal(change(view), "+13% vs 12 prior services", `the tile read "${change(view)}"`);
    view.unmount();
  });

  test("the LAST service running: it counts live, against whole days", async () => {
    // Same six prior Sundays as the case above; their WHOLE totals are 18
    // services, not the 12 a first-two slice of them is worth.
    const view = await renderCard(partSunday(2, true), { clock: clockAt(2) });
    assert.equal(figure(view), "2,600", "the service on air is not in the figure");
    assert.equal(change(view), "+13% vs 18 prior services", `the tile read "${change(view)}"`);
    view.unmount();
  });

  test("and the tile does not move when that service ends", async () => {
    // Deliberate continuity: only the dash and the provisional node go away.
    const live = await renderCard(partSunday(2, true), { clock: clockAt(2) });
    const before = [figure(live), change(live)];
    live.unmount();
    try { localStorage.clear(); } catch { /* jsdom always has one */ }
    const done = await renderCard(partSunday(3, false), { clock: clockAt(3) });
    assert.deepEqual([figure(done), change(done)], before, "the tile jumped when the last service ended");
    done.unmount();
  });

  test("the label is one number, in services — singular only at exactly one", () => {
    // basisLabel no longer takes a mode: counting the basis in services
    // already carries the earlier-services/whole-day distinction (see the two
    // tests above, 12 against 18 on the SAME six prior Sundays), so the
    // sentence around the number is one shape for every state. One case per
    // line, sorted, so two branches adding different ones merge cleanly.
    assert.deepEqual(
      [1, 2, 3, 12, 18, 22].map(basisLabel),
      [
        "1 prior service",
        "2 prior services",
        "3 prior services",
        "12 prior services",
        "18 prior services",
        "22 prior services",
      ],
    );
  });

  test("the segment into the running day is DASHED, and every earlier one is not", async () => {
    // A solid line into a Sunday whose evening service is half over says the
    // church collapsed. Dashed, with a hollow node, it reads "not done yet".
    //
    // WHAT THIS CANNOT SEE: the dashes. jsdom paints nothing. What it CAN read
    // is what was handed to the SVG — which path carries the dash array, which
    // node is marked, and that the solid path stops one point short. Driven in
    // Chrome at 1440.
    const view = await renderCard(partSunday(2, true), { clock: clockAt(2) });
    const solid = view.container.querySelector('[data-series-line="weekend"]');
    const prov = view.container.querySelector('[data-series-provisional="weekend"]');
    assert.ok(prov, "the day on air has no provisional segment");
    assert.ok(prov.querySelector("[data-provisional-node]"), "the provisional node is missing");
    assert.match(
      prov.querySelector("path")?.getAttribute("stroke-dasharray") ?? "",
      /\d/,
      "the provisional segment is not dashed",
    );
    assert.equal(
      solid?.getAttribute("stroke-dasharray"),
      null,
      "the whole line went dashed, not just the segment into the day on air",
    );
    // Seven days of data, six of them on the solid line: the newest comes off it
    // and is drawn by the dashed segment instead.
    assert.equal([...(solid?.getAttribute("d") ?? "").matchAll(/[ML]/g)].length, 6);
    view.unmount();
  });

  test("a day with EARLIER services still to run is dashed too", async () => {
    // Driven in Chrome and it is why this exists: with one of three done the
    // line plunged from ~3,500 to 1,252 in a SOLID stroke, drawing the collapse
    // the tile beside it spends its whole label denying. Dashed, the same node
    // reads "not done yet".
    const view = await renderCard(partSunday(1, true), { clock: clockAt(1) });
    const prov = view.container.querySelector('[data-series-provisional="weekend"]');
    assert.ok(prov, "a part-finished day is drawn as if it were final");
    assert.match(prov.querySelector("path")?.getAttribute("stroke-dasharray") ?? "", /\d/);
    // And it counts the service on air, from the second position as from the last.
    assert.equal(figure(view), "1,700");
    view.unmount();
  });

  test("a finished day carries no provisional segment at all", async () => {
    const view = await renderCard(partSunday(3, false), { clock: clockAt(3) });
    assert.equal(
      view.container.querySelectorAll("[data-series-provisional]").length,
      0,
      "a finished day is still drawn as if it were running",
    );
    assert.equal([...(view.container.querySelector('[data-series-line="weekend"]')?.getAttribute("d") ?? "").matchAll(/[ML]/g)].length, 7);
    view.unmount();
  });

  test("a live attendance update moves the node and the tile together", async () => {
    // It updates through the morning off the page's own attendance channel; the
    // card re-renders with a bigger figure on the service that is on air.
    const at = (peak: number) =>
      partSunday(2, true).map((r) =>
        r.serviceKey === "weekend:6:2" ? { ...r, peakOccupancy: peak } : r,
      );
    // AGAINST THE PRIOR DAYS IN THE SAME RENDER, not against the other render's
    // pixels: the y axis reframes as the figure grows, so two absolute `cy`
    // values from two charts can land on the same number while the node has
    // genuinely moved. A 2,000 day sits BELOW a 2,300 one and a 2,600 day sits
    // above it, and that is true whatever the axis did.
    const nodeVsPriorDay = (view: ReturnType<typeof render>) => {
      const node = Number(view.container.querySelector("[data-provisional-node]")?.getAttribute("cy"));
      const d = view.container.querySelector('[data-series-line="weekend"]')?.getAttribute("d") ?? "";
      const ys = [...d.matchAll(/[ML][\d.]+,([\d.]+)/g)].map((m) => Number(m[1]));
      return { node, priorDay: ys[ys.length - 1] };
    };
    const early = await renderCard(at(300), { clock: clockAt(2) });
    assert.equal(figure(early), "2,000", "1,100 + 600 + 300 in the room so far");
    const low = nodeVsPriorDay(early);
    assert.ok(low.node > low.priorDay, `2,000 should sit below a 2,300 day: ${JSON.stringify(low)}`);
    early.unmount();
    try { localStorage.clear(); } catch { /* jsdom always has one */ }
    const later = await renderCard(at(900), { clock: clockAt(2) });
    assert.equal(figure(later), "2,600", "the figure did not climb with the room");
    const high = nodeVsPriorDay(later);
    assert.ok(high.node < high.priorDay, `2,600 should sit above a 2,300 day: ${JSON.stringify(high)}`);
    later.unmount();
  });
});

describe("the range control", () => {
  test("offers All, and it draws every day", async () => {
    const view = await renderCard(longRun("weekend", 1000));
    const labels = [...view.container.querySelectorAll('[role="group"][aria-label="Trend range"] button')]
      .map((b) => (b.textContent ?? "").trim());
    // One entry per line, so two branches adding different ranges conflict.
    assert.deepEqual(labels, ["8w", "16w", "52w", "All"]);
    view.unmount();
  });

  test("the SUBTITLE names the range, and every choice reads differently", async () => {
    // The card carried three numbers for one thing and no two agreed: the
    // subtitle said "last 8 days" (the sparkline's window), the tile said
    // "vs 11 full days", and the chart drew everything. Caught in Chrome with
    // All selected; the subtitle is the one that was lying.
    //
    // EXACT, one line per choice, so a range added on one branch and a wording
    // change on another cannot merge into a green suite that says nothing.
    const view = await renderCard(longRun("weekend", 1000));
    const read = async (label: string) => {
      const b = [...view.container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Trend range"] button')]
        .find((x) => (x.textContent ?? "").trim() === label);
      assert.ok(b, `no ${label} button`);
      await act(async () => {
        b.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      return (view.container.querySelector("[data-trends-subtitle]")?.textContent ?? "")
        .replace(/\s+/g, " ").trim();
    };
    assert.deepEqual(
      [
        await read("8w"),
        await read("16w"),
        await read("52w"),
        await read("All"),
      ],
      [
        "Attendance per service type, each day's services added up · last 8 weeks, drawn and compared · milestones from your list and series changes",
        "Attendance per service type, each day's services added up · last 16 weeks, drawn and compared · milestones from your list and series changes",
        "Attendance per service type, each day's services added up · last 52 weeks, drawn and compared · milestones from your list and series changes",
        "Attendance per service type, each day's services added up · every recorded day, drawn and compared · milestones from your list and series changes",
      ],
    );
    view.unmount();
  });

  test("changing it changes the basis AND the count the label reports", async () => {
    // One control for the chart and the tile. `longRun` is sixteen weekly days,
    // so an 8-week range reaches eight of the fifteen prior ones and All reaches
    // all fifteen.
    const view = await renderCard(longRun("weekend", 1000));
    const pick = async (label: string) => {
      const b = [...view.container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Trend range"] button')]
        .find((x) => (x.textContent ?? "").trim() === label);
      assert.ok(b, `no ${label} button`);
      await act(async () => {
        b.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      return (view.container.querySelector("[data-trend-change]")?.textContent ?? "").replace(/\s+/g, " ").trim();
    };
    const eight = await pick("8w");
    const all = await pick("All");
    // Absolute +4 against a basis of 1,011 and +8 against 1,007 — small
    // percentages of a large basis, and one service a week so the basis in
    // SERVICES is the same 8 and 15 the basis in days used to read.
    assert.equal(eight, "0% vs 8 prior services", `8w read "${eight}"`);
    assert.equal(all, "+1% vs 15 prior services", `All read "${all}"`);
    view.unmount();
  });

  test("All is remembered across a remount", async () => {
    const first = await renderCard(longRun("weekend", 1000));
    const b = [...first.container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Trend range"] button')]
      .find((x) => (x.textContent ?? "").trim() === "All")!;
    await act(async () => {
      b.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(localStorage.getItem("history:trendRangeWeeks"), "all");
    cleanup();
    const second = await renderCard(longRun("weekend", 1000));
    assert.equal(
      [...second.container.querySelectorAll('[role="group"][aria-label="Trend range"] button')]
        .find((x) => x.getAttribute("aria-pressed") === "true")?.textContent?.trim(),
      "All",
      "the card came back on 16w after the operator chose All",
    );
    second.unmount();
  });
});


describe("a milestone's scope, from the store to the drawn mark", () => {
  test("the card hands the chart the service type the milestone was scoped to", () => {
    // The one leg neither trends.test.ts nor the chart's own tests can see:
    // `serviceTypeId` survives the derivation and the chart honours `seriesId`,
    // and between them sits this component, which dropped the field on the way
    // across. Both halves were green while a milestone scoped to the Youth
    // service drew across the Weekend line.
    return withCard(async (view) => {
      const marks = [...view.container.querySelectorAll("[data-milestone]")];
      assert.ok(marks.length > 0, "no marks drawn at all, so this asserts nothing");
      const scoped = marks.find((g) => g.querySelector("title")?.textContent === "Youth moved");
      assert.ok(scoped, `the scoped milestone was not drawn: ${marks.map((g) => g.querySelector("title")?.textContent).join(", ")}`);
      assert.equal(
        scoped.getAttribute("data-milestone-series"),
        "weekend",
        "the scope was dropped between the store and the chart",
      );
    });
  });
});

describe("switching a service type off", () => {
  test("takes its scoped milestone with it, and leaves the unscoped one", () => {
    // The rule lives in the chart and is proved there; what this proves is that
    // it is REACHABLE. The Trends chart shipped with a plain legend and no
    // toggle, so a milestone scoped to one type could never be seen scoping
    // anything — the behaviour was correct and unusable.
    return withCard(async (view) => {
      const toggle = view.container.querySelector<HTMLButtonElement>('[data-series-toggle="weekend"]');
      assert.ok(toggle, "the legend is not a toggle, so the scope rule is unreachable");
      assert.ok(
        [...view.container.querySelectorAll("[data-milestone]")].some(
          (g) => g.getAttribute("data-milestone-series") === "weekend",
        ),
        "the scoped mark was not drawn to begin with",
      );
      await act(async () => {
        toggle.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.deepEqual(
        [...view.container.querySelectorAll("[data-milestone]")].map((g) => g.getAttribute("data-milestone-series")),
        [],
        "the scoped mark stayed after its series went",
      );
    });
  });
});

describe("the measure switch", () => {
  const click = async (view: ReturnType<typeof render>, measure: string) => {
    const b = view.container.querySelector<HTMLButtonElement>(`[data-trend-measure="${measure}"]`);
    assert.ok(b, `no ${measure} button`);
    await act(async () => {
      b.click();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  test("defaults to attendance, and the tiles read as counts", async () => {
    const view = await renderCard(alternating());
    assert.equal(
      view.container.querySelector('[data-trend-measure="attendance"]')?.getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(view.container.querySelector("[data-trend-latest]")?.textContent, "1,000");
  });

  test("switching to sound puts the tiles in decibels", async () => {
    const view = await renderCard(alternating());
    await click(view, "sound");
    const avg = view.container.querySelector("[data-trend-latest]")?.textContent ?? "";
    assert.match(avg, /^[\d.]+ dB$/, `the tile did not switch to decibels: "${avg}"`);
    assert.equal(
      view.container.querySelector('[data-trend-measure="sound"]')?.getAttribute("aria-pressed"),
      "true",
    );
  });

  test("the choice is remembered across a remount", async () => {
    const first = await renderCard(alternating());
    await click(first, "sound");
    assert.equal(localStorage.getItem("history:trendMeasure"), "sound");
    cleanup();
    const second = await renderCard(alternating());
    assert.equal(
      second.container.querySelector('[data-trend-measure="sound"]')?.getAttribute("aria-pressed"),
      "true",
      "the card came back on attendance after the operator chose sound",
    );
    assert.match(second.container.querySelector("[data-trend-latest]")?.textContent ?? "", /dB$/);
  });

  test("the axis is a dB band, never anchored at zero", async () => {
    // A count axis floors at 0 and a dB axis must not: 0 dB is not a floor a
    // sound chart has, and a plot from 0 to 100 flattens the ~20 dB band a
    // service actually lives in to nothing.
    const view = await renderCard(alternating());
    const labels = () =>
      [...view.container.querySelectorAll("text")]
        .map((n) => n.textContent ?? "")
        .filter((t) => /^[\d,]+$/.test(t));
    assert.ok(labels().includes("0"), `the attendance axis should floor at 0: ${labels().join(",")}`);
    await click(view, "sound");
    const dbLabels = labels().map(Number);
    assert.ok(dbLabels.length >= 2, `no dB axis labels at all: ${labels().join(",")}`);
    assert.equal(dbLabels.includes(0), false, `a dB axis anchored at zero: ${dbLabels.join(",")}`);
    assert.ok(Math.min(...dbLabels) > 50, `the dB band is not framing the levels: ${dbLabels.join(",")}`);
  });

  test("a type with no SPL records says so rather than vanishing", async () => {
    // Dropping the tile would read as the service type having disappeared the
    // moment you switched measure.
    const withSilent = [...alternating(), ...silentType()];
    const view = await renderCard(withSilent);
    const names = () => [...view.container.querySelectorAll("[data-trend-tile]")].map((t) => t.getAttribute("data-trend-tile"));
    assert.deepEqual(names().sort(), ["evening", "weekend"], "both types before the switch");
    await click(view, "sound");
    assert.deepEqual(names().sort(), ["evening", "weekend"], "a type went missing when the measure changed");
    const evening = view.container.querySelector('[data-trend-tile="evening"]')!;
    assert.equal(evening.querySelector("[data-trend-latest]")?.textContent, "—");
    assert.equal(evening.querySelector("[data-trend-change]")?.textContent, "no sound recorded");
  });
});

/** A service type that recorded attendance and never any sound. */
function silentType(): TrendRecording[] {
  const start = Date.parse("2026-01-04T19:00:00Z");
  const DAY = 24 * 60 * 60_000;
  return Array.from({ length: 4 }, (_, i) => ({
    serviceKey: `evening:${i}`,
    serviceTypeId: "evening",
    serviceTypeName: "Evening",
    serviceDate: new Date(start + i * 7 * DAY).toISOString().slice(0, 10),
    t: start + i * 7 * DAY,
    seriesTitle: null,
    peakOccupancy: 200 + i,
    peakDb: null,
    complete: true,
  }));
}


describe("the hover readout", () => {
  /** The CHART's svg. `querySelector("svg")` finds the first tile's sparkline —
   *  every tile has one, and they come first in the DOM. */
  function plotOf(view: ReturnType<typeof render>): SVGSVGElement {
    const svg = view.container.querySelector("[data-series-line]")?.closest("svg");
    assert.ok(svg, "the chart drew no line, so there is nothing to hover");
    return svg as SVGSVGElement;
  }

  /** The readout the subtitle row becomes under the pointer. Asserted rather
   *  than dereferenced, so a card that reports nothing fails with a sentence
   *  instead of a TypeError from the line after it. */
  function readoutIn(row: HTMLElement): HTMLElement {
    const readout = row.querySelector("[data-trends-readout]");
    assert.ok(readout, `hovering the plot said nothing: "${row.textContent}"`);
    return readout as HTMLElement;
  }

  /** Point at the middle of the plot, then hand back the card's subtitle row. */
  async function hoverPlot(view: ReturnType<typeof render>): Promise<HTMLElement> {
    const svg = plotOf(view);
    await act(async () => {
      fireEvent.pointerMove(svg, { clientX: SVG_W / 2, clientY: 60 });
      await new Promise((r) => setTimeout(r, 0));
    });
    return view.container.querySelector("[data-trends-subtitle]") as HTMLElement;
  }

  test("nothing is drawn over the plot at all — the chart has no strip", async () => {
    // The readout was a box laid over the top-left of the plot. Narrowed to its
    // text and made see-through it was still in FRONT of the line, and the
    // top-left is where a rising line ends up — the part a pointer there is
    // asking about.
    //
    // WHAT THIS CANNOT SEE: what covers what. jsdom loads no stylesheet, paints
    // nothing and measures every box as 0, so no assertion here can tell whether
    // one element is on top of another. What it CAN do is deny the structure
    // that made it possible: there is no strip, and nothing inside the card is
    // taken out of flow to sit over the plot. Driven in Chrome at 1440.
    const view = await renderCard(twoTypes());
    // Counted, not compared. `assert.equal(<a DOM node>, null)` puts the node
    // in the AssertionError, and serialising a jsdom element graph for the diff
    // takes the whole heap: the run is SIGKILLed with no message at all, which
    // is a guard that cannot report the bug it caught.
    assert.equal(
      view.container.querySelectorAll("[data-history-strip]").length,
      0,
      "the chart is still drawing a strip; the card is drawing the readout too",
    );
    // THE PLOT'S OWN WRAPPER, not the whole card. The overlay was positioned
    // against the chart's flex column — the element that held both the strip and
    // the svg — so that is the only subtree where "out of flow" can mean "over
    // the line". Scanning the card caught it, but it would also have caught a
    // popover or a tooltip somebody added to the tiles for a reason that has
    // nothing to do with covering the plot.
    const chart = plotOf(view).parentElement as HTMLElement;
    assert.ok(chart, "the plot has no wrapper, so this asserts nothing");
    const overlaid = [chart, ...chart.querySelectorAll("[class]")]
      .map((el) => el.className)
      .filter((c) => typeof c === "string" && /\babsolute\b/.test(c));
    assert.deepEqual(overlaid, [], `something is still laid over the plot: ${overlaid.join(" | ")}`);
    view.unmount();
  });

  test("hovering replaces the card's subtitle, and adds no row to do it", async () => {
    const view = await renderCard(twoTypes());
    const before = view.container.querySelector("[data-trends-subtitle]") as HTMLElement;
    assert.match(before.textContent ?? "", /per service type/, "the subtitle is not the at-rest sentence");
    assert.ok(!before.querySelector("[data-trends-readout]"), "a readout at rest");

    const after = await hoverPlot(view);
    // THE SAME ELEMENT. A second row appearing under the subtitle is a row of
    // height added, which pushes the plot down under the cursor.
    assert.ok(after === before, "the readout is a new element, not the subtitle's own row");
    assert.equal(view.container.querySelectorAll("[data-trends-subtitle]").length, 1);
    readoutIn(after);
    assert.doesNotMatch(after.textContent ?? "", /per service type/, "the subtitle is still there beside the readout");
    // One line in both states, so the row cannot grow when the readout is
    // longer than the sentence it replaced.
    assert.ok(/\btruncate\b/.test(after.className), `the readout row can wrap: ${after.className}`);
    // And still ANNOUNCED. The strip this replaced was a polite live region;
    // a row that changes under the pointer and never says so leaves a screen
    // reader on the at-rest sentence forever.
    assert.deepEqual(
      [after.getAttribute("role"), after.getAttribute("aria-live")],
      ["status", "polite"],
      "the readout is not a live region any more",
    );
    view.unmount();
  });

  test("it names the day and every VISIBLE type's value, each in its own colour", async () => {
    const view = await renderCard(twoTypes());
    const readout = readoutIn(await hoverPlot(view));
    const text = (readout.textContent ?? "").replace(/\s+/g, " ");
    // A date, not a time of day: the axis under the pointer is dates, and this
    // answered "2:32 pm" on sixteen weeks of Sundays.
    assert.match(text, /^[A-Z][a-z]{2} \d+ /, `the readout does not lead with the day: "${text}"`);
    for (const id of ["weekend", "evening"]) {
      assert.match(text, new RegExp(id), `${id} is not in the readout: "${text}"`);
    }
    // Each type's figure in the SAME colour as its line — which is what tells
    // you which of several lines you are reading.
    const colored = [...readout.querySelectorAll("[data-readout-series]")].map((el) => [
      el.getAttribute("data-readout-series"),
      (el as HTMLElement).style.color,
    ]);
    assert.deepEqual(
      colored.sort(),
      [
        ["evening", view.container.querySelector('[data-series-line="evening"]')!.getAttribute("stroke")],
        ["weekend", view.container.querySelector('[data-series-line="weekend"]')!.getAttribute("stroke")],
      ].sort(),
      "a type's value is not in its line's colour",
    );
    view.unmount();
  });

  test("the date it names is a day something was RECORDED on", async () => {
    // The pointer lands between nodes. Read off its raw position the readout
    // answered "Feb 3" — a Tuesday, with Feb 1's figure beside it. A date on
    // screen has to be a day something happened.
    //
    // The shape assertion above cannot catch this: `/^[A-Z][a-z]{2} \d+ /` is as
    // happy with the wrong date as the right one.
    const recs = twoTypes();
    const recorded = new Set(
      recs.map((r) =>
        new Date(`${r.serviceDate}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      ),
    );
    const view = await renderCard(recs);
    const readout = readoutIn(await hoverPlot(view));
    const shown = (readout.textContent ?? "").replace(/\s+/g, " ").split(" \u00b7 ")[0].trim();
    assert.ok(
      recorded.has(shown),
      `the readout is dated "${shown}", which nothing was recorded on: ${[...recorded].join(", ")}`,
    );
    // And the crosshair went with it. A line standing between two Sundays beside
    // one Sunday's figure is the same lie the date used to tell.
    const x = Number(view.container.querySelector("[data-crosshair]")?.getAttribute("x1"));
    assert.ok(Number.isFinite(x), "there is no crosshair to check");
    assert.notEqual(
      Math.round(x),
      Math.round(SVG_W / 2),
      "the crosshair is still standing where the pointer is, so nothing snapped and this proves nothing",
    );
    view.unmount();
  });

  test("a type switched off is not in it", async () => {
    // The readout reports what is DRAWN. A hidden type reporting a value is a
    // figure for a line that is not on the chart.
    await withTwoTypes(async (view, toggle) => {
      await toggle("evening");
      const readout = readoutIn(await hoverPlot(view));
      const text = (readout.textContent ?? "").replace(/\s+/g, " ");
      assert.match(text, /weekend/, `the drawn type is missing: "${text}"`);
      assert.doesNotMatch(text, /evening/, `a hidden type is still in the readout: "${text}"`);
    });
  });

  test("moving off the plot puts the subtitle back", async () => {
    const view = await renderCard(twoTypes());
    const row = await hoverPlot(view);
    readoutIn(row);
    await act(async () => {
      fireEvent.pointerLeave(plotOf(view));
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.ok(!row.querySelector("[data-trends-readout]"), "the readout stayed after the pointer left");
    assert.match(row.textContent ?? "", /per service type/, "the subtitle did not come back");
    view.unmount();
  });
});

describe("a service type's colour", () => {
  /**
   * Every colour the card drew for one type, off what it PUT in the DOM: the
   * tile's sparkline, the chart line and the legend swatch. A colour decided
   * anywhere else cannot satisfy this.
   *
   * NOT the change figure. That is green or red by direction on purpose — the
   * series colour is already on the sparkline beside it, and the direction is
   * the thing being read. See "up is green and down is red".
   */
  const colorsFor = (view: ReturnType<typeof render>, id: string) => {
    const tile = view.container.querySelector(`[data-trend-tile="${id}"]`);
    const line = view.container.querySelector(`[data-series-line="${id}"]`);
    const swatch = view.container.querySelector(`[data-series-toggle="${id}"] span`) as HTMLElement | null;
    return {
      sparkline: tile?.querySelector("[data-sparkline]")?.getAttribute("stroke") ?? null,
      line: line?.getAttribute("stroke") ?? null,
      swatch: swatch?.style.borderColor || null,
    };
  };

  test("the BUSIEST type takes the lead colour, not whichever id sorts first", async () => {
    // Assigned over ids sorted alphabetically, a church got its midweek service
    // in green and its weekend — the line anyone opens this tab to read — in
    // the third colour. "evening" sorts before "weekend" and is the quieter of
    // the two, so this fixture fails on the old rule and passes on the new one.
    const view = await renderCard(twoTypes());
    const lead = view.container.querySelector('[data-series-line="weekend"]')?.getAttribute("stroke");
    const second = view.container.querySelector('[data-series-line="evening"]')?.getAttribute("stroke");
    view.unmount();
    assert.equal(lead, "var(--color-green-9)", "the busiest type did not get the lead colour");
    assert.equal(second, "var(--color-accent)", "the second-busiest did not get the second colour");
  });

  test("is the same on Attendance and on Sound", () => {
    // THE BUG an operator reported. Colours were the palette indexed by the tile
    // sort, and the sort is busiest-first, so switching measure re-sorted and
    // The Gathering was blue on one and green on the other.
    return withTwoTypes(async (view) => {
      const before = colorsFor(view, "evening");
      assert.ok(before.line, "the evening line was not drawn, so this asserts nothing");
      await act(async () => {
        view.container.querySelector<HTMLButtonElement>('[data-trend-measure="sound"]')!.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.deepEqual(colorsFor(view, "evening"), before, "the colour moved when the measure did");
    });
  });

  test("is the same colour in the tile, the line and the legend", async () => {
    // Three surfaces, one entry. A tile drawn in a colour its own line does not
    // use is a tile that belongs to nothing.
    const view = await renderCard([...longRun("weekend", 1000), ...longRun("evening", 200)]);
    try {
      for (const id of ["weekend", "evening"]) {
        const c = colorsFor(view, id);
        assert.ok(c.line, `no line for ${id}`);
        assert.deepEqual(
          [c.sparkline, c.swatch],
          [c.line, c.line],
          `${id} is drawn in more than one colour: ${JSON.stringify(c)}`,
        );
      }
    } finally {
      view.unmount();
    }
  });

  test("is persisted, so a reload draws the same picture", async () => {
    // Derived fresh each visit it would follow whatever order the history
    // happened to be in that week.
    const recs = twoTypes();
    const first = await renderCard(recs);
    const before = colorsFor(first, "evening").line;
    assert.ok(before, "the evening line was not drawn");
    assert.match(localStorage.getItem("history:trendColors") ?? "", /"evening"/, "nothing was persisted");
    cleanup();

    // A SECOND type list, in a different order and with a new type in front of
    // the old ones — the shape that used to renumber everybody.
    const second = await renderCard([...twoTypes("midweek", 500), ...recs]);
    assert.equal(colorsFor(second, "evening").line, before, "the colour changed across a reload");
    second.unmount();
  });
});

describe("right-clicking to hide a service type", () => {
  const menuLabels = () =>
    [...document.querySelectorAll("[role='menu'] button")].map((b) => (b.textContent ?? "").trim());

  const rightClick = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  /** Click a menu entry by its label. Returns false when there is none, so a
   *  missing entry is an assertion rather than a throw inside `act`. */
  const pickMenu = async (label: string) => {
    const button = [...document.querySelectorAll("[role='menu'] button")]
      .find((b) => b.textContent?.trim() === label);
    if (!button) return false;
    await act(async () => {
      button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    return true;
  };

  test("a tile's menu hides it from the tiles AND the chart", async () => {
    // Hidden used to mean "off the plot". The tile stayed, so half the type was
    // still on screen under a control that says Hide.
    //
    // Everything is READ, then the view is unmounted, THEN asserted. An
    // assertion thrown while the menu is mounted leaves its window listeners
    // behind and the file hangs instead of printing which assertion failed.
    const view = await renderCard(twoTypes());
    await rightClick(view.container.querySelector('[data-trend-tile="weekend"]')!);
    const offered = menuLabels();
    const clicked = await pickMenu("Hide weekend");
    const after = {
      tile: view.container.querySelector('[data-trend-tile="weekend"]') != null,
      line: view.container.querySelector('[data-series-line="weekend"]') != null,
      legendPressed: view.container
        .querySelector('[data-series-toggle="weekend"]')
        ?.getAttribute("aria-pressed") ?? null,
    };
    view.unmount();

    assert.ok(offered.includes("Hide weekend"), `no Hide entry: ${offered.join(", ")}`);
    assert.ok(clicked, "the Hide entry could not be clicked");
    assert.equal(after.tile, false, "the tile stayed after Hide");
    assert.equal(after.line, false, "the line stayed after Hide");
    // The legend keeps it, dimmed, so it can come back.
    assert.equal(after.legendPressed, "false", "the legend dropped the hidden type, so there is no way back");
  });

  test("Show all brings back EVERY hidden type, not just one of them", async () => {
    // A loop of toggles all read the same stale list, so the last write won and
    // the others were silently dropped.
    const view = await renderCard(twoTypes());
    const toggle = async (id: string) => {
      await act(async () => {
        view.container.querySelector<HTMLButtonElement>(`[data-series-toggle="${id}"]`)!.click();
        await new Promise((r) => setTimeout(r, 0));
      });
    };
    await toggle("weekend");
    await toggle("evening");
    const hiddenTiles = view.container.querySelectorAll("[data-trend-tile]").length;
    // With every series off the plot is gone, so the LEGEND is the only surface
    // left to right-click. It used to be gone too, which left an empty note and
    // no control anywhere on the page that could undo it.
    const entry = view.container.querySelector('[data-series-toggle="weekend"]');
    if (entry) await rightClick(entry);
    const restored = entry && (await pickMenu("Show all"))
      ? view.container.querySelectorAll("[data-trend-tile]").length
      : -1;
    view.unmount();

    assert.equal(hiddenTiles, 0, "both types should have been hidden");
    assert.ok(entry, "hiding everything left no way back on the page at all");
    assert.equal(restored, 2, "Show all brought back only some of them");
  });

  test("a type's tick in the menu hides it, and the same tick, picked again, brings it back", async () => {
    // Each pick reads the hidden list as it stood when the menu was built, so a
    // menu that kept an older list would hide it twice and never show it.
    const view = await renderCard(twoTypes());
    const tileShown = () => view.container.querySelector('[data-trend-tile="evening"]') != null;
    await rightClick(view.container.querySelector('[data-trend-tile="weekend"]')!);
    const tickedBefore = [...document.querySelectorAll("[role='menu'] button")].map((b) => b.textContent?.trim());
    const first = await pickMenu("evening");
    const afterHide = tileShown();
    await rightClick(view.container.querySelector('[data-trend-tile="weekend"]')!);
    const second = await pickMenu("evening");
    const afterShow = tileShown();
    view.unmount();

    assert.ok(tickedBefore.includes("evening"), `no tick for the type: ${tickedBefore.join(", ")}`);
    assert.ok(first && second, "the tick could not be clicked");
    assert.equal(afterHide, false, "the first pick did not hide the type");
    assert.equal(afterShow, true, "the second pick did not bring it back");
  });
});

describe("while the page's history is still arriving", () => {
  // The card is handed an empty list until the page's reads come back, and it
  // used to answer that list: "No recordings in this range — try a longer one"
  // on a church with a year of them, for as long as the download took.
  const EMPTY = /No attendance recorded yet|No recordings in this range/;

  test("it shows where the chart will be, and no empty answer", async () => {
    const view = await renderCard([], { loading: true });
    assert.ok(view.container.querySelector("[data-trends-loading]"), "no loading state");
    assert.doesNotMatch(view.container.textContent ?? "", EMPTY);
  });

  test("once it has arrived, an empty history still says so", async () => {
    const view = await renderCard([], { loading: false });
    assert.ok(view.container.querySelector("[data-trends-loading]") === null, "still loading");
    assert.match(view.container.textContent ?? "", EMPTY);
  });
});

describe("when the milestone list will not load", () => {
  test("the card says so, and the reason is logged", async () => {
    // Swallowed, the chart drew the derived series-change marks and simply
    // lacked the operator's own — indistinguishable from having none, so
    // somebody who had just added one was looking at a chart that silently
    // disagreed with Settings.
    const warned: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(" ")); };
    try {
      const view = await renderCard(alternating(), { milestones: "fail" });
      assert.ok(
        view.container.querySelector("[data-milestones-failed]"),
        "the card must say the marks are missing, not just be missing them",
      );
      assert.ok(
        warned.some((l) => l.startsWith("[history] could not read the milestones") && l.includes("nope")),
        `no tagged line carrying the reason: ${warned.join(" | ")}`,
      );
    } finally {
      console.warn = realWarn;
    }
  });

  test("a list that loads fine says nothing", async () => {
    const view = await renderCard(alternating());
    assert.ok(view.container.querySelector("[data-milestones-failed]") === null, "milestones reported failed");
  });
});

/** Sixteen Sundays: eight alternating 1000/1001, then eight at 1000. Both
 *  windows round to 1,000. */
function alternating(): TrendRecording[] {
  const start = Date.parse("2026-01-04T15:00:00Z");
  const DAY = 24 * 60 * 60_000;
  return Array.from({ length: 16 }, (_, i) => ({
    serviceKey: `weekend:${i}`,
    serviceTypeId: "weekend",
    serviceTypeName: "Weekend",
    serviceDate: new Date(start + i * 7 * DAY).toISOString().slice(0, 10),
    t: start + i * 7 * DAY,
    seriesTitle: null,
    peakOccupancy: i < 8 ? (i % 2 === 0 ? 1000 : 1001) : 1000,
    // A level on every recording but the last two, so the sound measure has
    // something to plot and one type-less gap to step over.
    peakDb: i < 14 ? 94 + (i % 4) : null,
    complete: true,
  }));
}

async function renderCard(
  recordings: TrendRecording[],
  opts: { milestones?: "fail"; clock?: TrendClock; loading?: boolean } = {},
) {
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
    if (String(input) === "/api/history/milestones") {
      if (opts.milestones === "fail") throw new Error("nope");
      return { ok: true, status: 200, json: async () => [], text: async () => "[]" };
    }
    return { ok: true, status: 200, json: async () => null, text: async () => "null" };
  };
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      React.createElement(TooltipProvider, null, React.createElement(TrendsCard, { recordings, clock: opts.clock ?? null, loading: opts.loading ?? false })),
    );
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
  // The milestones come through a shared query, which settles in turns of its own.
  await settle({ turns: 3 });
  return view;
}

/** Renders the card with one milestone scoped to the only service type in the
 *  fixture, then hands the view to `check`. */
async function withCard(check: (view: ReturnType<typeof render>) => void | Promise<void>) {
  const recs = alternating();
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
    const body =
      String(input) === "/api/history/milestones"
        ? [{ id: "m1", date: recs[10].serviceDate, label: "Youth moved", serviceTypeId: "weekend" }]
        : null;
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      React.createElement(TooltipProvider, null, React.createElement(TrendsCard, { recordings: recs })),
    );
    await new Promise((r) => setTimeout(r, 0));
  });
  try {
    // The marks are the milestones read, a fetch behind the first paint.
    await eventually(() => assert.ok(view.container.querySelector("[data-milestone]"), "no marks drawn at all, so this asserts nothing"));
    await check(view);
  } finally {
    view.unmount();
  }
}


/**
 * Sixteen Sundays whose two windows round to the SAME number while their raw
 * means differ by three quarters of a person.
 *
 * Prior eight: three 999s and five 1000s = 999.625 → 1,000.
 * Recent eight: three 1001s and five 1000s = 1000.375 → 1,000.
 *
 * So the change taken from the two rounded means is 0, and the change taken
 * from the raw ones is +1. Only one of those is the difference between the
 * numbers on screen.
 */
function straddlingRound(): TrendRecording[] {
  const peaks = [
    999, 999, 999, 1000, 1000, 1000, 1000, 1000,
    1001, 1001, 1001, 1000, 1000, 1000, 1000, 1000,
  ];
  const start = Date.parse("2026-01-04T15:00:00Z");
  const DAY = 24 * 60 * 60_000;
  return peaks.map((p, i) => ({
    serviceKey: `weekend:${i}`,
    serviceTypeId: "weekend",
    serviceTypeName: "Weekend",
    serviceDate: new Date(start + i * 7 * DAY).toISOString().slice(0, 10),
    t: start + i * 7 * DAY,
    seriesTitle: null,
    peakOccupancy: p,
    peakDb: null,
    complete: true,
  }));
}

/** Five Sundays, each running a 9, an 11 and a 6 at 1,400 / 700 / 1,100 people
 *  and 96 / 99 / 104 dB — the shape of a church the day figure has to get
 *  right: 3,200 in the room across the day, and a 104 dB day. */
function threeServicesADay(): TrendRecording[] {
  const DAY = 24 * 60 * 60_000;
  const start = Date.parse("2026-01-04T15:00:00Z");
  const out: TrendRecording[] = [];
  for (let w = 0; w < 5; w++) {
    const day = start + w * 7 * DAY;
    [[1400, 96], [700, 99], [1100, 104]].forEach(([people, db], i) => {
      out.push({
        serviceKey: `weekend:${w}:${i}`,
        serviceTypeId: "weekend",
        serviceTypeName: "Weekend",
        serviceDate: new Date(day).toISOString().slice(0, 10),
        t: day + i * 2 * 60 * 60_000,
        seriesTitle: null,
        peakOccupancy: people,
        peakDb: db,
        complete: true,
      });
    });
  }
  return out;
}

/** Sixteen days of one service type, so a tile has a prior window and prints a
 *  real change figure. `peak` drifts by a point a week so the two windows are
 *  not equal and the change is not "0". */
function longRun(typeId: string, peak: number): TrendRecording[] {
  const DAY = 24 * 60 * 60_000;
  const start = Date.parse("2026-01-04T15:00:00Z");
  return Array.from({ length: 16 }, (_, i) => ({
    serviceKey: `${typeId}:${i}`,
    serviceTypeId: typeId,
    serviceTypeName: typeId,
    serviceDate: new Date(start + i * 7 * DAY).toISOString().slice(0, 10),
    t: start + i * 7 * DAY,
    seriesTitle: null,
    peakOccupancy: peak + i,
    peakDb: 90 + (i % 5),
    complete: true,
  }));
}

/** Ten days of one service type. Defaults to the weekend/evening pair the
 *  hide and colour tests use. */
function twoTypes(typeId?: string, peak?: number): TrendRecording[] {
  const DAY = 24 * 60 * 60_000;
  const start = Date.parse("2026-01-04T15:00:00Z");
  const of = (id: string, p: number): TrendRecording[] =>
    Array.from({ length: 10 }, (_, i) => ({
      serviceKey: `${id}:${i}`,
      serviceTypeId: id,
      serviceTypeName: id,
      serviceDate: new Date(start + i * 7 * DAY).toISOString().slice(0, 10),
      t: start + i * 7 * DAY,
      seriesTitle: null,
      peakOccupancy: p,
      peakDb: 95,
      complete: true,
    }));
  if (typeId != null) return of(typeId, peak ?? 100);
  return [...of("weekend", 1000), ...of("evening", 200)];
}

/** Two service types, ten days each, and a way to switch one off. */
async function withTwoTypes(
  check: (view: ReturnType<typeof render>, toggle: (id: string) => Promise<void>) => void | Promise<void>,
) {
  const view = await renderCard(twoTypes());
  const toggle = async (id: string) => {
    await act(async () => {
      view.container.querySelector<HTMLButtonElement>(`[data-series-toggle="${id}"]`)!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  try {
    await check(view, toggle);
  } finally {
    view.unmount();
  }
}
