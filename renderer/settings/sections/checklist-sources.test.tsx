// What this file guards.
//
// 1. THE PANEL DOES NOT ANNOUNCE A FAILURE IT HAS NOT HAD. `sources` was a
//    `Sources | null` where null meant both "not read yet" and "the read
//    failed", so the very first render of Plan settings said "Could not read
//    the categories from Planning Center." for the length of the round trip.
//    The calendar picker documents this exact bug and fixes it with a
//    three-state union; this one shipped without it in the same release.
//
// 2. A CHOICE PCO NO LONGER OFFERS STAYS IN THE PICKER, MARKED. Dropping it
//    would silently unselect the operator's choice and leave the checklist
//    empty with nothing on screen to explain it.
//
// 3. TICKING A CATEGORY REACHES THE HANDLER with BOTH lists. A control that
//    renders and does nothing is this repo's named scar.
//
// Every category, team and service-type id below is INVENTED. This is a public
// repository.

import assert from "node:assert/strict";
import type { ReactElement } from "react";
import { after, beforeEach, describe, it } from "node:test";

import { eventually, installDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import type { SectionProps } from "../types";

const teardown = installDom();

/** What the checklist-sources read answers. */
let sourcesReply: () => Promise<unknown> = async () => ({ categories: [], teams: [] });
let resolveSources: (() => void) | null = null;

const net = fakeNetwork({
  "GET /api/pco/checklist-sources": () => sourcesReply(),
  // Clearing answers the checklist it leaves; this plan has no rows.
  "POST /api/pco/checklist/clear": { planId: "plan-invented-1", rows: [], unconfigured: false },
});

/** Every write the panel made, as "METHOD url". */
const writes = () => net.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.url}`);

// After installDom(), never before: a static import evaluates first and React
// would come up with no document.
const { render, screen, fireEvent, within } = await appProviders();
const { ChecklistSources } = await import("./checklist-sources.js");

after(teardown);
beforeEach(() => {
  net.requests.length = 0;
  resolveSources = null;
  sourcesReply = async () => ({
    categories: ["Production Notes", "Band Notes"],
    teams: ["Audio Team"],
  });
});

/** The page of the latest mount: what it says is looked for inside it, and what it must not say in the whole document. */
let page: HTMLElement;
const mount = (node: ReactElement): void => {
  page = render(node).container;
};

/** The two props ChecklistSources reads, and a handler that records its call. */
function props(over: {
  serviceTypeId?: string | null;
  categories?: string[];
  teams?: string[];
  /** Answer the first save with a refusal, as a rejected write does. */
  refuseFirst?: boolean;
}): { node: ReactElement; calls: [string[], string[]][] } {
  const calls: [string[], string[]][] = [];
  const stageState = {
    serviceTypeId: over.serviceTypeId === undefined ? "st-invented-1" : over.serviceTypeId,
    planId: "plan-invented-1",
    checklistNoteCategories: over.categories ?? [],
    checklistNoteTeams: over.teams ?? [],
  } as SectionProps["stageState"];
  const handlers = {
    handleSetChecklistSources: async (categories: string[], teams: string[]) => {
      calls.push([categories, teams]);
      return !(over.refuseFirst && calls.length === 1);
    },
  } as SectionProps["handlers"];
  return { node: <ChecklistSources stageState={stageState} handlers={handlers} />, calls };
}

describe("what the panel says while it is reading", () => {
  it("says it is reading rather than claiming the read failed", async () => {
    // null was both "not fetched yet" and "fetch failed", so every open of Plan
    // settings announced a failure before the read had been attempted.
    sourcesReply = () =>
      new Promise((r) => {
        resolveSources = () => r({ categories: ["Production Notes"], teams: [] });
      });
    mount(props({}).node);

    assert.ok(
      screen.queryByText(/could not read the categories/i) === null,
      "the panel reported a failure before the read had been attempted",
    );
    assert.ok(within(page).getByText(/reading the categories/i));

    resolveSources?.();
    await settle();
    await eventually(() =>
      assert.ok(screen.queryByText(/reading the categories/i) === null, "still claiming to be loading after the read landed"),
    );
  });

  it("does not call a stored choice missing before it knows", async () => {
    // "(not in Planning Center)" is a CLAIM, and only a landed read can make it.
    // With `offered` empty during the round trip, every stored name went through
    // optionsFor's missing branch, so opening the picker mid-read showed every
    // choice the operator made marked as gone — under a line saying the read is
    // still happening. It has to be OPENED to see: with nothing offered, options
    // and chosen are the same list and the trigger takes MultiSelect's
    // "All (N)" branch, which is why a closed-picker assertion passes on the bug.
    sourcesReply = () =>
      new Promise((r) => {
        resolveSources = () => r({ categories: ["Production Notes"], teams: [] });
      });
    mount(props({ categories: ["Production Notes"] }).node);

    assert.ok(within(page).getByText(/reading the categories/i), "not in the state this is about");
    open("categories");
    assert.equal(
      /not in Planning Center/.test(rows().textContent ?? ""),
      false,
      "a stored choice was marked missing while the read was still in flight",
    );
    assert.ok(
      within(rows()).getByText("Production Notes"),
      "the stored choice is not listed at all while the read is in flight",
    );

    resolveSources?.();
    await settle();
    await eventually(() => assert.ok(screen.queryByText(/reading the categories/i) === null, "the read never landed"));
  });

  it("says the read failed when it did", async () => {
    sourcesReply = () => Promise.reject(new Error("nope"));
    mount(props({}).node);
    await settle();
    await eventually(() => assert.ok(within(page).getByText(/could not read the categories/i)));
  });

  it("says nothing about reading once the categories are in", async () => {
    mount(props({}).node);
    await settle();
    await eventually(() => assert.ok(screen.queryByText(/reading the categories/i) === null, "the read never landed"));
    assert.ok(screen.queryByText(/could not read the categories/i) === null);
  });

  it("asks for a service type instead, when there is none", async () => {
    mount(props({ serviceTypeId: null }).node);
    await settle();
    await eventually(() => assert.ok(within(page).getByText(/choose a service type first/i)));
    assert.ok(
      screen.queryByText(/could not read the categories/i) === null,
      "no service type is not a failed read",
    );
  });
});

/**
 * Open one of the two pickers.
 *
 * Anchored on the field's data-field, not on the trigger's text: the trigger
 * shows a SUMMARY of the current selection ("All (2)", "3 selected"), so
 * matching on it makes the test depend on how many options happened to load.
 */
const open = (field: string) => {
  const panel = page.querySelector(`[data-field="${field}"]`);
  assert.ok(panel, `no picker named ${field}`);
  fireEvent.click(within(panel as HTMLElement).getByRole("button"));
};

/**
 * The open popover's rows.
 *
 * Scoped, not read off `screen`: the collapsed trigger summarises the selection
 * by joining the chosen LABELS, so a one-item selection puts the very same text
 * on screen twice and an unscoped query cannot tell the list from the summary.
 */
const rows = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]");
  assert.ok(el, "no picker is open");
  return el;
};

describe("a category Planning Center no longer offers", () => {
  it("stays in the picker, marked", async () => {
    mount(props({ categories: ["Retired Notes"] }).node);
    await settle();
    open("categories");
    // "Not in Planning Center" is a claim only a landed read can make.
    await eventually(() =>
      assert.equal(
        within(rows()).queryAllByText("Retired Notes (not in Planning Center)").length,
        1,
        "the operator's stored choice vanished from the picker",
      ),
    );
  });

  it("does not double up a choice PCO still offers", async () => {
    mount(props({ categories: ["Production Notes"] }).node);
    await settle();
    // Read once the categories have landed: before them there is no live option to double.
    await eventually(() => assert.ok(screen.queryByText(/reading the categories/i) === null, "the read never landed"));
    open("categories");
    assert.equal(
      within(rows()).queryAllByText("Production Notes").length,
      1,
      "the live option and the stored choice were both listed",
    );
  });
});

describe("the two pickers do not sound alike", () => {
  // THE BUG. Both MultiSelects carry placeholder="None" and nothing else. Their
  // captions are FieldLabel <span>s, which associate with no control, so the
  // trigger's only text was that placeholder: two adjacent buttons announcing
  // "None, button" and "None, button", naming neither and telling them apart
  // not at all.
  //
  // The names are read through getByRole's `name` option, which computes the
  // ACCESSIBLE NAME the way a browser does rather than reading DOM text — so
  // this is the string a reader would actually say. jsdom settles nothing about
  // how the sr-only span is painted; that it is clipped and not removed is a
  // stylesheet claim, and the clip is the app's existing utility.
  it("THE GUARD: each announces its own caption, not just its summary", async () => {
    mount(props({}).node);
    await settle();

    // The distinguishing half FIRST, because it is the finding: before the fix
    // this was 2, two adjacent controls with one indistinguishable name.
    assert.equal(
      screen.queryAllByRole("button", { name: "None" }).length,
      0,
      "two pickers side by side both announce nothing but 'None', so nothing tells them apart",
    );
    assert.equal(
      screen.queryAllByRole("button", { name: "Note categories None" }).length,
      1,
      "no control announces itself as the note-category picker",
    );
    assert.equal(
      screen.queryAllByRole("button", { name: "Teams None" }).length,
      1,
      "no control announces itself as the teams picker",
    );
  });

  it("and the name survives a selection, which is what the summary does not", async () => {
    mount(props({ categories: ["Production Notes"] }).node);
    await settle();
    assert.equal(
      screen.queryAllByRole("button", { name: "Note categories Production Notes" }).length,
      1,
      "the caption dropped out once something was chosen",
    );
  });
});

describe("ticking a category reaches the handler", () => {
  it("sends BOTH lists, so the other picker is not wiped", async () => {
    const { node, calls } = props({ teams: ["Audio Team"] });
    mount(node);
    await settle();

    open("categories");
    // The categories on offer are a read behind the first paint.
    fireEvent.click(await eventually(() => within(rows()).getByText("Band Notes")));

    await eventually(() => assert.ok(calls.length > 0, `the picker rendered and did nothing. Saw: ${JSON.stringify(calls)}`));
    assert.equal(calls.length, 1, `the picker rendered and did nothing. Saw: ${JSON.stringify(calls)}`);
    assert.deepEqual(calls[0], [["Band Notes"], ["Audio Team"]]);
  });

  it("two ticks before the server answers both land: the second carries the first", async () => {
    // The props do not change between the two (no broadcast arrives), which is the
    // window two quick ticks fall in; the server replaces both lists whole.
    const { node, calls } = props({});
    mount(node);
    await settle();

    open("categories");
    fireEvent.click(await eventually(() => within(rows()).getByText("Band Notes")));
    open("teams");
    fireEvent.click(await eventually(() => within(rows()).getByText("Audio Team")));

    await eventually(() => assert.equal(calls.length, 2, `Saw: ${JSON.stringify(calls)}`));
    assert.deepEqual(calls[1], [["Band Notes"], ["Audio Team"]], "the second tick wiped the first: it was built from stale props");
  });
});

describe("a refused save", () => {
  it("is not sent again with the next tick", async () => {
    // The ref kept the refused pair, so the next tick re-sent the failed change.
    const { node, calls } = props({ refuseFirst: true });
    mount(node);
    await settle();

    open("categories");
    fireEvent.click(await eventually(() => within(rows()).getByText("Band Notes")));
    await eventually(() => assert.equal(calls.length, 1));
    await settle();
    open("teams");
    fireEvent.click(await eventually(() => within(rows()).getByText("Audio Team")));

    await eventually(() => assert.equal(calls.length, 2, `Saw: ${JSON.stringify(calls)}`));
    assert.deepEqual(calls[1], [[], ["Audio Team"]], "the refused tick rode along with the next one");
  });
});

describe("Clear ticks", () => {
  // Unticks every row on the plan, in the middle of a service if that is when it
  // is pressed, and the ticks are kept nowhere else. It asks first.
  const press = async () => {
    mount(props({ categories: ["Production Notes"] }).node);
    await settle();
    fireEvent.click(within(page).getByRole("button", { name: "Clear ticks" }));
    await settle();
  };
  /** The open confirm's own text and buttons: a toast can say or carry the same. */
  const dialog = () => {
    const el = document.querySelector<HTMLElement>('[role="alertdialog"]');
    assert.ok(el, "no confirm is open");
    return within(el);
  };

  it("asks first, and clears nothing until the answer is yes", async () => {
    await press();
    assert.match(document.querySelector('[role="alertdialog"]')?.textContent ?? "", /Clear every tick\?/);
    assert.deepEqual(writes(), [], "the ticks were cleared before anyone said yes");
    fireEvent.click(dialog().getByRole("button", { name: "Clear" }));
    await eventually(() => assert.equal(net.sent("POST /api/pco/checklist/clear").length > 0, true, "confirming never cleared them"));
  });

  it("cancelling clears nothing", async () => {
    await press();
    fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    await settle();
    assert.deepEqual(writes(), []);
  });
});
