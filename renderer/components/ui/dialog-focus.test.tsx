// Closing a dialog gives keyboard focus back to what opened it, or to the nearest
// thing around that when it has gone. See return-focus.tsx.
//
// Radix does that for a dialog with its own Trigger. Most here are opened by plain
// state, from a menu, or by confirm(), and closing one left focus on the page body: a
// keyboard or screen-reader user started again from the top of the page.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { eventually, installRenderDom } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const { render, screen, fireEvent, act } = await appProviders();
const React = (await import("react")).default;
const { DropdownMenu } = await import("radix-ui");
const { Dialog, DialogRoot, DialogContent, DialogTitle } = await import("./dialog.js");
const { confirm } = await import("./confirm-dialog.js");
const { ContextMenu } = await import("./context-menu.js");

after(teardown);

/** What has focus: its label, its own text, or "page" for the body. */
const focused = () => {
  const el = document.activeElement;
  return !el || el === document.body ? "page" : (el.getAttribute("aria-label") ?? el.textContent);
};
const focusIs = (want: string, why?: string) => eventually(() => assert.equal(focused(), want, why));
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
const escape = () => act(async () => { fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }); });
/** Focus a button and press it, as Enter on it does. */
async function use(name: string) {
  await act(async () => screen.getByRole("button", { name }).focus());
  await press(name);
}

/** The kit's composed dialog, holding a field that takes focus as it opens. */
function Composed({ open, onClose, children, onCloseAutoFocus }: { open: boolean; onClose: () => void; children?: React.ReactNode; onCloseAutoFocus?: (e: Event) => void }) {
  return (
    <DialogRoot open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle>A dialog</DialogTitle>
        <input autoFocus aria-label="Field" />
        {children}
      </DialogContent>
    </DialogRoot>
  );
}

describe("focus after a dialog closes", () => {
  function Opened({ kind, onCloseAutoFocus }: { kind: "content" | "dialog"; onCloseAutoFocus?: (e: Event) => void }) {
    const [open, setOpen] = React.useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <button>Elsewhere</button>
        {kind === "dialog"
          ? <Dialog open={open} onOpenChange={setOpen} title="A dialog"><input autoFocus aria-label="Field" /></Dialog>
          : <Composed open={open} onClose={() => setOpen(false)} onCloseAutoFocus={onCloseAutoFocus} />}
      </>
    );
  }

  for (const [kind, close] of [["content", "Close"], ["dialog", "Cancel"]] as const) {
    test(`${kind}: Escape and ${close} both return it to the button that opened it`, async () => {
      render(<Opened kind={kind} />);
      await use("Open");
      await focusIs("Field", "the field did not take focus, so this proves nothing about a dialog with one");
      await escape();
      await focusIs("Open", "after Escape");
      await press("Open");
      await focusIs("Field");
      await press(close);
      await focusIs("Open", `after ${close}`);
    });
  }

  test("a caller that says where focus goes is obeyed", async () => {
    render(<Opened kind="content" onCloseAutoFocus={(e) => { e.preventDefault(); screen.getByRole("button", { name: "Elsewhere" }).focus(); }} />);
    await use("Open");
    await escape();
    await focusIs("Elsewhere");
  });

  test("a caller that prevents the default and focuses nothing is left alone", async () => {
    let asked = 0;
    render(<Opened kind="content" onCloseAutoFocus={(e) => { asked++; e.preventDefault(); }} />);
    await use("Open");
    await escape();
    await eventually(() => assert.equal(asked, 1));
    assert.equal(focused(), "page");
  });

  test("a field the dialog's own answer opened keeps the focus it took", async () => {
    // New board: Create closes the dialog and opens the new board's name, ready to type over.
    let blurred = 0;
    function NewBoard() {
      const [open, setOpen] = React.useState(false);
      const [made, setMade] = React.useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>New board</button>
          {made && <input autoFocus aria-label="Board name" onBlur={() => blurred++} />}
          <Composed open={open} onClose={() => setOpen(false)}><button onClick={() => { setMade(true); setOpen(false); }}>Create</button></Composed>
        </>
      );
    }
    render(<NewBoard />);
    await use("New board");
    await press("Create");
    // Past the close, which moves focus on a timer of its own.
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    assert.equal(focused(), "Board name");
    assert.equal(blurred, 0, "the name field lost focus, which ends the rename");
  });

  test("opened from a dropdown menu's item, it goes to the menu's button", async () => {
    function FromMenu() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger aria-label="More actions" />
            <DropdownMenu.Portal><DropdownMenu.Content><DropdownMenu.Item onSelect={() => setOpen(true)}>Rename</DropdownMenu.Item></DropdownMenu.Content></DropdownMenu.Portal>
          </DropdownMenu.Root>
          <Composed open={open} onClose={() => setOpen(false)} />
        </>
      );
    }
    render(<FromMenu />);
    await act(async () => { screen.getByLabelText("More actions").focus(); fireEvent.keyDown(screen.getByLabelText("More actions"), { key: "Enter" }); });
    const item = await eventually(() => screen.getByRole("menuitem", { name: "Rename" }));
    await act(async () => { item.focus(); fireEvent.click(item); });
    await focusIs("Field");
    await escape();
    await focusIs("More actions");
  });

  for (const mounts of ["with the page", "as it opens"]) test(`opened from a right-click menu's item, mounted ${mounts}, it goes to what had focus before the menu`, async () => {
    function FromContextMenu() {
      const [menu, setMenu] = React.useState(false);
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button onClick={() => setMenu(true)}>Card</button>
          {menu && <ContextMenu x={0} y={0} items={[{ label: "Settings", onSelect: () => setOpen(true) }]} onClose={() => setMenu(false)} />}
          {(open || mounts === "with the page") && <Composed open={open} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<FromContextMenu />);
    await use("Card");
    await focusIs("Settings", "the menu did not take focus, so this proves nothing about its item");
    await act(async () => { fireEvent.click(screen.getByText("Settings")); });
    await focusIs("Field");
    await escape();
    await focusIs("Card");
  });
});

describe("focus when what opened the dialog has gone", () => {
  let answer: () => void = () => {};
  /** Rows with a Delete each. `when`: the row goes with the dialog, or once the server answers. */
  function Rows({ when }: { when: "at once" | "later" }) {
    const [rows, setRows] = React.useState(["one", "two"]);
    const remove = async (row: string) => {
      if (!(await confirm({ title: "Delete it?", confirmLabel: "Yes" }))) return;
      if (when === "later") await new Promise<void>((resolve) => (answer = resolve));
      setRows((now) => now.filter((r) => r !== row));
    };
    return <div aria-label="The list">{rows.map((row) => <p key={row}><button onClick={() => void remove(row)}>{`Delete ${row}`}</button></p>)}</div>;
  }
  const list = () => screen.getByLabelText("The list");

  test("confirm() declined: back on the row's own button", async () => {
    render(<Rows when="at once" />);
    await use("Delete one");
    await press("Cancel");
    await focusIs("Delete one");
  });

  test("the row went with the dialog: the list around it, which is focusable only while it holds focus", async () => {
    render(<Rows when="at once" />);
    await use("Delete one");
    await press("Yes");
    await focusIs("The list");
    assert.equal(list().tabIndex, -1);
    await act(async () => screen.getByRole("button", { name: "Delete two" }).focus());
    assert.equal(list().hasAttribute("tabindex"), false);
  });

  test("the row goes a moment later, when the server answers: the list then", async () => {
    render(<Rows when="later" />);
    await use("Delete one");
    await press("Yes");
    await focusIs("Delete one");
    await act(async () => answer());
    await focusIs("The list");
  });

  test("the row goes after the operator has moved on: focus stays where they put it", async () => {
    render(<><Rows when="later" /><button>Elsewhere</button></>);
    await use("Delete one");
    await press("Yes");
    await focusIs("Delete one");
    await act(async () => screen.getByRole("button", { name: "Elsewhere" }).focus());
    await act(async () => answer());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    assert.equal(focused(), "Elsewhere");
  });
});
