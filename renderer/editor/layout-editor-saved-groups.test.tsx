// layout-editor-saved-groups.test.tsx — the editor's Saved groups library, when
// its read fails.
//
// The read used to `.catch(() => setGroups([]))`, and the library then showed
// its first-run hint, "Select a container and use the package icon … to save
// it as a reusable group", which tells an operator with a library full of
// groups that they have none.
//
// Driven through the real hook and the real block, wired the way the editor
// wires them (see saved-groups.tsx for why not the whole editor), with a
// stubbed fetch. NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND —
// node:assert inspects `actual` to build its failure message, and inspecting a
// live jsdom element does not finish in any useful time.

import { strict as assert } from "node:assert";
import { after, test, type TestContext } from "node:test";

import { eventually, installRenderDom, mountInAct, settle } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { alerts } from "../test-fixtures/alerts.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const { render, screen, fireEvent, within } = await appProviders();
const React = await import("react");
const { SavedGroupsLibrary, useSavedGroups } = await import("./saved-groups.js");

after(teardown);

const GROUP = { id: "g1", name: "Lower third", object: { id: "o1" } } as unknown as LayoutGroup;

function stubFetch(t: TestContext, answer: "fail" | LayoutGroup[]) {
  return fakeNetwork(
    {
      "GET /api/layout-groups": () => {
        if (answer === "fail") throw new TypeError("fetch failed");
        return answer;
      },
    },
    t,
  );
}

/** The editor's wiring, plus a button standing in for a save: saveSelectedAsGroup
 *  hands `replace` the whole list the server answered with. */
function Library() {
  const saved = useSavedGroups();
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(SavedGroupsLibrary, { saved, onInsert: () => {}, onDelete: () => {} }),
    React.createElement("button", { type: "button", onClick: () => saved.replace([GROUP]) }, "simulate a save"),
  );
}

let page: ReturnType<typeof render>;

async function mount(): Promise<void> {
  page = await mountInAct(render, React.createElement(Library));
  await settle();
  await settle();
}

const FIRST_RUN_HINT = /save it as a reusable group/i;

test("a failed library read says so, never the first-run hint, and reaches the log", async (t) => {
  const f = stubFetch(t, "fail");
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the saved groups/i));
  assert.equal(!!screen.queryByText(FIRST_RUN_HINT), false, "a failed read is not an empty library");
  await eventually(() => assert.ok(
    f.logs.some((l) => l.tag === "layout-editor" && /saved groups/i.test(l.message)),
    `expected a [layout-editor] line naming the saved groups — got ${JSON.stringify(f.logs)}`,
  ));
});

test("a save after a failed read shows the list it answered with, and stops alerting", async (t) => {
  stubFetch(t, "fail");
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the saved groups/i));
  fireEvent.click(screen.getByRole("button", { name: "simulate a save" }));
  await settle();
  await eventually(() => assert.equal(!!screen.queryByText("Lower third"), true));
  await eventually(() => assert.equal(alerts(), "", "the library is known now"));
});

test("control: an empty library shows the first-run hint, with no alert", async (t) => {
  const f = stubFetch(t, []);
  await mount();
  // Within the page: `screen` also finds a toast, which does not stay.
  await eventually(() => assert.equal(within(page.container).queryByText(FIRST_RUN_HINT) !== null, true));
  assert.equal(alerts(), "");
  assert.deepEqual(f.logs, []);
});

test("control: a library that loads lists its groups", async (t) => {
  stubFetch(t, [GROUP]);
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Lower third"), true));
  assert.equal(alerts(), "");
});

test("a save made while the first read is still out is not overwritten by it", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  fakeNetwork(
    {
      "GET /api/layout-groups": async () => {
        await held;
        return [];
      },
    },
    t,
  );
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "simulate a save" }));
  await eventually(() => assert.equal(!!screen.queryByText("Lower third"), true));
  release();
  await settle();
  await settle();
  assert.equal(!!screen.queryByText("Lower third"), true, "the stale empty list did not replace the saved group");
});
