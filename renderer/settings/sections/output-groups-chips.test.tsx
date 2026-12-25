// A screen's message groups on the Screens card: the chips under its name.
//
// Choosing the groups moved from a submenu of the card's overflow menu into the
// Screen settings panel (screen-settings-panel.test.tsx, "the message groups"),
// where the whole new list is sent in the config's order. The card keeps only the
// chips, which are context for the screen and not something to work from.
//
// Every id and name below is INVENTED. This is a public repository.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installRenderDom, mountInAct, settle } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom();

// What a card reads on mount: the devices heard on the network, none, so no "machine showing
// this screen" strip draws, and the stage state, which its icon tint reaches for.
fakeNetwork({
  "GET /api/devices": { scanning: false, bound: [], seen: [], health: [], updates: [], updatesListeningFor: 0, matches: {} },
  "GET /api/state": DEFAULT_STAGE_STATE,
});

const { act, render, cleanup } = await import("@testing-library/react");
const React = (await import("react")).default;
const { OutputRow } = await import("./outputs-section.js");
type OutputRowProps = import("./outputs-section.js").OutputRowProps;
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

after(async () => { await settle(); teardown(); });
beforeEach(() => { cleanup(); });
afterEach(async () => { cleanup(); await settle(); });

const noop = () => {};

const GREEN = { id: "g-11111111", name: "Green room" };
const STAGE = { id: "g-22222222", name: "Stage" };
const BOOTH = { id: "g-33333333", name: "Booth" };
const ALL = [GREEN, STAGE, BOOTH];

function cardOf(over: {
  groups?: string[];
  messageGroups?: OutputRowProps["messageGroups"];
}) {
  const props: OutputRowProps = {
    output: { id: "display-1", name: "Stage left", viewId: null, ...(over.groups ? { groups: over.groups } : {}) },
    views: [],
    baseUrl: "http://display.invalid",
    online: false,
    struggles: [],
    lags: [],
    canRemove: true,
    iconKey: "display-1",
    onRename: noop,
    onSetView: noop,
    onRenameView: noop,
    messageGroups: over.messageGroups ?? { groups: ALL, known: true, failed: false },
    panelOpen: false,
    onSelect: noop,
    onRefresh: noop,
    onRemove: noop,
    onRequestNewView: noop,
  };
  return React.createElement(
    QueryClientProvider,
    { client: queryClient },
    React.createElement(TooltipProvider, null, React.createElement(OutputRow, props)),
  );
}
const card = (over: Parameters<typeof cardOf>[0]) => mountInAct(render, cardOf(over));

const chips = () => [...document.querySelectorAll('[data-testid="screen-groups"] li')].map((li) => li.textContent);

const lists = () => document.querySelectorAll('[data-testid="screen-groups"]').length;

describe("the chips under a screen's name", () => {
  test("name the groups it is in, in the config's order, not the order stored", async () => {
    await card({ groups: [BOOTH.id, GREEN.id] });
    assert.deepEqual(chips(), ["Green room", "Booth"]);
  });

  test("a screen in no group draws none", async () => {
    await card({});
    assert.equal(lists(), 0);
  });

  test("an id the config no longer holds names nothing and draws nothing", async () => {
    await card({ groups: [STAGE.id, "g-99999999"] });
    assert.deepEqual(chips(), ["Stage"]);
  });

  test("draw nothing before the groups have been read, rather than a raw id", async () => {
    // Plain render: nothing on the first paint either, before the card's own reads have answered.
    render(cardOf({ groups: [STAGE.id], messageGroups: { groups: [], known: false, failed: false } }));
    assert.equal(lists(), 0);
    await act(settle);
    assert.equal(lists(), 0);
  });
});
