// servicecue-layout-saves.test.tsx — the layouts editor's saves against a server that
// takes its time and applies the real rules.
//
// Every control on the presets page saves the whole list per click, and on a Pi over
// Wi-Fi an answer can take long enough for the next click to land first. The server
// here runs the store's own save rules (prepareLayoutsSave: the name rule, and which
// slug a layout keeps) over what it holds, and answers when the test says so, so the
// page and the server can be compared after every interleaving that matters.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, mountInAct, resetClientCaches } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";
import { LayoutNameRefused, prepareLayoutsSave } from "../../../main/services/servicecue-slug.js";
import type { ServiceCueLayout } from "../../../main/types/pco.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, renderHook, screen, fireEvent, within, act } = await appProviders();
const React = await import("react");
const { ServiceCueSection } = await import("./servicecue-section.js");
const { useListSaves } = await import("../../lib/use-list-saves.js");
const { LAYOUTS } = await import("./servicecue-section.js");

after(teardown);
afterEach(() => resetClientCaches());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The public link card's read, for a server with publishing off. */
const PUBLISH: PublishSettingsDTO = {
  enabled: false,
  url: "",
  token: "",
  status: { enabled: false, state: "off", lastSentAt: null, lastError: null, sourceProblem: null, counts: { types: 0, plans: 0, layouts: 0 }, now: 1_800_000_000_000 },
  deploy: { state: "off", accountId: "", token: "", bundle: null, noBundle: null, runningVersion: "9.9.9", page: null, files: null, waitingFor: null, waitingUntil: null, liveReasons: null, error: null, now: 1_800_000_000_000 },
  generating: null,
};

/**
 * A layouts server. Each save is held until `release()` (or for `delayMs`), then judged
 * against what the server holds at that moment, as the real one does.
 */
function fakeServer(t: TestContext, initial: ServiceCueLayout[], opts: { delayMs?: number; refuse?: (post: number) => boolean } = {}) {
  let stored = prepareLayoutsSave(initial, []);
  const held: (() => void)[] = [];
  const net = fakeNetwork(
    {
      "POST /api/servicecue/layouts": async (req) => {
        const body = req.body as { layouts: ServiceCueLayout[] };
        if (opts.delayMs !== undefined) await sleep(opts.delayMs);
        else await new Promise<void>((r) => held.push(r));
        if (opts.refuse?.(net.sent("POST /api/servicecue/layouts").length)) return reply(500, { error: "disk full" });
        try {
          stored = prepareLayoutsSave(body.layouts, stored);
        } catch (err) {
          if (err instanceof LayoutNameRefused) return reply(400, { error: err.message });
          throw err;
        }
        return stored;
      },
      "GET /api/servicecue/layouts": () => stored,
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: false, views: [] },
      "GET /api/servicecue/config": { serviceTypeIds: [] },
      "GET /api/servicecue/publish": PUBLISH,
      "GET /api/servicecue/roles": [],
    },
    t,
  );
  return {
    posts: () => net.sent("POST /api/servicecue/layouts").map((r) => (r.body as { layouts: ServiceCueLayout[] }).layouts),
    stored: () => stored,
    /** Let the oldest held save answer. */
    release: async () => {
      await eventually(() => assert.ok(held.length > 0, "no save is waiting"));
      await act(async () => held.shift()!());
      for (let i = 0; i < 4; i++) await settle();
    },
  };
}

/** The section as last drawn: what it shows is looked for inside it, since a toast can say the same. */
let page: ReturnType<typeof render>;
const here = () => within(page.container);

async function mount(): Promise<void> {
  page = await mountInAct(render, React.createElement(ServiceCueSection));
  for (let i = 0; i < 4; i++) await settle();
}

/** The layout names in the order the page draws them: a shut card's title, the open one's field. */
const pageNames = () =>
  [...document.querySelectorAll("[data-layout-card]")].map((card) => {
    const field = card.querySelector('input[aria-label="Layout name"]') as HTMLInputElement | null;
    return field ? field.value : (card.querySelector("[data-layout-name]")?.textContent ?? "");
  });
/** Open a layout's card; its name field is in the open card only. */
async function openCard(name: string): Promise<void> {
  fireEvent.click(await eventually(() => here().getByRole("button", { name: new RegExp(`^${name},`) })));
  await settle();
}
const serverNames = (s: ServiceCueLayout[]) => [...s].sort((a, b) => a.order - b.order).map((l) => l.name);
/** Move a layout one place down by keyboard, as an operator would: its grip, Space, ArrowDown, Space. */
function moveDown(name: string): void {
  const grip = here().getByRole("button", { name: `Move the ${name} layout. Press Space to pick up` });
  grip.focus();
  for (const key of [" ", "ArrowDown", " "]) fireEvent.keyDown(grip, { key });
}
const nameBox = (name: string) => here().getByDisplayValue(name) as HTMLInputElement;

/** What the screen-reader announcer says: the page's own, found inside it, and the one anywhere on the document. */
const saidByPage = () => page.container.querySelector("[data-announcer]")?.textContent ?? "";
const said = () => document.querySelector("[data-announcer]")?.textContent ?? "";

const AUDIO_VIDEO: ServiceCueLayout[] = [
  { id: "svl1", name: "Audio", order: 0, columnRoles: [] },
  { id: "svl2", name: "Video", order: 1, columnRoles: [] },
];

test("a refused rename, then a reorder clicked before the refusal arrives: the reorder is kept", async (t) => {
  // Held, not timed: a 60 ms delay let the refusal arrive BEFORE the reorder under
  // load, the page was already back on "Audio", and the grip named "video" was gone.
  const server = fakeServer(t, AUDIO_VIDEO);
  await mount();
  await openCard("Audio");
  const box = nameBox("Audio");
  fireEvent.change(box, { target: { value: "video" } });
  fireEvent.blur(box);
  await eventually(() => assert.equal(server.posts().length, 1, "the rename never went out"));
  // The operator's next move lands while the rename is still on the wire, and the
  // page draws the name being saved.
  moveDown("video");
  await server.release(); // the refusal
  await eventually(() => assert.equal(server.posts().length, 2));
  await server.release(); // the reorder
  await eventually(() => assert.deepEqual(serverNames(server.stored()), ["Video", "Audio"], "the reorder was lost"), 2000);
  await eventually(() => assert.deepEqual(pageNames(), serverNames(server.stored()), "the page holds a list the server does not"), 2000);
  // The second save carried the old name, not the refused one.
  assert.deepEqual(server.posts()[1].map((l) => l.name).sort(), ["Audio", "Video"]);
  // Said at the field it was typed into: inside that layout's card, not at the top.
  const alert = here().getByRole("alert");
  assert.equal(document.querySelectorAll('[role="alert"]').length, 1, "the refusal is said by one alert");
  assert.match(alert.textContent ?? "", /already a layout called "Video"/);
  const atTheField = nameBox("Audio").closest(".rounded-xl")?.contains(alert) ?? false;
  assert.equal(atTheField, true, "the refusal is not beside the name it refused");
});

test("two quick clicks: the first answer does not undo the second on screen, or on the server", async (t) => {
  const server = fakeServer(t, AUDIO_VIDEO);
  await mount();
  await openCard("Audio");
  const rowColor = here().getByDisplayValue("From PCO") as HTMLSelectElement;
  fireEvent.change(rowColor, { target: { value: "none" } }); // click 1
  await settle();
  moveDown("Audio"); // click 2
  await settle();
  assert.deepEqual(pageNames(), ["Video", "Audio"]);

  await server.release(); // the answer to click 1 only
  assert.deepEqual(pageNames(), ["Video", "Audio"], "the first answer put the page back before the second click");

  await server.release();
  await eventually(() => assert.equal(server.posts().length, 2));
  const audio = server.stored().find((l) => l.id === "svl1");
  assert.deepEqual(serverNames(server.stored()), ["Video", "Audio"]);
  assert.equal(audio?.rowColor, "none", "the second save sent a list without the first click");
  assert.deepEqual(pageNames(), ["Video", "Audio"]);
});

test("New layout after a delete picks a name no layout has", async (t) => {
  const server = fakeServer(t, [
    { id: "a", name: "Layout 1", order: 0, columnRoles: [] },
    { id: "b", name: "Layout 2", order: 1, columnRoles: [] },
    { id: "c", name: "Layout 3", order: 2, columnRoles: [] },
  ], { delayMs: 0 });
  await mount();
  await openCard("Layout 2");
  fireEvent.click(here().getByRole("button", { name: "Delete Layout 2" }));
  const dialog = await eventually(() => screen.getByRole("alertdialog"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete layout" }));
  await eventually(() => assert.deepEqual(serverNames(server.stored()), ["Layout 1", "Layout 3"]));
  fireEvent.click(here().getByRole("button", { name: /New layout/ }));
  await eventually(() => assert.equal(server.stored().length, 3, "the new layout was refused"));
  assert.deepEqual(serverNames(server.stored()), ["Layout 1", "Layout 3", "Layout 4"]);
  assert.deepEqual(pageNames(), ["Layout 1", "Layout 3", "Layout 4"]);
});

test("New layout, then rename it: the address moves to the new name once, and then stays", async (t) => {
  const server = fakeServer(t, AUDIO_VIDEO, { delayMs: 0 });
  await mount();
  fireEvent.click(here().getByRole("button", { name: /New layout/ }));
  await eventually(() => assert.equal(server.stored().length, 3));
  const slugOf = (name: string) => server.stored().find((l) => l.name === name)?.slug;
  assert.equal(slugOf("Layout 3"), "layout-3");

  const box = nameBox("Layout 3");
  fireEvent.change(box, { target: { value: "Monitors" } });
  fireEvent.blur(box);
  await eventually(() => assert.equal(slugOf("Monitors"), "monitors", "the first rename of a new layout kept its Layout 3 address"));

  const again = nameBox("Monitors");
  fireEvent.change(again, { target: { value: "Wedges" } });
  fireEvent.blur(again);
  await eventually(() => assert.equal(slugOf("Wedges"), "monitors", "a second rename moved the address"));
});

test("an edit that throws is refused, and the edit queued behind it still saves", async (t) => {
  const server = fakeServer(t, AUDIO_VIDEO, { delayMs: 0 });
  const { result } = renderHook(() => useListSaves(LAYOUTS));
  await act(async () => result.current.adopt(server.stored()));
  let broken: Promise<unknown> = Promise.resolve();
  let renamed: Promise<unknown> = Promise.resolve();
  await act(async () => {
    broken = result.current.edit(() => { throw new Error("a bug in an edit"); });
    renamed = result.current.edit((list) => list.map((l) => (l.id === "svl2" ? { ...l, name: "Lights" } : l)));
  });
  // Inside a scope: the queue's saves set state as they land.
  let outcomes: unknown;
  await act(async () => {
    outcomes = await Promise.race([
      Promise.all([broken, renamed]),
      sleep(2000).then(() => "stuck"),
    ]);
  });
  assert.deepEqual(outcomes, [{ ok: false, error: "a bug in an edit" }, { ok: true }], "the queue stopped at the edit that threw");
  assert.deepEqual(serverNames(server.stored()), ["Audio", "Lights"]);
  assert.deepEqual(result.current.list.map((l) => l.name), ["Audio", "Lights"]);
});

test("New layout announces the name that was saved, not the one drawn when it was clicked", async (t) => {
  // The first add is refused, so the second is saved as "Layout 2" although the page drew
  // it as "Layout 3" (after the first) when it was clicked.
  const server = fakeServer(t, [{ id: "svl1", name: "Layout 1", order: 0, columnRoles: [] }], { refuse: (n) => n === 1 });
  await mount();
  // Waited for, not counted in turns: the layouts are a read, and a slow one is still on its way.
  await eventually(() => assert.ok(here().queryAllByRole("button", { name: /New layout/ }).length > 0));
  const add = () => fireEvent.click(here().getAllByRole("button", { name: /New layout/ })[0]);
  add();
  await eventually(() => assert.equal(server.posts().length, 1));
  add();
  await server.release(); // refused
  await eventually(() => assert.equal(server.posts().length, 2));
  await server.release(); // saved
  await eventually(() => assert.deepEqual(serverNames(server.stored()), ["Layout 1", "Layout 2"]));
  await eventually(() => assert.match(saidByPage(), /Added Layout 2\./), 2000);
  assert.doesNotMatch(said(), /Layout 3/, "announced a layout name the server never held");
});

test("Duplicate announces the name that was saved, not the one drawn when it was clicked", async (t) => {
  // The first copy is refused, so the second is saved as "Layout 1 copy" although the
  // page drew it as "Layout 1 copy 2" when it was clicked.
  const server = fakeServer(t, [{ id: "svl1", name: "Layout 1", order: 0, columnRoles: [] }], { refuse: (n) => n === 1 });
  await mount();
  await openCard("Layout 1");
  fireEvent.click(here().getByRole("button", { name: "Duplicate Layout 1" }));
  await eventually(() => assert.equal(server.posts().length, 1));
  await openCard("Layout 1");
  fireEvent.click(here().getByRole("button", { name: "Duplicate Layout 1" }));
  await server.release(); // refused
  await eventually(() => assert.equal(server.posts().length, 2));
  await server.release(); // saved
  await eventually(() => assert.deepEqual(serverNames(server.stored()), ["Layout 1", "Layout 1 copy"]));
  await eventually(() => assert.match(saidByPage(), /Duplicated as Layout 1 copy\./), 2000);
});
