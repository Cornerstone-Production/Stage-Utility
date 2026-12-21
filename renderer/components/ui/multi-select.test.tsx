// MultiSelect's rows say which of them are chosen. The tick's opacity is the only
// visual cue, and a screen reader cannot see opacity.
//
// The popover is opened with a click on its trigger (Radix Popover, not a menu, so
// the jsdom problem with Radix menus does not apply).

import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup, screen, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { MultiSelect } = await import("./multi-select.js");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

test("chosen options are pressed and the rest are not", async () => {
  render(
    React.createElement(MultiSelect, {
      label: "Categories",
      options: [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ],
      selected: ["a"],
      onChange: () => {},
    }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Categories/ }));
    await settle();
  });
  assert.equal(screen.getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed"), "true");
  assert.equal(screen.getByRole("button", { name: "Beta" }).getAttribute("aria-pressed"), "false");
});
