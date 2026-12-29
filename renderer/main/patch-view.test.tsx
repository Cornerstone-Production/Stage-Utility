// What this file guards, and why each one is here.
//
// /patch is what a volunteer reads in the minutes before a service, so every
// case below is a way for it to show the wrong channels, or to look right and do
// nothing. All of them run the real component over the real resolve step (the
// patch file is served by a stubbed /api/patch, and the standing variant, the
// "was <old>" and "new" notes and the changed set come out of resolvePatch, not
// out of a fixture that already knows the answer).
//
// 1. FILTER AND CHANGES ONLY NARROW THE TABLES. A filter that matches everything
//    is a search box that does not search; Changes only that shows an unchanged
//    row is the page lying about what is different this week.
// 2. JUMP TO SCROLLS THE RACK IT NAMES, and opens it if it was collapsed. A list
//    of racks whose buttons do nothing renders fine and is worth nothing.
// 3. THE CHANGES CARD COVERS BOTH DIRECTIONS at desk width, where there is room
//    for it and nothing else says an output changed; the stacked layout keeps its
//    one direction at a time.
// 4. IT UPDATES LIVE. A push on patch:updated has to reach the open table.
// 5. A NARROW PANE IS STILL THE STACKED COLUMN, from the same filters. What decides
//    is the width of the pane beside the sidebar, not of the window.
// 6. THE FOOTER'S LINK TO THE EDITOR IS THE ROUTER'S. A plain anchor reloads the
//    page and the router never sees the move (its in-app leave handling is skipped).
// 7. A PATCH NOT READ IS NOT AN EMPTY ONE. While the read is out the page says
//    Loading; when it failed it says why, with a Retry, and /log has the line.
//    "No patch has been set up yet." is only for a patch that was read and is
//    empty, and a push replaces the failure whether it lands before or after it.
//
// What is NOT here, because jsdom loads no stylesheet and reports every
// offsetHeight as 0: the 34px row height, the 270px sticky column, the amber tint
// and the 3px device edge actually being painted, and the container query that
// drops the console node from a path when the card is narrow, the two-column changes
// card, and the medium row of cards actually sitting in a row (only the classes that
// ask for these are checked). They need a layout engine, and are checked in a browser.
//
// Every name, label and colour below is INVENTED. This is a public repository.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";

import { installRenderDom, mountInAct, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { fakeNetwork, ok, reply } from "@main/services/fixtures/fake-network";
import { alerts } from "../test-fixtures/alerts.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

let FILE: PatchFile;
let STATE: StageState;
/** The width of the page's pane, in px. */
let width = 1400;
/** The rack each jump scrolled to, by the name in its header. */
let scrolled: string[] = [];

/** What GET /api/patch answers: the file, until a test sets another. */
let patchRoute: () => unknown = () => FILE;
const net = fakeNetwork({
  "GET /api/patch": () => patchRoute(),
  "GET /api/state": () => STATE,
});

const { render, cleanup, screen, within, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { act } = await import("react");
const { PatchView } = await import("./patch-view.js");
const { PATCH_REREAD } = await import("./use-patch-file.js");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../test-fixtures/router.js");
const { DEFAULT_STAGE_STATE } = await import("./test-render-ctx.js");

// jsdom has no matchMedia and no scrollIntoView. The first decides the layout,
// the second is what Jump to exists to call.
// The layout is chosen from the width of the page's own pane, so the pane has to
// have one: jsdom lays nothing out, and every offsetWidth is 0.
Object.defineProperty((globalThis as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype, "offsetWidth", {
  get: () => width,
  configurable: true,
});
/** Every ResizeObserver the page created, so a test can resize the pane. */
const observers = new Set<() => void>();
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  private readonly cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {
    observers.add(this.cb);
  }
  disconnect() {
    observers.delete(this.cb);
  }
};
async function resizePane(to: number) {
  width = to;
  await act(async () => {
    for (const cb of [...observers]) cb();
  });
  await settle();
}
// jsdom has no scrollIntoView, which is what Jump to exists to call.
(globalThis as unknown as { Element: { prototype: { scrollIntoView: unknown } } }).Element.prototype.scrollIntoView =
  function (this: Element) {
    scrolled.push(this.querySelector("b")?.textContent ?? "(no header)");
  };

const ep = (rackId: string, dir: "in" | "out", index: number, rest: Partial<PatchEndpoint> = {}): PatchEndpoint => ({
  rackId,
  dir,
  index,
  ...rest,
});
const via = (deviceId: string, connector: string) => [{ deviceId, connector }];

/** Two racks and a snake. Inputs: five on Alpha (two under an owner), one on Beta; one output on Alpha. */
function analog(): PatchSheet {
  const defaults: PatchEndpoint[] = [
    ep("alpha", "in", 1, { label: "Kick", mic: "Mic K", consoleChannel: "11", phantom: true, path: via("snake", "1") }),
    ep("alpha", "in", 2, { label: "Snare", mic: "Mic S", consoleChannel: "12", path: via("snake", "2") }),
    ep("alpha", "in", 3, { label: "Bass", consoleChannel: "13", owner: "Owner One", path: via("snake", "3") }),
    ep("alpha", "in", 4, { label: "Keys", consoleChannel: "14", owner: "Owner One", path: via("snake", "4") }),
    ep("alpha", "in", 5, { label: "Guitar", consoleChannel: "15", owner: "Owner Two", path: via("snake", "5") }),
    ep("beta", "in", 1, { label: "Lead", mic: "Mic L", consoleChannel: "21", path: via("snake", "9") }),
    ep("alpha", "out", 1, { label: "Wedge", feedType: "Wedge feed", consoleChannel: "31", path: via("snake", "7") }),
  ];
  return {
    id: "analog",
    name: "Analog",
    kind: "analog",
    devices: [
      { id: "alpha", name: "Alpha Rack", kind: "rack", inputs: 16, outputs: 8, color: "#cc3333" },
      { id: "beta", name: "Beta Rack", kind: "rack", inputs: 8, outputs: 8, color: "#33aa55" },
      { id: "snake", name: "Snake X", kind: "snake", inputs: 16, outputs: 8, color: "#3377cc" },
    ],
    endpoints: defaults,
    variants: [
      {
        id: "v1",
        name: "Variant V",
        overrides: {
          // was "Snare"
          "alpha:in:2": ep("alpha", "in", 2, { label: "Snare Top" }),
          // a channel the default patch left empty
          "alpha:in:6": ep("alpha", "in", 6, { label: "Tom", consoleChannel: "16", path: via("snake", "6") }),
          // switched off for the week
          "alpha:in:3": ep("alpha", "in", 3, { unused: true }),
          // same name, different box
          "beta:in:1": ep("beta", "in", 1, { path: via("snake", "10") }),
          // an output the default patch left empty
          "alpha:out:2": ep("alpha", "out", 2, { label: "Record", feedType: "Record", consoleChannel: "32", path: via("snake", "8") }),
        },
      },
    ],
    assignments: { byServiceType: { "st-1": "v1" }, byPlan: {} },
  };
}

function dante(): PatchSheet {
  return {
    id: "dante",
    name: "Dante",
    kind: "dante",
    devices: [{ id: "dbox", name: "Dante Box", kind: "rack", inputs: 4, outputs: 4 }],
    endpoints: [ep("dbox", "in", 1, { label: "Playback L", consoleChannel: "41" })],
    variants: [],
    assignments: { byServiceType: {}, byPlan: {} },
  };
}

function file(...sheets: PatchSheet[]): PatchFile {
  return { sheets, updatedAt: "2026-01-01T00:00:00.000Z" };
}

/** The router the page sits in: its footer link is an in-app Link, which throws without one. */
let router: ReturnType<typeof routerAt>;

async function mount() {
  router = routerAt("/patch", "/patch", "/patch/edit");
  await mountInAct(render, React.createElement(RouterContextProvider, { router, children: React.createElement(PatchView) }));
  await settle();
  await settle();
}

/** The cell texts of one column of one rack's table, in row order. Group rows (Owned by …) are skipped. */
function column(table: HTMLElement, header: string): string[] {
  const heads = within(table).getAllByRole("columnheader").map((h) => h.textContent);
  const at = heads.indexOf(header);
  assert.ok(at >= 0, `no ${header} column in [${heads.join(", ")}]`);
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .filter((r) => within(r).queryAllByRole("cell").length === heads.length)
    .map((r) => within(r).getAllByRole("cell")[at].textContent ?? "");
}
const sources = (table: HTMLElement) => column(table, "Source");
const tableFor = (rack: string) => screen.getByRole("table", { name: new RegExp(`^${rack}`) });
const tableNames = () => screen.queryAllByRole("table").map((t) => t.getAttribute("aria-label"));
/** Which of the three layouts is on screen. */
const layout = () => {
  const named = document.querySelector("[data-layout]")?.getAttribute("data-layout");
  if (named) return named;
  // No tables is not enough to call it stacked: a crashed render has none either.
  assert.ok(screen.queryByText("How to read"), "neither a table layout nor the stacked column is on screen");
  return "stacked";
};
const type = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });

beforeEach(() => {
  FILE = file(analog());
  STATE = { ...DEFAULT_STAGE_STATE, serviceTypeId: "st-1", serviceTypeName: "Service One", planId: "plan-1", planTitle: "Week Title", planDates: "Sun Jan 4" };
  width = 1400;
  scrolled = [];
  patchRoute = () => FILE;
  net.requests.length = 0;
});
afterEach(async () => {
  cleanup();
  await settle();
  await resetClientCaches();
});
after(() => unmountAndTeardown(cleanup, teardown));

describe("at desk width", () => {
  test("one real table per rack, with the columns for the direction on screen", async () => {
    await mount();
    assert.deepEqual(tableNames(), ["Alpha Rack inputs", "Beta Rack inputs"]);
    const alpha = tableFor("Alpha Rack");
    assert.deepEqual(
      within(alpha).getAllByRole("columnheader").map((h) => h.textContent),
      ["Ch", "Console", "Source", "Mic", "48V", "Signal path", "Note"],
    );
    assert.deepEqual(sources(alpha), ["Kick", "Snare Top", "Bass", "Keys", "Guitar", "Tom"]);

    fireEvent.click(screen.getByRole("button", { name: "Outputs" }));
    await settle();
    assert.deepEqual(tableNames(), ["Alpha Rack outputs"]);
    assert.deepEqual(
      within(tableFor("Alpha Rack")).getAllByRole("columnheader").map((h) => h.textContent),
      ["Ch", "Console", "Destination", "Feed", "Signal path", "Note"],
    );
  });

  test("the notes say what changed: was, new, re-patched, unused", async () => {
    await mount();
    const alpha = tableFor("Alpha Rack");
    const notes = column(alpha, "Note");
    const labels = sources(alpha);
    const noteOf = (label: string) => notes[labels.indexOf(label)];
    assert.equal(noteOf("Snare Top"), "was Snare");
    assert.equal(noteOf("Tom"), "new");
    assert.equal(noteOf("Bass"), "unused this week");
    assert.equal(noteOf("Kick"), "");
    assert.equal(column(tableFor("Beta Rack"), "Note")[0], "re-patched");
  });

  test("an unused row is marked so it can be struck through, a changed one so it can be tinted", async () => {
    await mount();
    const rows = within(tableFor("Alpha Rack")).getAllByRole("row");
    const row = (label: string) => rows.find((r) => within(r).queryByText(label, { selector: "td" }))!;
    assert.equal(row("Bass").dataset.unused, "true");
    assert.equal(row("Bass").dataset.changed, "true");
    assert.equal(row("Snare Top").dataset.unused, undefined);
    assert.equal(row("Snare Top").dataset.changed, "true");
    assert.equal(row("Kick").dataset.changed, undefined);
  });

  test("each row carries its device colour as a left edge", async () => {
    await mount();
    const cell = within(tableFor("Alpha Rack")).getAllByRole("row")[1].querySelector("td")!;
    assert.equal(cell.style.boxShadow, "rgb(51, 119, 204) 3px 0px inset");
  });

  test("the changes card lists inputs AND outputs, the jump list names the racks on screen", async () => {
    await mount();
    const card = screen.getByText(/from the standard patch/).parentElement!;
    assert.match(card.textContent ?? "", /^5 changes from the standard patch/);
    for (const row of ["in 2", "in 3", "in 6", "in 1", "out 2"]) assert.ok(within(card).getByText(row), row);
    assert.ok(within(card).getByText("Record"), "an output change is missing from the card");

    fireEvent.click(screen.getByRole("button", { name: "Outputs" }));
    await settle();
    assert.match(screen.getByText(/from the standard patch/).textContent ?? "", /^5 changes/, "the card follows the direction");
    const jump = screen.getByRole("navigation", { name: "Jump to" });
    assert.deepEqual(within(jump).getAllByRole("button").map((b) => b.textContent), ["Alpha Rack2"]);
  });

  test("a channel that changed only in its mic still says it changed", async () => {
    const sheet = analog();
    sheet.variants[0].overrides["alpha:in:1"] = ep("alpha", "in", 1, { mic: "Mic K2" });
    FILE = file(sheet);
    await mount();
    const alpha = tableFor("Alpha Rack");
    assert.equal(column(alpha, "Note")[sources(alpha).indexOf("Kick")], "changed");
  });

  test("an unused channel the standard patch already had unused is dimmed, not flagged as a change", async () => {
    const sheet = analog();
    sheet.endpoints.push(ep("alpha", "in", 7, { label: "Spare", consoleChannel: "17", unused: true, path: via("snake", "7") }));
    FILE = file(sheet);
    await mount();
    const alpha = tableFor("Alpha Rack");
    const row = within(alpha).getAllByRole("row").find((r) => within(r).queryByText("Spare", { selector: "td" }))!;
    assert.equal(row.dataset.unused, "true");
    assert.equal(row.dataset.changed, undefined, "an unchanged row was marked changed");
    const note = within(row).getByText("unused this week");
    assert.doesNotMatch(note.className, /text-warn/, "the note wears the colour of a change");
  });

  test("on an Outputs row the arrow beside the console node goes with it when the card is narrow", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Outputs" }));
    await settle();
    // Outputs read console, rack, box, destination. The console pill and the
    // arrow after it are the two that the container query hides.
    const path = within(tableFor("Alpha Rack")).getAllByRole("row")[1].querySelector("div.w-max")!;
    const kids = [...path.children];
    // Both must name the same container width, or one drops without the other.
    assert.match(kids[0].className, /(^| )hidden @min-\[62rem\]:inline( |$)/, "the console pill is not droppable");
    assert.equal(kids[1].tagName.toLowerCase(), "svg");
    assert.match(kids[1].getAttribute("class") ?? "", /(^| )hidden @min-\[62rem\]:block( |$)/, "a dangling arrow is left before the rack pill");
    assert.doesNotMatch(kids[2].className, /hidden/, "the rack pill must stay");
  });

  test("a channel already unused that changes another way does not claim to be newly unused", async () => {
    const sheet = analog();
    sheet.endpoints.push(ep("alpha", "in", 7, { label: "Spare", mic: "Old", consoleChannel: "17", unused: true, path: via("snake", "7") }));
    sheet.variants[0].overrides["alpha:in:7"] = ep("alpha", "in", 7, { mic: "New" });
    FILE = file(sheet);
    await mount();
    const alpha = tableFor("Alpha Rack");
    assert.equal(column(alpha, "Note")[sources(alpha).indexOf("Spare")], "changed");
  });

  test("the context card names the week, the variant and that the page is read-only", async () => {
    await mount();
    assert.ok(screen.getByText("Service One"));
    assert.ok(screen.getByText("Week Title · Sun Jan 4"));
    assert.ok(screen.getByText("Base: Variant V"));
    assert.ok(screen.getByText("Read-only"));
  });

  describe("Filter", () => {
    test("matches the source, the mic, the console channel, the channel and the owner", async () => {
      await mount();
      const left = (q: string) => {
        type(q);
        return screen.queryAllByRole("table").flatMap((t) => sources(t));
      };
      assert.deepEqual(left("snare top"), ["Snare Top"], "source");
      assert.deepEqual(left("mic l"), ["Lead"], "mic");
      assert.deepEqual(left("15"), ["Guitar"], "console channel");
      assert.deepEqual(left("owner two"), ["Guitar"], "owner");
      assert.deepEqual(left("nothing matches this"), []);
      assert.ok(screen.getByText("No channels match."));
    });

    test("drops a rack with no row left, from the tables and from Jump to", async () => {
      await mount();
      type("lead");
      assert.deepEqual(tableNames(), ["Beta Rack inputs"]);
      const jump = screen.getByRole("navigation", { name: "Jump to" });
      assert.deepEqual(within(jump).getAllByRole("button").map((b) => b.textContent), ["Beta Rack1"]);
    });

    test("a rack with rows hidden says how many of how many are showing", async () => {
      await mount();
      type("owner one");
      assert.match(screen.getByRole("button", { name: /Alpha Rack/, expanded: true }).textContent ?? "", /2 of 6/);
    });
  });

  describe("Changes only", () => {
    test("leaves exactly the rows the resolved patch says changed", async () => {
      await mount();
      fireEvent.click(screen.getByRole("button", { name: "Changes only" }));
      await settle();
      assert.deepEqual(sources(tableFor("Alpha Rack")), ["Snare Top", "Bass", "Tom"]);
      assert.deepEqual(sources(tableFor("Beta Rack")), ["Lead"]);
      assert.equal(screen.getByRole("button", { name: "Changes only" }).getAttribute("aria-pressed"), "true");
    });
  });

  describe("Jump to", () => {
    test("scrolls the rack it names", async () => {
      await mount();
      const jump = screen.getByRole("navigation", { name: "Jump to" });
      fireEvent.click(within(jump).getByRole("button", { name: /Beta Rack/ }));
      assert.deepEqual(scrolled, ["Beta Rack"]);
      fireEvent.click(within(jump).getByRole("button", { name: /Alpha Rack/ }));
      assert.deepEqual(scrolled, ["Beta Rack", "Alpha Rack"]);
    });

    test("moves focus into the rack, so a keyboard user lands where the page scrolled", async () => {
      await mount();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Jump to" })).getByRole("button", { name: /Beta Rack/ }));
      assert.match(document.activeElement?.textContent ?? "", /^Beta Rack/);
      assert.equal(document.activeElement?.getAttribute("aria-expanded"), "true");
    });

    test("opens a rack that was collapsed", async () => {
      await mount();
      fireEvent.click(screen.getByRole("button", { name: /Beta Rack/, expanded: true }));
      assert.deepEqual(tableNames(), ["Alpha Rack inputs"], "collapsing hides the table");
      fireEvent.click(within(screen.getByRole("navigation", { name: "Jump to" })).getByRole("button", { name: /Beta Rack/ }));
      assert.deepEqual(tableNames(), ["Alpha Rack inputs", "Beta Rack inputs"]);
      assert.deepEqual(scrolled, ["Beta Rack"]);
    });
  });

  test("an owner is a group row inside the table, once per run", async () => {
    await mount();
    const rows = within(tableFor("Alpha Rack")).getAllByRole("row").map((r) => r.textContent ?? "");
    const groups = rows.filter((t) => t.startsWith("Owned by"));
    assert.deepEqual(groups, ["Owned by Owner One", "Owned by Owner Two"]);
  });

  test("collapsing a rack hides its table and keeps its header", async () => {
    await mount();
    const header = screen.getByRole("button", { name: /Alpha Rack/, expanded: true });
    fireEvent.click(header);
    assert.equal(screen.queryByRole("table", { name: /^Alpha Rack/ }), null);
    assert.equal(screen.getByRole("button", { name: /Alpha Rack/, expanded: false }).getAttribute("aria-expanded"), "false");
  });

  test("sheet tabs appear for two sheets with a patch, and switching changes the tables", async () => {
    FILE = file(analog(), dante());
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Dante" }));
    await settle();
    assert.deepEqual(tableNames(), ["Dante Box inputs"]);
    assert.deepEqual(sources(tableFor("Dante Box")), ["Playback L"]);
  });

  test("no tabs for a single sheet", async () => {
    await mount();
    assert.equal(screen.queryByRole("button", { name: "Dante" }), null);
    assert.equal(screen.queryByRole("button", { name: "Analog" }), null);
  });

  test("an edit pushed on patch:updated reaches the open table", async () => {
    await mount();
    assert.ok(!sources(tableFor("Alpha Rack")).includes("Piano"));
    const edited = analog();
    edited.endpoints.push(ep("alpha", "in", 7, { label: "Piano", consoleChannel: "17", path: via("snake", "7") }));
    await act(async () => {
      FakeEventSource.last!.push("patch:updated", file(edited));
    });
    await settle();
    assert.ok(sources(tableFor("Alpha Rack")).includes("Piano"), "the pushed channel never appeared");
  });

  test("an empty filter result and a sheet with no outputs say different things", async () => {
    await mount();
    type("zzz");
    assert.ok(screen.getByText("No channels match."));
    type("");
    FILE = file({ ...analog(), variants: [], endpoints: analog().endpoints.filter((e) => e.dir === "in") });
    await act(async () => {
      FakeEventSource.last!.push("patch:updated", FILE);
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Outputs" }));
    await settle();
    assert.ok(screen.getByText("No outputs on this sheet."));
  });

  test("the layouts start at exactly 56rem and 74rem of pane, and one px less is the one before", async () => {
    width = 895;
    await mount();
    assert.equal(layout(), "stacked");
    for (const [px, expected] of [
      [896, "medium"],
      [1183, "medium"],
      [1184, "wide"],
      [1183, "medium"],
      [895, "stacked"],
    ] as const) {
      await resizePane(px);
      assert.equal(layout(), expected, `${px}px`);
    }
  });

  test("the thresholds are in rem of the ROOT font, so a larger root asks for more pane", async () => {
    const g = globalThis as unknown as { getComputedStyle: unknown };
    const real = g.getComputedStyle;
    // Only the ROOT is 20px: a hook that read the pane's own font would see 16.
    g.getComputedStyle = (el: Element) => ({ fontSize: el === document.documentElement ? "20px" : "16px" }); // 56rem is now 1120px, 74rem 1480px
    try {
      width = 1119;
      await mount();
      assert.equal(layout(), "stacked");
      for (const [px, expected] of [[1120, "medium"], [1479, "medium"], [1480, "wide"]] as const) {
        await resizePane(px);
        assert.equal(layout(), expected, `${px}px`);
      }
    } finally {
      g.getComputedStyle = real;
    }
  });

  test("leaving the page stops watching its pane", async () => {
    await mount();
    assert.ok(observers.size > 0, "nothing was watching the pane to begin with");
    cleanup();
    await settle();
    assert.equal(observers.size, 0, "a ResizeObserver outlived the page");
  });

  test("opening, then collapsing the sidebar moves the pane up through the layouts", async () => {
    width = 760; // a 1024px window, sidebar open
    await mount();
    assert.equal(layout(), "stacked");
    for (const [px, expected] of [
      [928, "medium"], // 1024px, sidebar collapsed
      [1176, "medium"], // 1440px, sidebar open
      [1344, "wide"], // 1440px, sidebar collapsed
    ] as const) {
      await resizePane(px);
      assert.equal(layout(), expected, `${px}px`);
    }
  });

  test("the medium layout has the same cards in a row above the tables, and no side column", async () => {
    width = 1176;
    await mount();
    assert.equal(layout(), "medium");
    assert.equal(screen.queryByRole("complementary"), null, "medium must not have the side column");
    const above = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const toolbar = screen.getByRole("textbox");
    const jump = screen.getByRole("navigation", { name: "Jump to" });
    const changes = screen.getByText(/from the standard patch/);
    assert.ok(above(screen.getByText("This week"), changes), "This week comes before the changes");
    assert.ok(above(changes, jump), "the changes come before Jump to");
    assert.ok(above(jump, toolbar), "Jump to comes before the toolbar");
    assert.ok(above(toolbar, screen.getAllByRole("table")[0]), "the toolbar comes before the tables");
    assert.deepEqual(tableNames(), ["Alpha Rack inputs", "Beta Rack inputs"]);
    // A row of cards, not a stack, and the changes card scrolls rather than push the tables down.
    const row = screen.getByText("This week").parentElement!.parentElement!;
    assert.match(row.className, /(^| )flex( |$)/);
    assert.match(row.className, /flex-wrap/);
    assert.doesNotMatch(row.className, /sticky/);
    assert.match(screen.getByRole("region", { name: "Changes" }).className, /max-h-64 overflow-y-auto/);
    // The same behaviour, because it is the same component.
    type("lead");
    assert.deepEqual(tableNames(), ["Beta Rack inputs"]);
    fireEvent.click(within(jump).getByRole("button", { name: /Beta Rack/ }));
    assert.deepEqual(scrolled, ["Beta Rack"]);
    // Jump to stays when nothing matches, so the cards beside it do not change shape as somebody types.
    type("nothing matches this");
    assert.ok(screen.getByRole("navigation", { name: "Jump to" }));
    assert.ok(screen.getByText("No racks"));
  });

  test("the wide layout has the side column", async () => {
    await mount();
    assert.equal(layout(), "wide");
    assert.ok(screen.getByRole("complementary"));
  });

  test("the empty state and the footer are the same", async () => {
    FILE = file({ ...analog(), devices: [], endpoints: [], variants: [] });
    await mount();
    assert.ok(screen.getByText("No patch has been set up yet."));
    // Read and empty: neither the loading line nor a failure.
    assert.equal(screen.queryByText("Loading…"), null);
    assert.equal(alerts(), "");
    const edit = screen.getByRole("link", { name: "Edit the patch" });
    assert.equal(edit.getAttribute("href"), "/patch/edit");
    assert.equal(screen.queryAllByRole("table").length, 0);
  });

  /** Move the mocked timers on, inside act, and let what they started finish. */
  const tick = async (ms: number) => {
    await act(async () => {
      mock.timers.tick(ms);
    });
    await settle();
    await settle();
  };

  describe("a patch that has not been read", () => {
    const EMPTY = "No patch has been set up yet.";
    /** /api/patch answers through `patch`. */
    const serve = (patch: () => unknown) => void (patchRoute = patch);
    const reads = () => net.sent("GET /api/patch").length;
    const failRead = () => reply(500, { error: "the patch file is unreadable" });

    test("says Loading while the read is out, not that nothing is set up", async () => {
      serve(() => new Promise(() => {}));
      await mount();
      assert.ok(screen.getByText("Loading…"));
      assert.equal(screen.queryByText(EMPTY), null);
      assert.equal(alerts(), "");
    });

    test("a failed read says why, with a Retry, and is on /log", async () => {
      serve(failRead);
      await mount();
      assert.match(alerts(), /Couldn't load the patch: .*the patch file is unreadable/);
      assert.equal(screen.queryByText(EMPTY), null);
      assert.equal(screen.queryByText("Loading…"), null);
      assert.ok(screen.getByRole("button", { name: "Retry" }));
      const lines = net.logs.filter((l) => l.tag === "patch");
      assert.equal(lines.length, 1, JSON.stringify(net.logs));
      assert.match(lines[0]!.message, /could not read the patch: .*unreadable/);
    });

    test("Retry reads again and draws the patch when it answers", async () => {
      serve(() => (reads() === 1 ? failRead() : ok(FILE)));
      await mount();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await settle();
      await settle();
      assert.equal(reads(), 2);
      assert.equal(alerts(), "");
      assert.ok(sources(tableFor("Alpha Rack")).includes("Kick"));
    });

    test("a Retry that fails again says so, and an empty patch it then reads says that instead", async () => {
      serve(() => (reads() < 3 ? failRead() : ok(file({ ...analog(), devices: [], endpoints: [], variants: [] }))));
      await mount();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await settle();
      await settle();
      assert.match(alerts(), /Couldn't load the patch/);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await settle();
      await settle();
      assert.ok(screen.getByText(EMPTY));
      assert.equal(alerts(), "");
    });

    // Both widths: at desk width the wide layout needs a sheet to draw anything, so the
    // stacked column's notice is what a phone and a wall without a sheet both show.
    for (const w of [1400, 400]) {
      test(`a push after a failed read replaces the failure (${w}px)`, async () => {
        width = w;
        serve(failRead);
        await mount();
        assert.match(alerts(), /Couldn't load the patch/);
        await act(async () => {
          FakeEventSource.last!.push("patch:updated", FILE);
        });
        await settle();
        assert.equal(alerts(), "");
        assert.ok(screen.getAllByText("Kick").length > 0, "the pushed patch is not on screen");
      });

      test(`a push that lands before the read fails is not put back to a failure (${w}px)`, async () => {
        width = w;
        let fail: (e: Error) => void = () => {};
        serve(() => new Promise((_, reject) => (fail = reject)));
        await mount();
        await act(async () => {
          FakeEventSource.last!.push("patch:updated", FILE);
        });
        await settle();
        await act(async () => {
          fail(new TypeError("fetch failed"));
        });
        await settle();
        assert.equal(alerts(), "");
        assert.ok(screen.getAllByText("Kick").length > 0, "the pushed patch is not on screen");
      });
    }

    describe("read again on its own", () => {
      afterEach(() => mock.timers.reset());

      test("after the first wait, with the failure still up while that read is out, and the patch drawn when it answers", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        let answer: (r: unknown) => void = () => {};
        serve(() => {
          if (reads() === 1) return failRead();
          return new Promise((resolve) => (answer = resolve));
        });
        await mount();
        assert.equal(reads(), 1);
        await tick(PATCH_REREAD.firstMs);
        assert.equal(reads(), 2, "no read again went out after the first wait");
        assert.match(alerts(), /Couldn't load the patch/, "the failure went away while the read again was out");
        assert.equal(screen.queryByText("Loading…"), null);
        await act(async () => answer(ok(FILE)));
        await settle();
        assert.equal(alerts(), "");
        assert.ok(sources(tableFor("Alpha Rack")).includes("Kick"));
      });

      test("keeps asking on a longer wait, and says a failure once, again when the reason changes", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        serve(() => (reads() < 4 ? failRead() : reply(500, { error: "the disk is gone" })));
        await mount();
        await tick(PATCH_REREAD.firstMs);
        await tick(PATCH_REREAD.firstMs * 2);
        assert.equal(reads(), 3);
        assert.equal(net.logs.filter((l) => l.tag === "patch").length, 1, `the same failure was logged again: ${JSON.stringify(net.logs)}`);
        await tick(PATCH_REREAD.firstMs * 4);
        assert.equal(reads(), 4);
        const lines = net.logs.filter((l) => l.tag === "patch");
        assert.equal(lines.length, 2, JSON.stringify(net.logs));
        assert.match(lines[1]!.message, /the disk is gone/);
        assert.match(alerts(), /the disk is gone/);
      });

      test("each wait is twice the last, up to fifteen minutes", async (t) => {
        t.mock.method(Math, "random", () => 0); // no jitter: each wait is its longest
        mock.timers.enable({ apis: ["setTimeout"] });
        serve(failRead);
        await mount();
        for (const [i, minutes] of [1, 2, 4, 8, 15, 15].entries()) {
          await tick(minutes * 60_000 - 1);
          assert.equal(reads(), i + 1, `read again before ${minutes} min were up`);
          await tick(1);
          assert.equal(reads(), i + 2, `no read again after ${minutes} min`);
        }
      });

      test("does not ask again when the read fails after a push has brought the patch", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        let fail: (e: Error) => void = () => {};
        serve(() => new Promise((_, reject) => (fail = reject)));
        await mount();
        await act(async () => {
          FakeEventSource.last!.push("patch:updated", FILE);
        });
        await settle();
        await act(async () => fail(new TypeError("fetch failed")));
        await settle();
        await tick(PATCH_REREAD.maxMs);
        assert.equal(reads(), 1);
      });

      test("stops asking once a push has brought the patch", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        serve(failRead);
        await mount();
        await act(async () => {
          FakeEventSource.last!.push("patch:updated", FILE);
        });
        await settle();
        await tick(PATCH_REREAD.firstMs * 4);
        assert.equal(reads(), 1);
      });
    });
  });

  // The patch is not in the connect-time snapshot, so a patch saved while the stream was down is
  // announced to nobody: the page reads again when the stream returns. The stream is told to drop
  // and open the way the browser does (FakeEventSource.drop / open).
  describe("when the stream returns", () => {
    const reads = () => net.sent("GET /api/patch").length;
    const piano = () => {
      const edited = analog();
      edited.endpoints.push(ep("alpha", "in", 7, { label: "Piano", consoleChannel: "17", path: via("snake", "7") }));
      return file(edited);
    };
    const hasPiano = () => sources(tableFor("Alpha Rack")).includes("Piano");
    /** The stream is up, then drops: the page is on a stream that has been lost. */
    const lose = async () => {
      FakeEventSource.last!.open();
      FakeEventSource.last!.drop();
      await settle();
    };
    const comeBack = async () => {
      await act(async () => FakeEventSource.last!.open());
      await settle();
    };
    afterEach(() => {
      FakeEventSource.last?.drop(); // stops the stream's silence clock, a mocked timer the next case would clear by its number
      mock.timers.reset();
    });

    test("a patch saved while it was down is drawn without a reload, within the jitter", async (t) => {
      t.mock.method(Math, "random", () => 0); // the longest wait
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await lose();
      patchRoute = piano;
      await comeBack();
      await tick(1999);
      assert.equal(reads(), 1, "read before the jitter was up");
      await tick(1);
      assert.equal(reads(), 2, "the patch was not read again when the stream returned");
      assert.ok(hasPiano(), "the patch saved during the outage is not on screen");
    });

    test("so is one saved while it was down, on a page opened during the outage", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await lose();
      cleanup();
      await mount();
      patchRoute = piano;
      await comeBack();
      await tick(2000);
      assert.ok(hasPiano(), "the patch saved during the outage is not on screen");
    });

    test("a first read that failed is read again when the stream first connects, not on the backoff", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      patchRoute = () => reply(500, { error: "the patch file is unreadable" });
      await mount();
      assert.match(alerts(), /Couldn't load the patch/);
      let answer: (r: unknown) => void = () => {};
      patchRoute = () => new Promise((resolve) => (answer = resolve));
      await comeBack();
      await tick(2000);
      assert.equal(reads(), 2);
      assert.match(alerts(), /Couldn't load the patch/, "the failure went away while the read was out");
      assert.equal(screen.queryByText("Loading…"), null, "the page blinked to Loading");
      await act(async () => answer(ok(FILE)));
      await settle();
      assert.equal(alerts(), "");
      assert.ok(sources(tableFor("Alpha Rack")).includes("Kick"));
    });

    test("the page's first connect, and a hello, add no read to the one the page made", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await comeBack();
      await act(async () => FakeEventSource.last!.push("server:hello", { version: "9.9.9" }));
      await tick(PATCH_REREAD.maxMs);
      assert.equal(reads(), 1);
    });

    test("one outage is one read, however long the wait after it", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await lose();
      await comeBack();
      await tick(PATCH_REREAD.maxMs);
      assert.equal(reads(), 2);
    });

    test("what is on screen stays while the read is out, and a patch pushed meanwhile is not overwritten by its answer", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await lose();
      let answer: (r: unknown) => void = () => {};
      patchRoute = () => new Promise((resolve) => (answer = resolve));
      await comeBack();
      await tick(2000);
      assert.equal(reads(), 2);
      assert.equal(screen.queryByText("Loading…"), null, "the page blinked to Loading");
      assert.ok(sources(tableFor("Alpha Rack")).includes("Kick"), "the patch left the screen while the read was out");
      await act(async () => FakeEventSource.last!.push("patch:updated", piano()));
      await act(async () => answer(ok(FILE))); // older than the push
      await settle();
      assert.ok(hasPiano(), "an older answer replaced the pushed patch");
    });

    test("a read that fails keeps the last patch on screen, with no failure shown over it", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      await mount();
      await lose();
      patchRoute = () => reply(500, { error: "the patch file is unreadable" });
      await comeBack();
      await tick(2000);
      assert.equal(reads(), 2);
      assert.equal(alerts(), "");
      assert.ok(sources(tableFor("Alpha Rack")).includes("Kick"), "the patch left the screen when the read failed");
      // The backoff goes on from there: the patch on screen is the last good one, not a pushed one.
      patchRoute = piano;
      await tick(PATCH_REREAD.firstMs);
      assert.equal(reads(), 3, "the failed read was not asked again");
      assert.ok(hasPiano(), "the patch saved meanwhile is not on screen");
    });
  });

  test("the footer's link to the editor goes there through the router, not by a page load", async () => {
    await mount();
    const edit = screen.getByRole("link", { name: "Edit the patch" });
    // A plain anchor is not prevented: the browser would load the page afresh,
    // and the router (and its leave guard on the way back) never sees the move.
    const notPrevented = fireEvent.click(edit, { button: 0 });
    assert.equal(notPrevented, false, "the click was left to the browser, which reloads the page");
    await settle();
    assert.equal(router.state.location.pathname, "/patch/edit");
  });
});

describe("in a narrow pane", () => {
  beforeEach(() => {
    width = 800;
  });

  test("it is the stacked column: no table, the same rows, one direction of changes", async () => {
    await mount();
    assert.equal(screen.queryAllByRole("table").length, 0);
    for (const label of ["Kick", "Snare Top", "Tom", "Lead"]) assert.ok(screen.getAllByText(label).length > 0, label);
    const card = screen.getByText(/from the standard patch/).parentElement!.parentElement!;
    assert.match(card.textContent ?? "", /^4 changes/, "inputs only while Inputs is showing");
    assert.equal(within(card).queryByText("Record"), null);
  });

  test("Filter and Changes only narrow it through the same rules", async () => {
    await mount();
    type("lead");
    assert.equal(screen.queryAllByText("Kick").length, 0);
    assert.ok(screen.getAllByText("Lead").length > 0);
    type("");
    fireEvent.click(screen.getByRole("button", { name: "Changes only" }));
    await settle();
    assert.equal(screen.queryAllByText("Kick").length, 0, "an unchanged channel survived Changes only");
    assert.ok(screen.getAllByText("Snare Top").length > 0);
  });

  test("a filter that matches nothing says so, as it does at desk width", async () => {
    await mount();
    type("zzz");
    assert.ok(screen.getByText("No channels match."));
  });

  test("an edit pushed on patch:updated reaches it too", async () => {
    await mount();
    const edited = analog();
    edited.endpoints.push(ep("alpha", "in", 7, { label: "Piano", consoleChannel: "17", path: via("snake", "7") }));
    await act(async () => {
      FakeEventSource.last!.push("patch:updated", file(edited));
    });
    await settle();
    assert.ok(screen.getAllByText("Piano").length > 0);
  });
});
