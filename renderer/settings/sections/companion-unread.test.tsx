// A Companion read that threw is said, not drawn as a Companion with nothing on it.
//
// Both dialogs below already said so when Companion ANSWERED not-ok ("Could not read Companion's
// configuration: <reason>"). A read that THREW (the server unreachable, a 500) skipped that branch:
// the button picker drew "Nothing matches." and the import dialog drew its pair list with no
// pairs. Driven through the real components and api.ts; only the network is stood in for.
// Every name here is INVENTED.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom, resetClientCaches, settleChain as settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { client, render, fireEvent, screen, within } = await appProviders();
const { CompanionPressFields, ImportPairsDialog } = await import("./companion-cues.js");

const REASON = "the server could not reach Companion";

const button = (row: number, label: string) => ({ page: 1, pageId: "p1", pageName: "Lights", row, col: 0, label });
const BUTTONS = [button(0, "House up"), button(1, "House down")];
const PAIRS = [{ base: "house", slug: "house", page: 1, pageName: "Lights", on: BUTTONS[0], off: BUTTONS[1], suggested: true }];

/** Whether Companion can be read, asked at each request. */
let up = false;
fakeNetwork({
  "GET /api/companion/buttons": () => (up ? { ok: true, buttons: BUTTONS } : reply(500, { error: REASON })),
  "GET /api/companion/pairs": () => (up ? { ok: true, pairs: PAIRS, buttons: [], customVariables: [] } : reply(500, { error: REASON })),
});

afterEach(async () => {
  await resetClientCaches();
  await settle();
});
after(teardown);

/** What the open dialog says, and what the whole document says: the second is for "it does not say". */
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const text = () => document.body.textContent ?? "";

describe("a Companion read that threw", () => {
  test("the button picker says why it has no buttons", async () => {
    up = false;
    const page = render(<CompanionPressFields params={{}} onChange={() => {}} />);
    await settle();
    fireEvent.click(within(page.container).getByText("Choose Companion button…"));
    await settle();
    assert.match(dialogText(), new RegExp(`Could not read Companion.s configuration: .*${REASON}`));
    assert.doesNotMatch(text(), /Nothing matches/);
  });

  test("the import dialog says why it has no pairs", async () => {
    up = false;
    render(<ImportPairsDialog open onOpenChange={() => {}} onImported={() => {}} />);
    await settle();
    assert.match(dialogText(), new RegExp(`Could not read Companion.s configuration: .*${REASON}`));
    assert.equal(screen.queryByRole("radio", { name: /Pick by page/ }) === null && !/Pick by page/.test(text()), true, "the pair list is drawn over a failed read");
  });
});

// Each dialog reads again every time it opens. A failure then must not take away the list,
// or what is ticked in it: Import stayed live over pairs nobody could see.
describe("a Companion read that fails over a list already read", () => {
  test("the button picker keeps its buttons", async () => {
    up = true;
    const page = render(<CompanionPressFields params={{}} onChange={() => {}} />);
    await settle();
    fireEvent.click(within(page.container).getByText("Choose Companion button…"));
    await settle();
    assert.match(dialogText(), /House down/, "precondition: the buttons were never drawn");
    up = false;
    await client().invalidateQueries();
    await settle();
    assert.match(dialogText(), /House down/, "the buttons went away");
    assert.doesNotMatch(text(), /Could not read Companion/);
  });

  test("the import dialog keeps its pairs", async () => {
    up = true;
    render(<ImportPairsDialog open onOpenChange={() => {}} onImported={() => {}} />);
    await settle();
    assert.match(dialogText(), /Import 1 pair/, "precondition: the pair was never listed");
    up = false;
    await client().invalidateQueries();
    await settle();
    assert.doesNotMatch(text(), /Could not read Companion/, "the pairs went away and Import is still live");
  });
});
