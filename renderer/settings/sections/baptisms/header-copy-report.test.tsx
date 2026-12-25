// The header's Copy report button copies baptismReportText for the figures on screen.
// Export is not covered: it navigates with window.location.assign, which jsdom cannot spy on.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../../test-dom.js";
import { baptismState } from "../../../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../../../test-fixtures/fake-event-source.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = await import("react");
const { TooltipProvider, Toaster } = await import("../../../components/ui/index.js");
const { BaptismHeader, baptismReportText } = await import("./header.js");
const { baptismFigures } = await import("./figures.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

// The header asks the server nothing for a state with no service key, so no route is declared:
// a request would fail the test.
fakeNetwork({});

test("Copy report writes the report text for the figures on screen", async () => {
  const state = baptismState({
    serviceKey: null,
    serviceTitle: "Sunday Gathering",
    sessionStartedAt: "2026-09-20T15:00:00.000Z",
    finishedAt: "2026-09-20T15:17:23.000Z",
    people: [{ testimonyMs: 60_000, baptizeMs: 30_000 }, { testimonyMs: 45_000, baptizeMs: 0 }],
  });
  const expected = baptismReportText(state, baptismFigures(state, 0));
  assert.match(expected, /Sunday Gathering/);
  assert.match(expected, /2\. testimony 0:45 · baptism —/, "the mid-testimony person reads as a dash");

  const writes: string[] = [];
  const nav = navigator as unknown as { clipboard?: unknown };
  const win = window as unknown as { isSecureContext: boolean };
  const hadClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
  const wasSecure = win.isSecureContext;
  Object.defineProperty(nav, "clipboard", {
    configurable: true,
    value: { writeText: async (t: string) => void writes.push(t) },
  });
  win.isSecureContext = true;
  try {
    render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(BaptismHeader, { state, sessions: [], onRebuilt: () => {} }),
        React.createElement(Toaster),
      ),
    );
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Copy report/ })));
    await eventually(() => assert.equal(writes.length, 1, "nothing was copied"));
    assert.equal(writes[0], expected);
    await eventually(() => assert.ok(screen.queryByText(/Report copied to clipboard/), "no toast said it landed"));
  } finally {
    if (hadClipboard) Object.defineProperty(nav, "clipboard", hadClipboard);
    else delete nav.clipboard;
    win.isSecureContext = wasSecure;
  }
});
