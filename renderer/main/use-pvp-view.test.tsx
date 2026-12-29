// The hook that puts ProVideoPlayer's reported times on a page: the read it starts
// from, the frames it follows, and what it does when they stop. Through the real
// api.ts, drawn by the real countdown widget, on a page timer the test drives.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { PVP_OFFLINE, PVP_TIME_CHANNEL, type PvpLayerDTO, type PvpStatusDTO } from "@main/types/pvp";
import { installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const clip = (remainingSec: number, over: Partial<PvpLayerDTO> = {}): PvpLayerDTO => ({
  uuid: "l1", name: "Graphics", index: 0, state: "video",
  mediaName: "clip.mov", mediaUuid: "m1", lastCueName: null, lastCueUuid: null, nextCueName: null,
  mediaSinceAt: null, hidden: false, muted: false, opacity: 1, playbackRate: 1,
  anchorElapsedSec: 180 - remainingSec, durationSec: 180,
  ...over,
});
const status = (remainingSec: number, sampledAt = new Date().toISOString()): PvpStatusDTO => ({
  connected: true, layers: [clip(remainingSec)], sampledAt, imageDurationSec: null,
});

let hydrate: PvpStatusDTO;
const net = fakeNetwork({ "GET /api/pvp/status": () => hydrate });

const { render, cleanup, act } = await import("@testing-library/react");
const { onNotification, __resetReplayCacheForTests } = await import("../lib/api.js");
const { usePvpView } = await import("./use-pvp-view.js");
const { PvpNowObject } = await import("./pvp-now.js");
const { PvpCard, PvpNowCard } = await import("../app/home/cards.js");

const realNow = performance.now.bind(performance);
let nowMs = 0;
after(() => {
  performance.now = realNow;
  return unmountAndTeardown(cleanup, teardown);
});
beforeEach(() => {
  cleanup();
  __resetReplayCacheForTests();
  net.requests.length = 0;
  nowMs = 1000;
  performance.now = () => nowMs;
  hydrate = status(60);
});
afterEach(async () => {
  cleanup();
  await settle();
});

function Tile(): React.ReactElement {
  return <PvpNowObject config={{ layout: "countdown" }} view={usePvpView()} now={0} />;
}
async function open(): Promise<{ digits: () => string | null; stale: () => boolean }> {
  const { container } = render(<Tile />);
  await settle();
  return {
    digits: () => container.querySelector("[data-pvp-countdown-value]")?.textContent ?? null,
    stale: () => container.querySelector("[data-pvp-stale]") !== null,
  };
}
const push = (channel: string, payload: unknown) => act(async () => FakeEventSource.last!.push(channel, payload));
const time = (remainingSec: number) => push(PVP_TIME_CHANNEL, { layers: [{ uuid: "l1", remainingSec }] });
/** Let `ms` pass on the page, a tenth of a second at a time. */
const pass = (t: TestContext, ms: number) =>
  act(async () => {
    for (let i = 0; i < ms / 100; i++) {
      nowMs += 100;
      t.mock.timers.tick(100);
    }
  });

describe("usePvpView", () => {
  test("starts from the read, follows each time, and counts between them", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const tile = await open();
    assert.equal(tile.digits(), "1:00");
    await pass(t, 1000);
    await time(59);
    assert.equal(tile.digits(), "0:59");
    await pass(t, 700);
    assert.equal(tile.digits(), "0:58", "it did not count on its own between two readings");
    await push("pvp:status", status(20));
    assert.equal(tile.digits(), "0:20");
  });

  test("silence: it holds, is marked stale at 6 s and says so once on /log, and clears on the next time", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const tile = await open();
    await pass(t, 1000);
    await time(59);
    await pass(t, 5900);
    assert.equal(tile.digits(), "0:58");
    assert.equal(tile.stale(), false);
    await pass(t, 60_000);
    assert.equal(tile.digits(), "0:58");
    assert.equal(tile.stale(), true);
    const said = () => net.logs.filter((l) => l.tag === "pvp").map((l) => l.message);
    assert.deepEqual(said(), ["no clip time has reached this page for 6 s: its countdown is held and marked stale"]);

    await time(30);
    assert.equal(tile.digits(), "0:30");
    assert.equal(tile.stale(), false);
    assert.equal(said().length, 2);
    assert.equal(said()[1], "clip times are reaching this page again after 66 s without");
  });

  test("two widgets on one page say a silence once, and ProVideoPlayer going down is not updates returning", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    render(<><Tile /><Tile /></>);
    await settle();
    await pass(t, 7000);
    await push("pvp:status", PVP_OFFLINE);
    assert.equal(net.logs.filter((l) => l.tag === "pvp").length, 1);
    await push("pvp:status", status(40));
    assert.equal(net.logs.filter((l) => l.tag === "pvp").length, 2);
  });

  test("a read that lands after a live frame does not put an older time back", async () => {
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    hydrate = held.then(() => ({ ...status(60), rev: 5 })) as unknown as PvpStatusDTO;
    const tile = await open();
    await push("pvp:status", { ...status(60), rev: 5 });
    await time(57);
    await act(async () => answer());
    await settle();
    assert.equal(tile.digits(), "0:57");
  });

  test("ProVideoPlayer down: held and stale, then no time once the clip would have ended", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    hydrate = status(8);
    const tile = await open();
    await push("pvp:status", PVP_OFFLINE);
    await pass(t, 7900);
    assert.equal(tile.digits(), "0:08");
    assert.equal(tile.stale(), true);
    await pass(t, 200);
    assert.notEqual(tile.digits(), "0:08");
    assert.equal(tile.stale(), false);
  });

  test("a replayed frame is not drawn: a time in it was true only when it was sent", async () => {
    const off = onNotification("pvp:status", () => {});
    await push("pvp:status", status(150));
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    hydrate = held.then(() => status(60)) as unknown as PvpStatusDTO;
    const tile = await open();
    assert.notEqual(tile.digits(), "2:30", "the replayed time was drawn");
    await act(async () => answer());
    await settle();
    assert.equal(tile.digits(), "1:00");
    off();
  });

  for (const skewMs of [-60_000, 60_000]) {
    test(`THE GUARD: with this page's clock ${skewMs / 1000} s out, the digits are the same`, async (t) => {
      const real = Date.now();
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: real + skewMs });
      const at = (sec: number) => new Date(real + sec * 1000).toISOString();
      hydrate = status(60, at(0));
      const tile = await open();
      const read: (string | null)[] = [tile.digits()];
      for (let sec = 1; sec <= 5; sec++) {
        await pass(t, 1000);
        // One of them a status, whose timestamp the page's clock is corrected from.
        if (sec === 3) await push("pvp:status", status(57, at(3)));
        else await time(60 - sec);
        read.push(tile.digits());
      }
      assert.deepEqual(read, ["1:00", "0:59", "0:58", "0:57", "0:56", "0:55"]);
    });
  }

  test("Home's two cards hold a clip while ProVideoPlayer is down, and then say it is offline", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    hydrate = status(8);
    const { container } = render(
      <>
        <PvpCard now={Date.now()} />
        <PvpNowCard now={Date.now()} />
      </>,
    );
    await settle();
    const text = () => container.textContent ?? "";
    assert.match(text(), /1 of 1 on screen/);
    await push("pvp:status", PVP_OFFLINE);
    assert.equal(text().match(/0:08/g)?.length, 2, text());
    assert.equal(text().match(/stale/g)?.length, 2, text());
    assert.doesNotMatch(text(), /on screen|offline/i);
    await pass(t, 8100);
    assert.doesNotMatch(text(), /0:08|stale/);
    assert.equal(text().match(/offline/gi)?.length, 2, text());
  });

  test("closing the page stops its timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await open();
    cleanup();
    await pass(t, 60_000);
    assert.deepEqual(net.logs.filter((l) => l.tag === "pvp"), []);
  });
});
