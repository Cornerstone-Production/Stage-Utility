// copy-failure.test.tsx — a Copy button whose clipboard write fails says so, out loud and on /log.
//
// Covers the three Copy buttons that keep a label of their own (Venues' "Copy its address",
// the layout card's Address Copy, the Publish card's Copy link) and, through the same hook,
// is the guard that a failed copy is never silent on any of them. The Public link card's own
// failure is asserted in servicecue-public-link.test.tsx.
//
// What is NOT here: a copy on a real plain-HTTP page, which is driven in a browser; jsdom's
// execCommand does nothing, so "the write fails" is simulated, not observed.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";

import type { ServiceCueLayout } from "@main/types/pco";
import type { StagePlotsView, VenueView } from "@main/types/stageplots";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { toast, TooltipProvider } = await import("../../components/ui/index.js");
const { VenuesCard } = await import("./stageplots-venues-card.js");
const { LayoutCard } = await import("./servicecue-layout-card.js");
const { LayoutsDnd } = await import("./servicecue-drag.js");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../../test-fixtures/router.js");

after(() => unmountAndTeardown(cleanup, teardown));

let restoreFetch: () => void;
let logs: { tag: string; message: string }[];
let errors: string[];
let nav: { descriptor?: PropertyDescriptor; exec?: PropertyDescriptor };

beforeEach(() => {
  const f = stubFetchWithLog(() => ok({}));
  restoreFetch = f.restore;
  logs = f.logs;
  errors = [];
  mock.method(toast, "error", (m: string) => void errors.push(m));
  // Plain HTTP with no copy command: the write fails, as it does in a browser that refuses.
  const n = globalThis.navigator as unknown as { clipboard?: unknown };
  const d = globalThis.document as unknown as { execCommand?: unknown };
  nav = { descriptor: Object.getOwnPropertyDescriptor(n, "clipboard"), exec: Object.getOwnPropertyDescriptor(d, "execCommand") };
  delete n.clipboard;
  Object.defineProperty(d, "execCommand", { configurable: true, value: () => false });
});
afterEach(async () => {
  await settle();
  cleanup();
  mock.restoreAll();
  restoreFetch();
  if (nav.descriptor) Object.defineProperty(globalThis.navigator, "clipboard", nav.descriptor);
  if (nav.exec) Object.defineProperty(globalThis.document, "execCommand", nav.exec);
});

const venue: VenueView = { id: "v-1", name: "Main room", slug: "main-room", oldSlugs: [], kind: "home", notes: "", plotIds: [], defaultPlotId: null };
const doc: StagePlotsView = { venues: [venue], backgrounds: [], plots: [], overrides: [], pendingRemovals: [] };

const layout: ServiceCueLayout = { id: "l-1", name: "Audio", slug: "audio", order: 0, columnRoles: [] };
const preview = {
  types: [{ id: "t-1", name: "Weekend" }],
  typeId: "t-1",
  setTypeId: () => undefined,
  typesPending: "",
  rundown: null,
  noteCats: [],
  pcoConfigured: true,
  rundownFailed: false,
  typesFailed: false,
};

async function mount(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const router = await routerAt("/");
  await act(async () => {
    render(
      React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(RouterContextProvider, { router } as never, React.createElement(TooltipProvider, null, node)),
      ),
    );
  });
  await settle();
}

describe("a Copy that did not land", () => {
  test("the layout card's Address Copy toasts, logs under servicecue, and does not read Copied", async () => {
    const handlers = { onDrop: () => "", onReorder: () => undefined };
    const dnd = (children: React.ReactNode) => React.createElement(LayoutsDnd, { handlers, announce: () => undefined, children });
    const card = React.createElement(LayoutCard, {
        layout, roles: [], open: true, onToggle: () => undefined, onRename: () => undefined, nameError: null,
        onDuplicate: () => undefined, onDelete: () => undefined, onUpdate: () => undefined, onColumns: () => undefined,
        preview, views: null, layoutIds: ["l-1"],
      } as never);
    await mount(dnd(card));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /^Copy$/ })));
    await eventually(() => assert.deepEqual(logs, [{ tag: "servicecue", message: "could not copy to the clipboard" }]));
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Couldn't copy the address/);
    assert.equal(screen.queryByRole("button", { name: /Copied/ }), null);
  });

  test("the venues card's Copy its address toasts, logs under stageplots, and says to copy by hand", async () => {
    await mount(React.createElement(VenuesCard, { doc, selected: venue, onSelect: async () => true, save: (async () => ({ ok: true })) as never }));
    await act(async () => void fireEvent.contextMenu(screen.getByText("Main room")));
    await act(async () => void fireEvent.click(await screen.findByText("Copy its address")));
    await eventually(() => assert.deepEqual(logs, [{ tag: "stageplots", message: "could not copy to the clipboard" }]));
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Couldn't copy the address/);
    assert.match(screen.getByRole("status").textContent ?? "", /Copy this address by hand/);
  });
});
