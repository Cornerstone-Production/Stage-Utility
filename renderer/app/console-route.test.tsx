// The console page for the two kinds that can be a console: a custom layout and
// a calendar. The calendar has no layout, so the page draws it through
// CalendarView, with its month chevrons (the reason a calendar is worth making a
// console), and offers no layout editor; a custom console still offers one, and
// its first save carries the revision it opened (a view never saved is revision
// 0), so a save made by another editor since is refused and the operator asked.
//
// Run through the real route against a stubbed /api/state, so what is asserted is
// what the page puts on the screen. NOT asserted: how the editor looks, or that
// the corner proximity reveals its button (a pointer and a layout measurement,
// which jsdom has neither of): that is driven in a browser. The Edit button is in
// the page whether or not it is visible, which is all that is asserted of it.
//
// Every id and name is invented.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork, reply, type FakeRequest, type Route } from "@main/services/fixtures/fake-network";
import { layoutEditorReads } from "../test-fixtures/idle-reads.js";
import { eventually, installDom, resetClientCaches, settle } from "../test-dom.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });

/** api.ts opens an SSE stream on first use; nothing here pushes on it. */
class FakeEventSource {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, screen, fireEvent, within } = await appProviders();
const React = (await import("react")).default;
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { ConsoleRoute } = await import("./console-route.js");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");

afterEach(resetClientCaches);
after(teardown);

const NOW = "2026-01-01T00:00:00.000Z";
const layout = { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [] };
const CALENDAR = { id: "cal-console", name: "Week ahead", kind: "calendar", surface: "console", createdAt: NOW };
const CUSTOM = { id: "pad-console", name: "Booth pad", kind: "custom", surface: "console", createdAt: NOW, layout };
/** A console never saved since it was made: no `layoutRev` at all, which is revision 0. */
const NEVER_SAVED = {
  id: "fresh-console", name: "Wing pad", kind: "custom", surface: "console", createdAt: NOW,
  layout: { ...layout, objects: [{ id: "text-1", x: 0, y: 0, w: 0.2, h: 0.2, z: 1, config: { type: "text", text: "Hello" }, style: {} }] },
};

/** A six-week grid for August 2026, no events: CalendarView draws a notice rather
 *  than its header (and chevrons) until it has one. */
function grid() {
  const start = Date.UTC(2026, 6, 26);
  const days = Array.from({ length: 42 }, (_, i) => {
    const date = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    return { date, inMonth: date.startsWith("2026-08"), events: [] };
  });
  return { monthLabel: "August 2026", days, zone: "UTC", unplaceable: 0 };
}

/** The stage state as the server sends it, holding `views`. */
const stateOf = (views: unknown[]) => ({ ...DEFAULT_STAGE_STATE, views, outputs: [], appName: "Stage Utility", pcoConfigured: true });
const STATE = () => stateOf([CALENDAR, CUSTOM, NEVER_SAVED]);

/** The server for one test: `routes` are that test's own, and answer ahead of these. */
async function openConsole(t: TestContext, id: string, routes: Record<string, Route> = {}): Promise<void> {
  fakeNetwork(
    {
      ...layoutEditorReads(),
      "GET /api/state": STATE,
      "GET /api/pco/calendar?viewId": grid(),
      // The editor's cue read iterates these; an empty {} takes the editor down.
      "GET /api/cues/manifest?all": { version: 1, switches: [], buttons: [] },
      "GET /api/layout-groups": [],
      // Planning Center is on, so the settings hook lists its service types; not under test.
      "GET /api/service-types": [],
      // What the settings hook reads on mount; none of it is under test, so each is empty.
      "GET /api/integrations/wireless/channels": [],
      "GET /api/layout-templates": [],
      "GET /api/presets": [],
      "GET /api/update/status": {
        isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
        latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
      },
      ...routes,
    },
    t,
  );
  const rootRoute = createRootRoute();
  const route = createRoute({ getParentRoute: () => rootRoute, path: "/consoles/$viewId", component: ConsoleRoute });
  const router = createRouter({
    routeTree: rootRoute.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [`/consoles/${id}`] }),
  });
  render(React.createElement(RouterProvider, { router }));
  // Wait for the page, not for a count of turns: the state read, the render and the
  // calendar's own read are each a fetch, and how many turns they take is the machine's
  // to decide. A calendar is drawn once its chevrons are; a custom console once its Edit is.
  await eventually(() => assert.equal(has(id === CALENDAR.id ? "Previous month" : "Edit"), true, "the console page never finished drawing"));
}

function has(name: string): boolean {
  return screen.queryByRole("button", { name }) !== null;
}

describe("the console page of a calendar", () => {
  test("draws the calendar with its month chevrons", async (t) => {
    await openConsole(t, CALENDAR.id);
    assert.equal(has("Previous month"), true, "no previous-month chevron on a calendar console");
    assert.equal(has("Next month"), true, "no next-month chevron on a calendar console");
    assert.equal(screen.queryByText("Nothing on this console yet") === null, true, "a calendar was drawn as an empty layout console");
  });

  test("offers no layout editor, because a calendar has no layout to edit", async (t) => {
    await openConsole(t, CALENDAR.id);
    assert.equal(has("Edit"), false, "a calendar console offers Edit");
  });
});

describe("the console page of a custom layout", () => {
  test("still offers the layout editor", async (t) => {
    await openConsole(t, CUSTOM.id);
    assert.equal(has("Edit"), true, "a custom console lost its Edit button");
    assert.equal(has("Next month"), false, "a custom console drew a calendar's chevrons");
  });
});

describe("the console editor's save", () => {
  /** Answer the editor's saves of NEVER_SAVED with `respond`. */
  const onSave = (respond: (body: { layoutRev?: number }) => unknown): Record<string, Route> => ({
    [`PATCH /api/views/${NEVER_SAVED.id}`]: (req: FakeRequest) => respond(req.body as { layoutRev?: number }),
  });

  /** Open the editor if it is not open, add a clock so there is something to save, and press Save. */
  async function editAndSave(): Promise<void> {
    if (has("Edit")) fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const shelf = await eventually(() => screen.getByRole("region", { name: "Widgets" }));
    fireEvent.click(within(shelf).getAllByRole("button", { name: /^Clock:/ })[0]!);
    const save = await eventually(() => screen.getByRole("button", { name: "Save" }));
    fireEvent.click(save);
    // In the same turn as the click: Save's own awaits then land inside act.
    await settle();
  }

  test("the first save carries the revision the editor opened, so a save made since is not overwritten", async (t) => {
    const sent: { layoutRev?: number }[] = [];
    await openConsole(t, NEVER_SAVED.id, onSave((body) => {
      sent.push(body);
      return stateOf([CALENDAR, CUSTOM, { ...NEVER_SAVED, layout, layoutRev: 1 }]);
    }));
    await editAndSave();
    await eventually(() => assert.equal(sent.length, 1, "the save was never sent"));
    assert.equal(sent[0]!.layoutRev, 0, "the first save went out with no revision: the server writes it over anything");
  });

  test("a first save refused as stale asks the operator, rather than saving or dropping it", async (t) => {
    // What the server answers a save whose revision is behind (view-routes.ts).
    await openConsole(t, NEVER_SAVED.id, onSave(() => reply(409, { error: "This view was changed by someone else while you were editing it (you started from revision 0, it is now 1).", code: "layout-conflict", currentRev: 1 })));
    await editAndSave();
    await eventually(() => assert.ok(screen.getByText("Someone else changed this view"), "no conflict dialog"));
    assert.ok(screen.getByRole("button", { name: "Keep theirs" }));
  });

  test("Keep theirs whose read of their version fails says so, and keeps the edits", async (t) => {
    // The conflict's Keep theirs reads the state again (reloadStageState). That read
    // failing used to read as "Loaded their version", over the layout the editor had.
    let conflicted = false;
    await openConsole(t, NEVER_SAVED.id, {
      [`PATCH /api/views/${NEVER_SAVED.id}`]: () => {
        conflicted = true;
        return reply(409, { error: "Changed by someone else.", code: "layout-conflict", currentRev: 1 });
      },
      "GET /api/state": () => {
        if (conflicted) throw new TypeError("fetch failed");
        return STATE();
      },
    });
    await editAndSave();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Keep theirs" })));
    await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't load their version/, "a failed read of their version was not said"));
    assert.doesNotMatch(document.body.textContent ?? "", /Loaded their version/, "a read that failed was reported as loaded");
  });

  test("an Overwrite the server then refuses says so, rather than failing quietly", async (t) => {
    // The first save is stale; the Overwrite (no revision) then fails on the server.
    await openConsole(t, NEVER_SAVED.id, onSave((body) => body.layoutRev === undefined
      ? reply(500, { error: "disk full" })
      : reply(409, { error: "Changed by someone else.", code: "layout-conflict", currentRev: 1 })));
    await editAndSave();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Overwrite theirs" })));
    await eventually(() => assert.match(document.body.textContent ?? "", /Failed to save layout: disk full/, "the failed Overwrite told the operator nothing"));
  });

  test("Overwrite theirs saves without a revision, says so, and the next save carries the new one", async (t) => {
    const sent: { layoutRev?: number }[] = [];
    await openConsole(t, NEVER_SAVED.id, onSave((body) => {
      sent.push(body);
      if (body.layoutRev === 0) return reply(409, { error: "Changed by someone else.", code: "layout-conflict", currentRev: 1 });
      return stateOf([CALENDAR, CUSTOM, { ...NEVER_SAVED, layoutRev: sent.length }]);
    }));
    await editAndSave();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Overwrite theirs" })));
    await eventually(() => assert.match(document.body.textContent ?? "", /Layout saved, replacing the other version/));
    assert.deepEqual(sent.map((b) => b.layoutRev), [0, undefined], "the Overwrite carried a revision, so it could be refused again");
    await editAndSave();
    await eventually(() => assert.equal(sent.length, 3, "the save after the Overwrite was never sent"));
    assert.equal(sent[2]!.layoutRev, 2, "the save after the Overwrite did not carry the revision the Overwrite produced");
  });

  test("Save & close on a save the server refuses toasts the reason once, and the dialog stays open", async (t) => {
    // A view that is gone: the server answers 404 (ViewNotFoundError) with this sentence.
    await openConsole(t, NEVER_SAVED.id, onSave(() => reply(404, { error: "That view was not found: it may have been deleted.", code: "view-not-found" })));
    if (has("Edit")) fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const shelf = await eventually(() => screen.getByRole("region", { name: "Widgets" }));
    fireEvent.click(within(shelf).getAllByRole("button", { name: /^Clock:/ })[0]!);
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Done" })));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Save & close" })));
    await eventually(() => assert.match(document.body.textContent ?? "", /may have been deleted/, "the operator was told nothing"));
    await settle();
    // Toasts, not body text: for a second after a toast opens, Radix holds a copy
    // of its text in a hidden live region for screen readers.
    const toasts = [...document.querySelectorAll("li")].filter((li) => /may have been deleted/.test(li.textContent ?? ""));
    assert.equal(toasts.length, 1, "one failed save was toasted more than once");
    assert.ok(screen.queryByRole("button", { name: "Save & close" }), "the dialog closed, and the editor with it, on a save that failed");
  });
});
