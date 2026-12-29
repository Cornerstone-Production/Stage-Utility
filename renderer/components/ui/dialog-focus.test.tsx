// Closing a dialog gives keyboard focus back to what opened it.
//
// Radix does that for a dialog with its own Trigger. Most here are opened by plain
// state, and closing one left focus on the page body: a keyboard or screen-reader
// user started again from the top of the page.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { Dialog, DialogRoot, DialogContent, DialogTitle } = await import("./dialog.js");

afterEach(() => cleanup());
after(() => unmountAndTeardown(cleanup, teardown));

type Shape = { onCloseAutoFocus?: (e: Event) => void; openerGoes?: boolean };

/** The two shapes in use, each opened by plain state, with a field that takes focus as it opens. */
function Harness({ kind, onCloseAutoFocus, openerGoes }: Shape & { kind: "content" | "dialog" }) {
  const [open, setOpen] = React.useState(false);
  const field = <input autoFocus aria-label="Name" />;
  return (
    <>
      {!(openerGoes && open) && <button onClick={() => setOpen(true)}>Open</button>}
      <button>Elsewhere</button>
      {kind === "dialog" ? (
        <Dialog open={open} onOpenChange={setOpen} title="A dialog">{field}</Dialog>
      ) : (
        <DialogRoot open={open} onOpenChange={setOpen}>
          <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
            <DialogTitle>A dialog</DialogTitle>
            {field}
          </DialogContent>
        </DialogRoot>
      )}
    </>
  );
}

const focused = () => document.activeElement?.textContent || document.activeElement?.getAttribute("aria-label");
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
const escape = () => act(async () => { fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }); });

async function opened(kind: "content" | "dialog", shape: Shape = {}) {
  render(<Harness kind={kind} {...shape} />);
  await act(async () => screen.getByRole("button", { name: "Open" }).focus());
  await press("Open");
  await eventually(() => assert.equal(focused(), "Name", "the field did not take focus, so this proves nothing about a dialog with one"));
}

describe("focus after a dialog closes", () => {
  for (const [kind, close] of [["content", "Close"], ["dialog", "Cancel"]] as const) {
    test(`${kind}: Escape and ${close} both return it to the button that opened it`, async () => {
      await opened(kind);
      await escape();
      await eventually(() => assert.equal(focused(), "Open", "after Escape"));
      await press("Open");
      await eventually(() => assert.equal(focused(), "Name"));
      await press(close);
      await eventually(() => assert.equal(focused(), "Open", `after ${close}`));
    });
  }

  test("a caller that says where focus goes is obeyed", async () => {
    await opened("content", {
      onCloseAutoFocus: (e) => {
        e.preventDefault();
        screen.getByRole("button", { name: "Elsewhere" }).focus();
      },
    });
    await escape();
    await eventually(() => assert.equal(focused(), "Elsewhere"));
  });

  test("an opener that has gone by then is not focused, and nothing throws", async () => {
    await opened("content", { openerGoes: true });
    await escape();
    await eventually(() => assert.equal(screen.queryByRole("dialog") === null, true));
    assert.equal(document.activeElement === document.body, true);
  });
});
