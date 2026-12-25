// The opacity slider tells assistive technology its real value.
//
// Its range is 0..1, and aria-valuenow was Math.round(value) against aria-valuemax=1, so
// every opacity read as 0 or 1 and 30% sounded like "0 of 1". It reads as a percentage now.
//
// The thumb's position and the track's look are CSS jsdom cannot see; not tested here.

import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { installDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installDom();
fakeNetwork({ "GET /api/state": DEFAULT_STAGE_STATE });
class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { ColorField } = await import("./color-field.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await settle();
});

test("an opacity of 30% reads as 30 of 100, not 0 of 1; the hue slider is unchanged", async () => {
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(ColorField, { value: "rgba(59, 130, 246, 0.3)", onChange: () => {}, label: "Fill" }),
    ),
  );
  await settle();
  fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!);
  await settle();

  const opacity = document.querySelector<HTMLElement>('[role="slider"][aria-label="Fill opacity"]');
  assert.ok(opacity, "no opacity slider");
  assert.equal(opacity.getAttribute("aria-valuemax"), "100");
  assert.equal(opacity.getAttribute("aria-valuenow"), "30", "the opacity rounded to a whole number of a 0..1 range");
  assert.equal(opacity.getAttribute("aria-valuetext"), "30%");

  const hue = document.querySelector<HTMLElement>('[role="slider"][aria-label="Fill hue"]')!;
  assert.equal(hue.getAttribute("aria-valuemax"), "360");
  assert.equal(hue.getAttribute("aria-valuetext"), null);
});
