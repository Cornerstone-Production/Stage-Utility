// A Customize choice the browser will not store is toasted, not dropped: the header's figure
// toggle and the Session chart's lane toggle both pass what the toggle returns to
// toastStoreFailure, which says "Could not remember that choice: <why>". Characterises what
// f32ecf4ae did (a local `const err = toggle(key); toastStoreFailure(err)`).

import { strict as assert } from "node:assert";
import type { ReactElement } from "react";
import { after, mock, test } from "node:test";

import { installRenderDom, settle } from "../../../test-dom.js";
import { appProviders } from "../../../test-fixtures/app-providers.js";
import { baptismState } from "../../../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../../../test-fixtures/fake-event-source.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, screen, within } = await appProviders();
const { toast } = await import("../../../components/ui/toast.js");
const { BaptismHeader } = await import("./header.js");
const { SessionChart } = await import("./session-chart.js");

after(teardown);

// What the page reads on mount: the live service timeline, which is null when no service is live.
fakeNetwork({ "GET /api/service-timeline/current": null });

async function toggleWithStorageRefusing(element: ReactElement, customize: string, option: string) {
  const proto = Object.getPrototypeOf(localStorage) as Storage;
  const realSet = proto.setItem;
  const errors = mock.method(toast, "error");
  try {
    const page = render(element);
    await settle();
    fireEvent.click(within(page.container).getByLabelText(customize));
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
    <BaptismHeader state={baptismState()} sessions={[]} onRebuilt={() => {}} />,
    "Customize the Baptisms figures",
    "Timed",
  );
  assert.deepEqual(toasts, ["Could not remember that choice: quota exceeded"]);
});

test("the Session chart's lane toggle toasts a choice the browser would not keep", async () => {
  const toasts = await toggleWithStorageRefusing(
    <SessionChart state={baptismState({ serviceKey: null })} />,
    "Customize the Session chart",
    "Plan items",
  );
  assert.deepEqual(toasts, ["Could not remember that choice: quota exceeded"]);
});
