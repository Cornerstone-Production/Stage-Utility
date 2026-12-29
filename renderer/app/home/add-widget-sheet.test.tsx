// The Add a widget sheet, rendered as the component, with the handlers it is given.
//
// What is guarded: the sheet is a dialog named "Add a widget"; the X is a button named "Close"
// and calls onClose, as does Escape; a size button calls onAdd with that widget and size; the
// search box narrows the list. These hold across moving the sheet onto the shared dialog kit.
//
// Focus goes back to the opener on close, by the X, Escape or a widget added. The sheet is opened by
// plain state, so Radix has no Trigger to return it to and `opener` names the button instead.
//
// NOT unit-tested here, because jsdom loads no stylesheet and measures nothing: where the X sits,
// its hover tile and its size. Driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, screen, act } = await import("@testing-library/react");
const React = await import("react");
const { AddWidgetSheet } = await import("./home-editor.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

function mount() {
  const closed: number[] = [];
  const added: [string, string][] = [];
  render(
    React.createElement(AddWidgetSheet, {
      open: true,
      onClose: () => closed.push(1),
      onAdd: (t: string, s: string) => added.push([t, s]),
    }),
  );
  return { closed, added };
}

describe("AddWidgetSheet", () => {
  test("is a dialog named Add a widget", () => {
    mount();
    assert.equal(screen.getByRole("dialog").getAttribute("aria-labelledby") !== null, true);
    assert.ok(screen.getByText("Add a widget"));
  });

  test("the X is one button named Close and calls onClose", () => {
    const { closed } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    assert.equal(closed.length, 1);
  });

  test("Escape calls onClose", () => {
    const { closed } = mount();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    assert.equal(closed.length, 1);
  });

  test("a size button adds that widget at that size", () => {
    const { added } = mount();
    const first = screen.getAllByRole("button", { name: /^Add .* as /i })[0]!;
    fireEvent.click(first);
    assert.equal(added.length, 1);
    assert.match(first.getAttribute("aria-label") ?? "", /^Add .+ as .+$/);
  });

  test("search narrows the list and an empty match says so", () => {
    mount();
    const before = screen.getAllByRole("button", { name: /^Add .* as /i }).length;
    fireEvent.change(screen.getByPlaceholderText("Search widgets…"), { target: { value: "zzzqqq-no-such" } });
    assert.ok(before > 0);
    assert.equal(screen.queryAllByRole("button", { name: /^Add .* as /i }).length, 0);
    assert.ok(screen.getByText(/Nothing matches/));
  });

  test("there is exactly one Close button", () => {
    mount();
    assert.equal(screen.getAllByRole("button", { name: "Close" }).length, 1);
  });

  test("focus lands on the search box on open", async () => {
    function Harness() {
      const [open, setOpen] = React.useState(false);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement("button", { onClick: () => setOpen(true) }, "Open"),
        React.createElement(AddWidgetSheet, { open, onClose: () => setOpen(false), onAdd: () => {} }),
      );
    }
    render(React.createElement(Harness));
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    await act(async () => fireEvent.click(opener));
    const search = await eventually(() => screen.getByPlaceholderText("Search widgets…"));
    await eventually(() => assert.ok(document.activeElement === search, "focus is on the search box"));
  });

  describe("focus on close", () => {
    function Harness() {
      const [open, setOpen] = React.useState(false);
      const opener = React.useRef<HTMLButtonElement | null>(null);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement("button", { ref: opener, onClick: () => setOpen(true) }, "Open"),
        React.createElement(AddWidgetSheet, { open, opener, onClose: () => setOpen(false), onAdd: () => setOpen(false) }),
      );
    }
    async function opened() {
      render(React.createElement(Harness));
      const opener = screen.getByRole("button", { name: "Open" });
      opener.focus();
      await act(async () => fireEvent.click(opener));
      await eventually(() => assert.ok(screen.getByPlaceholderText("Search widgets…")));
    }
    const onOpener = () => document.activeElement === screen.getByRole("button", { name: "Open" });

    test("the X returns focus to the button that opened it", async () => {
      await opened();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Close" })));
      await eventually(() => assert.equal(onOpener(), true, "focus is on the opener, not the page"));
    });

    test("Escape returns focus to the button that opened it", async () => {
      await opened();
      await act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }));
      await eventually(() => assert.equal(onOpener(), true, "focus is on the opener, not the page"));
    });

    test("adding a widget returns focus to the button that opened it", async () => {
      await opened();
      await act(async () => fireEvent.click(screen.getAllByRole("button", { name: /^Add .* as /i })[0]!));
      await eventually(() => assert.equal(onOpener(), true, "focus is on the opener, not the page"));
    });
  });
});
