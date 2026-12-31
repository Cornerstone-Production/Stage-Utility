// Home's card list through the real HomeRoute and a stubbed server: two cards stored
// under one id stay two cards, a new card's id is never one handed out before, and
// edits save one at a time, in order.
//
// NOT unit-tested here: how the editor looks while a save is out. Driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { recordConsole } from "@main/services/fixtures/console-record.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network.js";
import { eventually, installRenderDom, settle, mountInAct, resetClientCaches } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { buttonServer } from "../../test-fixtures/button-server.js";
import { idleReads, settingsHookReads } from "../../test-fixtures/idle-reads.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { render, screen, client, fireEvent, act } = await appProviders();
const React = await import("react");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const { HomeRoute } = await import("./home-route.js");
const { PageActionsProvider, PageActionsSlot } = await import("../page-actions.js");
const { DEFAULT_STAGE_STATE } = await import("../../main/test-render-ctx.js");
const { shareStageState } = await import("../../main/use-stage-state.js");

after(teardown);
afterEach(() => resetClientCaches());

const router = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });

type Obj = { id: string; [k: string]: unknown };

const button = (id: string, col: number): Obj => ({
  id, x: 0, y: 0, w: 0.2, h: 0.2, z: 1, home: { size: "s", col, row: 1 }, config: { type: "cue-button", cue: "", showDevice: true }, style: {},
});

const homeView = (objects: Obj[], layoutRev: number) => ({
  id: "home",
  name: "Home",
  kind: "custom",
  createdAt: "2026-01-01T00:00:00.000Z",
  layoutRev,
  layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects },
});

/** How the server answers the nth layout PATCH (0-based): stored, or refused. */
type PatchAnswer = (n: number) => Promise<"store" | "refuse">;

/** A server holding Home, that stores each layout PATCHed to it unless `answer` refuses it.
 *  `unreadable` is an entry it keeps beside the objects, as the real server keeps one
 *  (keepUnreadableObjects) whatever it is sent. */
async function mountHome(t: TestContext, objects: Obj[], answer: PatchAnswer = async () => "store", unreadable?: unknown) {
  const kept = (list: Obj[]) => (unreadable === undefined ? list : [...list, unreadable as Obj]);
  let stored = homeView(kept(objects), 1);
  const saves: Obj[][] = [];
  let out = 0;
  const state = () => ({ ...DEFAULT_STAGE_STATE, views: [stored], onboardingDismissed: true });
  // logToServer writes the same line to the console as well as to /log.
  const said = recordConsole(t);
  fakeNetwork(
    {
      ...buttonServer().routes,
      ...settingsHookReads(),
      ...idleReads("GET /api/pco/live"),
      "GET /api/state": () => state(),
      "PATCH /api/views/home": (req) => {
        const body = req.body as { layout: { objects: Obj[] } };
        const n = saves.push(body.layout.objects) - 1;
        out++;
        return answer(n).then((a) => {
          out--;
          if (a === "refuse") return reply(400, { error: "refused" });
          stored = homeView(kept(body.layout.objects), stored.layoutRev + 1);
          return reply(200, state());
        });
      },
    },
    t,
  );
  // As the app does (router.tsx): a write's reply and the page's state are one value.
  shareStageState(client());
  await mountInAct(
    render,
    React.createElement(
      RouterContextProvider as never,
      { router },
      React.createElement(PageActionsProvider, null, React.createElement(PageActionsSlot), React.createElement(HomeRoute)),
    ),
  );
  await act(async () => settle());
  return {
    saves,
    warned: () => said.text("warn"),
    out: () => out,
  };
}

const removeButtons = () => screen.queryAllByRole("button", { name: /^Remove / });

test("two cards stored under one id are two cards: Remove on one keeps the other", async (t) => {
  const home = await mountHome(t, [button("dup", 1), button("dup", 2)]);
  await eventually(() => assert.ok(screen.queryByRole("button", { name: "Edit widgets" }), "Home did not load"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Edit widgets" })));
  await eventually(() => assert.equal(removeButtons().length, 2, "both cards must be drawn"));
  await act(async () => fireEvent.click(removeButtons()[0]!));
  await eventually(() => assert.equal(home.saves.length, 1, "the remove was not saved"));
  assert.deepEqual(home.saves[0]!.map((o) => o.id), ["dup-2"], "Remove on one card removed both");
  assert.equal(home.warned().filter((l) => /^\[home\] .*repeats 1 card id/.test(l)).length, 1, `expected one [home] line, got ${JSON.stringify(home.warned())}`);
});

/** A promise and the function that settles it. */
function gate<T>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

async function editing() {
  await eventually(() => assert.ok(screen.queryByRole("button", { name: "Edit widgets" }), "Home did not load"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Edit widgets" })));
}

test("two quick edits save one at a time, the second built on the first", async (t) => {
  const first = gate<"store" | "refuse">();
  const home = await mountHome(t, [button("a", 1), button("b", 2), button("c", 3)], (n) => (n === 0 ? first.p : Promise.resolve("store")));
  await editing();
  await eventually(() => assert.equal(removeButtons().length, 3));
  await act(async () => fireEvent.click(removeButtons()[0]!)); // a
  await act(async () => fireEvent.click(removeButtons()[0]!)); // b, a being gone from the page
  await act(async () => settle());
  assert.equal(home.saves.length, 1, "a second save went out while the first was still out");
  assert.equal(removeButtons().length, 1, "the page must show both edits while they save");
  await act(async () => first.open("store"));
  await eventually(() => assert.equal(home.saves.length, 2));
  assert.deepEqual(home.saves.map((l) => l.map((o) => o.id)), [["b", "c"], ["c"]]);
  await eventually(() => assert.equal(home.out(), 0));
  assert.equal(removeButtons().length, 1, "the page went back on an edit once the saves landed");
});

test("a refused save is dropped alone: the edit after it stays on the page and is saved", async (t) => {
  const first = gate<"store" | "refuse">();
  const second = gate<"store" | "refuse">();
  const home = await mountHome(t, [button("a", 1), button("b", 2), button("c", 3)], (n) => (n === 0 ? first.p : second.p));
  await editing();
  await eventually(() => assert.equal(removeButtons().length, 3));
  await act(async () => fireEvent.click(removeButtons()[0]!)); // a
  await act(async () => fireEvent.click(removeButtons()[1]!)); // c
  await act(async () => first.open("refuse"));
  await eventually(() => assert.equal(home.saves.length, 2, "the edit after the refused one was not saved"));
  // The refused edit is back; the one still saving is not undone while it is out.
  assert.equal(removeButtons().length, 2, "a refused first save undid the edit still in flight");
  assert.deepEqual(home.saves[1]!.map((o) => o.id), ["a", "b"]);
  await act(async () => second.open("store"));
  await eventually(() => assert.equal(home.out(), 0));
  assert.equal(removeButtons().length, 2);
});

test("Add widget has focus again once its sheet closes, whether a widget was added or not", async (t) => {
  // Opened by plain state, the sheet had no trigger to return focus to: it fell to the page.
  const home = await mountHome(t, [button("a", 1)]);
  await editing();
  const addWidget = () => screen.getByRole("button", { name: "Add widget" });
  const focusOnAddWidget = () => document.activeElement?.getAttribute("aria-label") === "Add widget";
  await act(async () => addWidget().focus());
  await act(async () => fireEvent.click(addWidget()));
  await act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }));
  await eventually(() => assert.equal(focusOnAddWidget(), true, "after Escape, focus is on Add widget"));
  await act(async () => fireEvent.click(addWidget()));
  await act(async () => fireEvent.click(screen.getAllByRole("button", { name: /^Add Image as Small$/ })[0]!));
  await eventually(() => assert.equal(home.out(), 0));
  await eventually(() => assert.equal(focusOnAddWidget(), true, "after adding a widget, focus is on Add widget"));
});

test("a card added after one is removed never gets the removed card's id", async (t) => {
  // Counting the list handed the same id out again: Remove on one of the pair removed
  // both, and a removed Button's command, still owned by its id, went to the new card.
  const home = await mountHome(t, [button("a", 1), button("b", 2)]);
  await editing();
  const add = async () => {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add widget" })));
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: /^Add Image as Small$/ })[0]!));
    await eventually(() => assert.equal(home.out(), 0));
  };
  await add();
  const added = home.saves.at(-1)!.at(-1)!.id;
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove Image" })));
  await eventually(() => assert.equal(home.saves.at(-1)!.some((o) => o.id === added), false));
  await add();
  const ids = home.saves.at(-1)!.map((o) => o.id);
  assert.equal(new Set(ids).size, ids.length, `ids repeat: ${ids.join(", ")}`);
  assert.equal(ids.includes(added), false, `the removed card's id ${added} was handed out again`);
});

test("an entry the page cannot draw is not sent back: the queue builds on what the page draws", async (t) => {
  const first = gate<"store" | "refuse">();
  const home = await mountHome(t, [button("a", 1), button("b", 2), button("c", 3)], (n) => (n === 0 ? first.p : Promise.resolve("store")), null);
  await editing();
  await eventually(() => assert.equal(removeButtons().length, 3));
  await act(async () => fireEvent.click(removeButtons()[0]!)); // a
  await act(async () => fireEvent.click(removeButtons()[0]!)); // b
  await act(async () => first.open("store"));
  await eventually(() => assert.equal(home.saves.length, 2, "the second edit was not saved"));
  assert.deepEqual(home.saves[1], home.saves[1]!.filter((o) => o !== null), "the server's unreadable entry was sent back to it");
  assert.deepEqual(home.saves[1]!.map((o) => o.id), ["c"]);
});
