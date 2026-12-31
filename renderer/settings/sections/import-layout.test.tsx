// The import review, when the file is a plan export.
//
// What is under test is the two decisions the review screen makes on the
// operator's behalf and then posts: which service type the boards land under,
// and what happens where the file and this machine both have something. A
// picker that defaults to the wrong type silently re-keys somebody's boards.
//
// NOT unit-tested here, and driven in a real browser against a real server
// instead: the drag-and-drop path onto the Import button, and how the review
// and report sheets look — jsdom loads no stylesheet, so nothing about the
// segmented control's pressed fill or a warning's colour is observable at all.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND, and every absence is
// asserted as `!node`. node:assert builds its failure message by inspecting
// `actual`, and inspecting a live jsdom element does not terminate in any useful
// time: a sibling file ran 81.5 s and was killed with no assertion text at all.

import assert from "node:assert/strict";
import { describe, test, after, afterEach, mock } from "node:test";
import type { ComponentProps } from "react";
import { recordConsole } from "../../../main/services/fixtures/console-record.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installDom } from "../../test-dom.js";
import { layoutView } from "../../test-fixtures/layout-view.js";

const teardown = installDom();

const { render, screen, cleanup, act, fireEvent, waitFor } = await import("@testing-library/react");
const React = await import("react");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

// The report sheet's rebind list calls useRouter for its "Open editor" link, so
// the component needs a router in context even when the list is empty. A real
// RouterContextProvider around a router with one root route: a route TREE would
// be the test harness testing itself, and node:test's module mocking needs a
// flag the project's suite command does not pass.
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } =
  await import("@tanstack/react-router");
const testRouter = createRouter({
  routeTree: createRootRoute({}),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

const { ImportLayout } = await import("./import-layout.js");
const { reportSeconds } = await import("./import-result.js");
const { mergeReports } = await import("../../lib/import-batch.js");

/** This server's own screens and feeds, and what a row that opens a screen asked for. */
const opened: string[] = [];
const PAGE: Omit<ComponentProps<typeof ImportLayout>, "serviceTypes" | "serviceTypesRead" | "currentServiceTypeId"> = {
  outputs: [{ id: "display-1", name: "Lobby TV", slug: "lobby", viewId: null }],
  views: [],
  allViews: [],
  feeds: [
    { id: "program", name: "Program", source: { kind: "pull", url: "rtsp://192.0.2.21:554/PGM", username: "" } },
    { id: "wide", name: "Wide", source: { kind: "pull", url: "rtsp://192.0.2.22:554/WIDE", username: "" } },
  ],
  onOpenScreen: (id) => opened.push(id),
};

const TYPES = [
  { id: "st-here", name: "Sunday AM", itemTypeColors: [] },
  { id: "st-other", name: "Youth", itemTypeColors: [] },
];

function planFile(over: Record<string, unknown> = {}, sideOver: Record<string, unknown> = {}) {
  return {
    kind: "stage-utility-view", version: 1, appVersion: "1.16.0",
    createdAt: "2026-09-08T00:00:00.000Z", source: { server: "Main Campus" },
    plan: { serviceTypeId: "st-here", serviceTypeName: "Sunday AM", slotsScope: "type" },
    roots: ["v1"],
    views: [{ id: "v1", name: "Mic Board", kind: "slots", createdAt: 0, layout: null }],
    sideData: {
      slots: { v1: { "st-here": [{ id: "r1" }, { id: "r2" }] } },
      notes: {}, serviceCueLayouts: [],
      ...sideOver,
    },
    targets: { osc: [], rosstalk: [] },
    images: {},
    ...over,
  };
}

const REPORT = {
    screens: [], linksLeftOff: [], groupsMissing: [],
    feeds: { added: [], used: [], needPassword: [], newPushPasswords: [] },
    views: [{ id: "v-new", name: "Mic Board" }],
    targetsAdded: [], targetsKept: [], images: { written: 0, shared: 0, failed: [] },
    skipped: [], rebind: [],
    plan: { serviceTypeId: "st-other", serviceTypeName: "Sunday AM", retypedFrom: "st-here" },
    slotBoards: 1, slotRows: 2,
    patchVariants: [{ sheetName: "Analog", variantName: "Sunday rig", outcome: "added" }],
    presets: { added: 1, kept: 0, replaced: 0 },
};
/** What the server answers the next import with; each test that needs another sets it. */
let answer: Record<string, unknown> | (() => unknown) = REPORT;
const net = fakeNetwork({ "POST /api/views/import": () => (typeof answer === "function" ? answer() : answer) });
afterEach(() => {
  net.requests.length = 0;
  answer = REPORT;
  mock.timers.reset();
});

/** What the Confirm button posted. */
const posted = () => net.sent("POST /api/views/import").map((r) => r.body as Record<string, unknown>);

/** The render handle. */
function mount(file: unknown, over: Partial<ComponentProps<typeof ImportLayout>> = {}) {
  const r = render(
    React.createElement(
      RouterContextProvider as unknown as React.FunctionComponent<Record<string, unknown>>,
      { router: testRouter },
      <ImportLayout serviceTypes={TYPES} serviceTypesRead={undefined} currentServiceTypeId="st-other" {...PAGE} {...over} />,
    ),
  );
  return {
    ...r,
    /** Feed the review a file the way the file input does. */
    async take(): Promise<void> {
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      const blob = { text: async () => JSON.stringify(file), name: "plan.json" };
      Object.defineProperty(input, "files", { value: [blob], configurable: true });
      await act(async () => { fireEvent.change(input); });
      for (let i = 0; i < 100 && !screen.queryByRole("button", { name: /^Import \d+ view/ }); i++) {
        await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
      }
    },
  };
}

/**
 * The service type id the picker currently holds.
 *
 * Read off the hidden native select Radix keeps in sync, not the trigger's text:
 * in jsdom the trigger renders the placeholder and every option's text together,
 * and the ID is the thing that actually gets posted.
 *
 * Returns a STRING, never the node — see the note at the top of the file.
 */
function chosenTypeId(): string {
  return (document.querySelector("select") as HTMLSelectElement | null)?.value ?? "";
}

describe("the service type picker", () => {
  test("defaults to the id the file names when this machine has it", async () => {
    const m = mount(planFile());
    await m.take();
    assert.equal(chosenTypeId(), "st-here");
    assert.ok(!!screen.queryByText("The file's type id matches one here."));
    m.unmount();
  });

  test("falls back to the machine's current type when it does not, and says so", async () => {
    // Landing under the file's own id would create a board for a service type
    // that does not exist here — invisible until a Sunday.
    const m = mount(planFile({ plan: { serviceTypeId: "st-elsewhere", serviceTypeName: "Sunday AM", slotsScope: "type" } }));
    await m.take();
    assert.equal(chosenTypeId(), "st-other");
    assert.ok(!!screen.queryByText("No type here has that id; pick one."));
    m.unmount();
  });

  test("does not start on a current type this machine no longer lists", async () => {
    // A gone type is drawn "not found" and a Confirm would land the board under it.
    const m = mount(planFile({ plan: { serviceTypeId: "st-elsewhere", serviceTypeName: "Sunday AM", slotsScope: "type" } }), { currentServiceTypeId: "st-gone" });
    await m.take();
    assert.notEqual(chosenTypeId(), "st-gone");
    assert.ok(TYPES.some((t) => t.id === chosenTypeId()), chosenTypeId());
    fireEvent.click(screen.getByRole("button", { name: /^Import \d+ view/ }));
    await waitFor(() => assert.equal(posted().length, 1));
    assert.ok(TYPES.some((t) => t.id === posted()[0].serviceTypeId), JSON.stringify(posted()[0].serviceTypeId));
    m.unmount();
  });

  describe("when the service types may not have been read", () => {
    const text = () => document.body.textContent ?? "";
    type Read = NonNullable<ComponentProps<typeof ImportLayout>["serviceTypesRead"]>;
    const read = (over: Partial<Read>): Read => ({
      loading: false, error: null, hasRows: true, onRetry: (): void => {}, ...over,
    });

    test("before the answer: neither none nor failed", async () => {
      const m = mount(planFile(), { serviceTypes: [], serviceTypesRead: read({ loading: true, hasRows: false }) } as Partial<typeof PAGE>);
      await m.take();
      assert.doesNotMatch(text(), /No types here|Couldn.t load|No type here has that id/);
      m.unmount();
    });

    // Import stays enabled while the list is unread, and posts the machine's own type, as it always did.
    const unread: [string, Partial<ComponentProps<typeof ImportLayout>>][] = [
      ["still loading", { serviceTypes: [], serviceTypesRead: read({ loading: true, hasRows: false }) }],
      ["failed", { serviceTypes: [], serviceTypesRead: read({ error: new Error("unreachable"), hasRows: false }) }],
      ["absent, with Planning Center off", { serviceTypes: [], serviceTypesRead: undefined }],
    ];
    for (const [state, over] of unread) {
      test(`${state}, Import posts the machine's current type`, async () => {
        const m = mount(planFile({ plan: { serviceTypeId: "st-elsewhere", serviceTypeName: "Sunday AM", slotsScope: "type" } }), over);
        await m.take();
        fireEvent.click(screen.getByRole("button", { name: /^Import \d+ view/ }));
        await waitFor(() => assert.equal(posted().length, 1));
        assert.equal(posted()[0].serviceTypeId, "st-other");
        m.unmount();
      });
    }

    test("an empty answer says none", async () => {
      const m = mount(planFile(), { serviceTypes: [], serviceTypesRead: read({}) } as Partial<typeof PAGE>);
      await m.take();
      assert.match(text(), /No types here/);
      m.unmount();
    });

    test("a failed read says so with the reason, and Retry asks again; once the types come the picker is on the file's type", async () => {
      let asked = 0;
      const failed = read({ error: new Error("types unreachable"), hasRows: false, onRetry: () => { asked++; } });
      const m = mount(planFile(), { serviceTypes: [], serviceTypesRead: failed } as Partial<typeof PAGE>);
      await m.take();
      assert.match(text(), /Couldn.t load the service types\./);
      assert.match(text(), /types unreachable/);
      assert.doesNotMatch(text(), /No types here|No type here has that id/, "a failed read was called none");
      await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); });
      assert.equal(asked, 1);
      // The answer arrives after the review opened: the default is worked out again.
      m.rerender(
        React.createElement(
          RouterContextProvider as unknown as React.FunctionComponent<Record<string, unknown>>,
          { router: testRouter },
          <ImportLayout serviceTypes={TYPES} serviceTypesRead={read({})} currentServiceTypeId="st-other" {...PAGE} />,
        ),
      );
      assert.equal(chosenTypeId(), "st-here");
      m.unmount();
    });
  });

  test("is not offered at all for a plain view export", async () => {
    const file = planFile() as Record<string, unknown>;
    delete file.plan;
    delete file.roots;
    const m = mount(file);
    await m.take();
    assert.ok(!screen.queryByText("Import as service type"));
    m.unmount();
  });
});

describe("what Confirm posts", () => {
  test("the bundle, the chosen type and the clash choice", async () => {
    const m = mount(planFile({}, { presets: [{ id: "p", name: "P", slots: [] }] }));
    await m.take();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Replace mine" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Import 1 view/ })); });
    for (let i = 0; i < 100 && posted().length === 0; i++) {
      await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
    }
    assert.equal(posted().length, 1);
    assert.equal(posted()[0]!.serviceTypeId, "st-here");
    assert.equal(posted()[0]!.onClash, "replace");
    assert.equal((posted()[0]!.bundle as { kind: string }).kind, "stage-utility-view");
    m.unmount();
  });

  test("a plain view export is posted with no type or clash choice", async () => {
    // The server would ignore them, but sending them still reads as a decision
    // somebody made.
    const file = planFile() as Record<string, unknown>;
    delete file.plan;
    delete file.roots;
    const m = mount(file);
    await m.take();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Import 1 view/ })); });
    for (let i = 0; i < 100 && posted().length === 0; i++) {
      await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
    }
    assert.equal((posted()[0]!.bundle as { kind: string }).kind, "stage-utility-view");
    assert.equal(posted()[0]!.serviceTypeId, undefined);
    assert.equal(posted()[0]!.onClash, undefined);
    m.unmount();
  });
});

describe("the clash choice", () => {
  test("is offered when the file carries presets", async () => {
    const m = mount(planFile({}, { presets: [{ id: "p", name: "P", slots: [] }] }));
    await m.take();
    assert.ok(!!screen.queryByRole("button", { name: "Keep mine where they clash" }));
    m.unmount();
  });

  test("is not offered when nothing in the file can clash", async () => {
    // Slot rows never can: an imported view gets a fresh id. A control with
    // nothing to decide is a control that teaches the wrong thing.
    const m = mount(planFile());
    await m.take();
    assert.ok(!screen.queryByRole("button", { name: "Keep mine where they clash" }));
    m.unmount();
  });
});

describe("what the review calls each view", () => {
  test("every root of a plan file is a root, not something a layout embeds", async () => {
    // "comes with it — the layout embeds this" on five of six roots is a
    // straight untruth about where they came from. Caught in a browser first:
    // a plan export has one root per view the type has a board on, and the
    // review listed views[0] as the one picked and the rest as embedded.
    const view = (id: string, name: string) => ({ id, name, kind: "slots", createdAt: 0, layout: null });
    const m = mount(planFile({
      roots: ["v1", "v2"],
      views: [view("v1", "Left Board"), view("v2", "Right Board")],
    }, { slots: {} }));
    await m.take();
    assert.equal(screen.queryAllByText("has a board for this service type").length, 2);
    assert.ok(
      !screen.queryByText("comes with it — the layout embeds this"),
      "a root was described as something another layout embeds",
    );
    m.unmount();
  });

  test("two views with the same name are two rows, not one key", async (t) => {
    // Names are not unique — two campuses' boards are both "Mic Board". Keyed
    // on the name, React sees one key for two siblings: it warns, and every
    // later reconcile of that list is working from an ambiguous identity.
    //
    // Both halves are asserted. The row COUNT alone does not go red on the bug
    // (React still renders both children of a duplicate key on a first render),
    // so the warning is the half that proves the fix — see the commit.
    const said = recordConsole(t);
    const view = (id: string) => ({ id, name: "Mic Board", kind: "slots", createdAt: 0, layout: null });
    const m = mount(planFile({
      roots: ["v1", "v2"],
      views: [view("v1"), view("v2")],
    }, { slots: {} }));
    await m.take();
    assert.equal(screen.queryAllByText("Mic Board").length, 2, "one of the two views is not on screen");
    assert.deepEqual(
      said.text("error").filter((e) => e.includes("same key")),
      [],
      "the review keys its rows on a name two views can share",
    );
    m.unmount();
  });

});

describe("the rebind list on the review", () => {
  test("covers every root, so it cannot promise less than the import does", async () => {
    // The server walks every root. A review that walked views[0] alone would
    // show a shorter list than the report that follows it.
    const obj = (id: string, channel: string) => ({
      id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {},
      config: { type: "wireless-channel", channelId: channel, label: channel },
    });
    const view = (id: string, name: string, objects: unknown[]) => ({
      id, name, kind: "custom", createdAt: 0,
      layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects },
    });
    const m = mount(planFile({
      roots: ["v1", "v2"],
      views: [view("v1", "One", [obj("o1", "hh-1")]), view("v2", "Two", [obj("o2", "hh-2")])],
    }, { slots: {} }));
    await m.take();
    // queryAllByText: the channel is both the label and the value on a rebind
    // row, so it is on screen twice when it is on screen at all.
    assert.ok(screen.queryAllByText("hh-1").length > 0, "the first root's binding is missing from the review");
    assert.ok(screen.queryAllByText("hh-2").length > 0, "the second root's binding is missing from the review");
    m.unmount();
  });
});

describe("the report", () => {
  test("names the type it landed under and where it was retyped from", async () => {
    const m = mount(planFile());
    await m.take();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Import 1 view/ })); });
    for (let i = 0; i < 100 && !screen.queryByText(/retyped from/); i++) {
      await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
    }
    // The chosen type is named from this machine's list; the file's own name is
    // the one it was exported from. A raw PCO id means nothing to a human.
    assert.ok(!!screen.queryByText("Youth"), "the type it landed under is not named");
    assert.ok(!!screen.queryByText(
      'the file was exported from "Sunday AM" — landed here under this type instead',
    ));
    assert.ok(!!screen.queryByText("1 board, 2 rows"));
    assert.ok(!!screen.queryByText('"Sunday rig" on Analog'));
    assert.ok(!!screen.queryByText("1 added, 0 kept, 0 replaced"));
    m.unmount();
  });
});

// What the report does by itself. NOT unit-tested here, and driven in a real browser instead:
// the progress line's width and its hiding under prefers-reduced-motion, and the pointer
// that pressed Import resting on the report (jsdom loads no stylesheet and has no layout).
// The hold rules themselves are in renderer/lib/use-auto-close.test.tsx.

const REBIND_ROW = (over: Record<string, unknown> = {}) => ({
  kind: "wireless", viewId: "v-new", viewName: "Mic Board", objectId: "o1",
  objectType: "wireless-channel", label: "Handheld 3", value: "conn-1::3", ...over,
});
const withRebind = () => ({ ...REPORT, plan: undefined, patchVariants: [], rebind: [REBIND_ROW()] });

describe("reportSeconds", () => {
  const seconds = (over: Record<string, unknown>) =>
    reportSeconds(mergeReports([{ name: "a.json", report: { ...REPORT, patchVariants: [], ...over } as never }]));
  const feeds = (over: Record<string, unknown>) => ({ feeds: { ...REPORT.feeds, ...over } });
  test("10 when nothing is left to do", () => {
    assert.equal(seconds({}), 10);
  });
  test("30 when something is", () => {
    assert.equal(seconds({ rebind: [REBIND_ROW()] }), 30);
    assert.equal(seconds({ linksLeftOff: [{ id: "display-9", name: "Lobby TV", slug: "lobby" }] }), 30);
    assert.equal(seconds({ groupsMissing: [{ screen: "Lobby TV", group: "Band" }] }), 30);
    assert.equal(seconds(feeds({ needPassword: [{ id: "f", name: "Foyer" }] })), 30);
    assert.equal(seconds(feeds({ newPushPasswords: ["Drone"] })), 30);
  });
  test("never when something was skipped or failed, whatever else is left", () => {
    assert.equal(seconds({ skipped: ["the notes in \"Left\""], rebind: [REBIND_ROW()] }), null);
    assert.equal(seconds({ images: { written: 0, shared: 0, failed: ["a.png"] } }), null);
    assert.equal(seconds({ patchVariants: [{ sheetName: "Analog", variantName: "Rig", outcome: "no-such-sheet" }] }), null);
    assert.equal(reportSeconds(mergeReports([{ name: "a.json", report: REPORT as never }, { name: "b.json", error: "no" }])), null);
  });
});

/** Take the file, press Import, and wait for the report's heading. */
async function importIt(m: ReturnType<typeof mount>): Promise<void> {
  await m.take();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Import 1 view/ })); });
  for (let i = 0; i < 100 && !screen.queryByRole("status"); i++) {
    await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
  }
}
const plainFile = () => {
  const file = planFile() as Record<string, unknown>;
  delete file.plan;
  delete file.roots;
  return file;
};
const tick = (ms: number) => act(() => mock.timers.tick(ms));

/** The page left and come back to: Screens is kept inside <Activity>, so leaving destroys the
 *  Effects and keeps the state. */
function mountKept() {
  const tree = (mode: "visible" | "hidden") =>
    React.createElement(
      RouterContextProvider as unknown as React.FunctionComponent<Record<string, unknown>>,
      { router: testRouter },
      <React.Activity mode={mode}><ImportLayout serviceTypes={TYPES} serviceTypesRead={undefined} currentServiceTypeId="st-other" {...PAGE} /></React.Activity>,
    );
  const r = render(tree("visible"));
  return {
    ...r,
    async take(file: unknown) {
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [{ text: async () => JSON.stringify(file), name: "v.json" }], configurable: true });
      await act(async () => { fireEvent.change(input); });
      for (let i = 0; i < 100 && !screen.queryByRole("button", { name: /^Import \d+ view/ }); i++) {
        await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
      }
    },
    show: (mode: "visible" | "hidden") => act(() => r.rerender(tree(mode))),
  };
}

describe("the report closes by itself", () => {
  test("a clean report closes after 10 s and leaves no Last import", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    answer = { ...REPORT, patchVariants: [], plan: undefined };
    const m = mount(plainFile());
    await importIt(m);
    assert.equal(screen.getByRole("status").textContent, "Imported 1 view");
    tick(9750);
    assert.ok(!!screen.queryByRole("status"), "closed early");
    tick(250);
    assert.ok(!screen.queryByRole("status"), "still open after 10 s");
    assert.ok(!screen.queryByRole("button", { name: "Last import" }), "a clean report is not worth coming back to");
    m.unmount();
  });

  test("a report with work left stays 30 s, then Last import brings the same list back with a fresh count", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    answer = withRebind();
    const m = mount(plainFile());
    await importIt(m);
    assert.ok(!!screen.queryByText("Handheld 3, in Mic Board"));
    tick(29750);
    assert.ok(!!screen.queryByRole("status"), "closed before 30 s");
    tick(250);
    assert.ok(!screen.queryByRole("status"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Last import" })); });
    assert.ok(!!screen.queryByText("Handheld 3, in Mic Board"), "not the same list");
    assert.equal(net.sent("POST /api/views/import").length, 1, "reopening ran the import again");
    assert.equal(document.querySelector("footer .font-mono")?.textContent, "30", "the count did not start again");
    m.unmount();
  });

  test("a failure never closes, and says so", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    answer = { ...REPORT, patchVariants: [], plan: undefined, skipped: ["the notes in \"Mic Board\": text could not be read"] };
    const m = mount(plainFile());
    await importIt(m);
    tick(10 * 60 * 1000);
    assert.ok(!!screen.queryByRole("status"));
    assert.ok(!!screen.queryByText("Stays open until you close it"));
    // Closed by hand, it can be brought back.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Close" })); });
    assert.ok(!!screen.queryByRole("button", { name: "Last import" }));
    m.unmount();
  });

  test("the heading is the status and the countdown is not announced", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    answer = withRebind();
    const m = mount(plainFile());
    await importIt(m);
    assert.equal(screen.getAllByRole("status").length, 1);
    assert.ok(!screen.getByRole("status").textContent!.includes("Closes"));
    assert.ok(document.querySelector("[aria-live]") === null, "something on the page is a live region");
    assert.ok(!!screen.queryByText("Closes in", { exact: false }));
    m.unmount();
  });

  test("Last import is gone once another import's review opens", async () => {
    answer = withRebind();
    const m = mount(plainFile());
    await importIt(m);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Close" })); });
    assert.ok(!!screen.queryByRole("button", { name: "Last import" }));
    await m.take();
    assert.ok(!screen.queryByRole("button", { name: "Last import" }), "it stayed beside a new review");
    m.unmount();
  });

  test("leaving the page closes the report, and Last import still has it", async () => {
    answer = withRebind();
    const m = mountKept();
    await m.take(plainFile());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Import 1 view/ })); });
    for (let i = 0; i < 100 && !screen.queryByRole("status"); i++) {
      await act(async () => { await new Promise((res) => setTimeout(res, 5)); });
    }
    // Left with the report open, as Open editor on one of its rows leaves it.
    await m.show("hidden");
    await m.show("visible");
    assert.ok(!screen.queryByRole("status"), "the report was still open after the page was left");
    assert.ok(!!screen.queryByRole("button", { name: "Last import" }), "the rows after the first were lost with the page");
    m.unmount();
  });
});

describe("a needs row never leads with an id", () => {
  test("it reads its own name or its type, then the view, with the bound id under it", async () => {
    answer = {
      ...REPORT, plan: undefined, patchVariants: [],
      rebind: [
        REBIND_ROW({ kind: "video-feed", objectId: "o-v", objectType: "video", label: "", value: "program" }),
        REBIND_ROW({ kind: "output", objectId: "o-s", objectType: "screen-embed", label: "", value: "out-1" }),
        REBIND_ROW({ kind: "spl", objectId: "o-m", objectType: "spl-meter", label: "", value: "m-1", viewName: "Wall" }),
        REBIND_ROW(),
      ],
    };
    const m = mount(plainFile());
    await importIt(m);
    const rows = [...document.querySelectorAll("section button > span > span:first-child")].map((e) => e.textContent);
    assert.equal(rows[0], "Video, in Mic Board", "what is left to do comes before what was added");
    assert.ok(rows.includes("Video, in Mic Board"), rows.join(" | "));
    assert.ok(rows.includes("Embedded screen, in Mic Board"), rows.join(" | "));
    assert.ok(rows.includes("SPL meter, in Wall"), rows.join(" | "));
    assert.ok(rows.includes("Handheld 3, in Mic Board"), rows.join(" | "));
    for (const id of ["o-v", "o-s", "o-m"]) assert.ok(!screen.queryByText(id), `${id} is on the page`);
    assert.ok(!!screen.queryByText("program"), "the bound id is not under the row");
    m.unmount();
  });
});

// ── Screens and views, one file or several ──────────────────────────────────

const videoView = (id: string, name: string, ...feedIds: string[]) => layoutView(id, name, ...feedIds.map((feedId) => ({ type: "video", feedId })));
const viewFile = (name: string) => ({ ...plainFile(), views: [videoView("v1", name)], sideData: { slots: {}, notes: {}, serviceCueLayouts: [] } });
const SCREENS_FILE = {
  ...plainFile(), kind: "stage-utility-screens", roots: ["a", "b"], source: { server: "Venue two" },
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [] },
  screens: [
    { id: "display-1", name: "Lobby TV", slug: "lobby", viewId: "a" },
    { id: "display-2", name: "Overflow", viewId: "b" },
  ],
  views: [videoView("a", "Two big", "program", "foyer"), videoView("b", "Words")],
  feeds: [
    { id: "program", name: "Program", source: { kind: "pull", url: "rtsp://192.0.2.121:554/PGM", username: "" } },
    { id: "foyer", name: "Foyer camera", source: { kind: "pull", url: "rtsp://192.0.2.140:554/1", username: "" } },
  ],
};

/** Pick several files at once, and wait for what comes of it. */
async function pick(files: Record<string, unknown>): Promise<void> {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const list = Object.entries(files).map(([name, content]) => ({ name, text: async () => JSON.stringify(content) }));
  Object.defineProperty(input, "files", { value: list, configurable: true });
  await act(async () => { fireEvent.change(input); });
  await waitFor(() => assert.ok(document.querySelector("section, [role=alert]") !== null));
}
const button = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (el: HTMLElement) => act(async () => { fireEvent.click(el); });
const page = () => document.body.textContent ?? "";
const landed = (name: string) => ({ ...REPORT, plan: undefined, patchVariants: [], presets: { added: 0, kept: 0, replaced: 0 }, views: [{ id: `new-${name}`, name }] });

describe("several files", () => {
  test("one review, a row for the one that cannot be used, and one POST a file in order", async () => {
    answer = () => landed(String(posted().length));
    const m = mount(null);
    await pick({ "clock.json": viewFile("Clock"), "lyrics.json": viewFile("Lyrics"), "backup.json": { kind: "stage-utility-config" }, "plan.json": planFile(), "schedule.json": viewFile("Schedule") });
    assert.ok(page().includes("Import from 5 files"));
    assert.ok(page().includes("backup.jsonWill not be importedThis is a config snapshot, not a screens or view file. Restore it in Settings, Advanced, Data."), page());
    assert.ok(page().includes("plan.jsonWill not be importedThis is a plan file. Import it on its own, so you can choose its service type."), page());
    await press(button(/^Import 3 views$/));
    await waitFor(() => assert.equal(screen.getByRole("status").textContent, "Imported 3 views"));
    assert.deepEqual(posted().map((b) => (b.bundle as { views: { name: string }[] }).views[0]!.name), ["Clock", "Lyrics", "Schedule"]);
    assert.ok(page().includes("Not importedbackup.json"), "the report does not name what was left out");
    assert.ok(page().includes("Stays open until you close it"));
    m.unmount();
  });

  test("the third of four failing still sends the fourth, and the one report names the third", async () => {
    answer = () => (posted().length === 3 ? reply(400, { error: "import — no room" }) : landed(`Number ${posted().length}`));
    const m = mount(null);
    await pick({ "1.json": viewFile("A"), "2.json": viewFile("B"), "3.json": viewFile("C"), "4.json": viewFile("D") });
    await press(button(/^Import 4 views$/));
    await waitFor(() => assert.equal(screen.getByRole("status").textContent, "Imported 3 views"));
    assert.equal(posted().length, 4);
    assert.ok(page().includes("Not imported3.jsonimport — no room"), page());
    for (const n of [1, 2, 4]) assert.ok(page().includes(`Number ${n}`), page());
    m.unmount();
  });

  test("when nothing comes in, the review stays with the reasons", async () => {
    answer = () => reply(400, { error: "import — no room" });
    const m = mount(null);
    await pick({ "1.json": viewFile("A"), "2.json": viewFile("B") });
    await press(button(/^Import 2 views$/));
    await waitFor(() => assert.equal(screen.getByRole("alert").textContent, "1.json: import — no room 2.json: import — no room"));
    assert.equal(button(/^Import 2 views$/).disabled, false);
    m.unmount();
  });
});

describe("a file of screens", () => {
  const box = (name: string) => screen.getByRole("checkbox", { name });

  test("a view is ticked and locked with its screen, stays in its own right, and nothing ticked turns Import off", async () => {
    const m = mount(null);
    await pick({ "venue.json": SCREENS_FILE });
    assert.ok(page().includes("venue.json, from Venue two. Untick anything you do not want."), page());
    assert.ok(page().includes("The link /lobby is in use here, so it is left off"));
    assert.equal(box("Two big").getAttribute("aria-disabled"), "true");
    await press(box("Two big"));
    assert.equal(box("Two big").getAttribute("aria-checked"), "true");
    await press(box("Lobby TV"));
    assert.equal(box("Two big").getAttribute("aria-checked"), "true", "it left with the screen");
    await press(box("Two big"));
    assert.equal(box("Two big").getAttribute("aria-checked"), "false");
    assert.ok(!page().includes("Bring in the video feeds"), "the feeds of a view that is not coming are listed");
    assert.equal(box("All").getAttribute("aria-checked"), "mixed");
    button(/^Import 1 screen and 1 view$/);
    await press(box("All"));
    await press(box("All"));
    assert.equal(button(/^Import nothing$/).disabled, true);
    m.unmount();
  });

  test("the feeds switch starts on, says what each feed becomes, and is sent", async () => {
    answer = landed("Two big");
    const m = mount(null);
    for (const [bring, said] of [
      [true, ["A different Program is here, so this one arrives as Program (imported)", "New"]],
      [false, ["Its widgets will play the Program that is here", "Not here. Its widgets will need a feed"]],
    ] as const) {
      await pick({ "venue.json": SCREENS_FILE });
      const toggle = screen.getByRole("switch", { name: "Bring in the video feeds these views use" });
      assert.equal(toggle.getAttribute("aria-checked"), "true", "a new review starts with it on");
      if (!bring) await press(toggle);
      for (const text of said) assert.ok(page().includes(text), `${text}: ${page()}`);
      net.requests.length = 0;
      await press(button(/^Import 2 screens and 2 views$/));
      await waitFor(() => assert.equal(posted().length, 1));
      assert.equal(posted()[0]!.feeds, bring);
      assert.deepEqual(posted()[0]!.include, { screens: ["display-1", "display-2"], views: ["a", "b"] });
    }
    m.unmount();
  });

  test("the report lists screens, feeds and what was left off, and a left-off link opens its screen", async () => {
    answer = {
      ...landed("Two big"),
      screens: [{ id: "display-9", name: "Lobby TV (imported)", renamedFrom: "Lobby TV" }],
      linksLeftOff: [{ id: "display-9", name: "Lobby TV (imported)", slug: "lobby" }],
      groupsMissing: [{ screen: "Lobby TV (imported)", group: "Band" }],
      feeds: { added: [{ id: "foyer", name: "Foyer camera" }], used: [], needPassword: [{ id: "foyer", name: "Foyer camera" }], newPushPasswords: [] },
    };
    const m = mount(null);
    await pick({ "venue.json": SCREENS_FILE });
    await press(button(/^Import 2 screens and 2 views$/));
    await waitFor(() => assert.equal(screen.getByRole("status").textContent, "Imported 1 screen and 1 view"));
    assert.ok(page().includes("/lobby was in use here. The screen works at /display-9"), page());
    assert.ok(page().includes("/display-9, renamed because Lobby TV was already here"));
    assert.ok(page().includes("Message groups that are not hereBand"));
    button(/^Foyer camera/);
    await press(button(/^Lobby TV \(imported\)/));
    assert.deepEqual(opened, ["display-9"]);
    m.unmount();
  });
});

test("one panel at a time: Export… takes the review's place, and a new file takes the picker's", async () => {
  const m = mount(null);
  const labels = () => [...document.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  await pick({ "a.json": viewFile("A") });
  assert.deepEqual(labels(), ["Import review"]);
  await press(button(/^Export…$/));
  assert.deepEqual(labels(), ["Export"]);
  assert.equal(button(/^Export…$/).getAttribute("aria-expanded"), "true");
  await pick({ "a.json": viewFile("A") });
  await waitFor(() => assert.deepEqual(labels(), ["Import review"]));
  m.unmount();
});

describe("the review while it works", () => {
  test("a second press sends nothing more, and nothing in it can be changed", async () => {
    let release = () => {};
    answer = () => new Promise((done) => { release = () => done(landed("A")); });
    const m = mount(null);
    await pick({ "venue.json": SCREENS_FILE });
    await press(button(/^Import 2 screens and 2 views$/));
    await press(button(/^Import 2 screens and 2 views$/));
    assert.equal(posted().length, 1);
    for (const role of ["checkbox", "switch"]) for (const el of screen.getAllByRole(role)) assert.ok(el.matches(":disabled"), `${role} ${el.id} can be changed`);
    await press(button(/^Export…$/));
    assert.ok(!!screen.queryByRole("region", { name: "Import review" }), "Export… replaced a review that is importing");
    await act(async () => release());
    await waitFor(() => assert.equal(screen.getByRole("status").textContent, "Imported 1 view"));
    m.unmount();
  });

  test("no answer is its own heading, a report even when nothing else came in, and stops there", async () => {
    answer = () => { throw new DOMException("", "TimeoutError"); };
    const m = mount(null);
    await pick({ "1.json": viewFile("A"), "2.json": viewFile("B") });
    await press(button(/^Import 2 views$/));
    await waitFor(() => assert.equal(screen.getByRole("status").textContent, "The server did not answer"));
    assert.equal(posted().length, 1);
    assert.ok(page().includes("May have come in, check before importing again1.json"), page());
    assert.ok(page().includes("Not imported2.jsonNot sent, because the server did not answer about 1.json."), page());
    assert.ok(page().includes("Stays open until you close it"));
    m.unmount();
  });

  test("a failure is said inside the review, above its buttons", async () => {
    answer = () => reply(400, { error: "import — no room" });
    const m = mount(null);
    for (const file of [viewFile("A"), planFile()]) {
      await pick({ "1.json": file });
      await press(button(/^Import 1 view$/));
      await waitFor(() => assert.ok(screen.getByRole("region", { name: "Import review" }).contains(screen.getByRole("alert"))));
    }
    m.unmount();
  });
});

describe("focus", () => {
  test("goes back to Import… after an import, Cancel and Close, and to Export… from the picker; the report does not take it", async () => {
    answer = landed("A");
    const m = mount(null);
    const pressFocused = async (name: RegExp) => { button(name).focus(); await press(button(name)); };
    const at = () => document.activeElement?.textContent;
    await pick({ "a.json": viewFile("A") });
    await pressFocused(/^Cancel$/);
    assert.equal(at(), "Import…");
    await pick({ "a.json": viewFile("A") });
    await pressFocused(/^Import 1 view$/);
    await waitFor(() => assert.ok(!!screen.queryByRole("status")));
    assert.equal(at(), "Import…");
    await pressFocused(/^Close$/);
    assert.equal(at(), "Import…");
    await pressFocused(/^Export…$/);
    await pressFocused(/^Cancel$/);
    assert.equal(at(), "Export…");
    m.unmount();
  });
});

describe("what the review says of this server's feeds and screens", () => {
  const WIDGETS = { ...plainFile(), sideData: { slots: {}, notes: {}, serviceCueLayouts: [] }, views: [layoutView("w", "Wall", { type: "video", feedId: "gone" }, { type: "video", feedId: "program" }, { type: "screen-embed", outputId: "display-1" })] };

  test("a Video widget whose feed is neither in the file nor here is listed; one that is here, and a screen that is, are not", async () => {
    const m = mount(null);
    await pick({ "old.json": WIDGETS });
    assert.ok(page().includes("1 object needs something picked here after the import"), page());
    assert.equal(document.querySelector("details .font-mono:not(summary *)")?.textContent, "gone");
    m.unmount();
  });

  test("before the feeds here are read it claims nothing about them, and says so when they cannot be", async () => {
    for (const feedsFailed of [false, true]) {
      const m = mount(null, { feeds: null, feedsFailed });
      await pick({ "venue.json": SCREENS_FILE });
      assert.ok(page().includes("rtsp://192.0.2.121:554/PGM"));
      for (const claim of ["New", "is here", "Not here"]) assert.ok(!page().includes(claim), `${claim}: ${page()}`);
      assert.equal(!!screen.queryByRole("alert"), feedsFailed);
      await pick({ "old.json": WIDGETS });
      await waitFor(() => assert.ok(page().includes("old.json")));
      assert.ok(!page().includes("something picked here"), page());
      assert.equal(!!screen.queryByRole("alert"), feedsFailed);
      m.unmount();
    }
  });
});

test("the same file picked again starts the review over", async () => {
  const m = mount(null);
  for (let i = 0; i < 2; i++) {
    await pick({ "venue.json": SCREENS_FILE });
    const toggle = screen.getByRole("switch");
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(screen.getByRole("checkbox", { name: "All" }).getAttribute("aria-checked"), "true");
    await press(toggle);
    await press(screen.getByRole("checkbox", { name: "Lobby TV" }));
  }
  m.unmount();
});
