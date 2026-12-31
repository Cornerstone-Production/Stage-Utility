// pacing-item-change.test.tsx — the Service pacing figure as the next item goes live.
//
// The server tells a page about an item change twice: the poller broadcasts "pco:live" at once,
// and the timeline recorder pushes "service-timeline:history" after it. Between the two a page
// holds the new Live reading beside the old timeline, and it drew that pair: the item just left
// lost its live edit and was judged as if it were still running.
//
// The frames here are the real poller's and the real recorder's, in the order they send them, and
// the page is the real LayoutRenderer. Every commit is read, not only the last.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { makeLive, readForState } from "@main/services/fixtures/live-dto";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { recordConsole } from "@main/services/fixtures/console-record";
import { rng } from "@main/services/fixtures/rng";
import { tempDataDir } from "@main/services/fixtures/temp-data-dir";
import { installRenderDom, pinPageClock, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { layoutView } from "../test-fixtures/layout-view.js";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

tempDataDir("stage-pacing-item-change-", { home: true });
const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { addBroadcastListener } = await import("@main/services/broadcaster");
const { attendanceRecorder } = await import("@main/services/attendance-recorder");
const { livePoller } = await import("@main/services/live-poller");
const { serviceTimelineRecorder } = await import("@main/services/service-timeline-recorder");
const { splRecorder } = await import("@main/services/spl-recorder");
const { stageController } = await import("@main/services/stage-controller");
const { render, cleanup, act } = await import("@testing-library/react");
const { Profiler } = await import("react");
const { servicePacing } = await import("./service-pacing.js");
const { LayoutRenderer } = await import("./layout-renderer.js");

type Frame = [channel: string, payload: unknown];
const LIVE = "pco:live";
const TIMELINE = "service-timeline:history";

let sent: Frame[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === LIVE || channel === TIMELINE) sent.push([channel, JSON.parse(JSON.stringify(payload))]);
});

/** What the server would answer a page that loads now. */
let hydrate: { live: unknown; timeline: unknown };
fakeNetwork({
  ...idleReads("GET /api/pco/plan-items"),
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/pco/live": () => hydrate.live,
  "GET /api/service-timeline/current": () => hydrate.timeline,
});

const T0 = Date.parse("2026-11-08T15:00:00.000Z");
const min = (m: number) => m * 60;
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();

let plan = 0;
beforeEach(() => {
  sent = [];
  hydrate = { live: null, timeline: null };
  const planId = `plan-${++plan}`;
  Object.assign(stageController, {
    getState: () => ({ ...DEFAULT_STAGE_STATE, serviceTypeId: "75953", serviceTypeName: "Weekend", planId }),
    maybeAutoAdvance: async () => {},
  });
});
afterEach(async () => {
  cleanup();
  await settle();
  await resetClientCaches();
  // Each poll feeds every recorder, and an open record waits up to a minute to save.
  for (const r of [attendanceRecorder, serviceTimelineRecorder, splRecorder]) r.forget(`75953:plan-${plan}:occ`);
});
after(() => unmountAndTeardown(cleanup, teardown));

/** Planning Center on `id`, live since `since`, with Live's length for it. */
const onItem = (id: string, since: number, lengthSec: number | null, over: Partial<PcoLiveDTO> = {}): Partial<PcoLiveDTO> => ({
  mode: "item", currentItemId: id, label: id, currentItemTitle: id, lengthSec, liveStartAt: iso(since), ...over,
});

function service(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const figures: string[] = [];
  let root: HTMLElement;

  /** The clocks, the server's and the page's, at `sec` into the service. */
  const at = async (sec: number) => {
    t.mock.timers.setTime(T0 + sec * 1000);
    await act(() => pinPageClock(T0 + sec * 1000));
  };
  return {
    at,
    /** One poll that read `live` at `sec`: the frames it sent, in order. */
    async poll(sec: number, live: Partial<PcoLiveDTO>): Promise<Frame[]> {
      await at(sec);
      sent = [];
      const reading = { ...readForState(stageController.getState()), live: makeLive({ serviceTimeId: "occ", serviceTimeStartsAt: iso(0), serverNow: iso(sec), ...live }) };
      (livePoller as unknown as { act: (r: unknown) => boolean }).act(reading);
      while (serviceTimelineRecorder["busy"]) await settle();
      await settle();
      return sent;
    },
    async open() {
      await act(async () => {
        const layout = layoutView("v", "Wall", { type: "service-pacing" }).layout as LayoutDTO;
        const view = render(
          <Profiler id="page" onRender={() => { if (root) figures.push((root.textContent ?? "").trim()); }}>
            <LayoutRenderer layout={layout} ndiSource={null} allowHls screen={null} viewId="v" />
          </Profiler>,
        );
        root = view.container;
      });
      await settle({ turns: 3 });
    },
    /** Deliver the frames one at a time, as separate messages. Every figure drawn on the way, repeats left out. */
    async deliver(frames: Frame[]): Promise<string[]> {
      figures.length = 0;
      for (const [channel, payload] of frames) {
        await act(async () => FakeEventSource.last!.push(channel, payload));
      }
      return figures.filter((f, i) => f !== figures[i - 1]);
    },
    figure: () => (root.textContent ?? "").trim(),
  };
}

/** [what happened, Live's length for the message, minutes it ran, the figure as it ends, the figure once the next item is on]. */
const ENDINGS = [
  ["not edited, on time", 30, 30, "0:00", "0:00"],
  ["not edited, early", 30, 28, "0:00", "−2:00"],
  ["extended to 35:00, ended at 31:00", 35, 31, "+5:00", "+1:00"],
  ["extended to 35:00, ended at 28:00", 35, 28, "+5:00", "−2:00"],
  ["cut to 20:00, ended at 20:00", 20, 20, "−10:00", "−10:00"],
  ["cut to 20:00, ended at 25:00", 20, 25, "−5:00", "−5:00"],
] as const;

/** A page on a 30:00 message that has run `ran` minutes, edited in Live to `edited`. */
async function onMessage(t: TestContext, edited: number, ran: number) {
  const s = service(t);
  await s.open();
  await s.deliver(await s.poll(0, onItem("message", 0, min(30))));
  await s.deliver(await s.poll(min(ran), onItem("message", 0, min(edited))));
  return s;
}
/** The 5:00 response, live as the message ends. */
const response = (ran: number) => onItem("response", min(ran), min(5));

describe("the message ends and the next item goes live", () => {
  for (const [what, edited, ran, before, settled] of ENDINGS) {
    test(`${what}: one figure, the settled one, from Live's frame on`, async (t) => {
      const s = await onMessage(t, edited, ran);
      assert.equal(s.figure(), before);
      const frames = await s.poll(min(ran), response(ran));
      assert.deepEqual(frames.map(([c]) => c), [LIVE, TIMELINE], "the order the server sends them");
      assert.deepEqual(await s.deliver(frames), [settled]);
    });

    test(`${what}: the same with the timeline's frame first`, async (t) => {
      const s = await onMessage(t, edited, ran);
      const frames = await s.poll(min(ran), response(ran));
      assert.deepEqual(await s.deliver([...frames].reverse()), [settled]);
    });
  }

  test("the first item of the service: a dash, then on plan", async (t) => {
    const s = service(t);
    await s.open();
    assert.deepEqual(await s.deliver(await s.poll(0, onItem("message", 0, min(30)))), ["—", "0:00"]);
  });

  test("items before SERVICE START draw a dash through their own changes, until the first that counts", async (t) => {
    const s = service(t);
    await s.open();
    await s.deliver(await s.poll(0, onItem("doors", 0, min(10), { beforeServiceStart: true })));
    assert.deepEqual(await s.deliver(await s.poll(min(5), onItem("countdown", min(5), min(5), { beforeServiceStart: true }))), ["—"]);
    assert.deepEqual(await s.deliver(await s.poll(min(9), onItem("message", min(9), min(30)))), ["0:00"]);
  });

  for (const [what, off] of [
    ["Live leaves the plan", { mode: "none" }],
    ["Live parks past SERVICE END", onItem("buffer", min(20), min(5), { serviceEnded: true })],
  ] as const) {
    test(`the last item, cut, and ${what}: a dash, with no other figure first`, async (t) => {
      const s = await onMessage(t, 20, 20);
      const frames = await s.poll(min(20), off);
      assert.deepEqual(frames.map(([c]) => c), [LIVE, TIMELINE]);
      assert.deepEqual(await s.deliver(frames), ["—"]);
    });
  }

  test("a step back to an item that has time left picks it up where the recorder does", async (t) => {
    const s = await onMessage(t, 30, 20);
    await s.deliver(await s.poll(min(20), response(20)));
    assert.equal(s.figure(), "−10:00");
    const frames = await s.poll(min(21), onItem("message", min(21), min(30)));
    // The response keeps its 5:00 and the message has run 21:00 of its 30:00.
    assert.deepEqual(await s.deliver(frames), ["−5:00"]);
  });

  // [what is on air again, the first run's length and minutes, the other item's length and minutes, Live's length the second time, the figure].
  for (const [what, first, ran, other, otherRan, again, figure] of [
    ["10 minutes or more after it ended: another run of it", 30, 10, 5, 12, 30, "−13:00"],
    ["and a short run reprised 11 minutes later", 20, 3, 5, 11, 20, "−11:00"],
    ["with no length, 40 minutes later", null, 5, 40, 40, null, "0:00"],
    ["within 10 minutes, at the length Live gives it now", 30, 22, 5, 4, 20, "+1:00"],
    ["within 10 minutes, at the length it had when Live gives none", 30, 32, 5, 1, null, "−2:00"],
  ] as const) {
    test(`an item on air again, ${what}`, async (t) => {
      const len = (m: number | null) => (m == null ? null : min(m));
      const s = service(t);
      await s.open();
      await s.deliver(await s.poll(0, onItem("message", 0, len(first))));
      await s.deliver(await s.poll(min(ran), onItem("response", min(ran), len(other))));
      const back = ran + otherRan;
      assert.deepEqual(await s.deliver(await s.poll(min(back), onItem("message", min(back), len(again)))), [figure]);
    });
  }

  test("an item with no length ends, read a moment after it did: one figure", async (t) => {
    const s = service(t);
    await s.open();
    await s.deliver(await s.poll(0, onItem("message", 0, null)));
    assert.deepEqual(await s.deliver(await s.poll(min(10) + 8, onItem("response", min(10), min(5)))), ["−0:08"], "both items hold the 8 seconds before the change was read, as the recorder writes it");
  });

  for (const order of ["Live first", "timeline first"]) {
    test(`a page whose stream was down over the change, snapshots ${order}`, async (t) => {
      const s = await onMessage(t, 20, 20);
      const missed = await s.poll(min(20), response(20));
      await s.at(min(22));
      await act(async () => FakeEventSource.last!.drop());
      await act(async () => FakeEventSource.last!.open());
      assert.deepEqual(await s.deliver(order === "Live first" ? missed : [...missed].reverse()), ["−10:00"]);
      FakeEventSource.last!.drop(); // stops the stream's silence clock
    });
  }

  test("a timeline that never arrives does not hold the figure", async (t) => {
    const s = await onMessage(t, 20, 20);
    const [live] = await s.poll(min(20), response(20));
    assert.deepEqual(await s.deliver([live!]), ["−10:00"]);
    await s.at(min(25));
    assert.equal(s.figure(), "−10:00", "the response, inside its 5:00");
    await s.at(min(27));
    assert.equal(s.figure(), "−8:00", "and 2:00 past it");
  });
});

// The page works out ahead of the recorder what the recorder is about to write. This holds the two
// together over changes nobody thought to list: whatever the recorder then holds, the page had it.
//
// Two things are fixed on purpose. The recorder's clock is the reading's serverNow: it closes an item
// some milliseconds later, which the page cannot know. And a run ends when the service does: what
// goes live after that may belong to another record, so a page draws a dash until the timeline says.
describe("the page's answer is the recorder's", () => {
  const SEED = 20261108;
  const RUNS = 150;
  const CHANGES = 14;

  test(`over ${RUNS} generated services`, async (t) => {
    const said = recordConsole(t);
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const seen = { reopened: 0, again: 0, ended: 0, numbers: 0 };
    for (let run = 0; run < RUNS; run += 1) {
      const seed = SEED + run;
      const random = rng(seed);
      const pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
      const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
      const planned = Array.from({ length: 7 }, () => pick([null, between(30, 300), between(300, 2400)]));
      const serviceStart = pick([0, 0, 2]);
      const planId = `generated-${seed}`;
      Object.assign(stageController, { getState: () => ({ ...DEFAULT_STAGE_STATE, serviceTypeId: "75953", planId }) });
      const recorder = serviceTimelineRecorder;
      const stamps = new Map<number, number>();
      const steps: string[] = [];
      let nowSec = 0;
      let on = 0;

      /** Live on item `i`, gone live `lagSec` before this reading, with an operator's offset on its length or not. */
      const reading = (i: number, startSec: number, over: Partial<PcoLiveDTO> = {}) => {
        const offset = pick([0, 0, between(-900, 900)]);
        const base = planned[i]!;
        const lengthSec = base == null && offset === 0 ? null : (base ?? 0) + offset;
        steps.push(`${nowSec}s: item ${i} since ${startSec}s, length ${lengthSec}${over.serviceEnded ? ", past SERVICE END" : ""}`);
        return makeLive({
          serviceTimeId: "occ", serviceTimeStartsAt: iso(0), serverNow: iso(nowSec),
          ...onItem(`i${i}`, startSec, lengthSec, { beforeServiceStart: i < serviceStart, ...over }),
        });
      };
      const tick = async (live: PcoLiveDTO) => {
        t.mock.timers.setTime(T0 + nowSec * 1000);
        await recorder.onLiveTick(live, readForState(stageController.getState()));
      };
      const held = () => structuredClone(recorder.getCurrent()!);

      let live = reading(0, 0);
      stamps.set(0, 0);
      await tick(live);
      for (let change = 0; change < CHANGES; change += 1) {
        const lagSec = pick([0, 0.4, 1, 2.6]);
        nowSec += lagSec + pick([between(3, 40), between(40, 500), 600, between(590, 610), between(610, 2400)]);

        // What an operator may do to the record while an item runs.
        const record = recorder.getCurrent()!;
        if (random() < 0.15) {
          const { itemId } = pick(record.items);
          const counted = random() < 0.5;
          for (const it of record.items) if (it.itemId === itemId) it.counted = counted;
          steps.push(`  ${itemId} set ${counted ? "" : "not "}counted`);
        }
        if (random() < 0.05) {
          record.pacingResetAt = iso(nowSec - between(0, 30));
          steps.push(`  pacing reset at ${record.pacingResetAt}`);
        }

        const before = held();
        const earlier = live;
        const ending = change === CHANGES - 1;
        if (ending && random() < 0.5) {
          live = makeLive({ serviceTimeId: "occ", serviceTimeStartsAt: iso(0), serverNow: iso(nowSec) });
          steps.push(`${nowSec}s: Live left the plan`);
        } else if (ending) {
          // Parked on a later item, or the SERVICE END header moved above the one on air.
          const i = pick([on, (on + 1) % planned.length]);
          live = reading(i, i === on ? stamps.get(on)! : nowSec - lagSec, { serviceEnded: true });
        } else {
          const next = random() < 0.55 ? (on + 1) % planned.length : pick(planned.map((_, i) => i).filter((i) => i !== on));
          // Planning Center's start for an item stepped back to: a new one, or the one it had.
          const startSec = stamps.has(next) && random() < 0.2 ? stamps.get(next)! : nowSec - lagSec;
          stamps.set(next, startSec);
          on = next;
          live = reading(next, startSec);
        }
        await tick(live);
        const after = held();

        const why = `seed ${seed}, change ${change}:\n${steps.join("\n")}\n`;
        for (const laterSec of [0, 7, 290, 2500]) {
          const at = T0 + (nowSec + laterSec) * 1000;
          const { deltaSec } = servicePacing(after, at, live);
          assert.equal(servicePacing(before, at, live).deltaSec, deltaSec, `Live first, ${laterSec}s on; ${why}`);
          assert.equal(servicePacing(after, at, earlier).deltaSec, servicePacing(after, at).deltaSec, `timeline first, ${laterSec}s on; ${why}`);
          if (deltaSec != null) seen.numbers += 1;
        }
        if (ending) seen.ended += 1;
        else if (after.items.length === before.items.length) seen.reopened += 1;
        else if (before.items.some((it) => it.itemId === live.currentItemId)) seen.again += 1;
      }
      recorder.forget(`75953:${planId}:occ`);
      said.lines.length = 0;
    }
    // It went where the rules differ, often.
    assert.ok(Math.min(...Object.values(seen)) >= 100, JSON.stringify(seen));
  });
});
