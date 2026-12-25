// A Companion read that threw is said, not drawn as a Companion with nothing on it.
//
// Both dialogs below already said so when Companion ANSWERED not-ok ("Could not read Companion's
// configuration: <reason>"). A read that THREW (the server unreachable, a 500) skipped that branch:
// the button picker drew "Nothing matches." and the import dialog drew its pair list with no
// pairs. Driven through the real components and api.ts; only `fetch` is stubbed, and an unknown
// URL throws. Every name here is INVENTED.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom, resetClientCaches, settleChain as settle } from "../../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { CompanionPressFields, ImportPairsDialog } = await import("./companion-cues.js");

const REASON = "the server could not reach Companion";
let client: InstanceType<typeof QueryClient> | null = null;

const button = (row: number, label: string) => ({ page: 1, pageId: "p1", pageName: "Lights", row, col: 0, label });
const BUTTONS = [button(0, "House up"), button(1, "House down")];
const PAIRS = [{ base: "house", slug: "house", page: 1, pageName: "Lights", on: BUTTONS[0], off: BUTTONS[1], suggested: true }];

/** `read()` is asked at each request whether Companion can be read. */
function stub(read: () => boolean = () => false) {
  return stubFetchWithLog((url) => {
    const path = url.split("?")[0]!;
    if (read() && path === "/api/companion/buttons") return ok({ ok: true, buttons: BUTTONS });
    if (read() && path === "/api/companion/pairs") return ok({ ok: true, pairs: PAIRS, buttons: [], customVariables: [] });
    if (path === "/api/companion/buttons" || path === "/api/companion/pairs") return reply(500, { error: REASON });
    if (path === "/api/log/client") return ok({});
    throw new Error(`unexpected request ${path}`);
  });
}
function wrap(child: unknown) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(React.createElement(QueryClientProvider, { client }, child as never));
}

afterEach(async () => {
  cleanup();
  client?.clear();
  await resetClientCaches();
  await settle();
});
after(async () => {
  cleanup();
  await settle();
  teardown();
});

const text = () => document.body.textContent ?? "";

describe("a Companion read that threw", () => {
  test("the button picker says why it has no buttons", async () => {
    const f = stub();
    try {
      wrap(React.createElement(CompanionPressFields, { params: {}, onChange: () => {} }));
      await settle();
      fireEvent.click(screen.getByText("Choose Companion button…"));
      await settle();
      assert.match(text(), new RegExp(`Could not read Companion.s configuration: .*${REASON}`));
      assert.doesNotMatch(text(), /Nothing matches/);
    } finally {
      f.restore();
    }
  });

  test("the import dialog says why it has no pairs", async () => {
    const f = stub();
    try {
      wrap(React.createElement(ImportPairsDialog, { open: true, onOpenChange: () => {}, onImported: () => {} }));
      await settle();
      assert.match(text(), new RegExp(`Could not read Companion.s configuration: .*${REASON}`));
      assert.equal(screen.queryByRole("radio", { name: /Pick by page/ }) === null && !/Pick by page/.test(text()), true, "the pair list is drawn over a failed read");
    } finally {
      f.restore();
    }
  });
});

// Each dialog reads again every time it opens. A failure then must not take away the list,
// or what is ticked in it: Import stayed live over pairs nobody could see.
describe("a Companion read that fails over a list already read", () => {
  test("the button picker keeps its buttons", async () => {
    let up = true;
    const f = stub(() => up);
    try {
      wrap(React.createElement(CompanionPressFields, { params: {}, onChange: () => {} }));
      await settle();
      fireEvent.click(screen.getByText("Choose Companion button…"));
      await settle();
      assert.match(text(), /House down/, "precondition: the buttons were never drawn");
      up = false;
      await client!.invalidateQueries();
      await settle();
      assert.match(text(), /House down/, "the buttons went away");
      assert.doesNotMatch(text(), /Could not read Companion/);
    } finally {
      f.restore();
    }
  });

  test("the import dialog keeps its pairs", async () => {
    let up = true;
    const f = stub(() => up);
    try {
      wrap(React.createElement(ImportPairsDialog, { open: true, onOpenChange: () => {}, onImported: () => {} }));
      await settle();
      assert.match(text(), /Import 1 pair/, "precondition: the pair was never listed");
      up = false;
      await client!.invalidateQueries();
      await settle();
      assert.doesNotMatch(text(), /Could not read Companion/, "the pairs went away and Import is still live");
    } finally {
      f.restore();
    }
  });
});
