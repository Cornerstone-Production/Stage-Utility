// Lyrics is drawn from live data on the surfaces that build their own render
// context, and opens ProPresenter's channel only while one is on screen.
//
// lyrics-render.test.tsx hands ObjectContent a context it made itself, so it can
// never see whether a surface threads `propresenterKnown` into the one it BUILDS:
// forcing it false in layout-renderer.tsx or home-grid.tsx would leave every
// Lyrics on that surface quiet for ever (the loading state) with that suite green.
// These mount the real LayoutRenderer and the real HomeGrid over a stubbed server
// that reports a status, and assert the lyric is on the screen.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { stubSizes } from "../test-fixtures/element-size.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { WORDS, lyricsStatus } from "../test-fixtures/lyrics-status.js";

const teardown = installRenderDom({ clientHeight: 240 });
// The Readout sizes itself from its own box, which jsdom leaves at 0.
stubSizes({ offsetHeight: 240, offsetWidth: 520 });
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { render, act, cleanup } = await appProviders();
const React = (await import("react")).default;
const { LayoutRenderer } = await import("./layout-renderer.js");
const { HomeGrid } = await import("../app/home/home-grid.js");
const { DEFAULT_STAGE_STATE } = await import("./test-render-ctx.js");
const { LAYOUT_OBJECTS } = await import("./layout-objects.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => resetClientCaches());

const PRO = lyricsStatus();

/** Serves a status, and records every request made. */
function serve(t: TestContext, status: unknown = PRO) {
  return fakeNetwork(
    {
      // The live item is read beside the status, on every surface; these tests are about neither.
      ...idleReads("GET /api/pco/live"),
      "GET /api/state": () => DEFAULT_STAGE_STATE,
      "GET /api/propresenter/status": () => status,
      "GET /api/propresenter/instances": () => ({ list: [{ id: "default", name: "Main" }], conn: {}, status: { default: status } }),
    },
    t,
  );
}

const lyrics = (over: Record<string, unknown> = {}) =>
  ({ id: "a", x: 0.05, y: 0.05, w: 0.6, h: 0.6, z: 1, config: { ...LAYOUT_OBJECTS.lyrics.config(), ...over }, style: { color: "#ffffff" } }) as never;
const clock = () => ({ id: "c", x: 0.05, y: 0.05, w: 0.3, h: 0.2, z: 1, config: { type: "clock" }, style: {} }) as never;

async function draw(element: React.ReactElement): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    container = render(element).container;
    await settle();
    await settle();
  });
  return container;
}

const layout = (...objects: unknown[]) => ({ version: 1, canvas: { width: 1920, height: 1080, background: null }, objects }) as never;
const asWall = (...objects: unknown[]) => React.createElement(LayoutRenderer, { layout: layout(...objects) } as never);
const asHome = (...cards: unknown[]) => React.createElement(HomeGrid, { layout: layout(...cards), cards: cards as never } as never);

describe("the real LayoutRenderer", () => {
  test("draws the lyric, its tag and the next group from the reported status", async (t) => {
    serve(t);
    const c = await draw(asWall(lyrics()));
    await eventually(() => assert.ok(c.textContent?.includes("Sing it out, the night is over"), `Lyrics never drew the words: "${c.textContent}"`));
    assert.ok(c.textContent?.includes("Chorus"));
    assert.ok(c.textContent?.includes("Verse 2"), "the next group's tag");
    assert.equal(c.textContent?.includes(WORDS.verse2), false, "the next group's words, with Its lyrics off");
  });

  test("draws a dash, never a lyric, once ProPresenter says it is not connected", async (t) => {
    serve(t, { ...PRO, connected: false });
    const c = await draw(asWall(lyrics()));
    await eventually(() => assert.equal(c.querySelector("[data-lyrics]")?.getAttribute("data-lyrics"), "none"));
    assert.equal(c.textContent?.includes("Sing it out"), false);
  });
});

describe("the real HomeGrid", () => {
  test("draws the lyric on a card", async (t) => {
    serve(t);
    const c = await draw(asHome(lyrics()));
    await eventually(() => assert.ok(c.textContent?.includes("Sing it out, the night is over"), `the Home Lyrics never drew the words: "${c.textContent}"`));
    assert.ok(c.textContent?.includes("Chorus"));
  });
});

describe("the channel is read only while a Lyrics widget is on screen", () => {
  test("a layout with one reads ProPresenter's status", async (t) => {
    const net = serve(t);
    await draw(asWall(lyrics()));
    await eventually(() => assert.ok(net.sent("GET /api/propresenter/status").length > 0, "a Lyrics widget never read the status"));
  });

  test("a layout without one does not", async (t) => {
    const net = serve(t);
    await draw(asWall(clock()));
    await settle();
    assert.equal(net.sent("GET /api/propresenter/status").length, 0, "a clock read ProPresenter's status");
  });
});
