// A Customize choice the browser will not store is toasted, not dropped: the header's figure
// toggle and the Session chart's lane toggle both pass what the toggle returns to
// toastStoreFailure, which says "Could not remember that choice: <why>". Characterises what
// f32ecf4ae did (a local `const err = toggle(key); toastStoreFailure(err)`).

import { strict as assert } from "node:assert";
import { after, afterEach, mock, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../../test-dom.js";
import { baptismState } from "../../../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../../../test-fixtures/fake-event-source.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, screen, within } = await import("@testing-library/react");
const React = await import("react");
const { TooltipProvider } = await import("../../../components/ui/index.js");
const { toast } = await import("../../../components/ui/toast.js");
const { BaptismHeader } = await import("./header.js");
const { SessionChart } = await import("./session-chart.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

// What the page reads on mount: the live service timeline, which is null when no service is live.
fakeNetwork({ "GET /api/service-timeline/current": null });

async function toggleWithStorageRefusing(element: React.ReactElement, customize: string, option: string) {
  const proto = Object.getPrototypeOf(localStorage) as Storage;
  const realSet = proto.setItem;
  const errors = mock.method(toast, "error");
  try {
    render(element);
    await settle();
    fireEvent.click(screen.getByLabelText(customize));
    proto.setItem = () => {
      throw new Error("quota exceeded");
    };
    fireEvent.click(within(screen.getByRole("dialog")).getByText(option));
    await settle();
    return errors.mock.calls.map((c) => c.arguments[0]);
  } finally {
    proto.setItem = realSet;
    errors.mock.restore();
  }
}

test("the header's figure toggle toasts a choice the browser would not keep", async () => {
  const toasts = await toggleWithStorageRefusing(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(BaptismHeader, { state: baptismState(), sessions: [], onRebuilt: () => {} }),
    ),
    "Customize the Baptisms figures",
    "Timed",
  );
  assert.deepEqual(toasts, ["Could not remember that choice: quota exceeded"]);
});

test("the Session chart's lane toggle toasts a choice the browser would not keep", async () => {
  const toasts = await toggleWithStorageRefusing(
    React.createElement(SessionChart, { state: baptismState({ serviceKey: null }) }),
    "Customize the Session chart",
    "Plan items",
  );
  assert.deepEqual(toasts, ["Could not remember that choice: quota exceeded"]);
});
